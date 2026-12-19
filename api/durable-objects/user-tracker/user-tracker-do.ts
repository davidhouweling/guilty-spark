import * as Sentry from "@sentry/cloudflare";
// eslint-disable-next-line import-x/no-unresolved -- Workers runtime built-in
import { DurableObject } from "cloudflare:workers";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { parseJsonBody } from "@guilty-spark/shared/base/request-parsing";
import {
  userTrackerAutoStartContract,
  userTrackerDirectoryMessageContract,
  userTrackerStatusContract,
  userTrackerViewStateContract,
} from "@guilty-spark/shared/contracts/durable-objects/user-tracker/management";
import type {
  UserTrackerStatusResponse,
  UserTrackerViewStateResponse,
} from "@guilty-spark/shared/contracts/durable-objects/user-tracker/management";
import type { TrackerDirectory, TrackerDirectoryEntry } from "@guilty-spark/shared/contracts/individual-tracker/follow";
import {
  trackerChangedPayloadSchema,
  userTrackerNudgeContract,
} from "@guilty-spark/shared/contracts/durable-objects/user-tracker/nudge";
import type { TrackerChangedPayload } from "@guilty-spark/shared/contracts/durable-objects/user-tracker/nudge";
import {
  DEFAULT_INDIVIDUAL_STATS_HIGHLIGHTS_STAT_SLOTS,
  INDIVIDUAL_STATS_HIGHLIGHTS_DEFAULT_SLOT_COUNT,
  withStreamerViewSettingsDefaults,
} from "@guilty-spark/shared/individual-tracker/streamer-view-settings";
import { CloudflareWebSocketHibernationAdapter } from "../../base/websocket-hibernation-adapter";
import type { WebSocketHibernationAdapter } from "../../base/websocket-hibernation-adapter";
import { autoStartTrackerIfNeeded } from "../../individual-tracker/auto-start";
import { fetchTrackerDoViewState, toTrackerView } from "../../individual-tracker/mapper";
import type { DatabaseService } from "../../services/database/database";
import type { IndividualTrackersRow } from "../../services/database/types/individual_trackers";
import type { IndividualTrackerService } from "../../services/individual-tracker/individual-tracker";
import { installServices as installServicesImpl } from "../../services/install";
import type { LiveTrackerService } from "../../services/live-tracker/live-tracker";
import type { LogService } from "../../services/log/types";
import type { NeatQueueService } from "../../services/neatqueue/neatqueue";
import type { IndividualTrackerDO } from "../individual-tracker/individual-tracker-do";
import { emptyTrackerDirectory } from "./types";
import { projectSelection } from "./project-selection";
import type {
  SourceCoordinationUpdateResult,
  UserTrackerExplicitSelection,
  UserTrackerInternalState,
  UserTrackerSelection,
  UserTrackerSourceCoordination,
} from "./types";

const USER_TRACKER_STATE_KEY = "userTrackerState";
const USER_TRACKER_MARKERS_KEY = "userTrackerMarkers";
const USER_TRACKER_RECONCILE_DEADLINE_KEY = "userTrackerReconcileDeadline";
const USER_TRACKER_SOURCES_KEY = "userTrackerSources";
// Fallback poll only; primary updates arrive via tracker websocket messages and nudges.
const FOLLOW_WS_POLL_INTERVAL_MS = 60000;
const TRACKER_MARKER_LIMIT = 500;

class SourceDirectoryLookupError extends Error {}

function isNonStopped(row: IndividualTrackersRow): boolean {
  return row.Status !== "stopped";
}

function isTrackerMarkerEntry(value: unknown): value is [string, string] {
  if (!Array.isArray(value) || value.length !== 2) {
    return false;
  }

  return typeof value[0] === "string" && typeof value[1] === "string";
}

function toUpdateTimeMs(value: string): number | null {
  const parsedValue = Date.parse(value);
  if (Number.isNaN(parsedValue)) {
    return null;
  }

  return parsedValue;
}

function normalizeStatsHighlightSlots(statsHighlightSlots: readonly string[] | undefined): readonly string[] {
  if (statsHighlightSlots == null) {
    return DEFAULT_INDIVIDUAL_STATS_HIGHLIGHTS_STAT_SLOTS.slice(0, INDIVIDUAL_STATS_HIGHLIGHTS_DEFAULT_SLOT_COUNT);
  }

  return statsHighlightSlots;
}

function statsHighlightSlotsAreEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }

  return true;
}

type LegacyTrackerDirectoryEntry = Omit<TrackerDirectoryEntry, "displayName" | "gamertag"> & {
  readonly displayName?: string | undefined;
  readonly gamertag: string;
};

type NormalizableTrackerDirectory = Omit<TrackerDirectory, "trackers" | "streamerSettings"> & {
  readonly trackers: readonly (TrackerDirectoryEntry | LegacyTrackerDirectoryEntry)[];
  readonly streamerSettings?: TrackerDirectory["streamerSettings"] | undefined;
};

function normalizeTrackerDirectory(directory: NormalizableTrackerDirectory): TrackerDirectory {
  return {
    ...directory,
    trackers: directory.trackers.map((tracker) => ({
      ...tracker,
      displayName: Preconditions.checkExists(
        tracker.displayName ?? tracker.gamertag,
        "Stored tracker directory entries require a display name or gamertag",
      ),
    })),
    streamerSettings: withStreamerViewSettingsDefaults(directory.streamerSettings),
  };
}

export class UserTrackerDO extends DurableObject<Env> {
  private readonly logService: LogService;
  private readonly databaseService: DatabaseService;
  private readonly individualTrackerService: IndividualTrackerService;
  private readonly liveTrackerService: LiveTrackerService;
  private readonly neatQueueService: NeatQueueService;
  private readonly webSocketAdapter: WebSocketHibernationAdapter;
  private closeTrackerSubscriptions: () => void = () => {
    // replaced once tracker subscriptions are installed
  };
  private pushInProgress = false;
  private pendingPush = false;
  private pendingPushFallbackUserId: string | null = null;
  private lastDirectoryRefreshError: Error | null = null;
  private pushCompletionPromise: Promise<void> | null = null;
  private resolvePushCompletion: (() => void) | null = null;
  private trackerSubscriptionsInstalled = false;
  private readonly dirtyTrackerIds = new Set<string>();
  private readonly trackerUpdateMarkers = new Map<string, string>();
  private trackerUpdateMarkersHydrated = false;
  private trackerUpdateMarkersHydrationPromise: Promise<void> | null = null;
  private trackerMarkerPersistenceChain: Promise<void> = Promise.resolve();
  private autoStartQueue: Promise<void> = Promise.resolve();
  private sourceCoordinationQueue: Promise<void> = Promise.resolve();
  private latestBuiltState: UserTrackerInternalState | null = null;

  constructor(
    state: DurableObjectState,
    env: Env,
    installServices = installServicesImpl,
    webSocketAdapter: WebSocketHibernationAdapter = new CloudflareWebSocketHibernationAdapter(),
  ) {
    super(state, env);
    const { logService, databaseService, individualTrackerService, liveTrackerService, neatQueueService } =
      installServices({ env });
    this.logService = logService;
    this.databaseService = databaseService;
    this.individualTrackerService = individualTrackerService;
    this.liveTrackerService = liveTrackerService;
    this.neatQueueService = neatQueueService;
    this.webSocketAdapter = webSocketAdapter;
  }

  public override async fetch(request: Request): Promise<Response> {
    return await Sentry.withScope(async () => {
      const url = new URL(request.url);
      const action = url.pathname.split("/").pop();

      Sentry.setTag("durableObject", "UserTrackerDO");
      Sentry.setTag("action", action ?? "unknown");
      Sentry.setContext("request", {
        method: request.method,
        path: url.pathname,
      });

      try {
        switch (action) {
          case "status": {
            if (request.method !== "GET") {
              return new Response("Method Not Allowed", { status: 405 });
            }
            return await this.#handleStatus();
          }
          case "view-state": {
            if (request.method !== "GET") {
              return new Response("Method Not Allowed", { status: 405 });
            }
            return await this.#handleViewState(request);
          }
          case "auto-start": {
            if (request.method !== "POST") {
              return new Response("Method Not Allowed", { status: 405 });
            }
            return await this.#handleAutoStart(request);
          }
          case "nudge": {
            if (request.method !== "POST") {
              return new Response("Method Not Allowed", { status: 405 });
            }
            return await this.#handleNudge(request);
          }
          case "settings-changed": {
            if (request.method !== "POST") {
              return new Response("Method Not Allowed", { status: 405 });
            }
            return this.#handleSettingsChanged();
          }
          case "websocket": {
            if (request.method !== "GET") {
              return new Response("Method Not Allowed", { status: 405 });
            }
            return await this.#handleWebSocket(request);
          }
          case undefined: {
            return new Response("Bad Request", { status: 400 });
          }
          default: {
            return new Response("Not Found", { status: 404 });
          }
        }
      } catch (error) {
        this.logService.error(error, new Map([["context", "UserTrackerDO fetch error"]]));
        Sentry.captureException(error);
        return new Response("Internal Server Error", { status: 500 });
      }
    });
  }

  override webSocketMessage = async (_ws: WebSocket, message: string | ArrayBuffer): Promise<void> => {
    this.logService.debug(
      "UserTracker: WebSocket message received (ignored)",
      new Map([["messageType", typeof message]]),
    );
    return Promise.resolve();
  };

  override webSocketClose = async (_ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> => {
    this.logService.debug(
      "UserTracker: WebSocket client disconnected",
      new Map([
        ["code", code.toString()],
        ["reason", reason],
        ["wasClean", wasClean.toString()],
        ["remainingClients", this.ctx.getWebSockets().length.toString()],
      ]),
    );

    if (this.ctx.getWebSockets().length === 0) {
      await this.#stopUpdateLoop();
    }

    return Promise.resolve();
  };

  override webSocketError = async (_ws: WebSocket, error: unknown): Promise<void> => {
    this.logService.warn(error, new Map([["context", "UserTracker: WebSocket error"]]));
    return Promise.resolve();
  };

  // Callers must start an owned source-only tracker through its existing lifecycle before registering its ID.
  public async addSourceReference(userId: string, trackerId: string): Promise<SourceCoordinationUpdateResult> {
    return await this.#updateSourceCoordination(userId, (coordination) => {
      if (trackerId.trim() === "") {
        throw new Error("Source tracker ID is required");
      }
      if (!coordination.sourceTrackerIds.includes(trackerId)) {
        coordination.sourceTrackerIds.push(trackerId);
      }
    });
  }

  public async selectSourceReference(
    userId: string,
    trackerId: string | null,
  ): Promise<SourceCoordinationUpdateResult> {
    return await this.#updateSourceCoordination(userId, (coordination) => {
      if (trackerId != null && !coordination.sourceTrackerIds.includes(trackerId)) {
        throw new Error("Source tracker is not registered");
      }
      coordination.selectedSourceTrackerId = trackerId;
      delete coordination.selectedPlayerRun;
    });
  }

  public async hasSourceReference(userId: string, trackerId: string): Promise<boolean> {
    return await this.#withSourceCoordinationLock(async () => {
      const coordination = await this.#loadSourceCoordination(userId);
      return coordination.sourceTrackerIds.includes(trackerId);
    });
  }

  // Internal only: capture and validation are point-in-time observations, not leases.
  public async selectPlayerTracker(userId: string, trackerId: string): Promise<SourceCoordinationUpdateResult> {
    return await this.#updateSourceCoordination(userId, async (coordination) => {
      if (trackerId.trim() === "") {
        throw new Error("Player tracker ID is required");
      }
      const stub = this.#playerTrackerStub(userId, trackerId);
      const run = await stub.getPlayerRun(userId, trackerId);
      if (run?.userId !== userId || run.trackerId !== trackerId || run.runId === "") {
        throw new Error("Player tracker run is unavailable");
      }
      coordination.selectedSourceTrackerId = null;
      coordination.selectedPlayerRun = { userId: run.userId, trackerId: run.trackerId, runId: run.runId };
    });
  }

  public async initializeOwner(userId: string): Promise<void> {
    await this.#withSourceCoordinationLock(async () => {
      const stored = await this.#loadState();
      if (stored.state?.userId != null && stored.state.userId !== userId) {
        throw new Error("User tracker owner mismatch");
      }
      if (stored.state == null) {
        await this.ctx.storage.put(USER_TRACKER_STATE_KEY, {
          state: { userId, lastUpdateTime: new Date().toISOString() },
          viewState: null,
        });
      }
    });
  }

  // Never substitute a legacy D1 choice or display fallback for explicit authority.
  public async getExplicitSelection(userId: string): Promise<UserTrackerExplicitSelection> {
    return await this.#withSourceCoordinationLock(async () => {
      const coordination = await this.#loadSourceCoordination(userId);
      if (coordination.selectedSourceTrackerId != null) {
        return { type: "neatqueue", trackerId: coordination.selectedSourceTrackerId };
      }
      const run = coordination.selectedPlayerRun;
      if (run == null) {
        return null;
      }
      if (run.userId !== userId || run.trackerId === "" || run.runId === "") {
        throw new Error("Invalid player tracker selection");
      }
      return (await this.#playerTrackerStub(userId, run.trackerId).validatePlayerRun(run))
        ? { type: "user", run }
        : null;
    });
  }

  #playerTrackerStub(userId: string, trackerId: string): DurableObjectStub<IndividualTrackerDO> {
    const namespace = this.env.INDIVIDUAL_TRACKER_DO;
    return namespace.get(namespace.idFromName(`${userId}:${trackerId}`));
  }

  public async removeSourceReference(userId: string, trackerId: string): Promise<SourceCoordinationUpdateResult> {
    return await this.#updateSourceCoordination(userId, (coordination) => {
      coordination.sourceTrackerIds = coordination.sourceTrackerIds.filter((id) => id !== trackerId);
      if (coordination.selectedSourceTrackerId === trackerId) {
        coordination.selectedSourceTrackerId = null;
      }
    });
  }

  public async getSourceCoordination(
    userId: string,
  ): Promise<{ sourceTrackerIds: string[]; selection: UserTrackerSelection }> {
    const coordination = await this.#withSourceCoordinationLock(async () => this.#loadSourceCoordination(userId));
    if (coordination.selectedSourceTrackerId != null) {
      return {
        sourceTrackerIds: coordination.sourceTrackerIds,
        selection: { type: "neatqueue", trackerId: coordination.selectedSourceTrackerId },
      };
    }

    const builtDirectory = await this.#buildDirectory(userId);
    const selection = await this.getExplicitSelection(userId);
    if (selection?.type === "neatqueue") {
      return { sourceTrackerIds: coordination.sourceTrackerIds, selection };
    }
    const directory = projectSelection(builtDirectory, selection);
    return {
      sourceTrackerIds: coordination.sourceTrackerIds,
      selection: directory.liveTrackerId == null ? null : { type: "user", trackerId: directory.liveTrackerId },
    };
  }

  // Coordination is persisted before projection; a refresh failure does not roll it back.
  async #updateSourceCoordination(
    userId: string,
    update: (coordination: UserTrackerSourceCoordination) => void | Promise<void>,
  ): Promise<SourceCoordinationUpdateResult> {
    await this.#withSourceCoordinationLock(async () => {
      const coordination = await this.#loadSourceCoordination(userId);
      await update(coordination);
      await this.ctx.storage.put(USER_TRACKER_SOURCES_KEY, coordination);
      this.pendingPush = true;
    });
    try {
      await this.#queueDirectoryPushAndSyncAlarmAsync(userId);
    } catch (error) {
      this.logService.error(error, new Map([["context", "Source coordination sync error"]]));
      if (this.lastDirectoryRefreshError == null) {
        return {
          status: "sync-failed",
          error: error instanceof Error ? error.message : "Source coordination sync failed",
        };
      }
    }
    if (this.lastDirectoryRefreshError != null) {
      const error = this.lastDirectoryRefreshError;
      const { cause } = error;
      return {
        status: "refresh-failed",
        error: cause instanceof Error ? `${error.message}: ${cause.message}` : error.message,
      };
    }
    return { status: "refreshed" };
  }

  async #loadSourceCoordination(userId: string): Promise<UserTrackerSourceCoordination> {
    const stored = await this.#loadState();
    if (stored.state?.userId !== userId) {
      throw new Error("User tracker owner mismatch or not initialized");
    }
    const coordination = await this.ctx.storage.get<UserTrackerSourceCoordination>(USER_TRACKER_SOURCES_KEY);
    return {
      sourceTrackerIds: [...(coordination?.sourceTrackerIds ?? [])],
      selectedSourceTrackerId: coordination?.selectedSourceTrackerId ?? null,
      ...(coordination?.selectedPlayerRun == null ? {} : { selectedPlayerRun: coordination.selectedPlayerRun }),
    };
  }

  async #withSourceCoordinationLock<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.sourceCoordinationQueue.then(fn, fn);
    this.sourceCoordinationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return await result;
  }

  override alarm = async (): Promise<void> => {
    await Sentry.withScope(async () => {
      Sentry.setTag("durableObject", "UserTrackerDO");
      Sentry.setTag("method", "alarm");

      const connectedClientCount = this.ctx.getWebSockets().length;
      const hasConnectedClients = connectedClientCount > 0;
      let stored = await this.#loadStateForTickLog();
      this.logService.debug(
        "UserTracker alarm start",
        new Map([
          ["userId", stored.state?.userId ?? "unknown"],
          ["hasConnectedClients", hasConnectedClients.toString()],
          ["connectedClientCount", connectedClientCount.toString()],
          ["trackerCount", (stored.viewState?.directory.trackers.length ?? 0).toString()],
        ]),
      );

      if (!hasConnectedClients) {
        await this.#stopUpdateLoop();
        return;
      }

      const tickType = "follow";
      let didRefresh = false;

      try {
        await this.queueDirectoryPush();
        didRefresh = true;
      } catch (error) {
        stored = await this.#loadStateForErrorContext("UserTracker alarm error context load failed");
        this.logService.error(
          error,
          new Map([
            ["context", "UserTracker alarm error"],
            ["userId", stored.state?.userId ?? "unknown"],
            ["tickType", tickType],
            ["hasConnectedClients", hasConnectedClients.toString()],
            ["connectedClientCount", connectedClientCount.toString()],
          ]),
        );
        Sentry.captureException(error);
      }

      if (!didRefresh || this.lastDirectoryRefreshError != null) {
        await this.#scheduleNextAlarm(FOLLOW_WS_POLL_INTERVAL_MS);
        return;
      }

      this.logService.debug(
        `UserTracker ${tickType} tick`,
        new Map([
          ["userId", stored.state?.userId ?? "unknown"],
          ["tickType", tickType],
          ["hasConnectedClients", hasConnectedClients.toString()],
          ["connectedClientCount", connectedClientCount.toString()],
        ]),
      );

      const hasConnectedClientsAfterTick = this.ctx.getWebSockets().length > 0;
      if (!hasConnectedClientsAfterTick) {
        await this.#stopUpdateLoop();
        return;
      }

      const refreshedStored = await this.#loadStateForTickLog();
      const refreshedDirectory = refreshedStored.viewState?.directory;
      if (refreshedDirectory != null && !this.#hasFollowableTrackers(refreshedDirectory)) {
        this.#resetTrackerSubscriptionsState();
      }
      await this.#scheduleFollowAlarmIfNeeded(refreshedStored);
    });
  };

  async #loadState(): Promise<UserTrackerInternalState> {
    const stored = await this.ctx.storage.get<UserTrackerInternalState>(USER_TRACKER_STATE_KEY);
    if (stored != null) {
      if (stored.viewState != null) {
        return {
          ...stored,
          viewState: {
            ...stored.viewState,
            directory: normalizeTrackerDirectory({ ...stored.viewState.directory }),
          },
        };
      }

      return stored;
    }

    return {
      state: null,
      viewState: null,
    };
  }

  async #loadStateForTickLog(): Promise<UserTrackerInternalState> {
    try {
      const stored = await this.ctx.storage.get<UserTrackerInternalState>(USER_TRACKER_STATE_KEY);
      if (stored == null) {
        return {
          state: null,
          viewState: null,
        };
      }

      return stored;
    } catch (error) {
      this.logService.warn(error, new Map([["context", "UserTracker tick context load failed"]]));
      return {
        state: null,
        viewState: null,
      };
    }
  }

  async #handleStatus(): Promise<Response> {
    const stored = await this.#loadState();
    const response: UserTrackerStatusResponse = {
      state: stored.state,
    };
    return userTrackerStatusContract.toResponse(response, { noStore: true });
  }

  async #handleViewState(request: Request): Promise<Response> {
    const stored = await this.#getOrBuildState(request);

    const response: UserTrackerViewStateResponse = {
      state: stored?.viewState ?? null,
    };
    return userTrackerViewStateContract.toResponse(response, { noStore: true });
  }

  async #handleNudge(request: Request): Promise<Response> {
    const parsedBody = await parseJsonBody(request, trackerChangedPayloadSchema, "Invalid user tracker nudge payload");
    if (!parsedBody.success) {
      return parsedBody.response;
    }

    const payload = parsedBody.data;
    const shouldAcceptNudge = await this.#shouldAcceptNudge(payload);
    if (!shouldAcceptNudge) {
      return userTrackerNudgeContract.toResponse({ success: true }, { noStore: true });
    }

    const shouldQueuePushForNudge = await this.#shouldQueuePushForNudge(payload);
    if (!shouldQueuePushForNudge) {
      return userTrackerNudgeContract.toResponse({ success: true }, { noStore: true });
    }

    this.#queueDirectoryPushAndSyncAlarm();
    return userTrackerNudgeContract.toResponse({ success: true }, { noStore: true });
  }

  #handleSettingsChanged(): Response {
    this.#queueDirectoryPushAndSyncAlarm();
    return new Response(null, { status: 204 });
  }

  async #handleWebSocket(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const stored = await this.#getOrBuildState(request);
    if (stored?.state?.userId == null) {
      return new Response("Missing userId", { status: 400 });
    }

    const directory = stored.viewState?.directory ?? emptyTrackerDirectory;
    const payload = this.#serializeDirectory(directory);
    await this.#ensureUpdateLoopStarted(stored);
    const response = this.webSocketAdapter.upgrade(this.ctx, payload);
    return response;
  }

  async #getOrBuildState(request: Request): Promise<UserTrackerInternalState | null> {
    const stored = await this.#loadState();
    const userId = stored.state?.userId ?? this.#getRequestedUserId(request);

    if (userId == null) {
      return stored.viewState == null ? null : stored;
    }

    if (stored.viewState != null && stored.state?.userId === userId && this.ctx.getWebSockets().length > 0) {
      return stored;
    }

    await this.queueDirectoryPush(userId);
    if (this.lastDirectoryRefreshError instanceof SourceDirectoryLookupError) {
      throw this.lastDirectoryRefreshError;
    }
    const refreshedStored = await this.#loadState();
    if (
      refreshedStored.state?.userId === userId &&
      (refreshedStored.viewState != null || this.lastDirectoryRefreshError == null)
    ) {
      return refreshedStored;
    }
    if (this.latestBuiltState?.state?.userId === userId) {
      return this.latestBuiltState;
    }
    if (this.lastDirectoryRefreshError != null) {
      throw this.lastDirectoryRefreshError;
    }
    return null;
  }

  #getRequestedUserId(request: Request): string | null {
    return this.#getRequestedQueryParam(request, "userId");
  }

  #getRequestedQueryParam(request: Request, name: string): string | null {
    const value = new URL(request.url).searchParams.get(name);
    const normalizedValue = value?.trim();
    if (normalizedValue == null || normalizedValue === "") {
      return null;
    }

    return normalizedValue;
  }

  async #handleAutoStart(request: Request): Promise<Response> {
    const userId = this.#getRequestedUserId(request);
    const gamertag = this.#getRequestedQueryParam(request, "gamertag");
    const xuid = this.#getRequestedQueryParam(request, "xuid");
    if (userId == null || gamertag == null || xuid == null) {
      return new Response("Bad Request", { status: 400 });
    }

    await this.#withAutoStartLock(async () =>
      autoStartTrackerIfNeeded(
        this.env,
        {
          databaseService: this.databaseService,
          individualTrackerService: this.individualTrackerService,
          liveTrackerService: this.liveTrackerService,
          neatQueueService: this.neatQueueService,
          logService: this.logService,
        },
        { userId, gamertag, xuid },
      ),
    );

    await this.#queueDirectoryPushAndSyncAlarmAsync(userId);

    return userTrackerAutoStartContract.toResponse({ success: true }, { noStore: true });
  }

  async #withAutoStartLock(fn: () => Promise<void>): Promise<void> {
    const runAfterPrevious = this.autoStartQueue.then(fn, fn);
    this.autoStartQueue = runAfterPrevious.then(
      () => undefined,
      () => undefined,
    );
    await runAfterPrevious;
  }

  async #buildDirectory(userId: string): Promise<TrackerDirectory> {
    const [allTrackers, rawStreamerSettings] = await Promise.all([
      this.databaseService.findIndividualTrackersByUserId(userId),
      this.individualTrackerService.getSettingsForView(userId),
    ]);
    const streamerSettings = withStreamerViewSettingsDefaults(rawStreamerSettings);

    const nonStopped = allTrackers.filter(isNonStopped);
    const statsHighlightSlots =
      streamerSettings.visibleSections?.statsHighlightSlots ??
      DEFAULT_INDIVIDUAL_STATS_HIGHLIGHTS_STAT_SLOTS.slice(0, INDIVIDUAL_STATS_HIGHLIGHTS_DEFAULT_SLOT_COUNT);

    const entries = (
      await Promise.all(
        nonStopped.map(async (row): Promise<TrackerDirectoryEntry> => {
          const doState = await fetchTrackerDoViewState(this.env, row.UserId, row.TrackerId, statsHighlightSlots);
          return { ...toTrackerView(row, doState), type: "user" };
        }),
      )
    ).filter((entry) => entry.status !== "stopped");

    const liveTracker = entries.find((entry) => entry.isLive);
    const firstActiveTracker = entries.find((entry) => entry.status === "active");
    const liveTrackerId = liveTracker?.trackerId ?? firstActiveTracker?.trackerId ?? null;

    return {
      trackers: entries,
      liveTrackerId,
      streamerSettings,
    };
  }

  async #includeSourceTrackers(userId: string, directory: TrackerDirectory): Promise<TrackerDirectory> {
    const stored = await this.#loadState();
    if (stored.state?.userId !== userId) {
      return directory;
    }
    const coordination = await this.#withSourceCoordinationLock(async () => this.#loadSourceCoordination(userId));
    const sources = await Promise.all(
      coordination.sourceTrackerIds.map(async (trackerId): Promise<TrackerDirectoryEntry> => {
        try {
          const view = await fetchTrackerDoViewState(this.env, userId, trackerId);
          if (view?.trackerId !== trackerId || view.gamertag != null) {
            throw new Error("Source tracker view is missing or invalid");
          }
          return {
            ...view,
            type: "neatqueue",
            isLive: coordination.selectedSourceTrackerId === trackerId,
            series: view.series.map((series) => ({
              ...series,
              ...(series.teams == null ? {} : { teams: this.#redactSourceTeams(series.teams) }),
            })),
            ...(view.activeSeriesContext == null
              ? {}
              : {
                  activeSeriesContext: {
                    ...view.activeSeriesContext,
                    teams: this.#redactSourceTeams(view.activeSeriesContext.teams),
                  },
                }),
          };
        } catch (error) {
          throw new SourceDirectoryLookupError("Source tracker directory lookup failed", { cause: error });
        }
      }),
    );
    const selection = await this.getExplicitSelection(userId);
    return projectSelection(
      {
        ...directory,
        trackers: [...directory.trackers, ...sources],
      },
      selection,
    );
  }

  #redactSourceTeams(teams: NonNullable<TrackerDirectoryEntry["activeSeriesContext"]>["teams"]): typeof teams {
    return teams.map((team) => ({
      ...team,
      players: team.players.map((player) => ({ ...player, discordId: null, discordName: null })),
    }));
  }

  async #storeDirectoryState(userId: string, directory: TrackerDirectory): Promise<UserTrackerInternalState> {
    const lastUpdateTime = new Date().toISOString();
    const nextState: UserTrackerInternalState = {
      state: {
        userId,
        lastUpdateTime,
      },
      viewState: {
        userId,
        lastUpdateTime,
        directory,
      },
    };

    await this.ctx.storage.put(USER_TRACKER_STATE_KEY, nextState);
    this.latestBuiltState = nextState;
    return nextState;
  }

  async #ensureUpdateLoopStarted(stored: UserTrackerInternalState): Promise<void> {
    await this.#scheduleFollowAlarmIfNeeded(stored);

    if (!this.#hasFollowableTrackers(stored.viewState?.directory)) {
      this.trackerSubscriptionsInstalled = false;
      return;
    }

    if (this.trackerSubscriptionsInstalled) {
      return;
    }

    this.trackerSubscriptionsInstalled = true;
    void this.#installTrackerSubscriptionsAsync();
  }

  #hasFollowableTrackers(directory: TrackerDirectory | null | undefined): boolean {
    return (directory?.trackers.length ?? 0) > 0;
  }

  // Keep an existing retry when an empty cached directory may have missed persisted sources.
  async #scheduleFollowAlarmIfNeeded(stored: UserTrackerInternalState): Promise<void> {
    const directory = stored.viewState?.directory;
    if (this.lastDirectoryRefreshError != null || directory == null || this.#hasFollowableTrackers(directory)) {
      await this.#scheduleNextAlarm(FOLLOW_WS_POLL_INTERVAL_MS);
      return;
    }

    const userId = stored.state?.userId;
    if (userId != null && (await this.ctx.storage.getAlarm()) != null) {
      const coordination = await this.#withSourceCoordinationLock(async () => this.#loadSourceCoordination(userId));
      if (coordination.sourceTrackerIds.length > 0) {
        return;
      }
    }

    this.logService.debug(
      "UserTracker alarm loop paused - no active or paused trackers",
      new Map([["userId", stored.state?.userId ?? "unknown"]]),
    );
    await this.ctx.storage.deleteAlarm();
  }

  #queueDirectoryPushAndSyncAlarm(): void {
    void this.#queueDirectoryPushAndSyncAlarmAsync();
  }

  async #queueDirectoryPushAndSyncAlarmAsync(fallbackUserId?: string): Promise<void> {
    await this.queueDirectoryPush(fallbackUserId);

    if (this.ctx.getWebSockets().length === 0) {
      return;
    }

    if (this.lastDirectoryRefreshError != null) {
      await this.#scheduleNextAlarm(FOLLOW_WS_POLL_INTERVAL_MS);
      return;
    }

    const stored = await this.#loadStateForTickLog();
    const directory = stored.viewState?.directory;
    if (directory != null && !this.#hasFollowableTrackers(directory)) {
      this.#resetTrackerSubscriptionsState();
    } else if (!this.trackerSubscriptionsInstalled) {
      this.trackerSubscriptionsInstalled = true;
      await this.#installTrackerSubscriptionsAsync();
    }

    await this.#scheduleFollowAlarmIfNeeded(stored);
  }

  async #stopUpdateLoop(): Promise<void> {
    this.#resetTrackerSubscriptionsState();
    await this.ctx.storage.delete(USER_TRACKER_RECONCILE_DEADLINE_KEY);
    await this.ctx.storage.deleteAlarm();
  }

  #resetTrackerSubscriptionsState(): void {
    this.closeTrackerSubscriptions();
    this.closeTrackerSubscriptions = (): void => {
      // reset after closing
    };
    this.trackerSubscriptionsInstalled = false;
  }

  async #installTrackerSubscriptionsAsync(): Promise<void> {
    const stored = await this.#loadState();
    const userId = stored.state?.userId;
    if (userId == null) {
      this.trackerSubscriptionsInstalled = false;
      return;
    }

    try {
      const closeSubscriptions = await this.#subscribeToTrackerUpdateSockets(userId);
      if (this.ctx.getWebSockets().length === 0) {
        closeSubscriptions();
        this.trackerSubscriptionsInstalled = false;
        return;
      }

      this.closeTrackerSubscriptions();
      this.closeTrackerSubscriptions = closeSubscriptions;
    } catch (error) {
      this.trackerSubscriptionsInstalled = false;
      this.logService.error(error, new Map([["context", "UserTracker WebSocket subscription setup error"]]));
    }
  }

  async #subscribeToTrackerUpdateSockets(userId: string): Promise<() => void> {
    const rows = await this.databaseService.findIndividualTrackersByUserId(userId);
    const nonStoppedRows = rows.filter(isNonStopped);
    const sockets = (
      await Promise.all(
        nonStoppedRows.map(async (row): Promise<WebSocket | null> => {
          try {
            const doId = this.env.INDIVIDUAL_TRACKER_DO.idFromName(`${row.UserId}:${row.TrackerId}`);
            const stub = this.env.INDIVIDUAL_TRACKER_DO.get(doId);
            const response = await stub.fetch(
              new Request("http://do/websocket", {
                headers: {
                  Upgrade: "websocket",
                },
              }),
            );

            const socket = response.webSocket;
            if (socket == null) {
              return null;
            }

            socket.accept();
            socket.addEventListener("message", (): void => {
              this.#queueDirectoryPushAndSyncAlarm();
            });
            return socket;
          } catch (error) {
            this.logService.warn(
              error,
              new Map([
                ["context", "UserTracker WebSocket tracker subscription error"],
                ["trackerId", row.TrackerId],
              ]),
            );
            return null;
          }
        }),
      )
    ).filter((socket): socket is WebSocket => socket != null);

    return (): void => {
      for (const socket of sockets) {
        try {
          socket.close(1000, "User tracker websocket closing");
        } catch {
          // ignore close failures
        }
      }
    };
  }

  private readonly queueDirectoryPush = async (fallbackUserId?: string): Promise<void> => {
    if (fallbackUserId != null) {
      this.pendingPushFallbackUserId = fallbackUserId;
    }

    if (this.pushInProgress) {
      this.pendingPush = true;
      return this.#getOrCreatePushCompletionPromise();
    }

    this.pushInProgress = true;
    const pushCompletionPromise = this.#getOrCreatePushCompletionPromise();
    void this.#queueDirectoryPushAsync();
    return pushCompletionPromise;
  };

  async #queueDirectoryPushAsync(): Promise<void> {
    let shouldContinueWithQueuedPush: boolean;

    try {
      await this.#drainPendingPushes();
    } finally {
      this.pushInProgress = false;
      shouldContinueWithQueuedPush = this.#hasPendingPush();
      if (!shouldContinueWithQueuedPush) {
        const resolve = this.resolvePushCompletion;
        this.resolvePushCompletion = null;
        this.pushCompletionPromise = null;
        resolve?.();
      }
    }

    if (shouldContinueWithQueuedPush) {
      await this.queueDirectoryPush();
    }
  }

  async #drainPendingPushes(): Promise<void> {
    this.pendingPush = true;

    while (this.pendingPush) {
      this.pendingPush = false;
      const fallbackUserId = this.pendingPushFallbackUserId;
      this.pendingPushFallbackUserId = null;
      const dirtyTrackerCountAtRefreshStart = this.dirtyTrackerIds.size;

      try {
        this.lastDirectoryRefreshError = null;
        await this.#refreshAndBroadcastIfChanged(fallbackUserId ?? undefined);
      } catch (error) {
        this.lastDirectoryRefreshError =
          error instanceof Error ? error : new Error("UserTracker directory refresh failed");
        const stored = await this.#loadStateForErrorContext("UserTracker directory refresh error context load failed");
        if (this.#hasPendingPush()) {
          this.pendingPushFallbackUserId ??= fallbackUserId;
        }
        const refreshMode = stored.viewState == null || dirtyTrackerCountAtRefreshStart === 0 ? "full" : "incremental";
        this.logService.error(
          error,
          new Map([
            ["context", "UserTracker directory refresh error"],
            ["userId", stored.state?.userId ?? "unknown"],
            ["refreshMode", refreshMode],
            ["dirtyTrackerCount", dirtyTrackerCountAtRefreshStart.toString()],
          ]),
        );
      }
    }
  }

  async #loadStateForErrorContext(loadFailureContext: string): Promise<UserTrackerInternalState> {
    try {
      return await this.#loadState();
    } catch (error) {
      this.logService.warn(error, new Map([["context", loadFailureContext]]));
      return {
        state: null,
        viewState: null,
      };
    }
  }

  async #refreshAndBroadcastIfChanged(fallbackUserId?: string): Promise<void> {
    const stored = await this.#loadState();
    const userId = stored.state?.userId ?? fallbackUserId;
    if (userId == null) {
      return;
    }

    const previousPayload = stored.viewState == null ? null : this.#serializeDirectory(stored.viewState.directory);
    const dirtyTrackerIds = this.#consumeDirtyTrackerIds();
    let nextDirectory: TrackerDirectory;
    try {
      if (dirtyTrackerIds.size === 0 || stored.viewState == null) {
        nextDirectory = await this.#buildDirectory(userId);
      } else {
        nextDirectory = await this.#buildDirectoryWithDirtyTrackers(
          userId,
          stored.viewState.directory,
          dirtyTrackerIds,
        );
      }
      nextDirectory = await this.#includeSourceTrackers(userId, nextDirectory);
    } catch (error) {
      this.#restoreDirtyTrackerIds(dirtyTrackerIds);
      throw error;
    }

    await this.#withSourceCoordinationLock(async () => {
      let current: UserTrackerInternalState | undefined;
      try {
        current = await this.ctx.storage.get<UserTrackerInternalState>(USER_TRACKER_STATE_KEY);
      } catch (error) {
        this.#restoreDirtyTrackerIds(dirtyTrackerIds);
        throw error;
      }
      // Do not publish a projection superseded while its source views were loading.
      if (this.pendingPush) {
        this.pendingPushFallbackUserId ??= fallbackUserId ?? null;
        this.#restoreDirtyTrackerIds(dirtyTrackerIds);
        return;
      }
      if (current?.state?.userId != null && current.state.userId !== userId) {
        throw new Error("User tracker owner mismatch");
      }
      const nextPayload = this.#serializeDirectory(nextDirectory);
      await this.#storeDirectoryState(userId, nextDirectory);
      if (previousPayload == null || nextPayload !== previousPayload) {
        this.webSocketAdapter.broadcast(this.ctx, nextPayload);
      }
    });
  }

  async #scheduleNextAlarm(intervalMs: number): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + intervalMs);
  }

  async #shouldAcceptNudge(payload: TrackerChangedPayload): Promise<boolean> {
    const stored = await this.#loadState();
    const storedUserId = stored.state?.userId;
    if (storedUserId == null || storedUserId === payload.userId) {
      return true;
    }

    this.logService.warn(
      "UserTracker nudge ignored due to user mismatch",
      new Map([
        ["context", "UserTracker nudge ignored"],
        ["storedUserId", storedUserId],
        ["payloadUserId", payload.userId],
        ["trackerId", payload.trackerId],
      ]),
    );
    return false;
  }

  async #shouldQueuePushForNudge(payload: TrackerChangedPayload): Promise<boolean> {
    await this.#hydrateTrackerUpdateMarkers();

    const markerKey = `${payload.userId}:${payload.trackerId}`;
    const previousMarker = this.trackerUpdateMarkers.get(markerKey);
    if (previousMarker != null && this.#isStaleOrDuplicateMarker(payload.lastUpdateTime, previousMarker)) {
      return false;
    }

    // Refresh insertion order for existing keys so frequently-updated trackers are not evicted first.
    this.trackerUpdateMarkers.delete(markerKey);
    this.trackerUpdateMarkers.set(markerKey, payload.lastUpdateTime);
    this.#markTrackerDirty(payload.trackerId);
    this.#enforceTrackerMarkerLimit();
    await this.#persistTrackerUpdateMarkers();
    return true;
  }

  #markTrackerDirty(trackerId: string): void {
    this.dirtyTrackerIds.add(trackerId);
  }

  #consumeDirtyTrackerIds(): Set<string> {
    if (this.dirtyTrackerIds.size === 0) {
      return new Set<string>();
    }

    const dirtyTrackerIds = new Set(this.dirtyTrackerIds);
    this.dirtyTrackerIds.clear();
    return dirtyTrackerIds;
  }

  #restoreDirtyTrackerIds(trackerIds: Set<string>): void {
    for (const trackerId of trackerIds) {
      this.dirtyTrackerIds.add(trackerId);
    }
  }

  async #buildDirectoryWithDirtyTrackers(
    userId: string,
    previousDirectory: TrackerDirectory,
    dirtyTrackerIds: Set<string>,
  ): Promise<TrackerDirectory> {
    const [allTrackers, rawStreamerSettings] = await Promise.all([
      this.databaseService.findIndividualTrackersByUserId(userId),
      this.individualTrackerService.getSettingsForView(userId),
    ]);
    const streamerSettings = withStreamerViewSettingsDefaults(rawStreamerSettings);

    const nonStoppedRows = allTrackers.filter(isNonStopped);
    const rowsByTrackerId = new Map(nonStoppedRows.map((row) => [row.TrackerId, row]));
    const nextTrackersById = new Map(
      previousDirectory.trackers
        .filter((tracker) => tracker.type !== "neatqueue")
        .map((tracker) => [tracker.trackerId, tracker]),
    );

    for (const trackerId of nextTrackersById.keys()) {
      if (!rowsByTrackerId.has(trackerId)) {
        nextTrackersById.delete(trackerId);
      }
    }

    const trackerIdsToRefresh = new Set(dirtyTrackerIds);
    for (const trackerId of rowsByTrackerId.keys()) {
      if (!nextTrackersById.has(trackerId)) {
        trackerIdsToRefresh.add(trackerId);
      }
    }

    const previousStatsHighlightSlots = normalizeStatsHighlightSlots(
      previousDirectory.streamerSettings.visibleSections?.statsHighlightSlots,
    );
    const nextStatsHighlightSlots = normalizeStatsHighlightSlots(streamerSettings.visibleSections?.statsHighlightSlots);
    if (!statsHighlightSlotsAreEqual(previousStatsHighlightSlots, nextStatsHighlightSlots)) {
      return await this.#buildDirectory(userId);
    }

    const statsHighlightSlots = nextStatsHighlightSlots;

    const dirtyTrackerUpdates = await Promise.all(
      Array.from(
        trackerIdsToRefresh,
        async (trackerId): Promise<{ trackerId: string; tracker: TrackerDirectoryEntry | null }> => {
          const row = rowsByTrackerId.get(trackerId);
          if (row == null) {
            return { trackerId, tracker: null };
          }

          const doState = await fetchTrackerDoViewState(this.env, row.UserId, row.TrackerId, statsHighlightSlots);
          return { trackerId, tracker: { ...toTrackerView(row, doState), type: "user" } };
        },
      ),
    );

    for (const update of dirtyTrackerUpdates) {
      if (update.tracker == null || update.tracker.status === "stopped") {
        nextTrackersById.delete(update.trackerId);
        continue;
      }

      nextTrackersById.set(update.trackerId, update.tracker);
    }

    const entries = Array.from(nextTrackersById.values());
    const liveTracker = entries.find((entry) => entry.isLive);
    const firstActiveTracker = entries.find((entry) => entry.status === "active");
    const liveTrackerId = liveTracker?.trackerId ?? firstActiveTracker?.trackerId ?? null;

    return {
      trackers: entries,
      liveTrackerId,
      streamerSettings,
    };
  }

  #isStaleOrDuplicateMarker(nextMarker: string, previousMarker: string): boolean {
    const nextMarkerMs = toUpdateTimeMs(nextMarker);
    const previousMarkerMs = toUpdateTimeMs(previousMarker);
    if (nextMarkerMs != null && previousMarkerMs != null) {
      return nextMarkerMs <= previousMarkerMs;
    }

    // If either marker is not parseable as a date, only exact duplicates are considered stale.
    return nextMarker === previousMarker;
  }

  async #hydrateTrackerUpdateMarkers(): Promise<void> {
    if (this.trackerUpdateMarkersHydrated) {
      return;
    }

    if (this.trackerUpdateMarkersHydrationPromise != null) {
      await this.trackerUpdateMarkersHydrationPromise;
      return;
    }

    this.trackerUpdateMarkersHydrationPromise = (async (): Promise<void> => {
      const storedEntries = await this.ctx.storage.get(USER_TRACKER_MARKERS_KEY);
      if (!Array.isArray(storedEntries)) {
        this.trackerUpdateMarkersHydrated = true;
        return;
      }

      for (const entry of storedEntries) {
        if (!isTrackerMarkerEntry(entry)) {
          continue;
        }

        const [markerKey, markerValue] = entry;

        this.trackerUpdateMarkers.set(markerKey, markerValue);
      }

      this.trackerUpdateMarkersHydrated = true;
    })().finally(() => {
      this.trackerUpdateMarkersHydrationPromise = null;
    });

    await this.trackerUpdateMarkersHydrationPromise;
  }

  #enforceTrackerMarkerLimit(): void {
    while (this.trackerUpdateMarkers.size > TRACKER_MARKER_LIMIT) {
      const oldestMarkerKey = this.trackerUpdateMarkers.keys().next().value;
      if (oldestMarkerKey == null) {
        break;
      }

      this.trackerUpdateMarkers.delete(oldestMarkerKey);
    }
  }

  async #persistTrackerUpdateMarkers(): Promise<void> {
    this.trackerMarkerPersistenceChain = this.trackerMarkerPersistenceChain
      .catch(() => {
        // previous persistence errors are already logged; keep chain alive
      })
      .then(async () => {
        const markerEntries = Array.from(this.trackerUpdateMarkers.entries());
        await this.ctx.storage.put(USER_TRACKER_MARKERS_KEY, markerEntries);
      })
      .catch((error: unknown) => {
        this.logService.warn(
          error,
          new Map([
            ["context", "UserTracker marker persistence error"],
            ["markerCount", this.trackerUpdateMarkers.size.toString()],
          ]),
        );
      });

    await this.trackerMarkerPersistenceChain;
  }

  #serializeDirectory(directory: TrackerDirectory): string {
    return userTrackerDirectoryMessageContract.serialize({
      type: "directory",
      directory,
    });
  }

  #hasPendingPush(): boolean {
    return this.pendingPush;
  }

  async #getOrCreatePushCompletionPromise(): Promise<void> {
    if (this.pushCompletionPromise != null) {
      return this.pushCompletionPromise;
    }

    this.pushCompletionPromise = new Promise<void>((resolve) => {
      this.resolvePushCompletion = resolve;
    });

    return this.pushCompletionPromise;
  }
}

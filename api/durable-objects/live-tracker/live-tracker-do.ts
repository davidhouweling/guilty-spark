import * as Sentry from "@sentry/cloudflare";
import type { APIChannel, APIGuildMember } from "discord-api-types/v10";
import { ChannelType, Locale, PermissionFlagsBits } from "discord-api-types/v10";
import type { MatchStats } from "halo-infinite-api";
import { addMilliseconds, addMinutes, compareAsc, differenceInMilliseconds, differenceInMinutes, max } from "date-fns";
import type {
  LiveTrackerMatchSummary,
  LiveTrackerStateData,
  PlayerAssociationData,
} from "@guilty-spark/shared/live-tracker/types";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { getReadableDuration } from "@guilty-spark/shared/halo/duration";
import { getConfiguredTeamName } from "@guilty-spark/shared/halo/team";
import { collapseSequentialSeriesEntries } from "@guilty-spark/shared/halo/match-enrichment";
import {
  liveTrackerStartContract,
  liveTrackerStartRequestSchema,
  liveTrackerPauseContract,
  liveTrackerResumeContract,
  liveTrackerStopContract,
  liveTrackerStopRequestSchema,
  liveTrackerDeferCompletionContract,
  liveTrackerDeferCompletionRequestSchema,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/lifecycle";
import type {
  LiveTrackerEmbedData,
  LiveTrackerCompletion,
  LiveTrackerStartRequest,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/lifecycle";
import {
  liveTrackerRefreshContract,
  liveTrackerRefreshRequestSchema,
  liveTrackerSubstitutionContract,
  liveTrackerSubstitutionRequestSchema,
  liveTrackerStatusContract,
  liveTrackerRepostContract,
  liveTrackerRepostRequestSchema,
  liveTrackerMapsContract,
  liveTrackerMapsRequestSchema,
  liveTrackerMapsUpdateContract,
  liveTrackerMapsClearContract,
  liveTrackerMapsClearRequestSchema,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/management";
import type { LiveTrackerMap } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/maps";
import type { LiveTrackerRefreshRequest } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/management";
import { liveTrackerSeriesDataContract } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/series-data";
import {
  liveTrackerObserverSnapshotContract,
  liveTrackerTerminalDeliveryContract,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-snapshot";
import type {
  LiveTrackerObserverSnapshot,
  LiveTrackerTerminalObserverSnapshot,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-snapshot";
import {
  liveTrackerObserverFollowerContract,
  liveTrackerObserverFollowerRequestSchema,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-followers";
import { errorContract } from "@guilty-spark/shared/contracts/error";
import { livePreSeriesContract } from "@guilty-spark/shared/contracts/stats/pre-series";
import type { LivePreSeriesPlayer } from "@guilty-spark/shared/contracts/stats/pre-series";
import { parseJsonBody } from "@guilty-spark/shared/base/request-parsing";
import type { LogService } from "../../services/log/types";
import type { DiscordService } from "../../services/discord/discord";
import type { HaloService } from "../../services/halo/halo";
import type { DatabaseService } from "../../services/database/database";
import { installServices as installServicesImpl } from "../../services/install";
import { CloudflareWebSocketHibernationAdapter } from "../../base/websocket-hibernation-adapter";
import type { WebSocketHibernationAdapter } from "../../base/websocket-hibernation-adapter";
import { LiveTrackerEmbed } from "../../embeds/live-tracker-embed";
import { LiveTrackerLoadingEmbed } from "../../embeds/live-tracker-loading-embed";
import { EndUserError, EndUserErrorType } from "../../base/end-user-error";
import { applyRosterSubstitution } from "../../base/roster-substitution";
import { DiscordError } from "../../services/discord/discord-error";
import { MapsPostType } from "../../services/database/types/guild_config";
import { noMatchesInDateRangeError } from "../../services/halo/types";
import type { SeriesData } from "../../services/halo/types";
import type { LiveTrackerState } from "./types";
import { getConfiguredScores } from "./configured-scores";
import { hydrateMissingPlayerIdentities } from "./player-identities";

// Production: 3 minutes for live tracking (user-facing display)
const DISPLAY_INTERVAL_MS = 3 * 60 * 1000; // 3 minutes shown to users
const EXECUTION_BUFFER_MS = 8 * 1000; // 8 seconds earlier execution for processing time
const ALARM_INTERVAL_MS = DISPLAY_INTERVAL_MS - EXECUTION_BUFFER_MS; // Execute 8 seconds early

// Inactivity threshold for considering a tracker stale (e.g. if Halo API isn't returning new data, players have stopped playing the queue, or if the tracker is between matches and not being refreshed)
const STALE_TRACKER_THRESHOLD_MINUTES = 180;
const COMPLETION_RETRY_INTERVAL_MS = 60 * 1000;
const COMPLETION_MAX_ATTEMPTS = 3;

// Error handling constants for exponential backoff
const NORMAL_INTERVAL_MINUTES = 3;
const FIRST_ERROR_INTERVAL_MINUTES = 3;
const CONSECUTIVE_ERROR_INTERVAL_MINUTES = 5;
const MAX_BACKOFF_INTERVAL_MINUTES = 10;
const ERROR_THRESHOLD_MINUTES = 10;

const CHANNEL_NAME_SCORE_SUFFIX_PATTERN = /(?:┊.+| \(\p{Decimal_Number}+:\p{Decimal_Number}+\))+$/u;
const REFRESH_COOLDOWN_MS = 30 * 1000;
const REFRESH_STALE_TIMEOUT_MS = 1 * 60 * 1000;
const OBSERVER_FOLLOWERS_KEY = "observerFollowers";

interface ObserverFollowers {
  startedAt: string;
  followerIds: string[];
}

interface ObserverTerminalDelivery {
  snapshot: LiveTrackerTerminalObserverSnapshot;
  followerIds: string[];
}
const CONDENSED_WEBSOCKET_TAG = "live-tracker:format:condensed";

export class LiveTrackerDO implements DurableObject, Rpc.DurableObjectBranded {
  __DURABLE_OBJECT_BRAND = undefined as never;
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private readonly logService: LogService;
  private readonly discordService: DiscordService;
  private readonly haloService: HaloService;
  private readonly databaseService: DatabaseService;
  private readonly webSocketAdapter: WebSocketHibernationAdapter;
  private readonly disposedSessions = new Set<string>();
  private disposal: Promise<void> | null = null;
  private readonly refreshOperations = new Set<Promise<void>>();
  private completionInProgress = false;

  constructor(
    state: DurableObjectState,
    env: Env,
    installServices = installServicesImpl,
    webSocketAdapter: WebSocketHibernationAdapter = new CloudflareWebSocketHibernationAdapter(),
  ) {
    this.state = state;
    this.env = env;

    const services = installServices({ env });
    this.logService = services.logService;
    this.discordService = services.discordService;
    this.haloService = services.haloService;
    this.databaseService = services.databaseService;
    this.webSocketAdapter = webSocketAdapter;
  }

  async fetch(request: Request): Promise<Response> {
    return await Sentry.withScope(async () => {
      const url = new URL(request.url);
      const action = url.pathname.split("/").pop();

      // Add context to Sentry
      Sentry.setTag("durableObject", "LiveTrackerDO");
      Sentry.setTag("action", action ?? "unknown");
      Sentry.setContext("request", {
        url: request.url,
        method: request.method,
      });

      try {
        switch (action) {
          case "start": {
            return await this.handleStart(request);
          }
          case "pause": {
            return await this.handlePause();
          }
          case "resume": {
            return await this.handleResume();
          }
          case "stop": {
            return await this.handleStop(request);
          }
          case "defer-completion": {
            return await this.handleDeferCompletion(request);
          }
          case "refresh": {
            return await this.handleRefresh(request);
          }
          case "substitution": {
            return await this.handleSubstitution(request);
          }
          case "status": {
            return await this.handleStatus();
          }
          case "repost": {
            return await this.handleRepost(request);
          }
          case "websocket": {
            return await this.handleWebSocket(request);
          }
          case "series-data": {
            return await this.handleGetSeriesData();
          }
          case "observer-snapshot": {
            return await this.handleGetObserverSnapshot(request);
          }
          case "observer-followers": {
            return await this.handleObserverFollowers(request);
          }
          case "pre-series": {
            return await this.handleGetPreSeries(request);
          }
          case "maps": {
            return await this.handleMaps(request);
          }
          case undefined: {
            return new Response("Bad Request", { status: 400 });
          }
          default: {
            return new Response("Not Found", { status: 404 });
          }
        }
      } catch (error) {
        this.logService.error("LiveTrackerDO fetch error:", new Map([["error", String(error)]]));
        Sentry.captureException(error);
        return new Response("Internal Server Error", {
          status: 500,
          headers: action === "pre-series" || action === "observer-snapshot" ? { "Cache-Control": "no-store" } : {},
        });
      }
    });
  }

  async alarm(): Promise<void> {
    if (this.completionInProgress) {
      const state = await this.getState();
      if (state?.pendingCompletion != null) {
        await this.state.storage.setAlarm(addMilliseconds(new Date(), COMPLETION_RETRY_INTERVAL_MS).getTime());
      } else if (state?.status === "active" && !state.isPaused) {
        await this.state.storage.setAlarm(addMilliseconds(new Date(), this.getNextAlarmInterval(state)).getTime());
      }
      return;
    }
    await this.trackRefreshOperation(async () => this.runAlarm());
  }

  private async runAlarm(): Promise<void> {
    await Sentry.withScope(async () => {
      Sentry.setTag("durableObject", "LiveTrackerDO");
      Sentry.setTag("method", "alarm");

      const trackerState = await this.getState();
      if (trackerState?.status === "stopped") {
        await this.dispose(
          trackerState,
          "Tracker stopped, disposing on alarm",
          trackerState.pendingCompletion == null
            ? undefined
            : { ...trackerState.pendingCompletion.completion, knownResultsIncomplete: true },
        );
        return;
      }

      if (trackerState?.pendingCompletion != null) {
        await this.retryDeferredCompletion(trackerState);
        return;
      }

      if (trackerState?.status !== "active" || trackerState.isPaused) {
        return;
      }

      try {
        if (this.checkAndHandleStaleLock(trackerState)) {
          this.logService.debug("Refresh in progress, skipping alarm execution");
          const nextAlarmInterval = this.getNextAlarmInterval(trackerState);
          await this.state.storage.setAlarm(addMilliseconds(new Date(), nextAlarmInterval).getTime());
          return;
        }

        // Load matches from KV to check for stale tracker
        const rawMatches = await this.loadMatchesFromKV(trackerState.matchIds);
        const rawMatchesArray = Object.values(rawMatches);
        const lastGameActivityTime =
          rawMatchesArray.length > 0
            ? max(rawMatchesArray.map((m) => m.MatchInfo.EndTime))
            : new Date(trackerState.searchStartTime);
        if (differenceInMinutes(new Date(), lastGameActivityTime) > STALE_TRACKER_THRESHOLD_MINUTES) {
          await this.dispose(trackerState, "Tracker stale, disposing on alarm");
          return;
        }

        trackerState.refreshInProgress = true;
        trackerState.refreshStartedAt = new Date().toISOString();
        await this.setState(trackerState);

        Sentry.setContext("trackerState", {
          queueNumber: trackerState.queueNumber,
          guildId: trackerState.guildId,
          channelId: trackerState.channelId,
          checkCount: trackerState.checkCount,
          errorCount: trackerState.errorState.consecutiveErrors,
        });

        this.logService.info(
          `LiveTracker: alarm fired for queue ${trackerState.queueNumber.toString()}`,
          new Map([
            ["guildId", trackerState.guildId],
            ["channelId", trackerState.channelId],
            ["queueNumber", trackerState.queueNumber.toString()],
            ["checkCount", trackerState.checkCount.toString()],
            ["errorCount", trackerState.errorState.consecutiveErrors.toString()],
            ["backoffMinutes", trackerState.errorState.backoffMinutes.toString()],
          ]),
        );

        const fetchStartTime = Date.now();
        try {
          await this.executeTrackerUpdate(trackerState);
          const fetchDurationMs = Date.now() - fetchStartTime;

          this.logService.info(
            `LiveTracker: alarm completed for queue ${trackerState.queueNumber.toString()} (took ${fetchDurationMs.toString()}ms)`,
            new Map([
              ["fetchDurationMs", fetchDurationMs.toString()],
              ["searchStartTime", new Date(trackerState.searchStartTime).toISOString()],
              ["currentTime", new Date().toISOString()],
            ]),
          );
        } catch (error) {
          // 10003 = Unknown channel
          if (error instanceof DiscordError && (error.httpStatus === 404 || error.restError.code === 10003)) {
            this.logService.warn(
              "LiveTracker channel not found, likely finished",
              new Map([
                ["channelId", trackerState.channelId],
                ["messageId", trackerState.liveMessageId],
              ]),
            );
            await this.dispose(trackerState, "Discord channel not found (deleted or inaccessible)");
            return;
          }

          // If executeTrackerUpdate threw due to disposal, don't reschedule
          if (error instanceof Error && error.message.includes("Tracker stopped due to persistent errors")) {
            return;
          }

          this.logService.error(
            "Failed to update LiveTracker message",
            new Map([
              ["error", String(error)],
              ["messageId", trackerState.liveMessageId],
            ]),
          );
          this.handleError(trackerState, `Discord update failed: ${String(error)}`);
        }

        if (this.disposedSessions.has(trackerState.startTime)) {
          return;
        }
        const nextAlarmInterval = this.getNextAlarmInterval(trackerState);
        await this.state.storage.setAlarm(addMilliseconds(new Date(), nextAlarmInterval).getTime());
      } catch (error) {
        this.logService.error("LiveTracker alarm error:", new Map([["error", String(error)]]));
        Sentry.captureException(error);
      } finally {
        // Always clear the lock and persist state
        await this.setState({
          ...trackerState,
          refreshInProgress: false,
          refreshStartedAt: undefined,
        }).catch((error: unknown) => {
          this.logService.error(
            "Failed to clear refresh lock in alarm finally block",
            new Map([["error", String(error)]]),
          );
        });
      }
    });
  }

  private async retryDeferredCompletion(trackerState: LiveTrackerState): Promise<void> {
    const { pendingCompletion } = trackerState;
    if (pendingCompletion == null) {
      return;
    }

    if (this.checkAndHandleStaleLock(trackerState)) {
      await this.state.storage.setAlarm(addMilliseconds(new Date(), COMPLETION_RETRY_INTERVAL_MS).getTime());
      return;
    }

    trackerState.pendingCompletion = {
      ...pendingCompletion,
      attempts: pendingCompletion.attempts + 1,
    };
    trackerState.refreshInProgress = true;
    trackerState.refreshStartedAt = new Date().toISOString();
    // The retry lock is internal; discovery must not depend on WebSocket formatting.
    await this.state.storage.put("trackerState", trackerState);

    let discoverySucceeded = false;
    try {
      await this.fetchAndMergeSeriesData(trackerState, true, new Date(pendingCompletion.endDateTime));
      this.handleSuccess(trackerState);
      discoverySucceeded = true;
    } catch (error) {
      this.logService.warn(
        "Deferred live tracker completion discovery failed",
        new Map([
          ["queueNumber", trackerState.queueNumber.toString()],
          ["attempt", trackerState.pendingCompletion.attempts.toString()],
          ["error", String(error)],
        ]),
      );
    }

    await this.recomputeSeriesScoreBestEffort(trackerState);

    try {
      if (discoverySucceeded) {
        await this.dispose(trackerState, "Deferred completion discovery succeeded", {
          matchIds: [...new Set([...pendingCompletion.completion.matchIds, ...trackerState.matchIds])],
          knownResultsIncomplete: false,
        });
      } else if (trackerState.pendingCompletion.attempts >= COMPLETION_MAX_ATTEMPTS) {
        await this.dispose(trackerState, "Deferred completion discovery attempts exhausted", {
          ...pendingCompletion.completion,
          knownResultsIncomplete: true,
        });
      } else {
        await this.state.storage.setAlarm(addMilliseconds(new Date(), COMPLETION_RETRY_INTERVAL_MS).getTime());
      }
    } finally {
      if (!this.disposedSessions.has(trackerState.startTime)) {
        const currentState = await this.getState();
        if (currentState?.startTime === trackerState.startTime) {
          this.mergeTerminatingDiscoveries(currentState, trackerState);
          currentState.refreshInProgress = false;
          currentState.refreshStartedAt = undefined;
          await this.setState(currentState);
        }
      }
    }
  }

  private async recomputeSeriesScoreBestEffort(trackerState: LiveTrackerState): Promise<void> {
    try {
      await this.computeAndUpdateSeriesScore(trackerState);
    } catch (error) {
      this.markSeriesScoreUnavailable(trackerState, error);
    }
  }

  private markSeriesScoreUnavailable(trackerState: LiveTrackerState, error: unknown): void {
    trackerState.seriesScore = null;
    this.logService.warn(
      "Failed to calculate live tracker score; leaving it unavailable",
      new Map([
        ["queueNumber", trackerState.queueNumber.toString()],
        ["error", String(error)],
      ]),
    );
    Sentry.captureException(error);
  }

  private async handleStart(request: Request): Promise<Response> {
    const parsed = await parseJsonBody(request, liveTrackerStartRequestSchema, "Invalid start request");
    if (!parsed.success) {
      return parsed.response;
    }
    const startRequest = parsed.data;
    const startTime = new Date().toISOString();
    if (this.disposedSessions.has(startTime)) {
      return new Response("Tracker stopped at this time; retry shortly", { status: 409 });
    }
    const previousState = await this.getState();
    if (this.disposal != null) {
      return new Response("Tracker is stopping; retry shortly", { status: 409 });
    }
    if (previousState?.startTime === startTime || this.disposedSessions.has(startTime)) {
      return new Response("Tracker started at this time; retry shortly", { status: 409 });
    }

    const trackerState: LiveTrackerState = {
      userId: startRequest.userId,
      guildId: startRequest.guildId,
      channelId: startRequest.channelId,
      queueNumber: startRequest.queueNumber,
      isPaused: false,
      status: "active",
      liveMessageId: startRequest.liveMessageId,
      startTime,
      lastUpdateTime: new Date().toISOString(),
      searchStartTime: startRequest.queueStartTime,
      checkCount: 0,
      players: startRequest.players as Record<string, APIGuildMember>,
      teams: startRequest.teams.map((team, teamIndex) => ({
        ...team,
        name: getConfiguredTeamName(team.name, teamIndex),
      })),
      substitutions: [],
      discoveredMatches: {},
      matchIds: [],
      seriesScore: "0:0",
      errorState: {
        consecutiveErrors: 0,
        backoffMinutes: NORMAL_INTERVAL_MINUTES,
        lastSuccessTime: new Date().toISOString(),
        lastErrorMessage: undefined,
      },
      lastMessageState: {
        matchCount: 0,
        substitutionCount: 0,
      },
      playersAssociationData: startRequest.playersAssociationData as Record<string, PlayerAssociationData>,
    };

    const replaced = await this.replaceSession(trackerState);
    if (replaced === false) {
      return new Response("Tracker session changed; retry shortly", { status: 409 });
    }
    if (replaced.previousStartTime != null) {
      this.disposedSessions.add(replaced.previousStartTime);
    }
    if (replaced.delivery != null) {
      await this.deliverObserverTerminal(replaced.delivery);
    }
    if (this.disposedSessions.has(startTime)) {
      return new Response("Tracker was stopped or replaced during startup", { status: 409 });
    }
    await this.broadcastStateUpdate(trackerState);
    if (this.disposedSessions.has(startTime)) {
      return new Response("Tracker was stopped or replaced during startup", { status: 409 });
    }

    try {
      const loadingMessage = await this.createInitialMessage(startRequest);
      if (this.disposedSessions.has(startTime)) {
        return new Response("Tracker was stopped or replaced during startup", { status: 409 });
      }
      trackerState.liveMessageId = loadingMessage.id;
      await this.setState(trackerState);
      if (this.disposedSessions.has(startTime)) {
        return new Response("Tracker was stopped or replaced during startup", { status: 409 });
      }

      const currentTime = new Date();
      const nextCheckTime = addMinutes(currentTime, 3);

      const embedData = await this.buildEnrichedEmbedData(trackerState, {
        status: "active",
        isPaused: false,
        nextCheck: nextCheckTime,
      });

      const liveTrackerEmbed = new LiveTrackerEmbed(
        { discordService: this.discordService, pagesUrl: this.env.PAGES_URL },
        embedData,
      );

      const initialChannelSeriesScore = this.haloService.getSeriesScore(
        [],
        await this.getLocale(trackerState),
        trackerState.teams.length === 2,
      );
      await this.updateChannelName(trackerState, initialChannelSeriesScore, true);
      if (this.disposedSessions.has(startTime)) {
        return new Response("Tracker was stopped or replaced during startup", { status: 409 });
      }
      await this.discordService.editMessage(
        startRequest.channelId,
        loadingMessage.id,
        liveTrackerEmbed.toMessageData(),
      );

      this.logService.info(
        `LiveTracker: Created live tracker message for queue ${trackerState.queueNumber.toString()}`,
        new Map([["messageId", loadingMessage.id]]),
      );
    } catch (error) {
      // 10003 = Unknown channel
      if (error instanceof DiscordError && (error.httpStatus === 404 || error.restError.code === 10003)) {
        this.logService.warn(
          "LiveTracker: channel not found during start",
          new Map([
            ["channelId", trackerState.channelId],
            ["messageId", trackerState.liveMessageId],
          ]),
        );
        await this.dispose(trackerState, "Discord channel not found during initialization");
        return this.createStartFailureResponse(trackerState);
      }

      this.logService.error(
        "LiveTracker: Failed to create initial live tracker message",
        new Map([["error", String(error)]]),
      );
    }

    await this.setState(trackerState);
    if (this.disposedSessions.has(startTime)) {
      return new Response("Tracker was stopped or replaced during startup", { status: 409 });
    }
    await this.state.storage.setAlarm(addMilliseconds(new Date(), ALARM_INTERVAL_MS).getTime());
    return this.createStartSuccessResponse(trackerState);
  }

  private async createInitialMessage(startData: LiveTrackerStartRequest): Promise<{ id: string }> {
    const liveTrackerLoadingEmbed = new LiveTrackerLoadingEmbed();
    const loadingEmbedData = {
      embeds: [liveTrackerLoadingEmbed.embed],
    };

    if (startData.interactionToken != null && startData.interactionToken !== "") {
      return await this.discordService.updateDeferredReply(startData.interactionToken, loadingEmbedData);
    } else {
      return await this.discordService.createMessage(startData.channelId, loadingEmbedData);
    }
  }

  private async handlePause(): Promise<Response> {
    const trackerState = await this.getState();
    if (!trackerState) {
      return new Response("Not Found", { status: 404 });
    }

    trackerState.isPaused = true;
    trackerState.status = "paused";
    const currentTime = new Date();
    trackerState.lastUpdateTime = currentTime.toISOString();
    await this.setState(trackerState);
    const stateSnapshot = this.serializeStateSnapshot(trackerState);

    if (Object.keys(trackerState.discoveredMatches).length > 0) {
      try {
        const embedData = await this.buildEnrichedEmbedData(trackerState);
        if (embedData.seriesScore == null) {
          await this.updateChannelName(trackerState, null, false);
        }
        await this.persistStateIfUnchanged(stateSnapshot, trackerState);

        return this.createPauseResponse(trackerState, embedData);
      } catch (error) {
        this.logService.warn(
          "LiveTracker: Failed to enrich pause response, returning basic state",
          new Map([["error", String(error)]]),
        );
      }
    }

    const embedData = await this.buildBasicEmbedData(trackerState, { status: "paused", isPaused: true });
    return this.createPauseResponse(trackerState, embedData);
  }

  private async handleResume(): Promise<Response> {
    const trackerState = await this.getState();
    if (!trackerState) {
      return new Response("Not Found", { status: 404 });
    }

    trackerState.isPaused = false;
    trackerState.status = "active";
    const currentTime = new Date();
    trackerState.lastUpdateTime = currentTime.toISOString();
    await this.setState(trackerState);
    const stateSnapshot = this.serializeStateSnapshot(trackerState);

    if (this.disposedSessions.has(trackerState.startTime)) {
      return new Response("Tracker was stopped or replaced during resume", { status: 409 });
    }
    await this.state.storage.setAlarm(addMilliseconds(new Date(), ALARM_INTERVAL_MS).getTime());

    if (Object.keys(trackerState.discoveredMatches).length > 0) {
      try {
        const nextAlarmInterval = this.getNextAlarmInterval(trackerState);
        const nextCheckTime = new Date(currentTime.getTime() + nextAlarmInterval + EXECUTION_BUFFER_MS);

        const embedData = await this.buildEnrichedEmbedData(trackerState, {
          nextCheck: nextCheckTime,
        });
        await this.persistStateIfUnchanged(stateSnapshot, trackerState);

        return this.createResumeResponse(trackerState, embedData);
      } catch (error) {
        this.logService.warn(
          "LiveTracker: Failed to enrich resume response, returning basic state",
          new Map([["error", String(error)]]),
        );
      }
    }

    const nextAlarmInterval = this.getNextAlarmInterval(trackerState);
    const nextCheckTime = new Date(currentTime.getTime() + nextAlarmInterval + EXECUTION_BUFFER_MS);
    const embedData = await this.buildBasicEmbedData(trackerState, {
      status: "active",
      isPaused: false,
      nextCheck: nextCheckTime,
    });
    return this.createResumeResponse(trackerState, embedData);
  }

  private async handleStop(request: Request): Promise<Response> {
    if (this.isCompletionInProgress()) {
      return new Response("Tracker completion is in progress", { status: 409 });
    }

    let expectedStartTime: string | undefined;
    let completion: LiveTrackerCompletion | undefined;
    if (request.body != null) {
      const parsed = await parseJsonBody(request, liveTrackerStopRequestSchema, "Invalid stop request");
      if (!parsed.success) {
        return parsed.response;
      }
      ({ expectedStartTime, completion } = parsed.data);
    }
    const trackerState = await this.getState();
    if (!trackerState) {
      return new Response("Not Found", { status: 404 });
    }
    if (this.isCompletionInProgress()) {
      return new Response("Tracker completion is in progress", { status: 409 });
    }
    if (expectedStartTime != null && trackerState.startTime !== expectedStartTime) {
      return new Response("Tracker session changed", { status: 409 });
    }

    trackerState.status = "stopped";

    const finalCompletion =
      completion ??
      (trackerState.pendingCompletion == null
        ? undefined
        : { ...trackerState.pendingCompletion.completion, knownResultsIncomplete: true });
    await this.dispose(trackerState, "Explicitly stopped via handleStop", finalCompletion);

    return this.createStopResponse(trackerState);
  }

  private isCompletionInProgress(): boolean {
    return this.completionInProgress;
  }

  private async handleDeferCompletion(request: Request): Promise<Response> {
    const parsed = await parseJsonBody(
      request,
      liveTrackerDeferCompletionRequestSchema,
      "Invalid deferred completion request",
    );
    if (!parsed.success) {
      return parsed.response;
    }

    if (this.completionInProgress) {
      return new Response("Tracker completion is in progress", { status: 409 });
    }

    this.completionInProgress = true;
    try {
      await Promise.all(this.refreshOperations);
      const state = await this.getState();
      if (state == null) {
        return new Response("Not Found", { status: 404 });
      }
      if (state.startTime !== parsed.data.expectedStartTime) {
        return this.createSessionChangedResponse();
      }
      if (state.status === "stopped") {
        return new Response("Tracker is already stopped", { status: 409 });
      }

      const previousCompletion = state.pendingCompletion?.completion;
      const completionEndDateTime =
        state.pendingCompletion?.endDateTime ?? state.completionEndDateTime ?? parsed.data.endDateTime;
      state.completionEndDateTime = completionEndDateTime;
      state.pendingCompletion = {
        attempts: state.pendingCompletion?.attempts ?? 1,
        endDateTime: completionEndDateTime,
        completion: {
          matchIds: [...new Set([...(previousCompletion?.matchIds ?? []), ...parsed.data.completion.matchIds])],
          knownResultsIncomplete:
            (previousCompletion?.knownResultsIncomplete ?? false) || parsed.data.completion.knownResultsIncomplete,
        },
      };
      await this.state.storage.put("trackerState", state);
      await this.state.storage.setAlarm(addMilliseconds(new Date(), COMPLETION_RETRY_INTERVAL_MS).getTime());

      return liveTrackerDeferCompletionContract.toResponse({
        success: true,
        deferred: true,
        state: this.getDisplayState(state),
      });
    } finally {
      this.completionInProgress = false;
    }
  }

  private async handleRefresh(request: Request): Promise<Response> {
    let body: LiveTrackerRefreshRequest = {};
    const text = await request.text();
    if (text.trim() !== "") {
      try {
        body = liveTrackerRefreshRequestSchema.parse(JSON.parse(text));
      } catch {
        return errorContract.toResponse({ error: "Invalid refresh request" }, { status: 400, noStore: true });
      }
    }

    if (this.completionInProgress) {
      return this.createRefreshInProgressResponse();
    }
    if (body.matchCompleted === true) {
      return await this.refreshOnCompletion(body);
    }
    return await this.trackRefreshOperation(async () => this.refreshTracker(body));
  }

  private async trackRefreshOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = operation();
    const finished = result.then(
      () => undefined,
      () => undefined,
    );
    this.refreshOperations.add(finished);
    try {
      return await result;
    } finally {
      this.refreshOperations.delete(finished);
    }
  }

  private async refreshOnCompletion(body: LiveTrackerRefreshRequest): Promise<Response> {
    this.completionInProgress = true;
    try {
      const initialState = await this.getState();
      if (initialState == null) {
        return new Response("Not Found", { status: 404 });
      }
      if (body.expectedStartTime != null && initialState.startTime !== body.expectedStartTime) {
        return this.createSessionChangedResponse();
      }
      await Promise.all(this.refreshOperations);
      const currentState = await this.getState();
      if (currentState?.startTime !== initialState.startTime) {
        return this.createSessionChangedResponse();
      }
      if (currentState.refreshInProgress === true) {
        this.logService.warn("LiveTracker: Clearing orphaned refresh lock during completion");
        currentState.refreshInProgress = false;
        currentState.refreshStartedAt = undefined;
      }
      return await this.refreshTracker(body, currentState);
    } finally {
      this.completionInProgress = false;
    }
  }

  private async refreshTracker(body: LiveTrackerRefreshRequest, existingState?: LiveTrackerState): Promise<Response> {
    const trackerState = existingState ?? (await this.getState());
    if (!trackerState) {
      return new Response("Not Found", { status: 404 });
    }
    if (body.expectedStartTime != null && trackerState.startTime !== body.expectedStartTime) {
      return this.createSessionChangedResponse();
    }

    if (this.checkAndHandleStaleLock(trackerState)) {
      this.logService.debug("Refresh already in progress, ignoring concurrent request");
      return this.createRefreshInProgressResponse();
    }

    if (body.matchCompleted === true) {
      trackerState.completionEndDateTime ??= body.endDateTime ?? new Date().toISOString();
    }
    trackerState.refreshInProgress = true;
    trackerState.refreshStartedAt = new Date().toISOString();
    if (
      body.matchCompleted === true ||
      trackerState.completionEndDateTime != null ||
      trackerState.pendingCompletion != null
    ) {
      await this.state.storage.put("trackerState", trackerState);
    } else {
      await this.setState(trackerState);
    }

    try {
      if (trackerState.status === "stopped") {
        return new Response("Cannot refresh stopped tracker", { status: 400 });
      }

      if (
        body.matchCompleted !== true &&
        trackerState.lastRefreshAttempt != null &&
        trackerState.lastRefreshAttempt !== ""
      ) {
        const lastAttemptTime = new Date(trackerState.lastRefreshAttempt);
        const currentTime = new Date();
        const timeSinceLastAttempt = differenceInMilliseconds(currentTime, lastAttemptTime);

        if (timeSinceLastAttempt < REFRESH_COOLDOWN_MS) {
          const remainingMs = REFRESH_COOLDOWN_MS - timeSinceLastAttempt;
          const cooldownEndsAt = addMilliseconds(currentTime, remainingMs);
          const cooldownTimestamp = this.discordService.getTimestamp(cooldownEndsAt.toISOString(), "R");

          return this.createRefreshCooldownResponse(
            `Refresh cooldown active, next refresh available ${cooldownTimestamp}`,
          );
        }
      }

      try {
        trackerState.lastRefreshAttempt = new Date().toISOString();

        const skipMessageUpdate = body.matchCompleted === true;
        await this.executeTrackerUpdate(trackerState, {
          skipMessageUpdate,
          bypassHistoryCache: body.matchCompleted === true,
          ...(body.endDateTime == null ? {} : { endDateTime: new Date(body.endDateTime) }),
        });

        if (body.matchCompleted === true && this.disposedSessions.has(trackerState.startTime)) {
          throw new Error("Tracker stopped or was replaced during completion refresh");
        }
        return this.createRefreshSuccessResponse(trackerState);
      } catch (error) {
        // 10003 = Unknown channel
        if (error instanceof DiscordError && (error.httpStatus === 404 || error.restError.code === 10003)) {
          this.logService.warn(
            "LiveTracker: channel not found during refresh",
            new Map([
              ["channelId", trackerState.channelId],
              ["messageId", trackerState.liveMessageId],
            ]),
          );
          await this.dispose(trackerState, "Discord channel not found during refresh");
          return this.createRefreshFailureResponse(trackerState);
        }

        this.logService.error("LiveTracker: Failed to refresh live tracker", new Map([["error", String(error)]]));
        this.handleError(trackerState, `Refresh failed: ${String(error)}`);
        return new Response("Internal Server Error", { status: 500 });
      }
    } finally {
      await this.setState({
        ...trackerState,
        refreshInProgress: false,
        refreshStartedAt: undefined,
      }).catch((error: unknown) => {
        this.logService.error("Failed to clear refresh lock in finally block", new Map([["error", String(error)]]));
      });
    }
  }

  private async handleSubstitution(request: Request): Promise<Response> {
    const parsed = await parseJsonBody(request, liveTrackerSubstitutionRequestSchema, "Invalid substitution request");
    if (!parsed.success) {
      return parsed.response;
    }
    const { playerOutId, playerInId, playerAssociationData } = parsed.data;
    const trackerState = await this.getState();
    if (!trackerState) {
      return new Response("Not Found", { status: 404 });
    }

    if (trackerState.status === "stopped") {
      return new Response("Cannot process substitution for stopped tracker", { status: 400 });
    }

    try {
      // sync any matches that just completed prior to the substitution
      await this.fetchAndMergeSeriesData(trackerState);
      const previousSeriesScore = trackerState.seriesScore;
      const score = await this.computeAndUpdateSeriesScore(trackerState);
      const scoreAvailabilityChanged = (previousSeriesScore == null) !== (score.seriesScore == null);

      const rosters = trackerState.teams.map((team) => team.playerIds);
      const { teamIndex, isSwap } = applyRosterSubstitution(rosters, {
        playerOutId,
        playerInId,
        getId: (id) => id,
        createPlayerIn: () => playerInId,
      });

      if (teamIndex === -1) {
        this.logService.warn(
          `LiveTracker: Substitution player not found in teams`,
          new Map([
            ["playerOutId", playerOutId],
            ["playerInId", playerInId],
            ["queueNumber", trackerState.queueNumber.toString()],
          ]),
        );
        return new Response("Player not found in teams", { status: 400 });
      }

      const targetTeam = trackerState.teams[teamIndex];
      if (!targetTeam) {
        return new Response("Team not found", { status: 400 });
      }

      if (!isSwap) {
        trackerState.players[playerInId] = await this.discordService.getGuildMember(trackerState.guildId, playerInId);
        trackerState.playersAssociationData = {
          ...trackerState.playersAssociationData,
          [playerInId]: playerAssociationData as unknown as PlayerAssociationData,
        };
      }

      const now = new Date().toISOString();
      trackerState.searchStartTime = now;

      trackerState.substitutions.push({
        playerOutId,
        playerInId,
        teamIndex,
        teamName: targetTeam.name,
        timestamp: now,
      });

      await this.setState(trackerState);
      if (scoreAvailabilityChanged) {
        await this.updateChannelName(trackerState, score.seriesScoreWithEmoji, true);
      }

      this.logService.info(
        `LiveTracker: Processed substitution for queue ${trackerState.queueNumber.toString()}`,
        new Map([
          ["playerOutId", playerOutId],
          ["playerInId", playerInId],
          ["teamIndex", teamIndex.toString()],
          ["teamName", targetTeam.name],
        ]),
      );

      return this.createSubstitutionResponse(playerOutId, playerInId, teamIndex);
    } catch (error) {
      this.logService.error("Failed to process substitution", new Map([["error", String(error)]]));
      return new Response("Internal Server Error", { status: 500 });
    }
  }

  private async handleStatus(): Promise<Response> {
    const trackerState = await this.getState();
    if (!trackerState) {
      return new Response("Not Found", { status: 404 });
    }

    return this.createStatusResponse(trackerState);
  }

  private async handleMaps(request: Request): Promise<Response> {
    if (request.method === "GET") {
      const saved = await this.state.storage.get<LiveTrackerMap[] | { maps: LiveTrackerMap[]; token: string }>(
        "plannedMaps",
      );
      const maps = saved == null ? [] : Array.isArray(saved) ? saved : saved.maps;
      return liveTrackerMapsContract.toResponse({ maps }, { noStore: true });
    }

    if (request.method === "POST") {
      const parsed = await parseJsonBody(request, liveTrackerMapsRequestSchema, "Invalid planned maps request");
      if (!parsed.success) {
        return parsed.response;
      }

      const wasClearedByUser = await this.state.storage.transaction(async (txn) => {
        const wasCleared = (await txn.get<boolean>("mapsCleared")) === true;
        await txn.put("plannedMaps", parsed.data);
        await txn.delete("mapsCleared");
        return wasCleared;
      });
      await this.broadcastMapUpdate();
      return liveTrackerMapsUpdateContract.toResponse({ success: true, wasClearedByUser }, { noStore: true });
    }

    if (request.method === "DELETE") {
      const parsed = await parseJsonBody(
        request,
        liveTrackerMapsClearRequestSchema,
        "Invalid planned maps clear request",
      );
      if (!parsed.success) {
        return parsed.response;
      }
      const cleared = await this.state.storage.transaction(async (txn) => {
        const saved = await txn.get<{ maps: LiveTrackerMap[]; token: string }>("plannedMaps");
        if (saved == null) {
          if (parsed.data.markClearedByUser === true) {
            await txn.put("mapsCleared", true);
          }
          return true;
        }
        if (saved.token !== parsed.data.token) {
          return false;
        }
        await txn.delete("plannedMaps");
        if (parsed.data.markClearedByUser === true) {
          await txn.put("mapsCleared", true);
        }
        return true;
      });
      if (cleared) {
        await this.broadcastMapUpdate();
      }
      return liveTrackerMapsClearContract.toResponse({ success: true, cleared }, { noStore: true });
    }

    return new Response("Method Not Allowed", { status: 405 });
  }

  private async broadcastMapUpdate(): Promise<void> {
    try {
      const trackerState = await this.getState();
      if (trackerState != null && trackerState.status !== "stopped") {
        await this.broadcastStateUpdate(trackerState);
      }
    } catch (error) {
      this.logService.warn("LiveTracker: Failed to broadcast planned maps update", new Map([["error", String(error)]]));
    }
  }

  private async handleRepost(request: Request): Promise<Response> {
    const parsed = await parseJsonBody(request, liveTrackerRepostRequestSchema, "Invalid repost request");
    if (!parsed.success) {
      return parsed.response;
    }
    const { newMessageId } = parsed.data;

    const trackerState = await this.getState();
    if (!trackerState) {
      return new Response("Not Found", { status: 404 });
    }

    if (trackerState.status === "stopped") {
      return new Response("Cannot repost for stopped tracker", { status: 400 });
    }

    if (!newMessageId || newMessageId.trim() === "") {
      return new Response("New message ID is required", { status: 400 });
    }

    const oldMessageId = trackerState.liveMessageId;
    trackerState.liveMessageId = newMessageId;
    trackerState.lastUpdateTime = new Date().toISOString();

    await this.setState(trackerState);

    this.logService.info(
      `LiveTracker: Updated live message ID for queue ${trackerState.queueNumber.toString()}`,
      new Map([
        ["oldMessageId", oldMessageId ?? "none"],
        ["newMessageId", newMessageId],
        ["queueNumber", trackerState.queueNumber.toString()],
      ]),
    );

    return this.createRepostResponse(oldMessageId ?? "none", newMessageId);
  }

  private async handleGetPreSeries(request: Request): Promise<Response> {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { "Cache-Control": "no-store" } });
    }
    const trackerState = await this.getState();
    if (!trackerState || trackerState.status === "stopped") {
      return livePreSeriesContract.toResponse({ status: "not-found" }, { status: 404, noStore: true });
    }
    const players = this.getCapturedRoster(trackerState);
    const rosterRevision = JSON.stringify([
      trackerState.startTime,
      players.map((player) => [
        player.playerId,
        player.teamIndex,
        player.rosterJoinedAt,
        player.captured !== null,
        player.captured?.xboxId,
        player.captured?.gamertag,
      ]),
    ]);
    return livePreSeriesContract.toResponse(
      {
        status: "resolved",
        guildId: trackerState.guildId,
        queueNumber: trackerState.queueNumber,
        trackerStatus: trackerState.isPaused ? "paused" : trackerState.status,
        seriesStartedAt: trackerState.startTime,
        rosterRevision,
        players,
      },
      { noStore: true },
    );
  }

  private getCapturedRoster(trackerState: LiveTrackerState): LivePreSeriesPlayer[] {
    return trackerState.teams.flatMap((team, teamIndex) =>
      team.playerIds.map((playerId) => {
        // Existing state records roster admission, not an exact enrichment capture timestamp.
        const substitution = trackerState.substitutions.findLast((entry) => entry.playerInId === playerId);
        return {
          playerId,
          teamIndex,
          rosterJoinedAt: substitution?.timestamp ?? trackerState.startTime,
          captured: trackerState.playersAssociationData[playerId] ?? null,
        };
      }),
    );
  }

  private async handleGetSeriesData(): Promise<Response> {
    const trackerState = await this.getState();
    if (!trackerState) {
      return new Response("Not Found", { status: 404 });
    }

    if (trackerState.status === "stopped") {
      return new Response("Series is stopped", { status: 410 });
    }

    const displayState = this.getDisplayState(trackerState);
    const seriesData = {
      seriesId: {
        guildId: trackerState.guildId,
        queueNumber: trackerState.queueNumber,
      },
      teams: displayState.teams.map((team) => ({
        name: team.name,
        playerIds: team.playerIds,
      })),
      seriesScore: trackerState.seriesScore,
      matchIds: trackerState.matchIds,
      discoveredMatches: trackerState.discoveredMatches,
      rawMatches: Object.values(await this.loadMatchesFromKV(trackerState.matchIds)),
      playersAssociationData: trackerState.playersAssociationData,
      substitutions: displayState.substitutions,
      startTime: trackerState.startTime,
      lastUpdateTime: trackerState.lastUpdateTime,
    };

    this.logService.debug(
      `LiveTracker: Serving series data for queue ${trackerState.queueNumber.toString()}`,
      new Map([
        ["guildId", trackerState.guildId],
        ["queueNumber", trackerState.queueNumber.toString()],
        ["matchCount", seriesData.matchIds.length.toString()],
      ]),
    );

    return liveTrackerSeriesDataContract.toResponse(seriesData);
  }

  private async handleGetObserverSnapshot(request: Request): Promise<Response> {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { "Cache-Control": "no-store" } });
    }
    const snapshot = await this.state.storage.transaction(async (txn) => {
      const state = await txn.get<LiveTrackerState>("trackerState");
      if (state == null || state.status === "stopped") {
        return null;
      }
      const saved = await txn.get<LiveTrackerMap[] | { maps: LiveTrackerMap[]; token: string }>("plannedMaps");
      return this.createObserverSnapshot(state, saved);
    });
    if (snapshot == null) {
      return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    return liveTrackerObserverSnapshotContract.toResponse(snapshot, { noStore: true });
  }

  private createObserverSnapshot(
    state: LiveTrackerState,
    saved: LiveTrackerMap[] | { maps: LiveTrackerMap[]; token: string } | null | undefined,
  ): LiveTrackerObserverSnapshot {
    return {
      guildId: state.guildId,
      queueNumber: state.queueNumber,
      status: state.isPaused || state.status === "paused" ? "paused" : "active",
      startedAt: state.startTime,
      lastUpdateTime: state.lastUpdateTime,
      teams: this.getDisplayState(state).teams.map((team, id) => ({
        id,
        name: team.name,
        players: team.playerIds.map((playerId) => ({
          gamertag: state.playersAssociationData[playerId]?.gamertag ?? null,
          xboxId: state.playersAssociationData[playerId]?.xboxId ?? null,
        })),
      })),
      matchIds: state.matchIds,
      plannedMaps: saved == null ? [] : Array.isArray(saved) ? saved : saved.maps,
    };
  }

  private async getObserverTerminal(
    transaction: DurableObjectTransaction,
    state: LiveTrackerState,
    completion?: LiveTrackerCompletion,
  ): Promise<ObserverTerminalDelivery | null> {
    const followers = await transaction.get<ObserverFollowers>(OBSERVER_FOLLOWERS_KEY);
    if (followers?.startedAt !== state.startTime || followers.followerIds.length === 0) {
      return null;
    }
    const maps = await transaction.get<LiveTrackerMap[] | { maps: LiveTrackerMap[]; token: string }>("plannedMaps");
    const finalCompletion =
      completion ??
      (state.pendingCompletion == null
        ? undefined
        : { ...state.pendingCompletion.completion, knownResultsIncomplete: true });
    return {
      snapshot: {
        ...this.createObserverSnapshot(state, maps),
        status: finalCompletion == null ? "stopped" : "completed",
        matchIds:
          finalCompletion == null ? state.matchIds : [...new Set([...state.matchIds, ...finalCompletion.matchIds])],
        knownResultsIncomplete: finalCompletion?.knownResultsIncomplete ?? false,
      },
      followerIds: followers.followerIds,
    };
  }

  private async replaceSession(
    state: LiveTrackerState,
  ): Promise<{ previousStartTime: string | null; delivery: ObserverTerminalDelivery | null } | false> {
    return await this.state.storage.transaction(async (transaction) => {
      const current = await transaction.get<LiveTrackerState>("trackerState");
      if (
        this.disposal != null ||
        current?.startTime === state.startTime ||
        this.disposedSessions.has(state.startTime)
      ) {
        return false;
      }
      const delivery = current == null ? null : await this.getObserverTerminal(transaction, current);
      await transaction.put("trackerState", state);
      if (current != null) {
        await transaction.delete(OBSERVER_FOLLOWERS_KEY);
      }
      return { previousStartTime: current?.startTime ?? null, delivery };
    });
  }

  private async deliverObserverTerminal(delivery: ObserverTerminalDelivery): Promise<void> {
    for (const followerId of delivery.followerIds) {
      try {
        const id = this.env.INDIVIDUAL_TRACKER_DO.idFromString(followerId);
        const response = await this.env.INDIVIDUAL_TRACKER_DO.get(id).fetch("http://do/followed-terminal", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(delivery.snapshot),
        });
        if (!response.ok) {
          throw new Error(`Terminal delivery returned ${response.status.toString()}`);
        }
        await liveTrackerTerminalDeliveryContract.fromResponse(response);
      } catch (error) {
        this.logService.warn(
          "LiveTracker: Failed to deliver terminal observer snapshot",
          new Map([
            ["followerId", followerId],
            ["error", String(error)],
          ]),
        );
      }
    }
  }
  private async handleObserverFollowers(request: Request): Promise<Response> {
    if (request.method !== "POST" && request.method !== "DELETE") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    const parsed = await parseJsonBody(request, liveTrackerObserverFollowerRequestSchema, "Invalid follower request");
    if (!parsed.success) {
      return parsed.response;
    }
    const { startedAt, followerId } = parsed.data;
    const registered = await this.state.storage.transaction(async (txn) => {
      const state = await txn.get<LiveTrackerState>("trackerState");
      if (
        state == null ||
        state.status === "stopped" ||
        state.startTime !== startedAt ||
        this.disposedSessions.has(startedAt)
      ) {
        return false;
      }
      const saved = await txn.get<ObserverFollowers>(OBSERVER_FOLLOWERS_KEY);
      const followerIds = new Set(saved?.startedAt === startedAt ? saved.followerIds : []);
      if (request.method === "POST") {
        followerIds.add(followerId);
      } else {
        followerIds.delete(followerId);
      }
      await txn.put(OBSERVER_FOLLOWERS_KEY, { startedAt, followerIds: [...followerIds] });
      return true;
    });
    if (!registered) {
      return new Response("Tracker session unavailable", { status: 409 });
    }
    return liveTrackerObserverFollowerContract.toResponse({ success: true });
  }

  private async getState(): Promise<LiveTrackerState | null> {
    const state = await this.state.storage.get<LiveTrackerState>("trackerState");
    return state ?? null;
  }

  private getDisplayState(state: LiveTrackerState): LiveTrackerState {
    const displayState = { ...state };
    delete displayState.completionEndDateTime;
    const teams = state.teams.map((team, teamIndex) => ({
      ...team,
      name: getConfiguredTeamName(team.name, teamIndex),
    }));
    return {
      ...displayState,
      teams,
      substitutions: state.substitutions.map((substitution) => ({
        ...substitution,
        teamName:
          substitution.teamName.trim().length === 0
            ? (teams[substitution.teamIndex]?.name ?? substitution.teamName)
            : substitution.teamName,
      })),
    };
  }

  private async setState(state: LiveTrackerState): Promise<void> {
    if (this.disposedSessions.has(state.startTime)) {
      return;
    }
    await this.state.storage.put("trackerState", state);
    // Broadcast state update to all connected WebSocket clients
    await this.broadcastStateUpdate(state);
  }

  private serializeStateSnapshot(state: LiveTrackerState): string {
    return Preconditions.checkExists(JSON.stringify(state), "Live tracker state must be serializable");
  }

  private async persistStateIfUnchanged(expectedSnapshot: string, state: LiveTrackerState): Promise<void> {
    if (this.disposedSessions.has(state.startTime)) {
      return;
    }

    const persisted = await this.state.storage.transaction(async (transaction) => {
      const currentState = await transaction.get<LiveTrackerState>("trackerState");
      if (currentState == null || this.serializeStateSnapshot(currentState) !== expectedSnapshot) {
        return false;
      }

      await transaction.put("trackerState", state);
      return true;
    });
    if (!persisted) {
      this.logService.debug("LiveTracker: Skipped stale enriched state update");
      return;
    }

    await this.broadcastStateUpdate(state);
  }

  // KV storage helpers for match data
  private async saveMatchToKV(matchId: string, matchStats: MatchStats): Promise<void> {
    const key = `live-tracker-match:${matchId}`;
    await this.env.APP_DATA.put(key, JSON.stringify(matchStats), {
      expirationTtl: 86400, // 24 hours
    });
  }

  private async loadMatchesFromKV(matchIds: readonly string[]): Promise<Record<string, MatchStats>> {
    const matches: Record<string, MatchStats> = {};
    await Promise.all(
      matchIds.map(async (matchId) => {
        const key = `live-tracker-match:${matchId}`;
        const data = await this.env.APP_DATA.get<MatchStats>(key, "json");
        if (data !== null) {
          matches[matchId] = data;
        }
      }),
    );
    return matches;
  }

  /**
   * Loads matches from KV and computes the series score, updating trackerState
   * @returns The computed series score
   */
  private async computeAndUpdateSeriesScore(
    trackerState: LiveTrackerState,
  ): Promise<{ seriesScore: string | null; seriesScoreWithEmoji: string | null; completedGameCount: number }> {
    const rawMatches = await this.loadMatchesFromKV(trackerState.matchIds);
    const rawMatchesArray = Object.values(rawMatches).sort((left, right) =>
      compareAsc(left.MatchInfo.StartTime, right.MatchInfo.StartTime),
    );
    const locale = await this.getLocale(trackerState);
    const complete = rawMatchesArray.length === trackerState.matchIds.length;
    if (complete) {
      this.updateMatchSummaryScores(trackerState, rawMatchesArray, locale);
    }
    const seriesScore = complete ? this.haloService.getSeriesScore(rawMatchesArray, locale) : null;
    trackerState.seriesScore = seriesScore;

    return {
      seriesScore,
      seriesScoreWithEmoji: complete ? this.haloService.getSeriesScore(rawMatchesArray, locale, true) : null,
      completedGameCount: this.countCompletedGames(rawMatchesArray),
    };
  }

  private updateMatchSummaryScores(trackerState: LiveTrackerState, matches: MatchStats[], locale: string): void {
    const scores = this.haloService.getMatchScores(matches, locale);
    for (const [index, match] of matches.entries()) {
      const summary = trackerState.discoveredMatches[match.MatchId];
      if (summary != null) {
        const { gameScore, gameSubScore } = Preconditions.checkExists(
          scores[index],
          `Missing score for match ${match.MatchId}`,
        );
        trackerState.discoveredMatches[match.MatchId] = { ...summary, gameScore, gameSubScore };
      }
    }
  }

  private countCompletedGames(matches: MatchStats[]): number {
    return collapseSequentialSeriesEntries(
      matches.map((match) => ({
        startTime: match.MatchInfo.StartTime,
        mapAssetId: match.MatchInfo.MapVariant.AssetId,
        mapVersionId: match.MatchInfo.MapVariant.VersionId,
        gameVariantCategory: match.MatchInfo.GameVariantCategory,
      })),
    ).length;
  }

  /**
   * Fetches series data and builds enriched embed data
   * @param trackerState - Current tracker state
   * @param options - Configuration options for embed data
   * @returns Enriched embed data ready for Discord message
   */
  private async buildEnrichedEmbedData(
    trackerState: LiveTrackerState,
    options: {
      status?: LiveTrackerState["status"];
      isPaused?: boolean;
      nextCheck?: Date;
    } = {},
  ): Promise<LiveTrackerEmbedData> {
    const currentTime = new Date();
    await this.fetchAndMergeSeriesData(trackerState);
    const previousSeriesScore = trackerState.seriesScore;
    const { seriesScore, seriesScoreWithEmoji, completedGameCount } =
      await this.computeAndUpdateSeriesScore(trackerState);
    if (previousSeriesScore == null && seriesScore != null) {
      await this.updateChannelName(trackerState, seriesScoreWithEmoji, true);
    }
    const enrichedMatches = Object.values(trackerState.discoveredMatches);
    const showGenerateMapsButton = await this.shouldShowGenerateMapsButton(trackerState);
    const plannedMaps = await this.getPlannedMaps();
    const displayState = this.getDisplayState(trackerState);

    return {
      userId: trackerState.userId,
      guildId: trackerState.guildId,
      channelId: trackerState.channelId,
      queueNumber: trackerState.queueNumber,
      status: options.status ?? trackerState.status,
      isPaused: options.isPaused ?? trackerState.isPaused,
      lastUpdated: currentTime,
      nextCheck: options.nextCheck,
      enrichedMatches,
      seriesScore,
      showGenerateMapsButton,
      plannedMaps,
      completedGameCount,
      substitutions: displayState.substitutions,
      errorState: trackerState.errorState,
    };
  }

  private async buildBasicEmbedData(
    trackerState: LiveTrackerState,
    options: {
      status: LiveTrackerState["status"];
      isPaused: boolean;
      nextCheck?: Date | undefined;
    },
  ): Promise<LiveTrackerEmbedData> {
    const completedGameCount = await this.getCompletedGameCount(trackerState);
    return {
      userId: trackerState.userId,
      guildId: trackerState.guildId,
      channelId: trackerState.channelId,
      queueNumber: trackerState.queueNumber,
      status: options.status,
      isPaused: options.isPaused,
      lastUpdated: new Date(),
      nextCheck: options.nextCheck,
      showGenerateMapsButton: await this.shouldShowGenerateMapsButton(trackerState),
      ...(completedGameCount == null
        ? {}
        : {
            plannedMaps: await this.getPlannedMaps(),
            completedGameCount,
          }),
    };
  }

  private async getCompletedGameCount(trackerState: LiveTrackerState): Promise<number | undefined> {
    try {
      return this.countCompletedGames(Object.values(await this.loadMatchesFromKV(trackerState.matchIds)));
    } catch (error) {
      this.logService.warn(
        "LiveTracker: Failed to load completed game count for basic embed",
        new Map([["error", String(error)]]),
      );
      return undefined;
    }
  }

  private async getPlannedMaps(): Promise<LiveTrackerMap[]> {
    try {
      const saved = await this.state.storage.get<LiveTrackerMap[] | { maps: LiveTrackerMap[]; token: string }>(
        "plannedMaps",
      );
      return saved == null ? [] : Array.isArray(saved) ? saved : saved.maps;
    } catch (error) {
      this.logService.warn("LiveTracker: Failed to load upcoming maps", new Map([["error", String(error)]]));
      return [];
    }
  }

  private async shouldShowGenerateMapsButton(trackerState: LiveTrackerState): Promise<boolean> {
    try {
      const plannedMaps = await this.state.storage.get<LiveTrackerMap[] | { maps: LiveTrackerMap[] }>("plannedMaps");
      const mapsCleared = (await this.state.storage.get<boolean>("mapsCleared")) === true;
      const guildConfig = await this.databaseService.getGuildConfig(trackerState.guildId);
      return (
        plannedMaps == null &&
        (guildConfig.NeatQueueInformerMapsPost === MapsPostType.BUTTON ||
          (guildConfig.NeatQueueInformerMapsPost === MapsPostType.AUTO && mapsCleared))
      );
    } catch (error) {
      this.logService.warn(
        "LiveTracker: Failed to determine Generate Maps button visibility",
        new Map([["error", String(error)]]),
      );
      return false;
    }
  }

  // Typed response helpers
  private createStartSuccessResponse(state: LiveTrackerState): Response {
    return liveTrackerStartContract.toResponse({ success: true, state: this.getDisplayState(state) });
  }

  private createStartFailureResponse(state: LiveTrackerState): Response {
    return liveTrackerStartContract.toResponse({ success: false, state: this.getDisplayState(state) });
  }

  private createPauseResponse(state: LiveTrackerState, embedData?: LiveTrackerEmbedData): Response {
    const displayState = this.getDisplayState(state);
    return liveTrackerPauseContract.toResponse(
      embedData ? { success: true, state: displayState, embedData } : { success: true, state: displayState },
    );
  }

  private createResumeResponse(state: LiveTrackerState, embedData?: LiveTrackerEmbedData): Response {
    const displayState = this.getDisplayState(state);
    return liveTrackerResumeContract.toResponse(
      embedData ? { success: true, state: displayState, embedData } : { success: true, state: displayState },
    );
  }

  private createStopResponse(state: LiveTrackerState): Response {
    return liveTrackerStopContract.toResponse({ success: true, state: this.getDisplayState(state) });
  }

  private createRefreshSuccessResponse(state: LiveTrackerState): Response {
    return liveTrackerRefreshContract.toResponse({ success: true, state: this.getDisplayState(state) });
  }

  private createRefreshCooldownResponse(message: string): Response {
    return liveTrackerRefreshContract.toResponse({ success: false, error: "cooldown", message }, { status: 429 });
  }

  private createRefreshInProgressResponse(): Response {
    return liveTrackerRefreshContract.toResponse(
      { success: false, error: "in_progress", message: "A refresh is already in progress, please wait" },
      { status: 409 },
    );
  }

  private createSessionChangedResponse(): Response {
    return liveTrackerRefreshContract.toResponse(
      { success: false, error: "session_changed", message: "Tracker session changed" },
      { status: 409 },
    );
  }

  private createRefreshFailureResponse(state: LiveTrackerState): Response {
    return liveTrackerRefreshContract.toResponse({ success: false, state: this.getDisplayState(state) });
  }

  private createSubstitutionResponse(playerOutId: string, playerInId: string, teamIndex: number): Response {
    return liveTrackerSubstitutionContract.toResponse({
      success: true,
      substitution: { playerOutId, playerInId, teamIndex },
    });
  }

  private createStatusResponse(state: LiveTrackerState): Response {
    return liveTrackerStatusContract.toResponse({ state: this.getDisplayState(state) });
  }

  private createRepostResponse(oldMessageId: string, newMessageId: string): Response {
    return liveTrackerRepostContract.toResponse({ success: true, oldMessageId, newMessageId });
  }

  /**
   * Handle error with exponential backoff strategy
   * Success: 3 minutes (normal interval)
   * First error: 3 minutes (show warning in embed)
   * Consecutive errors: 5 minutes → 10 minutes
   * After 10 minutes of failures: Stop with error message
   */
  private handleError(trackerState: LiveTrackerState, errorMessage: string): void {
    trackerState.errorState.consecutiveErrors += 1;
    trackerState.errorState.lastErrorMessage = errorMessage;

    if (trackerState.errorState.consecutiveErrors === 1) {
      trackerState.errorState.backoffMinutes = FIRST_ERROR_INTERVAL_MINUTES;
    } else {
      trackerState.errorState.backoffMinutes = Math.min(
        CONSECUTIVE_ERROR_INTERVAL_MINUTES * trackerState.errorState.consecutiveErrors,
        MAX_BACKOFF_INTERVAL_MINUTES,
      );
    }

    this.logService.warn(
      `Error in live tracker, backoff: ${trackerState.errorState.backoffMinutes.toString()} minutes`,
      new Map([
        ["consecutiveErrors", trackerState.errorState.consecutiveErrors.toString()],
        ["errorMessage", errorMessage],
        ["queueNumber", trackerState.queueNumber.toString()],
      ]),
    );
  }

  /**
   * Handle success - reset error state
   */
  private handleSuccess(trackerState: LiveTrackerState): void {
    trackerState.errorState.consecutiveErrors = 0;
    trackerState.errorState.backoffMinutes = NORMAL_INTERVAL_MINUTES;
    trackerState.errorState.lastSuccessTime = new Date().toISOString();
    trackerState.errorState.lastErrorMessage = undefined;
  }

  /**
   * Check if tracker should stop due to persistent errors
   */
  private shouldStopDueToErrors(trackerState: LiveTrackerState): boolean {
    if (trackerState.errorState.consecutiveErrors === 0) {
      return false;
    }

    const errorDurationMinutes = trackerState.errorState.backoffMinutes * trackerState.errorState.consecutiveErrors;
    return errorDurationMinutes >= ERROR_THRESHOLD_MINUTES;
  }

  private getNextAlarmInterval(trackerState: LiveTrackerState): number {
    if (trackerState.errorState.consecutiveErrors === 0) {
      return ALARM_INTERVAL_MS;
    }

    return trackerState.errorState.backoffMinutes * 60 * 1000 - EXECUTION_BUFFER_MS;
  }

  private async executeTrackerUpdate(
    trackerState: LiveTrackerState,
    options: { skipMessageUpdate?: boolean; bypassHistoryCache?: boolean; endDateTime?: Date | undefined } = {},
  ): Promise<void> {
    const { skipMessageUpdate = false, bypassHistoryCache = false, endDateTime } = options;

    let enrichedMatches: LiveTrackerMatchSummary[] = [];

    try {
      enrichedMatches = await this.fetchAndMergeSeriesData(trackerState, bypassHistoryCache, endDateTime);
      if (this.disposedSessions.has(trackerState.startTime)) {
        return;
      }
      this.handleSuccess(trackerState);
    } catch (error) {
      if (this.disposedSessions.has(trackerState.startTime)) {
        return;
      }
      if (bypassHistoryCache && error !== noMatchesInDateRangeError) {
        throw error;
      }

      this.logService.warn("Failed to fetch series data, using empty data", new Map([["error", String(error)]]));
      this.handleError(trackerState, String(error));

      if (this.shouldStopDueToErrors(trackerState)) {
        this.logService.error(
          `Stopping live tracker due to persistent errors (${trackerState.errorState.consecutiveErrors.toString()} consecutive errors)`,
          new Map([
            ["queueNumber", trackerState.queueNumber.toString()],
            ["lastError", trackerState.errorState.lastErrorMessage ?? "unknown"],
          ]),
        );
        await this.dispose(
          trackerState,
          `Persistent errors: ${trackerState.errorState.consecutiveErrors.toString()} consecutive failures`,
        );
        throw new Error("Tracker stopped due to persistent errors", { cause: error });
      }
    }

    trackerState.checkCount += 1;
    const currentTime = new Date();
    trackerState.lastUpdateTime = currentTime.toISOString();

    const previousSeriesScore = trackerState.seriesScore;
    let scoreData: Awaited<ReturnType<typeof this.computeAndUpdateSeriesScore>>;
    try {
      scoreData = await this.computeAndUpdateSeriesScore(trackerState);
    } catch (error) {
      if (trackerState.completionEndDateTime == null && trackerState.pendingCompletion == null) {
        throw error;
      }

      this.markSeriesScoreUnavailable(trackerState, error);
      return;
    }
    const { seriesScore, seriesScoreWithEmoji, completedGameCount } = scoreData;
    if (this.disposedSessions.has(trackerState.startTime)) {
      return;
    }
    if (enrichedMatches.length > 0) {
      enrichedMatches = Object.values(trackerState.discoveredMatches);
    }
    if (skipMessageUpdate) {
      return;
    }

    const nextAlarmInterval = this.getNextAlarmInterval(trackerState);
    const nextCheckTime = new Date(currentTime.getTime() + nextAlarmInterval + EXECUTION_BUFFER_MS);

    const showGenerateMapsButton = await this.shouldShowGenerateMapsButton(trackerState);
    const plannedMaps = await this.getPlannedMaps();
    const displayState = this.getDisplayState(trackerState);

    const liveTrackerEmbed = new LiveTrackerEmbed(
      { discordService: this.discordService, pagesUrl: this.env.PAGES_URL },
      {
        userId: trackerState.userId,
        guildId: trackerState.guildId,
        channelId: trackerState.channelId,
        queueNumber: trackerState.queueNumber,
        status: trackerState.status,
        isPaused: trackerState.isPaused,
        lastUpdated: currentTime,
        nextCheck: trackerState.status === "active" && !trackerState.isPaused ? nextCheckTime : undefined,
        enrichedMatches,
        seriesScore,
        showGenerateMapsButton,
        plannedMaps,
        completedGameCount,
        substitutions: displayState.substitutions,
        errorState: trackerState.errorState,
      },
    );

    await this.updateChannelName(
      trackerState,
      seriesScoreWithEmoji,
      previousSeriesScore == null && seriesScore != null,
    );
    await this.updateLiveTrackerMessage(trackerState, liveTrackerEmbed);
  }

  private checkAndHandleStaleLock(trackerState: LiveTrackerState): boolean {
    if (trackerState.refreshInProgress === true && trackerState.refreshStartedAt != null) {
      const refreshStartTime = new Date(trackerState.refreshStartedAt);
      const currentTime = new Date();
      const timeSinceRefreshStart = differenceInMilliseconds(currentTime, refreshStartTime);

      if (timeSinceRefreshStart >= REFRESH_STALE_TIMEOUT_MS) {
        this.logService.warn(
          "Refresh lock is stale, clearing",
          new Map([["staleDurationMs", timeSinceRefreshStart.toString()]]),
        );
        trackerState.refreshInProgress = false;
        trackerState.refreshStartedAt = undefined;
        return false;
      }

      return true;
    }

    return false;
  }

  private async fetchAndMergeSeriesData(
    trackerState: LiveTrackerState,
    bypassHistoryCache = false,
    endDateTime?: Date,
  ): Promise<LiveTrackerMatchSummary[]> {
    try {
      await hydrateMissingPlayerIdentities(trackerState, this.databaseService);
      const teams: SeriesData["teams"] = trackerState.teams.map((team) =>
        team.playerIds.map((playerId) => {
          const player = Preconditions.checkExists(trackerState.players[playerId]);
          return {
            id: playerId,
            username: player.user.username,
            globalName: player.user.global_name ?? null,
            guildNickname: player.nick ?? null,
          };
        }),
      );

      const startDateTime = new Date(trackerState.searchStartTime);
      const completionEndDateTime = trackerState.pendingCompletion?.endDateTime ?? trackerState.completionEndDateTime;
      const seriesEndDateTime =
        completionEndDateTime == null ? (endDateTime ?? new Date()) : new Date(completionEndDateTime);

      // Clear the in-memory caches so each fetch cycle is deterministic on a warm DO instance.
      // playerMatchesCache: ensures we refetch from page 0 of match history
      // userCache: ensures we re-check users even if previously cached as GamesRetrievable.NO
      this.haloService.clearPlayerMatchesCache();
      this.haloService.clearUserCache();

      const matches = await this.haloService.getSeriesFromDiscordQueue(
        {
          teams,
          startDateTime,
          endDateTime: seriesEndDateTime,
        },
        true,
        { bypassHistoryCache },
      );

      const matchCountBefore = Object.keys(trackerState.discoveredMatches).length;
      await this.enrichAndMergeMatches(trackerState, matches);

      if (Object.keys(trackerState.discoveredMatches).length > matchCountBefore) {
        await this.persistDiscordAssociations();
        await hydrateMissingPlayerIdentities(trackerState, this.databaseService);
      }

      return Object.values(trackerState.discoveredMatches);
    } catch (error) {
      if (error instanceof EndUserError && error.errorType === EndUserErrorType.WARNING) {
        this.logService.warn("Warning while fetching series data", new Map([["error", error.message]]));

        if (bypassHistoryCache && error !== noMatchesInDateRangeError) {
          throw error;
        }
        return Object.values(trackerState.discoveredMatches);
      }
      throw error;
    }
  }

  // getSeriesFromDiscordQueue's fuzzy team-position matching (run above) is the only way to
  // identify a player whose Discord name doesn't resemble their gamertag and whose match history
  // is private - but it only updates the in-memory userCache. doNotUpdateDiscordAssociations=true
  // above skips the auto-persist on its no-match-found paths (this poll loop runs every ~3
  // minutes for the whole match and would otherwise spam writes before any match exists to
  // correlate against). A newly discovered match is exactly when that matching has fresh data to
  // work with, so persist here - without this, any identity resolved during live tracking is
  // discarded every cycle (clearUserCache runs before each fetch) and never reaches the database,
  // so future series always start from scratch.
  private async persistDiscordAssociations(): Promise<void> {
    try {
      await this.haloService.updateDiscordAssociations();
    } catch (error) {
      this.logService.warn(
        "Failed to persist Discord associations discovered during live tracking",
        new Map([["error", String(error)]]),
      );
    }
  }

  private async enrichAndMergeMatches(trackerState: LiveTrackerState, matches: MatchStats[]): Promise<void> {
    const trackingPlayers = trackerState.teams.flatMap((team) => team.playerIds);
    const locale = await this.getLocale(trackerState);

    for (const match of matches) {
      if (trackerState.discoveredMatches[match.MatchId] != null) {
        continue;
      }

      const startingPlayers = match.Players.filter((player) => player.ParticipationInfo.PresentAtBeginning);
      if (match.Teams.length !== trackerState.teams.length || startingPlayers.length !== trackingPlayers.length) {
        // probably a warm up game, skip it
        continue;
      }

      // Save raw match to KV instead of persisting in DO state
      await this.saveMatchToKV(match.MatchId, match);

      // Track match ID in state
      if (!trackerState.matchIds.includes(match.MatchId)) {
        trackerState.matchIds.push(match.MatchId);
      }

      let gameTypeAndMap = "*Unknown Map and mode*";
      try {
        gameTypeAndMap = await this.haloService.getGameTypeAndMap(match.MatchInfo);
      } catch (error) {
        this.logService.warn(
          "Failed to get gameType and Map",
          new Map([
            ["matchId", match.MatchId],
            ["error", String(error)],
          ]),
        );
      }

      const duration = getReadableDuration(match.MatchInfo.Duration, locale);
      const { gameScore, gameSubScore } = this.getMatchScoreForTracker(trackerState, match, locale, matches);

      let gameType = "*Unknown Game Type*";
      let gameMap = "*Unknown Map*";

      const colonSplit = gameTypeAndMap.split(":");
      if (colonSplit.length > 1) {
        gameType = colonSplit[0]?.trim() ?? "*Unknown Game Type*";
        gameMap = colonSplit.slice(1).join(":").trim();
      } else {
        const separator = " on ";
        const onIndex = gameTypeAndMap.indexOf(separator);
        if (onIndex > 0) {
          gameType = gameTypeAndMap.slice(0, onIndex).trim();
          gameMap = gameTypeAndMap.slice(onIndex + separator.length).trim();
        }
      }

      const { AssetId, VersionId } = match.MatchInfo.MapVariant;
      const mapThumbnailUrl = await this.haloService.getMapThumbnailUrl(AssetId, VersionId);

      const playerXuidToGametagMap = await this.haloService.getPlayerXuidsToGametags(match, {
        presentAtBeginningOnly: true,
      });
      const playerXuidToGametag: Record<string, string> = {};
      for (const [xuid, gamertag] of playerXuidToGametagMap.entries()) {
        playerXuidToGametag[xuid] = gamertag;
      }

      const enrichedMatch: LiveTrackerMatchSummary = {
        matchId: match.MatchId,
        gameTypeAndMap,
        gameType,
        gameMap,
        gameMapThumbnailUrl: mapThumbnailUrl ?? "data:,",
        duration,
        gameScore,
        gameSubScore,
        startTime: new Date(match.MatchInfo.StartTime).toISOString(),
        endTime: new Date(match.MatchInfo.EndTime).toISOString(),
        playerXuidToGametag,
        gameInfo: {
          mapAssetId: match.MatchInfo.MapVariant.AssetId,
          mapVersionId: match.MatchInfo.MapVariant.VersionId,
          gameVariantCategory: match.MatchInfo.GameVariantCategory,
        },
      };

      trackerState.discoveredMatches[match.MatchId] = enrichedMatch;
    }
  }

  private getMatchScoreForTracker(
    trackerState: LiveTrackerState,
    match: MatchStats,
    locale: string,
    matches: MatchStats[],
  ): { gameScore: string; gameSubScore: string | null } {
    try {
      return this.haloService.getMatchScore(match, locale, matches);
    } catch (error) {
      if (trackerState.completionEndDateTime == null && trackerState.pendingCompletion == null) {
        throw error;
      }

      this.logService.warn(
        "Failed to format match score during completion",
        new Map([
          ["matchId", match.MatchId],
          ["error", String(error)],
        ]),
      );
      Sentry.captureException(error);
      return { gameScore: "*Unknown Score*", gameSubScore: null };
    }
  }

  private hasNewMatchesOrSubstitutions(trackerState: LiveTrackerState): boolean {
    const currentMatchCount = Object.keys(trackerState.discoveredMatches).length;
    const currentSubstitutionCount = trackerState.substitutions.length;

    return (
      currentMatchCount > trackerState.lastMessageState.matchCount ||
      currentSubstitutionCount > trackerState.lastMessageState.substitutionCount
    );
  }

  private async updateLiveTrackerMessage(
    trackerState: LiveTrackerState,
    liveTrackerEmbed: LiveTrackerEmbed,
  ): Promise<void> {
    if (this.disposedSessions.has(trackerState.startTime)) {
      return;
    }
    if (
      this.hasNewMatchesOrSubstitutions(trackerState) ||
      trackerState.liveMessageId == null ||
      trackerState.liveMessageId === ""
    ) {
      const newMessage = await this.discordService.createMessage(
        trackerState.channelId,
        liveTrackerEmbed.toMessageData(),
      );

      if (this.disposedSessions.has(trackerState.startTime)) {
        return;
      }
      if (trackerState.liveMessageId != null && trackerState.liveMessageId !== "") {
        try {
          await this.discordService.deleteMessage(
            trackerState.channelId,
            trackerState.liveMessageId,
            "Replaced with updated live tracker message",
          );
        } catch (deleteError) {
          this.logService.warn(
            "Failed to delete old live tracker message",
            new Map([
              ["oldMessageId", trackerState.liveMessageId],
              ["error", String(deleteError)],
            ]),
          );
        }
      }

      trackerState.liveMessageId = newMessage.id;

      this.logService.info(
        `LiveTracker: Created new live tracker message for queue ${trackerState.queueNumber.toString()} (new matches/substitutions detected)`,
        new Map([
          ["newMessageId", newMessage.id],
          ["matchCount", Object.keys(trackerState.discoveredMatches).length.toString()],
          ["substitutionCount", trackerState.substitutions.length.toString()],
        ]),
      );
    } else {
      await this.discordService.editMessage(
        trackerState.channelId,
        trackerState.liveMessageId,
        liveTrackerEmbed.toMessageData(),
      );

      this.logService.info(
        `LiveTracker: Updated live tracker message for queue ${trackerState.queueNumber.toString()}`,
        new Map([["messageId", trackerState.liveMessageId]]),
      );
    }

    trackerState.lastMessageState.matchCount = Object.keys(trackerState.discoveredMatches).length;
    trackerState.lastMessageState.substitutionCount = trackerState.substitutions.length;
  }

  private async getLocale(trackerState: LiveTrackerState): Promise<string> {
    if (trackerState.localeCache != null) {
      return trackerState.localeCache;
    }

    try {
      const guild = await this.discordService.getGuild(trackerState.guildId);
      trackerState.localeCache = guild.preferred_locale;
      return trackerState.localeCache;
    } catch (error) {
      this.logService.warn(
        "LiveTracker: Failed to resolve guild locale, falling back to English",
        new Map([
          ["guildId", trackerState.guildId],
          ["error", String(error)],
        ]),
      );
      // Don't cache the fallback: a transient failure here shouldn't permanently
      // lock the tracker into English for the rest of its (multi-hour) session.
      return Locale.EnglishUS;
    }
  }

  private async checkChannelManagePermission(trackerState: LiveTrackerState, channel: APIChannel): Promise<boolean> {
    if (trackerState.channelManagePermissionCache != null) {
      return trackerState.channelManagePermissionCache;
    }

    try {
      const [guild, appInGuild] = await Promise.all([
        this.discordService.getGuild(trackerState.guildId),
        this.discordService.getGuildMember(trackerState.guildId, this.env.DISCORD_APP_ID),
      ]);

      const permissions = this.discordService.hasPermissions(guild, channel, appInGuild, [
        PermissionFlagsBits.ManageChannels,
      ]);

      trackerState.channelManagePermissionCache = permissions.hasAll;

      if (!permissions.hasAll) {
        this.logService.info(
          "LiveTracker: Bot lacks ManageChannels permission, disabling channel name updates",
          new Map([
            ["channelId", trackerState.channelId],
            ["guildId", trackerState.guildId],
          ]),
        );

        await this.databaseService.updateGuildConfig(trackerState.guildId, {
          NeatQueueInformerLiveTrackingChannelName: "N",
        });
      }

      return trackerState.channelManagePermissionCache;
    } catch (error) {
      this.logService.warn(
        "LiveTracker: Failed to check permissions for channel name updates",
        new Map([
          ["error", String(error)],
          ["channelId", trackerState.channelId],
        ]),
      );
      trackerState.channelManagePermissionCache = false;
      return false;
    }
  }

  private async updateChannelName(
    trackerState: LiveTrackerState,
    seriesScore: string | null,
    force: boolean,
  ): Promise<void> {
    if (seriesScore != null && !force && !this.hasNewMatchesOrSubstitutions(trackerState)) {
      return;
    }

    try {
      const guildConfig = await this.databaseService.getGuildConfig(trackerState.guildId);
      if (guildConfig.NeatQueueInformerLiveTrackingChannelName !== "Y") {
        return;
      }

      const channel = await this.discordService.getChannel(trackerState.channelId);
      if (channel.type === ChannelType.DM || channel.type === ChannelType.GroupDM) {
        return;
      }

      const hasPermission = await this.checkChannelManagePermission(trackerState, channel);
      if (!hasPermission) {
        return;
      }

      const { name } = channel;
      const baseChannelName = name.replace(CHANNEL_NAME_SCORE_SUFFIX_PATTERN, "");
      // discord does not like spaces, and colons, so we replace them with special characters
      const newChannelName =
        seriesScore == null
          ? baseChannelName
          : `${baseChannelName}┊${seriesScore.replace(":", "﹕").replaceAll(" ", "")}`;
      if (name !== newChannelName && !this.disposedSessions.has(trackerState.startTime)) {
        await this.discordService.updateChannel(trackerState.channelId, {
          name: newChannelName,
          reason:
            seriesScore == null
              ? "Live Tracker: Removed unavailable series score"
              : `Live Tracker: Updated series score to ${seriesScore}`,
        });

        this.logService.info(
          `LiveTracker: Updated channel name for queue ${trackerState.queueNumber.toString()}`,
          new Map([
            ["oldName", name],
            ["newName", newChannelName],
            ["seriesScore", seriesScore ?? "Unavailable"],
          ]),
        );
      }
    } catch (error) {
      if (error instanceof DiscordError && error.restError.code === 50001) {
        this.logService.info(
          "LiveTracker: Failed to update channel name due to insufficient permissions",
          new Map([
            ["channelId", trackerState.channelId],
            ["error", error.message],
          ]),
        );

        await this.databaseService.updateGuildConfig(trackerState.guildId, {
          NeatQueueInformerLiveTrackingChannelName: "N",
        });

        return;
      }

      this.logService.error(
        "LiveTracker: Failed to update channel name",
        new Map([
          ["channelId", trackerState.channelId],
          ["error", String(error)],
        ]),
      );
    }
  }

  private async resetChannelName(trackerState: LiveTrackerState): Promise<void> {
    try {
      const guildConfig = await this.databaseService.getGuildConfig(trackerState.guildId);
      if (guildConfig.NeatQueueInformerLiveTrackingChannelName !== "Y") {
        return;
      }

      const channel = await this.discordService.getChannel(trackerState.channelId);
      if (channel.type === ChannelType.DM || channel.type === ChannelType.GroupDM) {
        return;
      }

      const { name } = channel;
      const baseChannelName = name.replace(CHANNEL_NAME_SCORE_SUFFIX_PATTERN, "");
      if (name !== baseChannelName) {
        await this.discordService.updateChannel(trackerState.channelId, {
          name: baseChannelName,
          reason: "Live Tracker: Stopped - removed series score",
        });

        this.logService.info(
          `LiveTracker: Reset channel name for queue ${trackerState.queueNumber.toString()}`,
          new Map([
            ["oldName", name],
            ["newName", baseChannelName],
          ]),
        );
      }
    } catch (error) {
      this.logService.warn(
        "LiveTracker: Failed to reset channel name",
        new Map([
          ["channelId", trackerState.channelId],
          ["error", String(error)],
        ]),
      );
    }
  }

  // WebSocket Hibernation API handlers
  async webSocketMessage(_ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Currently read-only - clients receive updates but cannot send commands
    this.logService.debug(
      "LiveTracker: WebSocket message received (ignored)",
      new Map([["messageType", typeof message]]),
    );
    return Promise.resolve();
  }

  async webSocketClose(_ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    try {
      const allWebSockets = this.state.getWebSockets();
      this.logService.debug(
        "LiveTracker: WebSocket client disconnected",
        new Map([
          ["code", code.toString()],
          ["reason", reason],
          ["wasClean", wasClean.toString()],
          ["remainingClients", allWebSockets.length.toString()],
        ]),
      );
    } catch (error) {
      // Log errors but don't fail - WebSocket cleanup should be resilient
      this.logService.error(
        "LiveTracker: Error during WebSocket close",
        new Map([
          ["error", String(error)],
          ["code", code.toString()],
          ["reason", reason],
        ]),
      );
      Sentry.captureException(error);
    }

    return Promise.resolve();
  }

  async webSocketError(_ws: WebSocket, error: unknown): Promise<void> {
    this.logService.warn("LiveTracker: WebSocket error", new Map([["error", String(error)]]));

    return Promise.resolve();
  }

  private async handleWebSocket(request: Request): Promise<Response> {
    const upgradeHeader = request.headers.get("Upgrade");
    if (upgradeHeader !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const formatValues = new URL(request.url).searchParams.getAll("format");
    if (formatValues.length > 1 || (formatValues.length === 1 && formatValues[0] !== "condensed")) {
      return new Response("Invalid WebSocket format. Supported format: condensed.", { status: 400 });
    }
    const isCondensed = formatValues[0] === "condensed";

    // Check if tracker exists before accepting connection
    const trackerState = await this.getState();
    if (!trackerState) {
      return new Response(
        "Tracker not found. Start a tracker first using the /track command in the Discord queue channel.",
        { status: 404 },
      );
    }

    try {
      const data = await this.stateToContractData(trackerState, !isCondensed);
      if (this.disposedSessions.has(trackerState.startTime)) {
        return new Response("Tracker stopped", { status: 404 });
      }
      const initialMessage = JSON.stringify({
        type: "state",
        data,
        timestamp: new Date().toISOString(),
      });
      const response = this.webSocketAdapter.upgrade(
        this.state,
        initialMessage,
        isCondensed ? [CONDENSED_WEBSOCKET_TAG] : undefined,
      );
      this.logService.info(
        "LiveTracker: WebSocket client connected",
        new Map([
          ["totalClients", this.state.getWebSockets().length.toString()],
          ["guildId", trackerState.guildId],
          ["channelId", trackerState.channelId],
          ["queueNumber", trackerState.queueNumber.toString()],
        ]),
      );
      return response;
    } catch (error) {
      this.logService.error(
        "LiveTracker: Failed to establish WebSocket",
        new Map([
          ["error", String(error)],
          ["guildId", trackerState.guildId],
          ["queueNumber", trackerState.queueNumber.toString()],
        ]),
      );
      Sentry.captureException(error);
      return new Response("Failed to establish WebSocket connection", { status: 500 });
    }
  }

  private async broadcastStateUpdate(state: LiveTrackerState): Promise<void> {
    const webSockets = this.state.getWebSockets();
    if (webSockets.length === 0) {
      return;
    }

    const condensedSockets = this.state.getWebSockets(CONDENSED_WEBSOCKET_TAG);
    const legacySockets = webSockets.filter((socket) => !condensedSockets.includes(socket));
    const deliveries: Promise<void>[] = [];

    if (legacySockets.length > 0) {
      deliveries.push(this.broadcastFormat(state, true, legacySockets));
    }
    if (condensedSockets.length > 0) {
      deliveries.push(this.broadcastFormat(state, false, condensedSockets));
    }

    const results = await Promise.allSettled(deliveries);
    const errors = results.flatMap((result) => {
      if (result.status !== "rejected") {
        return [];
      }

      return [result.reason instanceof Error ? result.reason : new Error(String(result.reason))];
    });
    for (const error of errors) {
      this.logService.error("LiveTracker: WebSocket format delivery failed", new Map([["error", String(error)]]));
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to broadcast live tracker state to all socket formats");
    }
  }

  private async broadcastFormat(
    state: LiveTrackerState,
    includeRawMatches: boolean,
    recipients: readonly WebSocket[],
  ): Promise<void> {
    const message = await this.stateMessage(state, includeRawMatches);
    if (state.status !== "stopped" && this.disposedSessions.has(state.startTime)) {
      return;
    }
    this.webSocketAdapter.broadcast(this.state, message, recipients);
  }

  private async stateMessage(state: LiveTrackerState, includeRawMatches: boolean): Promise<string> {
    const data = await this.stateToContractData(state, includeRawMatches);
    return JSON.stringify({
      type: "state",
      data,
      timestamp: new Date().toISOString(),
    });
  }

  private async stateToContractData(state: LiveTrackerState, includeRawMatches = true): Promise<LiveTrackerStateData> {
    const displayState = this.getDisplayState(state);
    const guild = await this.discordService.getGuild(state.guildId);
    let rawMatches: Record<string, MatchStats>;
    try {
      rawMatches = await this.loadMatchesFromKV(state.matchIds);
    } catch (error) {
      if (includeRawMatches) {
        throw error;
      }
      Sentry.captureException(error);
      rawMatches = {};
    }
    const matchSummaries = includeRawMatches
      ? Object.values(state.discoveredMatches)
      : await this.matchSummariesWithGameInfo(state, rawMatches);

    return {
      type: "neatqueue",
      guildId: state.guildId,
      guildName: guild.name,
      guildIcon: guild.icon != null ? this.discordService.getGuildIconUrl(guild.id, guild.icon) : null,
      channelId: state.channelId,
      queueNumber: state.queueNumber,
      status: state.status,
      players: Object.values(state.players).map((player) => ({
        id: player.user.id,
        discordUsername: player.nick ?? player.user.global_name ?? player.user.username,
      })),
      teams: displayState.teams,
      substitutions: displayState.substitutions.map((sub) => ({
        playerOutId: sub.playerOutId,
        playerInId: sub.playerInId,
        teamIndex: sub.teamIndex,
        teamName: sub.teamName,
        timestamp: sub.timestamp,
      })),
      matchSummaries,
      plannedMaps: await this.getPlannedMaps(),
      seriesScore: state.seriesScore,
      configuredScores: getConfiguredScores(state, rawMatches),
      lastUpdateTime: state.lastUpdateTime,
      seriesStartedAt: state.startTime,
      playersAssociationData: state.playersAssociationData,
      rawMatches: includeRawMatches ? rawMatches : {},
    };
  }

  private async matchSummariesWithGameInfo(
    state: LiveTrackerState,
    rawMatches: Record<string, MatchStats>,
  ): Promise<LiveTrackerMatchSummary[]> {
    return await Promise.all(
      Object.values(state.discoveredMatches).map(async (summary) => {
        if (summary.gameInfo != null) {
          return summary;
        }

        const match =
          rawMatches[summary.matchId] ??
          (await this.env.APP_DATA.get<MatchStats>(`live-tracker-match:${summary.matchId}`, "json"));
        if (match == null) {
          return summary;
        }

        return {
          ...summary,
          gameInfo: {
            mapAssetId: match.MatchInfo.MapVariant.AssetId,
            mapVersionId: match.MatchInfo.MapVariant.VersionId,
            gameVariantCategory: match.MatchInfo.GameVariantCategory,
          },
        };
      }),
    );
  }

  /**
   * Centralized disposal method for all tracker termination scenarios.
   * Ensures WebSocket clients are notified, resources are cleaned up, and storage is deleted.
   */
  private async dispose(
    trackerState: LiveTrackerState,
    reason: string,
    completion?: LiveTrackerCompletion,
  ): Promise<void> {
    if (this.disposal != null) {
      await this.disposal;
      return;
    }
    const disposal = this.disposeSession(trackerState, reason, completion);
    this.disposal = disposal;
    try {
      await disposal;
    } finally {
      this.disposal = null;
    }
  }

  private async disposeSession(
    trackerState: LiveTrackerState,
    reason: string,
    completion?: LiveTrackerCompletion,
  ): Promise<void> {
    const current = await this.getState();
    if (current?.startTime !== trackerState.startTime) {
      return;
    }
    this.logService.info(
      "LiveTracker: Disposing tracker",
      new Map([
        ["reason", reason],
        ["webSocketClients", this.state.getWebSockets().length.toString()],
      ]),
    );

    this.disposedSessions.add(trackerState.startTime);
    const terminal = await this.state.storage.transaction(async (transaction) => {
      const state = await transaction.get<LiveTrackerState>("trackerState");
      if (state?.startTime !== trackerState.startTime) {
        return null;
      }
      this.mergeTerminatingDiscoveries(state, trackerState);
      state.status = "stopped";
      const finalCompletion =
        completion == null
          ? undefined
          : {
              ...completion,
              knownResultsIncomplete:
                completion.knownResultsIncomplete || state.matchIds.some((id) => !completion.matchIds.includes(id)),
            };
      if (completion != null) {
        const hasCompletionOnlyMatches = completion.matchIds.some((id) => !state.matchIds.includes(id));
        state.matchIds = [...new Set([...state.matchIds, ...completion.matchIds])];
        if (hasCompletionOnlyMatches) {
          await this.recomputeSeriesScoreBestEffort(state);
        }
      }
      const delivery = await this.getObserverTerminal(transaction, state, finalCompletion);
      await transaction.put("trackerState", state);
      const followers = await transaction.get<ObserverFollowers>(OBSERVER_FOLLOWERS_KEY);
      if (followers?.startedAt === state.startTime) {
        await transaction.delete(OBSERVER_FOLLOWERS_KEY);
      }
      return { state, delivery };
    });
    if (terminal == null) {
      return;
    }
    await this.broadcastStopMessage(terminal.state);
    if (terminal.delivery != null) {
      await this.deliverObserverTerminal(terminal.delivery);
    }

    try {
      await this.resetChannelName(trackerState);
    } catch (error) {
      this.logService.info(
        "LiveTracker: Failed to reset channel name during disposal",
        new Map([["error", String(error)]]),
      );
    }

    await this.state.storage.transaction(async (transaction) => {
      const currentState = await transaction.get<LiveTrackerState>("trackerState");
      if (currentState?.startTime !== trackerState.startTime) {
        return;
      }
      await transaction.delete(["trackerState", "plannedMaps", "mapsCleared", OBSERVER_FOLLOWERS_KEY]);
      await transaction.deleteAlarm();
    });
  }

  private mergeTerminatingDiscoveries(state: LiveTrackerState, terminatingState: LiveTrackerState): void {
    const persistedMatchIds = new Set(state.matchIds);
    const terminatingMatchIds = new Set(terminatingState.matchIds);
    const hasNewMatches = terminatingState.matchIds.some((matchId) => !persistedMatchIds.has(matchId));
    const hasPersistedOnlyMatches = state.matchIds.some((matchId) => !terminatingMatchIds.has(matchId));
    state.matchIds = [...new Set([...terminatingState.matchIds, ...state.matchIds])];
    state.discoveredMatches = { ...terminatingState.discoveredMatches, ...state.discoveredMatches };
    if (hasPersistedOnlyMatches) {
      if (hasNewMatches || terminatingState.seriesScore == null) {
        state.seriesScore = null;
      }
    } else {
      state.seriesScore = terminatingState.seriesScore;
      this.mergeTerminatingMatchScores(state, terminatingState);
    }

    for (const [playerId, terminatingCapture] of Object.entries(terminatingState.playersAssociationData)) {
      const persistedCapture = state.playersAssociationData[playerId];
      if (
        terminatingCapture.xboxId == null ||
        terminatingCapture.xboxId === "" ||
        (persistedCapture?.xboxId != null && persistedCapture.xboxId !== "")
      ) {
        continue;
      }
      state.playersAssociationData[playerId] = {
        ...(persistedCapture ?? terminatingCapture),
        xboxId: terminatingCapture.xboxId,
        gamertag: persistedCapture?.gamertag ?? terminatingCapture.gamertag,
      };
    }
  }

  private mergeTerminatingMatchScores(state: LiveTrackerState, terminatingState: LiveTrackerState): void {
    for (const matchId of state.matchIds) {
      const terminatingMatch = terminatingState.discoveredMatches[matchId];
      const persistedMatch = state.discoveredMatches[matchId];
      if (terminatingMatch == null || persistedMatch == null) {
        continue;
      }
      state.discoveredMatches[matchId] = {
        ...persistedMatch,
        gameScore: terminatingMatch.gameScore,
        gameSubScore: terminatingMatch.gameSubScore,
      };
    }
  }

  private async broadcastStopMessage(state: LiveTrackerState): Promise<void> {
    const clientCount = this.state.getWebSockets().length;
    this.logService.info(
      "Notifying WebSocket clients of tracker stop",
      new Map([["clientCount", clientCount.toString()]]),
    );

    if (clientCount === 0) {
      return;
    }

    try {
      // Send final state update with status='stopped' so the frontend receives complete state
      await this.broadcastStateUpdate(state);
    } catch (error) {
      this.logService.warn("LiveTracker: Failed to build stop message state", new Map([["error", String(error)]]));
    }

    this.webSocketAdapter.closeAll(this.state, 1000, "Tracker stopped");
  }
}

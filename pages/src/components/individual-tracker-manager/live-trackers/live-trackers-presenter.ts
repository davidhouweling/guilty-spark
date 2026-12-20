import type {
  Tracker,
  TrackerRuntimeState,
  TrackerStatus,
} from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import type { TrackerLiveView } from "@guilty-spark/shared/contracts/individual-tracker/view";
import { getDefaultSeriesGroupTitle } from "@guilty-spark/shared/individual-tracker/series-grouping";
import type {
  EditSeriesRequest,
  IndividualTrackerConnection,
  IndividualTrackerService,
  IndividualTrackerSubscription,
} from "../../../services/individual-tracker/types";
import type { IndividualTrackerViewService } from "../../../services/individual-tracker/view-types";
import { buildIndividualTrackerTrackerViewPath } from "../../individual-tracker/routes";
import type { MatchSelectionDialogState, ManualSeriesDialogState } from "../types";
import type { SeriesInitialData } from "../../individual-tracker/manual-series-dialog/manual-series-dialog-store";
import { getDefaultSeriesGroupSubtitle } from "../../individual-tracker/series-group-metadata";
import type { TrackerDisplayStatus, TrackerListItem, TrackerRowAction } from "../tracker-list/tracker-list";
import type { LiveTrackersStore } from "./live-trackers-store";
import type { LiveTrackersSnapshot, NeatQueuePresentationDialogProps } from "./types";

interface Config {
  readonly individualTrackerService: IndividualTrackerService;
  readonly individualTrackerViewService: IndividualTrackerViewService;
  readonly store: LiveTrackersStore;
  readonly confirmDelete?: ((message: string) => boolean) | undefined;
  readonly navigateTo?: ((url: string) => void) | undefined;
}

const NON_LIVE_POLL_INTERVAL_MS = 30_000;

function findFallbackLiveTracker(trackers: readonly Tracker[]): Tracker | null {
  const currentLive = trackers.find((tracker) => tracker.isLive) ?? null;
  const currentLiveStopped = currentLive?.status === "stopped";

  if (currentLive != null && !currentLiveStopped) {
    return currentLive;
  }

  const fallback = trackers.find(
    (tracker) => tracker.type === "user" && tracker.status === "active" && tracker.trackerId !== currentLive?.trackerId,
  );
  return fallback ?? null;
}

function toOverrideOrNull(value: string, defaultValue: string): string | null {
  const normalizedValue = value.trim();
  if (normalizedValue === "") {
    return null;
  }
  return normalizedValue === defaultValue ? null : normalizedValue;
}

function derivedStatus(status: TrackerStatus | undefined): TrackerDisplayStatus {
  if (status == null) {
    return "not-started";
  }
  return status;
}

export class LiveTrackersPresenter {
  private readonly config: Config;
  private isDisposed = false;
  private storeUnsubscribe: (() => void) | null = null;
  private connection: IndividualTrackerConnection | null = null;
  private connectionSubscription: IndividualTrackerSubscription | null = null;
  private statusSubscription: IndividualTrackerSubscription | null = null;
  private pollingInterval: ReturnType<typeof setInterval> | null = null;
  private pollingUserId: string | null = null;
  private liveConnectionKey: string | null = null;
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  private refreshInFlight = false;
  private refreshRequested = false;
  private refreshExecution: Promise<void> | null = null;
  private pollEpoch = 0;
  private pollSequence = 0;
  private lastAcceptedPoll = 0;
  private activeLiveView: TrackerLiveView | null = null;
  private explicitlyLiveTrackerId: string | null = null;
  private presentationDialogLoadSeq = 0;

  public constructor(config: Config) {
    this.config = config;
  }

  public start(): void {
    this.isDisposed = false;
    this.storeUnsubscribe = this.subscribe(() => {
      this.syncRuntimeDependencies();
    });
    this.syncRuntimeDependencies();
  }

  public dispose(): void {
    this.isDisposed = true;
    this.pollEpoch++;
    this.presentationDialogLoadSeq++;
    this.storeUnsubscribe?.();
    this.storeUnsubscribe = null;
    this.teardownConnection();
    this.teardownPolling();
    if (this.reconnectTimeout != null) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
  }

  public subscribe(listener: () => void): () => void {
    this.config.store.subscribers.add(listener);
    return (): void => {
      this.config.store.subscribers.delete(listener);
    };
  }

  public getSnapshot(): LiveTrackersSnapshot {
    return this.config.store.snapshot;
  }

  public setSessionContext(userId: string, xboxGamertag: string | null, xboxXuid: string | null): void {
    this.updateSnapshot((s) => ({ ...s, userId, xboxGamertag, xboxXuid }));
    void this.refresh();
  }

  public resetForUnauthenticated(): void {
    this.pollEpoch++;
    this.presentationDialogLoadSeq++;
    this.explicitlyLiveTrackerId = null;
    this.updateSnapshot((s) => ({
      ...s,
      userId: null,
      xboxGamertag: null,
      xboxXuid: null,
      activeTracker: null,
      runningTrackers: [],
      trackerStatuses: {},
      busy: false,
      errorMessage: null,
      isAddDialogOpen: false,
      matchSelectionDialogState: null,
      manualSeriesDialogState: null,
      neatQueuePresentationDialogState: null,
    }));
  }

  public openAddDialog(): void {
    this.updateSnapshot((s) => ({ ...s, isAddDialogOpen: true, startWarning: null }));
  }

  public handleUnconfirmedStartClosed(): void {
    this.updateSnapshot((s) => ({
      ...s,
      startWarning: "The tracker may have started. Inspect existing trackers before trying again.",
    }));
    void this.refresh();
  }

  public closeAddDialog(): void {
    this.updateSnapshot((s) => (s.busy ? s : { ...s, isAddDialogOpen: false }));
  }

  public closeMatchSelectionDialog(): void {
    this.updateSnapshot((s) => (s.busy ? s : { ...s, matchSelectionDialogState: null }));
  }

  public closeManualSeriesDialog(): void {
    this.updateSnapshot((s) => (s.busy ? s : { ...s, manualSeriesDialogState: null }));
  }

  public closeNeatQueuePresentationDialog(): void {
    if (this.getSnapshot().neatQueuePresentationDialogState?.isSaving === true) {
      return;
    }
    this.presentationDialogLoadSeq++;
    this.updateSnapshot((s) => ({ ...s, neatQueuePresentationDialogState: null }));
  }

  public updateNeatQueueTitle(value: string): void {
    this.updatePresentationDialog((state) => ({
      ...state,
      title: value,
      titleChanged: value !== state.initialTitle,
      resetTitle: false,
    }));
  }

  public resetNeatQueueTitle(): void {
    this.updatePresentationDialog((state) => ({ ...state, title: "", titleChanged: false, resetTitle: true }));
  }

  public updateNeatQueueSubtitle(value: string): void {
    this.updatePresentationDialog((state) => ({
      ...state,
      subtitle: value,
      subtitleChanged: value !== state.initialSubtitle,
      resetSubtitle: false,
    }));
  }

  public resetNeatQueueSubtitle(): void {
    this.updatePresentationDialog((state) => ({ ...state, subtitle: "", subtitleChanged: false, resetSubtitle: true }));
  }

  public updateNeatQueueTeamName(teamId: number, value: string): void {
    this.updatePresentationDialog((state) => ({
      ...state,
      teams: state.teams.map((team) => (team.id === teamId ? { ...team, name: value, isReset: false } : team)),
    }));
  }

  public resetNeatQueueTeamName(teamId: number): void {
    this.updatePresentationDialog((state) => ({
      ...state,
      teams: state.teams.map((team) => (team.id === teamId ? { ...team, name: "", isReset: true } : team)),
    }));
  }

  public updateNeatQueueTeamColor(teamId: number, color: string | null): void {
    this.updatePresentationDialog((state) => ({
      ...state,
      teams: state.teams.map((team) => (team.id === teamId ? { ...team, color } : team)),
    }));
  }

  public openNeatQueuePresentationDialog(trackerId: string, trackerLabel: string): void {
    const requestSeq = ++this.presentationDialogLoadSeq;
    this.updateSnapshot((snapshot) => ({
      ...snapshot,
      neatQueuePresentationDialogState: {
        trackerId,
        trackerLabel,
        isLoading: true,
        isSaving: false,
        activeSeriesContext: null,
        title: "",
        initialTitle: "",
        titleChanged: false,
        resetTitle: false,
        subtitle: "",
        initialSubtitle: "",
        subtitleChanged: false,
        resetSubtitle: false,
        teams: [],
        errorMessage: null,
      },
    }));
    void this.loadNeatQueuePresentationAsync(trackerId, requestSeq);
  }

  public saveNeatQueuePresentation(): void {
    const state = this.getSnapshot().neatQueuePresentationDialogState;
    if (state == null || !this.canSavePresentation(state)) {
      return;
    }

    const teamNames = state.teams
      .filter((team) => team.isReset || team.name !== team.initialName)
      .map((team) => ({ id: team.id, name: team.isReset ? null : team.name }));
    const teamColors = state.teams
      .filter((team) => team.color !== team.initialColor)
      .map((team) => ({ id: team.id, color: team.color }));
    const request: EditSeriesRequest = {
      ...(state.resetTitle ? { titleOverride: null } : state.titleChanged ? { titleOverride: state.title } : {}),
      ...(state.resetSubtitle
        ? { subtitleOverride: null }
        : state.subtitleChanged
          ? { subtitleOverride: state.subtitle }
          : {}),
      ...(teamNames.length > 0 ? { teamNames } : {}),
      ...(teamColors.length > 0 ? { teamColors } : {}),
    };
    const requestSeq = this.presentationDialogLoadSeq;
    this.updatePresentationDialog((current) => ({ ...current, isSaving: true, errorMessage: null }));
    void this.saveNeatQueuePresentationAsync(state.trackerId, request, requestSeq);
  }

  private async loadNeatQueuePresentationAsync(trackerId: string, requestSeq: number): Promise<void> {
    try {
      const { view } = await this.config.individualTrackerViewService.getView(trackerId);
      if (requestSeq !== this.presentationDialogLoadSeq) {
        return;
      }
      const context = view.activeSeriesContext;
      if (context == null) {
        this.updatePresentationDialog((state) => ({
          ...state,
          isLoading: false,
          errorMessage: "There is no active NeatQueue series to customize.",
        }));
        return;
      }
      this.updatePresentationDialog((state) => ({
        ...state,
        isLoading: false,
        activeSeriesContext: context,
        title: context.title,
        initialTitle: context.title,
        subtitle: context.subtitle ?? "",
        initialSubtitle: context.subtitle ?? "",
        teams: context.teams.map((team) => ({
          id: team.id,
          name: team.name,
          initialName: team.name,
          isReset: false,
          color: team.color ?? null,
          initialColor: team.color ?? null,
        })),
      }));
    } catch (error) {
      if (requestSeq !== this.presentationDialogLoadSeq) {
        return;
      }
      this.updatePresentationDialog((state) => ({
        ...state,
        isLoading: false,
        errorMessage: error instanceof Error ? error.message : "Failed to load NeatQueue presentation.",
      }));
    }
  }

  private async saveNeatQueuePresentationAsync(
    trackerId: string,
    request: EditSeriesRequest,
    requestSeq: number,
  ): Promise<void> {
    try {
      await this.config.individualTrackerService.editSeries(trackerId, request);
      if (requestSeq !== this.presentationDialogLoadSeq) {
        return;
      }
      this.presentationDialogLoadSeq++;
      this.updateSnapshot((snapshot) => ({ ...snapshot, neatQueuePresentationDialogState: null }));
      void this.refresh();
    } catch (error) {
      if (requestSeq !== this.presentationDialogLoadSeq) {
        return;
      }
      this.updatePresentationDialog((state) => ({
        ...state,
        isSaving: false,
        errorMessage: error instanceof Error ? error.message : "Failed to save NeatQueue presentation.",
      }));
    }
  }

  private updatePresentationDialog(
    updater: (
      state: NonNullable<LiveTrackersSnapshot["neatQueuePresentationDialogState"]>,
    ) => NonNullable<LiveTrackersSnapshot["neatQueuePresentationDialogState"]>,
  ): void {
    this.updateSnapshot((snapshot) => {
      const state = snapshot.neatQueuePresentationDialogState;
      return state == null ? snapshot : { ...snapshot, neatQueuePresentationDialogState: updater(state) };
    });
  }

  private hasPresentationChanges(
    state: NonNullable<LiveTrackersSnapshot["neatQueuePresentationDialogState"]>,
  ): boolean {
    return (
      state.titleChanged ||
      state.resetTitle ||
      state.subtitleChanged ||
      state.resetSubtitle ||
      state.teams.some((team) => team.isReset || team.name !== team.initialName || team.color !== team.initialColor)
    );
  }

  private canSavePresentation(state: NonNullable<LiveTrackersSnapshot["neatQueuePresentationDialogState"]>): boolean {
    return (
      !state.isLoading && !state.isSaving && state.activeSeriesContext != null && this.hasPresentationChanges(state)
    );
  }

  public getNeatQueuePresentationDialog(): NeatQueuePresentationDialogProps | null {
    const state = this.getSnapshot().neatQueuePresentationDialogState;
    if (state == null) {
      return null;
    }
    return {
      trackerLabel: state.trackerLabel,
      isLoading: state.isLoading,
      isSaving: state.isSaving,
      isDisabled: state.isLoading || state.isSaving,
      canSave: this.canSavePresentation(state),
      hasActiveSeries: state.activeSeriesContext != null,
      title: state.title,
      subtitle: state.subtitle,
      teams: state.teams,
      errorMessage: state.errorMessage,
    };
  }

  public getTrackerItems(): readonly TrackerListItem[] {
    const snapshot = this.getSnapshot();
    const rows: TrackerListItem[] = [];

    const pinnedRuntimeTracker =
      snapshot.xboxGamertag == null
        ? null
        : (snapshot.runningTrackers.find(
            (t) =>
              t.type === "user" &&
              (snapshot.xboxXuid != null
                ? t.xuid === snapshot.xboxXuid
                : t.gamertag.toLowerCase() === snapshot.xboxGamertag?.toLowerCase()),
          ) ?? null);

    if (snapshot.xboxGamertag != null) {
      const pinnedState =
        pinnedRuntimeTracker != null ? (snapshot.trackerStatuses[pinnedRuntimeTracker.trackerId] ?? null) : null;
      rows.push({
        type: "user",
        trackerId: pinnedRuntimeTracker?.trackerId ?? null,
        label: snapshot.xboxGamertag,
        xuid: pinnedRuntimeTracker?.type === "user" ? pinnedRuntimeTracker.xuid : snapshot.xboxXuid,
        status: pinnedState != null ? derivedStatus(pinnedState.status) : "not-started",
        isLive: pinnedRuntimeTracker != null && pinnedRuntimeTracker.trackerId === snapshot.activeTracker?.trackerId,
        isPinned: true,
        hasActiveSeries: pinnedState?.hasActiveSeries ?? false,
      });
    }

    for (const tracker of snapshot.runningTrackers) {
      if (pinnedRuntimeTracker?.trackerId === tracker.trackerId) {
        continue;
      }
      const trackerState = snapshot.trackerStatuses[tracker.trackerId] ?? null;
      rows.push({
        type: tracker.type,
        trackerId: tracker.trackerId,
        label: tracker.type === "user" ? tracker.gamertag : tracker.title,
        xuid: tracker.type === "user" ? tracker.xuid : null,
        status: trackerState != null ? derivedStatus(trackerState.status) : "stopped",
        isLive: tracker.isLive || tracker.trackerId === snapshot.activeTracker?.trackerId,
        isPinned: false,
        hasActiveSeries: trackerState?.hasActiveSeries ?? false,
      });
    }

    return rows;
  }

  public getActions(item: TrackerListItem): readonly TrackerRowAction[] {
    const snapshot = this.getSnapshot();
    const trackerItems = this.getTrackerItems();
    const { status, label, xuid, isLive, trackerId, isPinned } = item;
    const actions: TrackerRowAction[] = [];

    // Primary action logic
    if (item.type === "user" && (status === "not-started" || status === "stopped") && label !== "" && xuid != null) {
      actions.push({
        label: "Start tracker",
        primary: true,
        disabled: snapshot.busy,
        loading: snapshot.busy,
        onClick: (): void => {
          void this.startTracker(label, xuid);
        },
      });
    }

    if (item.type === "user" && status === "active" && trackerId != null) {
      actions.push({
        label: "Refresh",
        primary: true,
        disabled: snapshot.busy,
        loading: snapshot.busy,
        onClick: (): void => {
          void this.refreshTrackerAsync(trackerId);
        },
      });
    }

    if (item.type === "neatqueue" && item.hasActiveSeries && trackerId != null) {
      actions.push({
        label: "Customize presentation",
        disabled: snapshot.busy,
        onClick: (): void => {
          this.openNeatQueuePresentationDialog(trackerId, label);
        },
      });
    }

    // Secondary actions
    if (
      (item.type !== "user" || status === "active") &&
      trackerId !== this.explicitlyLiveTrackerId &&
      (item.type === "neatqueue" || trackerItems.length > 1 || isLive)
    ) {
      actions.push({
        label: "Set as live",
        disabled: snapshot.busy || trackerId == null,
        onClick: (): void => {
          if (trackerId != null) {
            void this.selectLiveTracker(trackerId, item.type);
          }
        },
      });
    }

    if (trackerId != null) {
      actions.push({
        label: "View tracker",
        onClick: (): void => {
          this.navigateTo(buildIndividualTrackerTrackerViewPath(trackerId));
        },
      });
    }

    if (item.type === "user" && status === "active" && trackerId != null) {
      actions.push({
        label: "Match selection",
        disabled: snapshot.busy,
        onClick: (): void => {
          this.openGameSelection(item);
        },
      });
      const liveViewForItem = this.activeLiveView?.trackerId === item.trackerId ? this.activeLiveView : null;
      if (item.hasActiveSeries) {
        const hasSeriesContext = liveViewForItem?.activeSeriesContext != null;
        actions.push({
          label: "Edit series",
          disabled: snapshot.busy || !hasSeriesContext,
          onClick: (): void => {
            this.openManualSeriesDialog(item);
          },
        });
      } else {
        if (liveViewForItem?.hasRecentCompletedSeries === true) {
          actions.push({
            label: "Resume series",
            disabled: snapshot.busy,
            onClick: (): void => {
              void this.resumeSeries(trackerId);
            },
          });
        }
        actions.push({
          label: "Start series",
          disabled: snapshot.busy,
          onClick: (): void => {
            this.openManualSeriesDialog(item);
          },
        });
      }
    }

    if (item.type === "user" && (status === "active" || status === "paused")) {
      if (item.hasActiveSeries) {
        actions.push({
          label: "End series",
          disabled: snapshot.busy || trackerId == null,
          onClick: (): void => {
            if (trackerId != null) {
              void this.endSeries(trackerId);
            }
          },
        });
      }
      actions.push({
        label: "Stop tracker",
        disabled: snapshot.busy || trackerId == null,
        onClick: (): void => {
          if (trackerId != null) {
            void this.stopTracker(trackerId);
          }
        },
      });
    }

    if (!isPinned) {
      actions.push({
        label: item.type === "neatqueue" ? "Remove source" : "Delete tracker",
        destructive: true,
        disabled: snapshot.busy || trackerId == null,
        onClick: (): void => {
          if (trackerId != null) {
            void this.deleteTracker(trackerId, item.type, label);
          }
        },
      });
    }

    return actions;
  }

  public async refresh(): Promise<void> {
    this.pollEpoch++;
    this.refreshRequested = true;
    if (this.refreshExecution != null) {
      await this.refreshExecution;
      return;
    }

    this.refreshExecution = this.runRefreshLoop();
    try {
      await this.refreshExecution;
    } finally {
      this.refreshExecution = null;
    }
  }

  private async runRefreshLoop(): Promise<void> {
    while (this.refreshRequested && !this.isDisposed) {
      this.refreshRequested = false;

      const snapshot = this.getSnapshot();
      if (snapshot.userId == null) {
        this.resetForUnauthenticated();
        continue;
      }

      this.refreshInFlight = true;
      try {
        const { trackers } = await this.config.individualTrackerService.listTrackers();
        const liveTracker = findFallbackLiveTracker(trackers);
        this.explicitlyLiveTrackerId = trackers.find((tracker) => tracker.isLive)?.trackerId ?? null;

        this.updateSnapshot((current) => ({
          ...current,
          activeTracker: liveTracker?.state ?? null,
          runningTrackers: trackers,
          trackerStatuses: Object.fromEntries<TrackerRuntimeState | null>(
            trackers.map((t) => [t.trackerId, t.state ?? null]),
          ),
        }));
      } catch (error) {
        this.updateSnapshot((current) => ({
          ...current,
          errorMessage: error instanceof Error ? error.message : "Failed to load individual tracker.",
        }));
      } finally {
        this.refreshInFlight = false;
        this.pollEpoch++;
      }
    }
  }

  private updateSnapshot(updater: (snapshot: LiveTrackersSnapshot) => LiveTrackersSnapshot): void {
    if (this.isDisposed) {
      return;
    }
    this.config.store.snapshot = updater(this.config.store.snapshot);
    for (const subscriber of this.config.store.subscribers) {
      subscriber();
    }
  }

  private navigateTo(url: string): void {
    if (this.config.navigateTo != null) {
      this.config.navigateTo(url);
      return;
    }
    window.location.assign(`/individual-tracker${url}`);
  }

  private syncRuntimeDependencies(): void {
    if (this.isDisposed) {
      return;
    }

    const snapshot = this.getSnapshot();
    const nextConnectionKey =
      snapshot.userId != null && snapshot.activeTracker != null
        ? `${snapshot.userId}:${snapshot.activeTracker.trackerId}`
        : null;

    if (nextConnectionKey !== this.liveConnectionKey) {
      this.teardownConnection();
      // Don't reconnect while a backoff timer is pending — it will call syncRuntimeDependencies
      // itself when it fires.
      if (snapshot.userId != null && snapshot.activeTracker != null && this.reconnectTimeout == null) {
        this.setupConnection(snapshot.userId, snapshot.activeTracker.trackerId);
      }
    }

    if (snapshot.userId !== this.pollingUserId) {
      this.teardownPolling();
      if (snapshot.userId != null) {
        this.setupPolling(snapshot.userId);
      }
    }
  }

  private setupConnection(userId: string, trackerId: string): void {
    this.liveConnectionKey = `${userId}:${trackerId}`;
    this.connection = this.config.individualTrackerService.connectToTracker(userId, trackerId);

    this.connectionSubscription = this.connection.subscribe((view) => {
      this.activeLiveView = view;
      this.updateSnapshot((snapshot) => {
        const existing = snapshot.trackerStatuses[view.trackerId];
        if (existing == null) {
          return snapshot;
        }
        const updated = { ...existing, status: view.status };
        return {
          ...snapshot,
          activeTracker: snapshot.activeTracker?.trackerId === view.trackerId ? updated : snapshot.activeTracker,
          trackerStatuses: { ...snapshot.trackerStatuses, [view.trackerId]: updated },
        };
      });
    });

    this.statusSubscription = this.connection.subscribeStatus((status) => {
      if (status === "error" || status === "disconnected") {
        this.liveConnectionKey = null;
        this.teardownConnection();
        if (this.reconnectTimeout != null) {
          clearTimeout(this.reconnectTimeout);
        }
        this.reconnectTimeout = setTimeout(() => {
          this.reconnectTimeout = null;
          if (!this.isDisposed) {
            this.syncRuntimeDependencies();
          }
        }, 3000);
        return;
      }
      if (status === "not_found") {
        this.liveConnectionKey = null;
        this.teardownConnection();
        void this.refresh();
        return;
      }
      if (status !== "stopped") {
        return;
      }
      // Null activeTracker immediately, then refresh to allow fallback live selection.
      this.updateSnapshot((snapshot) => {
        const existing = snapshot.trackerStatuses[trackerId] ?? null;
        return {
          ...snapshot,
          activeTracker: null,
          trackerStatuses:
            existing == null
              ? snapshot.trackerStatuses
              : { ...snapshot.trackerStatuses, [trackerId]: { ...existing, status: "stopped" as TrackerStatus } },
        };
      });
      void this.refresh();
    });
  }

  private teardownConnection(): void {
    this.connectionSubscription?.unsubscribe();
    this.connectionSubscription = null;
    this.statusSubscription?.unsubscribe();
    this.statusSubscription = null;
    this.connection?.disconnect();
    this.connection = null;
    this.liveConnectionKey = null;
    this.activeLiveView = null;
  }

  private setupPolling(userId: string): void {
    this.pollingUserId = userId;
    this.pollingInterval = setInterval(() => {
      void this.pollNonLiveTrackers();
    }, NON_LIVE_POLL_INTERVAL_MS);
  }

  private teardownPolling(): void {
    if (this.pollingInterval != null) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
    }
    this.pollingUserId = null;
  }

  private async pollNonLiveTrackers(): Promise<void> {
    const snapshot = this.getSnapshot();
    const activeId = snapshot.activeTracker?.trackerId ?? null;
    const hasNonLive = snapshot.runningTrackers.some((t) => t.trackerId !== activeId);
    if (!hasNonLive) {
      return;
    }

    const epoch = this.pollEpoch;
    const sequence = ++this.pollSequence;
    try {
      const response = await this.config.individualTrackerService.getTrackers();
      if (
        this.isDisposed ||
        this.getSnapshot().userId !== snapshot.userId ||
        epoch !== this.pollEpoch ||
        sequence < this.lastAcceptedPoll
      ) {
        return;
      }
      this.updateSnapshot((current) => {
        const liveId = current.activeTracker?.trackerId ?? null;
        const selected = this.refreshInFlight ? null : findFallbackLiveTracker(response.trackers);
        if (!this.refreshInFlight) {
          this.lastAcceptedPoll = sequence;
          this.explicitlyLiveTrackerId = response.trackers.find((tracker) => tracker.isLive)?.trackerId ?? null;
        }
        const mergedStatuses = { ...current.trackerStatuses };
        for (const [trackerId, status] of Object.entries(response.statuses)) {
          if (trackerId !== liveId || (!this.refreshInFlight && selected?.trackerId !== liveId)) {
            mergedStatuses[trackerId] = status;
          }
        }
        return {
          ...current,
          // Skip runningTrackers update when a refresh() is in-flight — its result is
          // authoritative and a stale poll response would resurrect deleted trackers.
          ...(this.refreshInFlight
            ? {}
            : {
                runningTrackers: response.trackers,
                activeTracker: selected?.trackerId === liveId ? current.activeTracker : (selected?.state ?? null),
              }),
          trackerStatuses: mergedStatuses,
        };
      });
    } catch {
      // polling failures are silent
    }
  }

  private async startTracker(gamertag: string, xuid: string): Promise<void> {
    this.updateSnapshot((s) => ({ ...s, busy: true, errorMessage: null }));
    try {
      await this.config.individualTrackerService.startTracker({ gamertag, xuid });
      await this.refresh();
    } catch (error) {
      this.updateSnapshot((s) => ({
        ...s,
        errorMessage: error instanceof Error ? error.message : "Failed to start tracker.",
      }));
    } finally {
      this.updateSnapshot((s) => ({ ...s, busy: false }));
    }
  }

  private async stopTracker(trackerId: string): Promise<void> {
    this.updateSnapshot((s) => ({ ...s, busy: true, errorMessage: null }));
    try {
      await this.config.individualTrackerService.stopTracker(trackerId);
      await this.refresh();
    } catch (error) {
      this.updateSnapshot((s) => ({
        ...s,
        errorMessage: error instanceof Error ? error.message : "Failed to stop tracker.",
      }));
    } finally {
      this.updateSnapshot((s) => ({ ...s, busy: false }));
    }
  }

  private async endSeries(trackerId: string): Promise<void> {
    this.updateSnapshot((s) => ({ ...s, busy: true, errorMessage: null }));
    try {
      await this.config.individualTrackerService.endSeries(trackerId);
      await this.refresh();
    } catch (error) {
      this.updateSnapshot((s) => ({
        ...s,
        errorMessage: error instanceof Error ? error.message : "Failed to end series.",
      }));
    } finally {
      this.updateSnapshot((s) => ({ ...s, busy: false }));
    }
  }

  private async refreshTrackerAsync(trackerId: string): Promise<void> {
    this.updateSnapshot((s) => ({ ...s, busy: true, errorMessage: null }));
    try {
      await this.config.individualTrackerService.refreshTracker(trackerId);
      await this.refresh();
    } catch (error) {
      this.updateSnapshot((s) => ({
        ...s,
        errorMessage: error instanceof Error ? error.message : "Failed to refresh tracker.",
      }));
    } finally {
      this.updateSnapshot((s) => ({ ...s, busy: false }));
    }
  }

  private async resumeSeries(trackerId: string): Promise<void> {
    this.updateSnapshot((s) => ({ ...s, busy: true, errorMessage: null }));
    try {
      await this.config.individualTrackerService.resumeSeries(trackerId);
      await this.refresh();
    } catch (error) {
      this.updateSnapshot((s) => ({
        ...s,
        errorMessage: error instanceof Error ? error.message : "Failed to resume series.",
      }));
    } finally {
      this.updateSnapshot((s) => ({ ...s, busy: false }));
    }
  }

  private async selectLiveTracker(trackerId: string, type: TrackerListItem["type"]): Promise<void> {
    this.updateSnapshot((s) => ({ ...s, busy: true, errorMessage: null }));
    try {
      if (type === "neatqueue") {
        await this.config.individualTrackerService.selectNeatQueueSource(trackerId);
      } else {
        await this.config.individualTrackerService.selectActive(trackerId);
      }
      await this.refresh();
    } catch (error) {
      this.updateSnapshot((s) => ({
        ...s,
        errorMessage: error instanceof Error ? error.message : "Failed to set live tracker.",
      }));
    } finally {
      this.updateSnapshot((s) => ({ ...s, busy: false }));
    }
  }

  private async deleteTracker(trackerId: string, type: TrackerListItem["type"], label: string): Promise<void> {
    const confirmDelete = this.config.confirmDelete ?? ((message: string): boolean => window.confirm(message));
    const confirmation =
      type === "neatqueue"
        ? `Remove ${label} from your trackers? This cannot be undone.`
        : "Delete this tracker? This cannot be undone.";
    if (!confirmDelete(confirmation)) {
      return;
    }

    this.updateSnapshot((s) => ({ ...s, busy: true, errorMessage: null }));
    try {
      if (type === "neatqueue") {
        await this.config.individualTrackerService.removeNeatQueueSource(trackerId);
      } else {
        await this.config.individualTrackerService.deleteTracker(trackerId);
      }
      this.updateSnapshot((s) => ({
        ...s,
        activeTracker: s.activeTracker?.trackerId === trackerId ? null : s.activeTracker,
      }));
      await this.refresh();
    } catch (error) {
      this.updateSnapshot((s) => ({
        ...s,
        errorMessage:
          error instanceof Error
            ? error.message
            : type === "neatqueue"
              ? "Failed to remove source tracker."
              : "Failed to delete tracker.",
      }));
    } finally {
      this.updateSnapshot((s) => ({ ...s, busy: false }));
    }
  }

  private openGameSelection(item: TrackerListItem): void {
    if (item.trackerId == null) {
      return;
    }
    const snapshot = this.getSnapshot();
    const trackerState = snapshot.trackerStatuses[item.trackerId] ?? null;
    if (trackerState == null || !("xuid" in trackerState) || typeof trackerState.xuid !== "string") {
      this.updateSnapshot((s) => ({ ...s, errorMessage: "Unable to load tracker state for match selection." }));
      return;
    }

    const liveView = this.activeLiveView?.trackerId === item.trackerId ? this.activeLiveView : null;
    const matchById = new Map((liveView?.matches ?? []).map((match) => [match.matchId, match]));
    const dialogState: MatchSelectionDialogState = {
      trackerId: item.trackerId,
      trackerLabel: item.label,
      xuid: trackerState.xuid,
      initialSelectedMatchIds: liveView?.matches.map((m) => m.matchId) ?? [],
      initialGroupings: liveView?.series.map((s) => s.matchIds) ?? [],
      initialSeriesGroups:
        liveView?.series.map((series) => {
          const groupEntries = series.matchIds
            .map((matchId) => matchById.get(matchId))
            .filter((match): match is NonNullable<typeof match> => match != null)
            .map((match) => ({
              startTimeIso: undefined,
              startTime: match.startTime,
              mapAssetId: match.mapAssetId,
              mapVersionId: match.mapVersionId,
              gameVariantCategory: match.gameVariantCategory,
              outcome: match.outcome,
            }));
          const defaultSubtitle = getDefaultSeriesGroupSubtitle(groupEntries);

          return {
            matchIds: series.matchIds,
            titleOverride: toOverrideOrNull(series.title, getDefaultSeriesGroupTitle()),
            subtitleOverride: toOverrideOrNull(series.subtitle, defaultSubtitle),
          };
        }) ?? [],
      ...(liveView?.searchStartTime !== undefined
        ? { searchStartTime: liveView.searchStartTime }
        : liveView?.matches != null && liveView.matches.length > 0
          ? { searchStartTime: liveView.matches[0]?.startTime }
          : {}),
      hasActiveSeriesWarning: item.hasActiveSeries,
    };
    this.updateSnapshot((s) => ({ ...s, matchSelectionDialogState: dialogState }));
  }

  private openManualSeriesDialog(item: TrackerListItem): void {
    if (item.trackerId == null) {
      return;
    }
    const liveView = this.activeLiveView?.trackerId === item.trackerId ? this.activeLiveView : null;
    const activeSeriesContext = liveView?.activeSeriesContext;
    if (item.hasActiveSeries && activeSeriesContext == null) {
      return;
    }
    const initialData: SeriesInitialData | undefined =
      activeSeriesContext != null
        ? {
            title: activeSeriesContext.title,
            subtitle: activeSeriesContext.subtitle ?? "",
            teams: activeSeriesContext.teams.map((t) => ({
              name: t.name,
              members: t.players.map((p) => p.gamertag ?? ""),
            })),
          }
        : undefined;
    const dialogState: ManualSeriesDialogState = {
      trackerId: item.trackerId,
      trackerLabel: item.label,
      initialData,
    };
    this.updateSnapshot((s) => ({ ...s, manualSeriesDialogState: dialogState }));
  }
}

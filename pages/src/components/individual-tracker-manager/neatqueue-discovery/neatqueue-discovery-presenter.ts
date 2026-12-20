import type { ActiveSeriesSummary } from "@guilty-spark/shared/contracts/neatqueue/active-series";
import type { Tracker } from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import type { NeatQueueDiscoveryConfig, NeatQueueDiscoverySeries, NeatQueueDiscoverySnapshot } from "./types";

function seriesKey(series: ActiveSeriesSummary): string {
  return `${series.guildId}:${series.queueNumber.toString()}:${series.trackerStartedAt}`;
}

function isFollowed(series: ActiveSeriesSummary, trackers: readonly Tracker[]): boolean {
  return trackers.some(
    (tracker) =>
      tracker.type === "neatqueue" &&
      tracker.source.guildId === series.guildId &&
      tracker.source.queueNumber === series.queueNumber &&
      tracker.source.startedAt === series.trackerStartedAt,
  );
}

function toDiscoverySeries(
  series: readonly ActiveSeriesSummary[],
  trackers: readonly Tracker[],
): readonly NeatQueueDiscoverySeries[] {
  return series.map((item) => ({
    ...item,
    key: seriesKey(item),
    isFollowed: isFollowed(item, trackers),
  }));
}

export class NeatQueueDiscoveryPresenter {
  private readonly config: NeatQueueDiscoveryConfig;
  private isDisposed = false;
  private requestSequence = 0;

  public constructor(config: NeatQueueDiscoveryConfig) {
    this.config = config;
  }

  public start(): void {
    this.isDisposed = false;
  }

  public dispose(): void {
    this.isDisposed = true;
    this.requestSequence++;
  }

  public subscribe(listener: () => void): () => void {
    this.config.store.subscribers.add(listener);
    return (): void => {
      this.config.store.subscribers.delete(listener);
    };
  }

  public getSnapshot(): NeatQueueDiscoverySnapshot {
    return this.config.store.snapshot;
  }

  public open(): void {
    const requestSequence = ++this.requestSequence;
    this.updateSnapshot((snapshot) => ({
      ...snapshot,
      isOpen: true,
      isLoading: true,
      series: [],
      errorMessage: null,
      successMessage: null,
    }));
    void this.loadSeriesAsync(requestSequence);
  }

  public close(): void {
    this.requestSequence++;
    this.updateSnapshot((snapshot) => ({
      ...snapshot,
      isOpen: false,
      isLoading: false,
      busySeriesKey: null,
    }));
  }

  public refresh(): void {
    if (!this.getSnapshot().isOpen || this.getSnapshot().busySeriesKey != null) {
      return;
    }
    const requestSequence = ++this.requestSequence;
    this.updateSnapshot((snapshot) => ({
      ...snapshot,
      isLoading: true,
      errorMessage: null,
      successMessage: null,
    }));
    void this.loadSeriesAsync(requestSequence);
  }

  public follow(series: NeatQueueDiscoverySeries): void {
    void this.followSeriesAsync(series);
  }

  private async loadSeriesAsync(requestSequence: number): Promise<void> {
    try {
      const [series, { trackers }] = await Promise.all([
        this.config.individualTrackerService.listActiveNeatQueueSeries(),
        this.config.individualTrackerService.listTrackers(),
      ]);
      if (!this.isCurrentRequest(requestSequence)) {
        return;
      }
      this.updateSnapshot((snapshot) => ({
        ...snapshot,
        isLoading: false,
        series: toDiscoverySeries(series, trackers),
      }));
    } catch (error) {
      if (!this.isCurrentRequest(requestSequence)) {
        return;
      }
      this.updateSnapshot((snapshot) => ({
        ...snapshot,
        isLoading: false,
        errorMessage: error instanceof Error ? error.message : "Failed to load active NeatQueue series.",
      }));
    }
  }

  private async followSeriesAsync(series: NeatQueueDiscoverySeries): Promise<void> {
    const state = this.getSnapshot();
    const currentSeries = state.series.find((item) => item.key === series.key);
    if (!state.isOpen || state.busySeriesKey != null || currentSeries == null || currentSeries.isFollowed) {
      return;
    }

    this.updateSnapshot((snapshot) => ({
      ...snapshot,
      busySeriesKey: series.key,
      errorMessage: null,
      successMessage: null,
    }));
    try {
      await this.config.individualTrackerService.followNeatQueueSeries({
        guildId: series.guildId,
        queueNumber: series.queueNumber,
        trackerStartedAt: series.trackerStartedAt,
      });
      await this.config.onFollowed();
      this.updateSnapshot((snapshot) => ({
        ...snapshot,
        series: snapshot.series.map((item) => (item.key === series.key ? { ...item, isFollowed: true } : item)),
        successMessage: `Now following ${series.title}.`,
      }));
    } catch (error) {
      this.updateSnapshot((snapshot) => ({
        ...snapshot,
        errorMessage: error instanceof Error ? error.message : "Failed to follow NeatQueue series.",
      }));
    } finally {
      this.updateSnapshot((snapshot) => ({ ...snapshot, busySeriesKey: null }));
    }
  }

  private isCurrentRequest(requestSequence: number): boolean {
    return !this.isDisposed && this.getSnapshot().isOpen && requestSequence === this.requestSequence;
  }

  private updateSnapshot(updater: (snapshot: NeatQueueDiscoverySnapshot) => NeatQueueDiscoverySnapshot): void {
    if (this.isDisposed) {
      return;
    }
    this.config.store.snapshot = updater(this.config.store.snapshot);
    for (const subscriber of this.config.store.subscribers) {
      subscriber();
    }
  }
}

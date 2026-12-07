import type { LivePreSeriesResponse } from "@guilty-spark/shared/contracts/stats/pre-series";
import type { LiveTrackerMessage } from "@guilty-spark/shared/live-tracker/types";
import type { CoreMatchDetail, SeriesDetailResponse } from "@guilty-spark/shared/contracts/stats/detail";
import type { LiveTrackerConnectionStatus } from "../../services/live-tracker/types";
import type { SeriesMatchAnalyticsById } from "../series-stats/types";
import { ComponentLoaderStatus } from "../component-loader/component-loader";
import type { LiveFullMatchState } from "./types";

export type LiveTrackerConnectionState = "idle" | LiveTrackerConnectionStatus;

export interface LiveTrackerParams {
  readonly type: "team";
  readonly server: string;
  readonly queue: string;
}

export type LiveMatchCoreState =
  | { readonly status: "pending" }
  | { readonly status: "covered" }
  | { readonly status: "error"; readonly message: string }
  | CoreMatchDetail;

export interface LiveTrackerSnapshot {
  readonly params: LiveTrackerParams;
  readonly connectionState: LiveTrackerConnectionState;
  readonly statusText: string;
  readonly lastStateMessage: LiveTrackerMessage | null;
  readonly hasConnection: boolean;
  readonly hasReceivedInitialData: boolean;
  readonly seriesDetail: SeriesDetailResponse | null;
  readonly seriesDetailStatus: ComponentLoaderStatus;
  readonly seriesDetailError: string | null;
  // Core results are match-local and never replace authoritative series detail.
  // Missing IDs are outside the snapshot (or loading is disabled); covered IDs have full detail.
  readonly matchCoreById: ReadonlyMap<string, LiveMatchCoreState>;
  readonly fullMatchById: ReadonlyMap<string, LiveFullMatchState>;
  readonly seriesAnalyticsByMatchId: SeriesMatchAnalyticsById;
  readonly livePreSeriesResponse: LivePreSeriesResponse | null;
  readonly livePreSeriesStatus: ComponentLoaderStatus;
  readonly livePreSeriesError: string | null;
}

export interface LiveTrackerStoreApi {
  getSnapshot(): LiveTrackerSnapshot;
  setSnapshot(next: LiveTrackerSnapshot): void;
}

export class LiveTrackerStore implements LiveTrackerStoreApi {
  private snapshot: LiveTrackerSnapshot;
  private readonly subscribers = new Set<() => void>();

  public constructor() {
    this.snapshot = {
      params: {
        type: "team",
        server: "",
        queue: "",
      },
      connectionState: "idle",
      statusText: "Waiting for query parameters",
      lastStateMessage: null,
      hasConnection: false,
      hasReceivedInitialData: false,
      seriesDetail: null,
      seriesDetailStatus: ComponentLoaderStatus.PENDING,
      seriesDetailError: null,
      matchCoreById: new Map(),
      fullMatchById: new Map(),
      seriesAnalyticsByMatchId: new Map(),
      livePreSeriesResponse: null,
      livePreSeriesStatus: ComponentLoaderStatus.PENDING,
      livePreSeriesError: null,
    };
  }

  public subscribe(listener: () => void): () => void {
    this.subscribers.add(listener);
    return (): void => {
      this.subscribers.delete(listener);
    };
  }

  public getSnapshot(): LiveTrackerSnapshot {
    return this.snapshot;
  }

  public setSnapshot(next: LiveTrackerSnapshot): void {
    this.snapshot = next;
    for (const subscriber of this.subscribers) {
      subscriber();
    }
  }
}

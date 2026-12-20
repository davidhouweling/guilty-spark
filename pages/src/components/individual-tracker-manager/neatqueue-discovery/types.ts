import type { ActiveSeriesSummary } from "@guilty-spark/shared/contracts/neatqueue/active-series";
import type { IndividualTrackerService } from "../../../services/individual-tracker/types";
import type { NeatQueueDiscoveryStore } from "./neatqueue-discovery-store";

export interface NeatQueueDiscoverySeries extends ActiveSeriesSummary {
  readonly key: string;
  readonly isFollowed: boolean;
}

export interface NeatQueueDiscoverySnapshot {
  readonly isOpen: boolean;
  readonly isLoading: boolean;
  readonly series: readonly NeatQueueDiscoverySeries[];
  readonly busySeriesKey: string | null;
  readonly errorMessage: string | null;
  readonly successMessage: string | null;
}

export interface NeatQueueDiscoveryController {
  start: () => void;
  dispose: () => void;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => NeatQueueDiscoverySnapshot;
  open: () => void;
  close: () => void;
  refresh: () => void;
  follow: (series: NeatQueueDiscoverySeries) => void;
}

export interface NeatQueueDiscoveryConfig {
  readonly individualTrackerService: IndividualTrackerService;
  readonly onFollowed: () => Promise<void>;
  readonly store: NeatQueueDiscoveryStore;
}

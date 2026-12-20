import type { NeatQueueDiscoverySnapshot } from "./types";

function createInitialSnapshot(): NeatQueueDiscoverySnapshot {
  return {
    isOpen: false,
    isLoading: false,
    series: [],
    busySeriesKey: null,
    errorMessage: null,
    successMessage: null,
  };
}

export class NeatQueueDiscoveryStore {
  public snapshot = createInitialSnapshot();
  public readonly subscribers = new Set<() => void>();
}

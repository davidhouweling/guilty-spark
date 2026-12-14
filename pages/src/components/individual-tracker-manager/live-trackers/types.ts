import type { TrackerRuntimeState } from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import type { TrackerReference } from "../../../services/individual-tracker/types";
import type { MatchSelectionDialogState, ManualSeriesDialogState } from "../types";
import type { LiveTrackersPresenter } from "./live-trackers-presenter";

export interface LiveTrackersSnapshot {
  readonly userId: string | null;
  readonly xboxGamertag: string | null;
  readonly xboxXuid: string | null;
  readonly activeTracker: TrackerRuntimeState | null;
  readonly runningTrackers: readonly TrackerReference[];
  readonly trackerStatuses: Readonly<Record<string, TrackerRuntimeState | null>>;
  readonly busy: boolean;
  readonly errorMessage: string | null;
  readonly startWarning: string | null;
  readonly isAddDialogOpen: boolean;
  readonly matchSelectionDialogState: MatchSelectionDialogState | null;
  readonly manualSeriesDialogState: ManualSeriesDialogState | null;
}

export interface LiveTrackersController {
  start: () => void;
  dispose: () => void;
  setSessionContext: (userId: string, xboxGamertag: string | null, xboxXuid: string | null) => void;
  resetForUnauthenticated: () => void;
  refresh: () => Promise<void>;
}

export interface LiveTrackersSectionController extends LiveTrackersController {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => LiveTrackersSnapshot;
  getTrackerItems: LiveTrackersPresenter["getTrackerItems"];
  getActions: LiveTrackersPresenter["getActions"];
  openAddDialog: LiveTrackersPresenter["openAddDialog"];
  closeAddDialog: LiveTrackersPresenter["closeAddDialog"];
  handleUnconfirmedStartClosed: LiveTrackersPresenter["handleUnconfirmedStartClosed"];
  closeMatchSelectionDialog: LiveTrackersPresenter["closeMatchSelectionDialog"];
  closeManualSeriesDialog: LiveTrackersPresenter["closeManualSeriesDialog"];
}

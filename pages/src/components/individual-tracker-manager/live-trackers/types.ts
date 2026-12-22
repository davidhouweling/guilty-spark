import type { TrackerRuntimeState } from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import type { TrackerActiveSeriesContext } from "@guilty-spark/shared/contracts/individual-tracker/view";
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
  readonly neatQueuePresentationDialogState: NeatQueuePresentationDialogState | null;
}

export interface NeatQueuePresentationTeam {
  readonly id: number;
  readonly name: string;
  readonly initialName: string;
  readonly isReset: boolean;
  readonly color: string | null;
  readonly initialColor: string | null;
}

export interface NeatQueuePresentationDialogState {
  readonly trackerId: string;
  readonly trackerLabel: string;
  readonly isLoading: boolean;
  readonly isSaving: boolean;
  readonly activeSeriesContext: TrackerActiveSeriesContext | null;
  readonly title: string;
  readonly initialTitle: string;
  readonly titleChanged: boolean;
  readonly resetTitle: boolean;
  readonly subtitle: string;
  readonly initialSubtitle: string;
  readonly subtitleChanged: boolean;
  readonly resetSubtitle: boolean;
  readonly teams: readonly NeatQueuePresentationTeam[];
  readonly errorMessage: string | null;
}

export interface NeatQueuePresentationDialogProps {
  readonly trackerLabel: string;
  readonly isLoading: boolean;
  readonly isSaving: boolean;
  readonly isDisabled: boolean;
  readonly canSave: boolean;
  readonly hasActiveSeries: boolean;
  readonly title: string;
  readonly subtitle: string;
  readonly teams: readonly { readonly id: number; readonly name: string; readonly color: string | null }[];
  readonly errorMessage: string | null;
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
  getNeatQueuePresentationDialog: LiveTrackersPresenter["getNeatQueuePresentationDialog"];
  openAddDialog: LiveTrackersPresenter["openAddDialog"];
  closeAddDialog: LiveTrackersPresenter["closeAddDialog"];
  handleUnconfirmedStartClosed: LiveTrackersPresenter["handleUnconfirmedStartClosed"];
  closeMatchSelectionDialog: LiveTrackersPresenter["closeMatchSelectionDialog"];
  closeManualSeriesDialog: LiveTrackersPresenter["closeManualSeriesDialog"];
  closeNeatQueuePresentationDialog: LiveTrackersPresenter["closeNeatQueuePresentationDialog"];
  updateNeatQueueTitle: LiveTrackersPresenter["updateNeatQueueTitle"];
  resetNeatQueueTitle: LiveTrackersPresenter["resetNeatQueueTitle"];
  updateNeatQueueSubtitle: LiveTrackersPresenter["updateNeatQueueSubtitle"];
  resetNeatQueueSubtitle: LiveTrackersPresenter["resetNeatQueueSubtitle"];
  updateNeatQueueTeamName: LiveTrackersPresenter["updateNeatQueueTeamName"];
  resetNeatQueueTeamName: LiveTrackersPresenter["resetNeatQueueTeamName"];
  updateNeatQueueTeamColor: LiveTrackersPresenter["updateNeatQueueTeamColor"];
  saveNeatQueuePresentation: LiveTrackersPresenter["saveNeatQueuePresentation"];
}

import type React from "react";
import { Alert } from "../../alert/alert";
import type { TrackerListItem, TrackerRowAction } from "../tracker-list/tracker-list";
import { TrackerList } from "../tracker-list/tracker-list";
import { LiveTrackersOnboarding } from "./live-trackers-onboarding";

interface LiveTrackersSectionViewProps {
  readonly errorMessage: string | null;
  readonly startWarning: string | null;
  readonly trackerItems: readonly TrackerListItem[];
  readonly getActions: (item: TrackerListItem) => readonly TrackerRowAction[];
  readonly onAddTracker: () => void;
  readonly onBrowseNeatQueue: () => void;
  readonly dialogs?: React.ReactNode;
}

export function LiveTrackersSectionView({
  errorMessage,
  startWarning,
  trackerItems,
  getActions,
  onAddTracker,
  onBrowseNeatQueue,
  dialogs,
}: LiveTrackersSectionViewProps): React.ReactElement {
  return (
    <>
      {errorMessage != null && <Alert variant="error">{errorMessage}</Alert>}
      {startWarning != null && <Alert variant="warning">{startWarning}</Alert>}
      <TrackerList
        items={trackerItems}
        getActions={getActions}
        onAddTracker={onAddTracker}
        onBrowseNeatQueue={onBrowseNeatQueue}
      />
      <LiveTrackersOnboarding />
      {dialogs}
    </>
  );
}

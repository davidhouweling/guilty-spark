import type { TrackerDirectory, TrackerDirectoryEntry } from "@guilty-spark/shared/contracts/individual-tracker/follow";
import type { UserTrackerExplicitSelection } from "./types";

function matchesSelection(tracker: TrackerDirectoryEntry, selection: UserTrackerExplicitSelection): boolean {
  if (selection?.type === "user") {
    return tracker.type === "user" && tracker.status !== "stopped" && tracker.trackerId === selection.run.trackerId;
  }
  return selection?.type === "neatqueue" && tracker.type === "neatqueue" && tracker.trackerId === selection.trackerId;
}

// The caller must provide a validated explicit selection, not a legacy flag or display fallback.
export function projectSelection(
  directory: TrackerDirectory,
  selection: UserTrackerExplicitSelection,
): TrackerDirectory {
  const selected = directory.trackers.find((tracker) => matchesSelection(tracker, selection));
  const fallback = directory.trackers.find((tracker) => tracker.type === "user" && tracker.status === "active");

  return {
    ...directory,
    trackers: directory.trackers.map((tracker) => ({ ...tracker, isLive: tracker === selected })),
    liveTrackerId:
      selection?.type === "neatqueue" ? selection.trackerId : (selected?.trackerId ?? fallback?.trackerId ?? null),
  };
}

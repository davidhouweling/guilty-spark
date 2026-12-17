import type { TrackerDirectory } from "@guilty-spark/shared/contracts/individual-tracker/follow";
import type { UserTrackerViewState } from "@guilty-spark/shared/contracts/durable-objects/user-tracker/management";
import type { UserTrackerState } from "@guilty-spark/shared/contracts/durable-objects/user-tracker/lifecycle";
import { withStreamerViewSettingsDefaults } from "@guilty-spark/shared/individual-tracker/streamer-view-settings";
import type { PlayerTrackerRun } from "../individual-tracker/types";

export interface UserTrackerInternalState {
  state: UserTrackerState | null;
  viewState: UserTrackerViewState | null;
}

export interface UserTrackerSourceCoordination {
  sourceTrackerIds: string[];
  // Null delegates selection to the existing player live/first-active fallback.
  selectedSourceTrackerId: string | null;
  selectedPlayerRun?: PlayerTrackerRun | undefined;
}

export type UserTrackerSelection =
  { type: "user"; trackerId: string } | { type: "neatqueue"; trackerId: string } | null;

export type UserTrackerExplicitSelection =
  { type: "user"; run: PlayerTrackerRun } | { type: "neatqueue"; trackerId: string } | null;

// All results mean coordination was saved; validation and persistence errors still throw.
export type SourceCoordinationUpdateResult =
  { status: "refreshed" } | { status: "refresh-failed" | "sync-failed"; error: string };

export const emptyTrackerDirectory: TrackerDirectory = {
  trackers: [],
  liveTrackerId: null,
  streamerSettings: withStreamerViewSettingsDefaults({}),
};

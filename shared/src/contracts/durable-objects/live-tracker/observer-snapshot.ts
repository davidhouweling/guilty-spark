import { z } from "zod";
import { defineContract } from "../../base";
import { activeSeriesTeamSchema } from "../../neatqueue/active-series";
import { liveTrackerMapSchema } from "./maps";

// A missing snapshot does not imply completion: the source may never have
// started, may have stopped, or may be temporarily unavailable.
const observerSnapshotSchema = z.object({
  guildId: z.string(),
  queueNumber: z.number().int().min(0),
  startedAt: z.string(),
  lastUpdateTime: z.string(),
  teams: z.array(activeSeriesTeamSchema),
  matchIds: z.array(z.string()),
  plannedMaps: z.array(liveTrackerMapSchema),
});

export const liveTrackerObserverSnapshotContract = defineContract(
  observerSnapshotSchema.extend({ status: z.enum(["active", "paused"]) }),
);
export type LiveTrackerObserverSnapshot = z.infer<typeof liveTrackerObserverSnapshotContract.schema>;

// Pending means source discovery is still retrying; false does not guarantee all matches were found.
// Internal, session-keyed snapshots expire after ten minutes; absence is not a terminal signal.
export const liveTrackerTerminalObserverSnapshotContract = defineContract(
  observerSnapshotSchema.extend({
    status: z.enum(["stopped", "completed"]),
    matchDiscoveryPending: z.boolean(),
    expiresAt: z.iso.datetime(),
  }),
);
export type LiveTrackerTerminalObserverSnapshot = z.infer<typeof liveTrackerTerminalObserverSnapshotContract.schema>;

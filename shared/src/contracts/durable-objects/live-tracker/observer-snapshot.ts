import { z } from "zod";
import { defineContract } from "../../base";
import { activeSeriesTeamSchema } from "../../neatqueue/active-series";
import { liveTrackerMapSchema } from "./maps";

// A missing snapshot does not imply completion: the source may never have
// started, may have stopped, or may be temporarily unavailable.
export const liveTrackerObserverSnapshotContract = defineContract(
  z.object({
    guildId: z.string(),
    queueNumber: z.number().int().min(0),
    status: z.enum(["active", "paused"]),
    startedAt: z.string(),
    lastUpdateTime: z.string(),
    teams: z.array(activeSeriesTeamSchema),
    matchIds: z.array(z.string()),
    plannedMaps: z.array(liveTrackerMapSchema),
  }),
);
export type LiveTrackerObserverSnapshot = z.infer<typeof liveTrackerObserverSnapshotContract.schema>;

export const liveTrackerTerminalObserverSnapshotSchema = liveTrackerObserverSnapshotContract.schema.extend({
  status: z.enum(["completed", "stopped"]),
  knownResultsIncomplete: z.boolean(),
});
export type LiveTrackerTerminalObserverSnapshot = z.infer<typeof liveTrackerTerminalObserverSnapshotSchema>;
export const liveTrackerTerminalDeliveryContract = defineContract(
  z.object({ success: z.literal(true), applied: z.boolean() }),
);

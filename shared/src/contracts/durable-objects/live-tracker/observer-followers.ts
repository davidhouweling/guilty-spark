import { z } from "zod";
import { defineContract } from "../../base";

export const liveTrackerObserverFollowerRequestSchema = z.object({
  startedAt: z.string().min(1),
  followerId: z.string().min(1),
});
export type LiveTrackerObserverFollowerRequest = z.infer<typeof liveTrackerObserverFollowerRequestSchema>;

export const liveTrackerObserverFollowerContract = defineContract(z.object({ success: z.literal(true) }));

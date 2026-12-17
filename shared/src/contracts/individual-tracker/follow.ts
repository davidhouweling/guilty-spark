import { z } from "zod";
import { streamerViewSettingsSchema } from "../../individual-tracker/streamer-view-settings";
import { defineContract, defineMessageContract } from "../base";
import { trackerViewStateSchema } from "./view";

export const trackerDirectoryEntrySchema = trackerViewStateSchema
  .omit({ streamerSettings: true })
  .extend({ type: z.enum(["user", "neatqueue"]).default("user") });
export type TrackerDirectoryEntry = z.infer<typeof trackerDirectoryEntrySchema>;

export const trackerDirectorySchema = z.object({
  trackers: z.array(trackerDirectoryEntrySchema),
  liveTrackerId: z.string().nullable(),
  streamerSettings: streamerViewSettingsSchema,
});
export type TrackerDirectory = z.infer<typeof trackerDirectorySchema>;

export const trackerDirectoryContract = defineContract(trackerDirectorySchema);
export type TrackerDirectoryResponse = z.infer<typeof trackerDirectoryContract.schema>;

export const trackerDirectoryMessageSchema = z.object({
  type: z.literal("directory"),
  directory: trackerDirectorySchema,
});
export type TrackerDirectoryMessage = z.infer<typeof trackerDirectoryMessageSchema>;

export const trackerDirectoryMessageContract = defineMessageContract(trackerDirectoryMessageSchema);

// Use the discovery result's source session identity; tracking does not select it as live.
export const followNeatQueueRequestSchema = z.object({
  guildId: z.string().min(1),
  queueNumber: z.number().int().min(0),
  trackerStartedAt: z.string().min(1),
});
export type FollowNeatQueueRequest = z.infer<typeof followNeatQueueRequestSchema>;

export const followNeatQueueContract = defineContract(z.object({ trackerId: z.string().min(1) }));
export type FollowNeatQueueResponse = z.infer<typeof followNeatQueueContract.schema>;

export const selectNeatQueueSourceRequestSchema = z.object({ trackerId: z.string().trim().min(1) });
export type SelectNeatQueueSourceRequest = z.infer<typeof selectNeatQueueSourceRequestSchema>;

export const selectNeatQueueSourceContract = defineContract(z.object({ success: z.literal(true) }));
export type SelectNeatQueueSourceResponse = z.infer<typeof selectNeatQueueSourceContract.schema>;

export const removeNeatQueueSourceRequestSchema = z.object({ trackerId: z.string().trim().min(1) });
export type RemoveNeatQueueSourceRequest = z.infer<typeof removeNeatQueueSourceRequestSchema>;

export const removeNeatQueueSourceContract = defineContract(z.object({ success: z.literal(true) }));
export type RemoveNeatQueueSourceResponse = z.infer<typeof removeNeatQueueSourceContract.schema>;

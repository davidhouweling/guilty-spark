import { z } from "zod";
import { defineContract } from "../../base";
import {
  selectMatchesRequestSchema,
  trackerImportResultSchema,
  trackerStateSchema,
} from "../../individual-tracker/tracker";
import { trackerSeriesTeamSchema } from "../../individual-tracker/view";
import { liveTrackerMapSchema } from "../live-tracker/maps";
import { seriesQueueIdentitySchema } from "./nudge";

// hasActiveSeries is optional here because old persisted DO state may predate the field.
// trackerStateSchema marks it required (suitable for fresh API responses).
export const individualTrackerStateSchema = trackerStateSchema.extend({
  type: z.literal("user"),
  hasActiveSeries: z.boolean().optional(),
});
export type IndividualTrackerDoState = z.infer<typeof individualTrackerStateSchema>;

export const individualTrackerSeriesSeedSchema = z.object({
  queue: seriesQueueIdentitySchema.optional(),
  title: z.string(),
  subtitle: z.string(),
  guildIconUrl: z.string().nullable(),
  startedAt: z.string(),
  searchStartTime: z.string().optional(),
  teams: z.array(trackerSeriesTeamSchema),
  matchIds: z.array(z.string()),
  plannedMaps: z.array(liveTrackerMapSchema).optional(),
});
export type IndividualTrackerSeriesSeed = z.infer<typeof individualTrackerSeriesSeedSchema>;

export const individualTrackerStartRequestSchema = z.object({
  userId: z.string(),
  trackerId: z.string(),
  xuid: z.string(),
  gamertag: z.string(),
  searchStartTime: z.string(),
  seriesSeed: individualTrackerSeriesSeedSchema.optional(),
  selection: selectMatchesRequestSchema.optional(),
});
export type IndividualTrackerStartRequest = z.infer<typeof individualTrackerStartRequestSchema>;

export const individualTrackerStartContract = defineContract(
  z.object({
    success: z.literal(true),
    state: individualTrackerStateSchema,
    importResult: trackerImportResultSchema.optional(),
  }),
);
export type IndividualTrackerStartResponse = z.infer<typeof individualTrackerStartContract.schema>;

export const individualTrackerPauseContract = defineContract(
  z.object({ success: z.literal(true), state: individualTrackerStateSchema }),
);
export type IndividualTrackerPauseResponse = z.infer<typeof individualTrackerPauseContract.schema>;

export const individualTrackerResumeContract = defineContract(
  z.object({ success: z.literal(true), state: individualTrackerStateSchema }),
);
export type IndividualTrackerResumeResponse = z.infer<typeof individualTrackerResumeContract.schema>;

export const individualTrackerStopContract = defineContract(z.object({ success: z.literal(true) }));
export type IndividualTrackerStopResponse = z.infer<typeof individualTrackerStopContract.schema>;

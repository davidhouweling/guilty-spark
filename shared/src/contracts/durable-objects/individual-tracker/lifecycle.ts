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
export const individualTrackerNeatQueueStateSchema = trackerStateSchema.omit({ xuid: true, gamertag: true }).extend({
  type: z.literal("neatqueue"),
  hasActiveSeries: z.boolean().optional(),
});
export const individualTrackerDoStateSchema = z.discriminatedUnion("type", [
  individualTrackerStateSchema,
  individualTrackerNeatQueueStateSchema,
]);
export type IndividualTrackerDoState = z.infer<typeof individualTrackerDoStateSchema>;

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

const individualTrackerUserStartRequestSchema = z.object({
  type: z.literal("user").optional(),
  userId: z.string(),
  trackerId: z.string(),
  xuid: z.string(),
  gamertag: z.string(),
  searchStartTime: z.string(),
  seriesSeed: individualTrackerSeriesSeedSchema.optional(),
  selection: selectMatchesRequestSchema.optional(),
});

const individualTrackerNeatQueueStartRequestSchema = z
  .object({
    type: z.literal("neatqueue"),
    userId: z.string(),
    trackerId: z.string(),
    xuid: z.never().optional(),
    gamertag: z.never().optional(),
    searchStartTime: z.string(),
    seriesSeed: individualTrackerSeriesSeedSchema.extend({
      queue: seriesQueueIdentitySchema,
    }),
    selection: z.never().optional(),
  })
  .superRefine((request, ctx) => {
    if (Number.isNaN(Date.parse(request.seriesSeed.startedAt))) {
      ctx.addIssue({ code: "custom", message: "Source-only start requires a valid startedAt timestamp" });
    }
  });
export const individualTrackerStartRequestSchema = z.union([
  individualTrackerUserStartRequestSchema,
  individualTrackerNeatQueueStartRequestSchema,
]);
export type IndividualTrackerStartRequest = z.infer<typeof individualTrackerStartRequestSchema>;

export const individualTrackerStartContract = defineContract(
  z.object({
    success: z.literal(true),
    state: individualTrackerDoStateSchema,
    importResult: trackerImportResultSchema.optional(),
  }),
);
export type IndividualTrackerStartResponse = z.infer<typeof individualTrackerStartContract.schema>;

export const individualTrackerStopContract = defineContract(z.object({ success: z.literal(true) }));
export type IndividualTrackerStopResponse = z.infer<typeof individualTrackerStopContract.schema>;

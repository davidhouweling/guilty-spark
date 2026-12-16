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

export const individualTrackerStartRequestSchema = z
  .object({
    type: z.enum(["user", "neatqueue"]).optional(),
    userId: z.string(),
    trackerId: z.string(),
    xuid: z.string().optional(),
    gamertag: z.string().optional(),
    searchStartTime: z.string(),
    seriesSeed: individualTrackerSeriesSeedSchema.optional(),
    selection: selectMatchesRequestSchema.optional(),
  })
  .superRefine((request, ctx) => {
    if (request.type === "neatqueue") {
      if (request.seriesSeed?.queue == null) {
        ctx.addIssue({ code: "custom", message: "Source-only start requires a queued series seed" });
      }
      if (request.seriesSeed != null && Number.isNaN(Date.parse(request.seriesSeed.startedAt))) {
        ctx.addIssue({ code: "custom", message: "Source-only start requires a valid startedAt timestamp" });
      }
      if (request.xuid != null || request.gamertag != null || request.selection != null) {
        ctx.addIssue({ code: "custom", message: "Source-only start cannot include player identity or selection" });
      }
      return;
    }
    if (request.xuid == null || request.gamertag == null) {
      ctx.addIssue({ code: "custom", message: "User start requires xuid and gamertag" });
    }
  });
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

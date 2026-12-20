import { z } from "zod";
import { defineContract } from "../base";
import { liveTrackerMapSchema } from "../durable-objects/live-tracker/maps";

export const INDIVIDUAL_TRACKER_IDLE_TIMEOUT_HOURS = 1;

export const trackerStatusSchema = z.enum(["active", "paused", "stopped"]);
export type TrackerStatus = z.infer<typeof trackerStatusSchema>;

export const trackerRuntimeStateSchema = z.object({
  userId: z.string(),
  trackerId: z.string(),
  status: trackerStatusSchema,
  startTime: z.string(),
  lastUpdateTime: z.string(),
  searchStartTime: z.string().optional(),
  idleTimeoutHours: z.number(),
  hasActiveSeries: z.boolean(),
});
export type TrackerRuntimeState = z.infer<typeof trackerRuntimeStateSchema>;

export const trackerStateSchema = trackerRuntimeStateSchema.extend({
  xuid: z.string(),
  gamertag: z.string(),
});
export type TrackerState = z.infer<typeof trackerStateSchema>;

export const userTrackerSchema = z.object({
  type: z.literal("user"),
  trackerId: z.string(),
  gamertag: z.string(),
  xuid: z.string(),
  status: trackerStatusSchema,
  isLive: z.boolean(),
  state: trackerStateSchema.nullable(),
});
export type UserTracker = z.infer<typeof userTrackerSchema>;

export const neatQueueTrackerSchema = z.object({
  type: z.literal("neatqueue"),
  trackerId: z.string(),
  status: trackerStatusSchema,
  isLive: z.boolean(),
  title: z.string(),
  subtitle: z.string().nullable(),
  guildIconUrl: z.string().nullable(),
  source: z.object({ guildId: z.string(), queueNumber: z.number().int().min(0), startedAt: z.string() }),
  state: trackerRuntimeStateSchema.nullable(),
});
export type NeatQueueTracker = z.infer<typeof neatQueueTrackerSchema>;

export const trackerSchema = z.discriminatedUnion("type", [userTrackerSchema, neatQueueTrackerSchema]);
export type Tracker = z.infer<typeof trackerSchema>;

export const selectActiveTrackerRequestSchema = z.object({
  trackerId: z.string().min(1),
});
export type SelectActiveTrackerRequest = z.infer<typeof selectActiveTrackerRequestSchema>;

export const trackerParamsSchema = z.object({
  trackerId: z.string().min(1),
});
export type TrackerParams = z.infer<typeof trackerParamsSchema>;

export const trackerContract = defineContract(z.object({ tracker: trackerSchema }));
export type TrackerResponse = z.infer<typeof trackerContract.schema>;

export const trackersContract = defineContract(z.object({ trackers: z.array(trackerSchema) }));
export type TrackersResponse = z.infer<typeof trackersContract.schema>;

export const stopTrackerContract = defineContract(z.object({ success: z.literal(true) }));
export type StopTrackerResponse = z.infer<typeof stopTrackerContract.schema>;

export const refreshTrackerContract = defineContract(z.object({ success: z.literal(true) }));
export type RefreshTrackerResponse = z.infer<typeof refreshTrackerContract.schema>;

export const selectMatchesSeriesGroupSchema = z.object({
  matchIds: z.array(z.string().min(1)).min(2),
  titleOverride: z.string().nullable(),
  subtitleOverride: z.string().nullable(),
});
export type SelectMatchesSeriesGroup = z.infer<typeof selectMatchesSeriesGroupSchema>;

export const selectMatchesRequestSchema = z.object({
  matchIds: z.array(z.string().min(1)),
  seriesGroups: z.array(selectMatchesSeriesGroupSchema).default([]),
  // Import retries retain current selections and group overrides; an incoming
  // override wins when it names the same set of matches.
  mergeExisting: z.boolean().optional(),
});
export type SelectMatchesRequest = z.infer<typeof selectMatchesRequestSchema>;

export const trackerImportResultSchema = z.discriminatedUnion("success", [
  z.object({ success: z.literal(true) }),
  z.object({ success: z.literal(false), error: z.string() }),
]);
export type TrackerImportResult = z.infer<typeof trackerImportResultSchema>;

export const startTrackerRequestSchema = z.object({
  gamertag: z.string().min(1),
  xuid: z.string().min(1),
  searchStartTime: z.iso.datetime().optional(),
  selection: selectMatchesRequestSchema.optional(),
});
export type StartTrackerRequest = z.infer<typeof startTrackerRequestSchema>;

// Start and optional import run on the backend. A connected caller receives HTTP 200
// once started, including importResult when selection was supplied. On import failure,
// retain tracker.trackerId and retry PUT /api/individual-tracker/manage/:trackerId/matches
// with the same selection and mergeExisting: true, never start again. Omitted
// selection skips import entirely.
// Worker waitUntil covers up to 30s after response/disconnect; once the DO receives
// start, its waitUntil prevents eviction for up to 15min after disconnect or until
// settlement. Neither boundary guarantees completion or recovery after runtime failure.
// If disconnected before receiving the result, inspect existing trackers, not restart.
// https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil
// https://developers.cloudflare.com/durable-objects/api/state/#waituntil
export const startTrackerContract = defineContract(
  z.object({ tracker: userTrackerSchema, importResult: trackerImportResultSchema.optional() }),
);
export type StartTrackerResponse = z.infer<typeof startTrackerContract.schema>;

export const selectMatchesContract = defineContract(z.object({ success: z.literal(true) }));
export type SelectMatchesResponse = z.infer<typeof selectMatchesContract.schema>;

export const startSeriesTeamSchema = z.object({
  name: z.string(),
  members: z.array(z.string()),
});
export type StartSeriesTeam = z.infer<typeof startSeriesTeamSchema>;

export const startSeriesRequestSchema = z.object({
  titleOverride: z.string().nullable(),
  subtitleOverride: z.string().nullable(),
  teams: z.array(startSeriesTeamSchema),
  matchIds: z.array(z.string()).optional(),
  plannedMaps: z.array(liveTrackerMapSchema).max(13).optional(),
});
export type StartSeriesRequest = z.infer<typeof startSeriesRequestSchema>;

export const startSeriesContract = defineContract(z.object({ success: z.literal(true) }));
export type StartSeriesResponse = z.infer<typeof startSeriesContract.schema>;

export const endSeriesContract = defineContract(z.object({ success: z.literal(true) }));
export type EndSeriesResponse = z.infer<typeof endSeriesContract.schema>;

export const seriesTeamColorSchema = z.enum([
  "salmon",
  "vermilion",
  "cotton-candy",
  "cerise",
  "lavender",
  "aubergine",
  "sky",
  "cerulean",
  "jade",
  "mint",
  "grass",
  "lime",
  "sunshine",
  "pineapple",
  "carrot",
  "tangelo",
]);
export type SeriesTeamColor = z.infer<typeof seriesTeamColorSchema>;

// For followed series, null title/subtitle and team names reset to source values.
// A null team color removes the local override.
// The source owns its roster; `teams` is only valid for manual series.
export const editSeriesRequestSchema = z
  .object({
    titleOverride: z.string().nullable().optional(),
    subtitleOverride: z.string().nullable().optional(),
    teams: z
      .array(
        z.object({
          name: z.string(),
          members: z.array(z.string()),
        }),
      )
      .nonempty()
      .optional(),
    teamNames: z
      .array(z.object({ id: z.number().int().min(0), name: z.string().nullable() }))
      .nonempty()
      .refine((teams) => new Set(teams.map((team) => team.id)).size === teams.length, {
        error: "Team IDs must be unique",
      })
      .optional(),
    teamColors: z
      .array(z.object({ id: z.number().int().min(0), color: seriesTeamColorSchema.nullable() }))
      .nonempty()
      .refine((teams) => new Set(teams.map((team) => team.id)).size === teams.length, {
        error: "Team IDs must be unique",
      })
      .optional(),
  })
  .refine(
    (data) =>
      data.titleOverride !== undefined ||
      data.subtitleOverride !== undefined ||
      data.teams !== undefined ||
      data.teamNames !== undefined ||
      data.teamColors !== undefined,
    { error: "At least one field must be provided" },
  );
export type EditSeriesRequest = z.infer<typeof editSeriesRequestSchema>;

export const editSeriesContract = defineContract(z.object({ success: z.literal(true) }));
export type EditSeriesResponse = z.infer<typeof editSeriesContract.schema>;

export const resumeSeriesContract = defineContract(z.object({ success: z.literal(true) }));
export type ResumeSeriesResponse = z.infer<typeof resumeSeriesContract.schema>;

export const deleteTrackerContract = defineContract(z.object({ success: z.literal(true) }));
export type DeleteTrackerResponse = z.infer<typeof deleteTrackerContract.schema>;

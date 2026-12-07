import { compareAsc } from "date-fns";
import { z } from "zod";
import { defineContract } from "../base";
import { liveTrackerMapSchema } from "../durable-objects/live-tracker/maps";
import {
  substitutionSchema,
  teamMappingSchema as configuredTeamSchema,
} from "../durable-objects/live-tracker/lifecycle";
import { trackerMatchOutcomeSchema } from "../individual-tracker/view";
import { medalSchema, playerSchema, statSchema, teamMappingSchema, teamSchema } from "./detail-primitives";

const matchIdSchema = z.string().trim().min(1).max(128);
export const MATCH_DETAIL_BATCH_LIMIT = 30;
const seriesMatchIdsSchema = z.array(matchIdSchema).min(1);
const matchIdsSchema = seriesMatchIdsSchema.max(MATCH_DETAIL_BATCH_LIMIT);
const countSchema = z.number().int().nonnegative();
const totalsSchema = z.object({
  stats: z.array(statSchema),
  medals: z.array(medalSchema),
});

// CoreStats.Score is not a formatted score string; Oddball uses RoundsWon as primary.
export const matchScoreSectionSchema = z.object({
  metric: z.enum(["score", "rounds-won"]),
  teams: z.array(teamMappingSchema.extend({ value: z.number() })),
});

export const matchDetailSchema = z
  .object({
    matchId: matchIdSchema,
    startTime: z.iso.datetime(),
    endTime: z.iso.datetime(),
    durationSeconds: z.number().nonnegative(),
    map: z.object({
      assetId: z.string().min(1),
      versionId: z.string().min(1),
      name: z.string().nullable(),
      thumbnailUrl: z.url().nullable(),
    }),
    mode: z.object({
      assetId: z.string().min(1),
      versionId: z.string().min(1),
      gameVariantCategory: z.number().int(),
      name: z.string().nullable(),
    }),
    isMatchmaking: z.boolean(),
    matchmakingPlaylist: z.string().nullable(),
    teamsEnabled: z.boolean(),
    teamScoringEnabled: z.boolean(),
    teamCount: countSchema,
    score: z.object({
      primary: matchScoreSectionSchema.nullable(),
      secondary: matchScoreSectionSchema.nullable(),
    }),
    plannedMapIndex: countSchema.optional(),
    teams: z.array(teamSchema),
    players: z.array(playerSchema),
  })
  .refine((match) => compareAsc(match.endTime, match.startTime) >= 0, { error: "End precedes start" })
  .refine((match) => match.teamCount === match.teams.length, { error: "Team count does not match teams" });
export type MatchDetail = z.infer<typeof matchDetailSchema>;

export const matchDetailResultSchema = z
  .discriminatedUnion("status", [
    z.object({
      status: z.literal("resolved"),
      matchId: matchIdSchema,
      detail: matchDetailSchema,
    }),
    z.object({
      status: z.literal("unavailable"),
      matchId: matchIdSchema,
      reason: z.enum(["not-found", "forbidden", "fetch-failed"]),
    }),
  ])
  .refine((result) => result.status !== "resolved" || result.matchId === result.detail.matchId, {
    error: "Resolved match identity does not match requested identity",
  });
export type MatchDetailResult = z.infer<typeof matchDetailResultSchema>;

export const coreMatchDetailQuerySchema = z.object({ matchId: matchIdSchema });

// One standalone match; consumers request matches sequentially. Every seriesTeamId
// is null, not a configured side: only the full series result supplies orientation
// and totals. Match-local team IDs and player/stat rows remain usable immediately.
// "pending" means not attempted, not background work or a successful empty result:
// render name placeholders and do not treat null asset/medal metadata as final.
// Medal arrays contain source counts (including genuinely empty arrays), but their
// metadata is pending. Fetch enriched/series detail separately; its errors remain
// errors, not empty enrichment. Unavailable describes match-fetch failures; an
// unexpected preparation failure is an HTTP error rather than a resolved detail.
export const coreMatchDetailSchema = z
  .discriminatedUnion("status", [
    z.object({
      status: z.literal("resolved"),
      matchId: matchIdSchema,
      detail: matchDetailSchema,
      enrichment: z.object({
        playerNames: z.literal("pending"),
        medalMetadata: z.literal("pending"),
        assets: z.literal("pending"),
      }),
    }),
    z.object({
      status: z.literal("unavailable"),
      matchId: matchIdSchema,
      reason: z.enum(["not-found", "forbidden", "fetch-failed"]),
    }),
  ])
  .refine((result) => result.status !== "resolved" || result.matchId === result.detail.matchId, {
    error: "Resolved match identity does not match requested identity",
  });
export const coreMatchDetailContract = defineContract(coreMatchDetailSchema);
export type CoreMatchDetail = z.infer<typeof coreMatchDetailSchema>;

export const matchDetailQuerySchema = z.object({
  matchIds: z
    .string()
    .transform((raw) => raw.split(","))
    .pipe(matchIdsSchema),
});
export type MatchDetailQuery = z.infer<typeof matchDetailQuerySchema>;

// Legacy request values are compatibility aliases for the same match-derived
// best-effort continuity; neither guarantees exact rosters or permanent player teams.
export const seriesTeamMappingModeSchema = z.enum(["exact-roster", "substitution-aware"]);
export type SeriesTeamMappingMode = z.infer<typeof seriesTeamMappingModeSchema>;

export const seriesDetailQuerySchema = matchDetailQuerySchema.extend({
  teamMappingMode: seriesTeamMappingModeSchema.optional(),
});

// Display-only roster projection; not authoritative series linkage or a credential hint.
// Team order defines configured labels. Unsupported roster shapes decline labels, not match-derived totals.
export const configuredTeamContextSchema = z.strictObject({
  teams: z.array(configuredTeamSchema.extend({ playerIds: z.array(z.string().min(1)) }).strict()),
  playersAssociationData: z
    .record(z.string().min(1), z.strictObject({ xboxId: z.string().min(1).nullable() }))
    .default({}),
  substitutions: z
    .array(
      substitutionSchema
        .omit({ teamName: true })
        .extend({
          teamIndex: z.number().int().nonnegative(),
          timestamp: z.iso.datetime({ offset: true }).optional(),
        })
        .strict(),
    )
    .default([]),
});
export type ConfiguredTeamContext = z.infer<typeof configuredTeamContextSchema>;

export const seriesDetailRequestSchema = z
  .object({
    matchIds: seriesMatchIdsSchema,
    teamMappingMode: seriesTeamMappingModeSchema.optional(),
    configuredTeamContext: configuredTeamContextSchema.optional(),
  })
  .refine((request) => request.configuredTeamContext == null || request.teamMappingMode == null, {
    error: "Configured teams cannot be combined with a generic team mapping mode",
  });

export const seriesDetailParamsSchema = z.object({
  seriesId: z.string().min(1),
});

// One result per requested ID, including failures and duplicates, in request order.
function resultsCoverRequestedIds(batch: { matchIds: string[]; results: MatchDetailResult[] }): boolean {
  return (
    batch.matchIds.length === batch.results.length &&
    batch.matchIds.every((matchId, index) => matchId === batch.results[index]?.matchId)
  );
}

export const seriesMatchDetailBatchSchema = z
  .object({ matchIds: seriesMatchIdsSchema, results: z.array(matchDetailResultSchema).min(1) })
  .refine(resultsCoverRequestedIds, { error: "Results must cover requested IDs in order" });
export const matchDetailBatchSchema = z
  .object({ matchIds: matchIdsSchema, results: z.array(matchDetailResultSchema).min(1).max(MATCH_DETAIL_BATCH_LIMIT) })
  .refine(resultsCoverRequestedIds, { error: "Results must cover requested IDs in order" });
export const matchDetailContract = defineContract(matchDetailBatchSchema);
export type MatchDetailResponse = z.infer<typeof matchDetailBatchSchema>;

const seriesPlayerTeamTotalsSchema = totalsSchema.extend({
  seriesTeamId: z.number().int(),
  gamesPlayed: countSchema,
});
// Overall totals span all appearances; teamStats contains only each team's appearances.
export const seriesPlayerSchema = playerSchema
  .pick({ playerId: true, xuid: true, discordUserId: true, gamertag: true, playerType: true })
  .extend({
    gamesPlayed: countSchema,
    stats: z.array(statSchema),
    medals: z.array(medalSchema),
    teamStats: z.array(seriesPlayerTeamTotalsSchema),
  });
export type SeriesPlayer = z.infer<typeof seriesPlayerSchema>;

export const seriesTeamSchema = totalsSchema.extend({
  seriesTeamId: z.number().int(),
  name: z.string().nullable(),
  outcome: trackerMatchOutcomeSchema,
  gamesPlayed: countSchema,
  gamesWon: countSchema,
  playerIds: z
    .array(z.string().min(1))
    .describe(
      "Calculated players ordered by this team's aggregate raw Halo Score descending, then personal Score descending; ties retain source order, followed by uncalculated identities in source order",
    ),
});
export type SeriesTeam = z.infer<typeof seriesTeamSchema>;

// Totals are backend products, never derived from whichever match details loaded successfully.
export const seriesAggregationSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("resolved"),
    gamesPlayed: countSchema,
    completedGameCount: countSchema.describe("Backend-collapsed completed games, accounting for resumed/split games"),
    teams: z.array(seriesTeamSchema),
    players: z.array(seriesPlayerSchema),
  }),
  z.object({
    status: z.literal("unavailable"),
    reason: z.enum(["incomplete-matches", "ambiguous-team-mapping", "aggregation-failed"]),
  }),
]);
export type SeriesAggregation = z.infer<typeof seriesAggregationSchema>;

const rosterChangeIntervalSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("unavailable"),
    beforeMatchId: matchIdSchema,
    afterMatchId: matchIdSchema,
  }),
  z.object({
    status: z.literal("available"),
    beforeMatchId: matchIdSchema,
    afterMatchId: matchIdSchema,
    afterEndTime: z.iso.datetime({ offset: true }),
    beforeStartTime: z.iso.datetime({ offset: true }),
    changes: z.array(
      z.object({
        seriesTeamId: z.number().int(),
        addedXuids: z.array(z.string().regex(/^\d+$/)),
        removedXuids: z.array(z.string().regex(/^\d+$/)),
        confidence: z.enum(["strong", "inferred"]),
      }),
    ),
  }),
]);

// Observations between requested matches, not a complete event history: unlisted
// games cannot be detected, and empty changes do not prove no event occurred.
// Time fields bound the interval, not an event timestamp. Strong is best-effort.
// seriesTeamId uses the match-derived anchor identity, not configured team order;
// it matches aggregation IDs when aggregation is available. If aggregation is
// unavailable, per-game details may not carry mapped team IDs.
// Absence means an older producer did not supply evidence, not an empty result.
export const rosterChangeEvidenceSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unavailable") }),
  z.object({ status: z.literal("available"), intervals: z.array(rosterChangeIntervalSchema) }),
]);
export type RosterChangeEvidence = z.infer<typeof rosterChangeEvidenceSchema>;

// Match-derived orientation supplies numeric IDs and aggregation. Configured labels attach only after a unique
// alignment; unresolved labels remain null without making otherwise-resolved totals unavailable.
export const seriesDetailSchema = z.object({
  seriesId: z.string().min(1),
  matches: seriesMatchDetailBatchSchema,
  aggregation: seriesAggregationSchema,
  rosterChanges: rosterChangeEvidenceSchema.optional(),
  context: z
    .object({
      title: z.string(),
      subtitle: z.string().nullable(),
      guildIconUrl: z.url().nullable().optional(),
      startedAt: z.iso.datetime().optional(),
      plannedMaps: z.array(liveTrackerMapSchema).optional(),
    })
    .optional(),
});
export const seriesDetailContract = defineContract(seriesDetailSchema);
export type SeriesDetailResponse = z.infer<typeof seriesDetailSchema>;

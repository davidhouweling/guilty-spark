import { z } from "zod";

const scorePairSchema = z.tuple([z.number(), z.number()]);

/** Ordered by current state teams using best-effort match continuity and configured rosters, not Halo team IDs. */
export const liveTrackerConfiguredScoresSchema = z.strictObject({
  seriesScore: scorePairSchema,
  matches: z.record(
    z.string().min(1),
    z.strictObject({ gameScore: scorePairSchema, gameSubScore: scorePairSchema.nullable() }),
  ),
});

export type LiveTrackerConfiguredScores = z.infer<typeof liveTrackerConfiguredScoresSchema>;

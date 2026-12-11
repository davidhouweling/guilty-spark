import { z } from "zod";
import { defineContract } from "../../base";
import { activeSeriesSummarySchema } from "../../neatqueue/active-series";

export const followSeriesRequestSchema = activeSeriesSummarySchema.omit({ teams: true, startedAt: true });
export type FollowSeriesRequest = z.infer<typeof followSeriesRequestSchema>;

export const followSeriesContract = defineContract(z.object({ success: z.literal(true) }));

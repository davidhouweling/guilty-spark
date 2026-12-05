import type { MatchStats } from "halo-infinite-api";
import type { HaloService } from "../halo/halo";

export function getDiscordSeriesScore(
  matches: MatchStats[],
  haloService: HaloService,
  locale: string,
  includeEmojis = false,
): string | null {
  return haloService.getSeriesScore(matches, locale, includeEmojis);
}

export function getVerifiedManualScore(score: string | undefined, teamNames: readonly string[]): string | null {
  return score != null &&
    score.trim() !== "" &&
    teamNames.length === 2 &&
    teamNames[0] === "Eagle" &&
    teamNames[1] === "Cobra"
    ? score
    : null;
}

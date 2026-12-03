import type { MatchStats } from "halo-infinite-api";
import type { HaloService } from "../halo/halo";
import { resolveMatchDerivedSeriesScore } from "../halo/match-derived-series-score";

export function getDiscordSeriesScore(
  matches: MatchStats[],
  haloService: HaloService,
  locale: string,
  includeEmojis = false,
): string | null {
  if (matches.length === 0 || matches.every((match) => match.Teams.length !== 2)) {
    return haloService.getSeriesScore(matches, locale, includeEmojis);
  }
  const result = resolveMatchDerivedSeriesScore(matches);
  if (result.status === "unavailable") {
    return null;
  }
  const [first, second] = result.teams;
  const score = `${first.wins.toLocaleString(locale)}:${second.wins.toLocaleString(locale)}`;
  return includeEmojis && first.seriesTeamId === 0 && second.seriesTeamId === 1 ? `🦅 ${score} 🐍` : score;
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

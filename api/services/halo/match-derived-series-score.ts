import { MatchOutcome } from "halo-infinite-api";
import type { MatchStats } from "halo-infinite-api";
import { computeSeriesTeamWins } from "@guilty-spark/shared/halo/series-score";
import type { SeriesScoreEntry } from "@guilty-spark/shared/halo/series-score";
import { resolveMatchDerivedSeriesTeams } from "./match-derived-series-team-mapping";

export type MatchDerivedSeriesScore =
  | { status: "unavailable" }
  | {
      status: "resolved";
      teams: readonly [{ seriesTeamId: number; wins: number }, { seriesTeamId: number; wins: number }];
    };

function isUsableMatch(match: MatchStats): boolean {
  const { MapVariant, GameVariantCategory } = match.MatchInfo;
  return (
    typeof MapVariant.AssetId === "string" &&
    MapVariant.AssetId.length > 0 &&
    typeof MapVariant.VersionId === "string" &&
    MapVariant.VersionId.length > 0 &&
    Number.isFinite(GameVariantCategory) &&
    match.Teams.every(
      (team) =>
        Number.isSafeInteger(team.TeamId) &&
        [MatchOutcome.Win, MatchOutcome.Loss, MatchOutcome.Tie, MatchOutcome.DidNotFinish].some(
          (outcome) => outcome.valueOf() === team.Outcome,
        ),
    )
  );
}

/**
 * Resolves non-empty, two-team series only. All raw match IDs must be distinct;
 * resumed games with distinct IDs are collapsed by the shared score calculation.
 * Both team outcomes and continuity must be usable in every input match, including
 * matches later collapsed. Series IDs are anchored chronologically, not by input order.
 */
export function resolveMatchDerivedSeriesScore(matches: readonly MatchStats[]): MatchDerivedSeriesScore {
  if (matches.length === 0 || matches.some((match) => !isUsableMatch(match))) {
    return { status: "unavailable" };
  }
  const results = resolveMatchDerivedSeriesTeams(matches);
  const anchor = results.find((result) => result.status === "resolved" && result.evidence.kind === "anchor");
  if (anchor?.status !== "resolved") {
    return { status: "unavailable" };
  }
  const ids = [...anchor.matchTeamIdToSeriesTeamId.values()].sort((left, right) => left - right);
  const [firstId, secondId] = ids;
  if (ids.length !== 2 || firstId == null || secondId == null || firstId === secondId) {
    return { status: "unavailable" };
  }
  const entries: SeriesScoreEntry[] = [];
  for (const [index, match] of matches.entries()) {
    const result = results[index];
    if (result?.status !== "resolved" || match.Teams.length !== 2) {
      return { status: "unavailable" };
    }
    const outcomes = new Map(
      match.Teams.map((team) => [result.matchTeamIdToSeriesTeamId.get(team.TeamId), team.Outcome]),
    );
    const first = outcomes.get(firstId);
    const second = outcomes.get(secondId);
    if (outcomes.size !== 2 || first == null || second == null) {
      return { status: "unavailable" };
    }
    entries.push({
      startTime: match.MatchInfo.StartTime,
      mapAssetId: match.MatchInfo.MapVariant.AssetId,
      mapVersionId: match.MatchInfo.MapVariant.VersionId,
      gameVariantCategory: match.MatchInfo.GameVariantCategory,
      teamOutcomes: [first, second],
    });
  }
  const [firstWins, secondWins] = computeSeriesTeamWins(entries);
  if (firstWins == null || secondWins == null) {
    return { status: "unavailable" };
  }
  return {
    status: "resolved",
    teams: [
      { seriesTeamId: firstId, wins: firstWins },
      { seriesTeamId: secondId, wins: secondWins },
    ],
  };
}

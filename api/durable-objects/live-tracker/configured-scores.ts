import type { MatchStats } from "halo-infinite-api";
import type { MatchDetail } from "@guilty-spark/shared/contracts/stats/detail";
import type { LiveTrackerConfiguredScores } from "@guilty-spark/shared/live-tracker/configured-scores";
import { unwrapXuid } from "@guilty-spark/shared/halo/match-stats";
import { resolveConfiguredSeriesTeamNames } from "../../services/halo/configured-series-team-mapping";
import { resolveMatchDerivedSeriesTeams } from "../../services/halo/match-derived-series-team-mapping";
import { resolveMatchDerivedSeriesScore } from "../../services/halo/match-derived-series-score";
import { mapMatchScore } from "../../services/halo/match-detail";
import type { LiveTrackerState } from "./types";

type ScorePair = LiveTrackerConfiguredScores["seriesScore"];

function orderedScore(section: MatchDetail["score"]["primary"], ids: readonly [number, number]): ScorePair | null {
  if (section?.teams.length !== 2) {
    return null;
  }
  const first = section.teams.find((team) => team.seriesTeamId === ids[0])?.value;
  const second = section.teams.find((team) => team.seriesTeamId === ids[1])?.value;
  return first == null || second == null || !Number.isFinite(first) || !Number.isFinite(second)
    ? null
    : [first, second];
}

export function getConfiguredScores(
  state: LiveTrackerState,
  rawMatches: Record<string, MatchStats>,
): LiveTrackerConfiguredScores | null {
  const { matchIds } = state;
  const summaryIds = Object.keys(state.discoveredMatches);
  if (
    matchIds.length === 0 ||
    new Set(matchIds).size !== matchIds.length ||
    summaryIds.length !== matchIds.length ||
    matchIds.some((id) => rawMatches[id]?.MatchId !== id || !summaryIds.includes(id)) ||
    state.teams.length !== 2 ||
    state.teams[0]?.name === state.teams[1]?.name ||
    state.teams.some(
      (team) =>
        !team.playerIds.some((playerId) => {
          const xboxId = state.playersAssociationData[playerId]?.xboxId;
          return xboxId != null && /^\d+$/.test(unwrapXuid(xboxId));
        }),
    )
  ) {
    return null;
  }
  const matches = matchIds.flatMap((id) => (rawMatches[id] == null ? [] : [rawMatches[id]]));
  const results = resolveMatchDerivedSeriesTeams(matches);
  const score = resolveMatchDerivedSeriesScore(matches);
  if (score.status !== "resolved" || results.some((result) => result.status !== "resolved")) {
    return null;
  }
  const mappings = new Map<string, ReadonlyMap<number, number>>();
  for (const result of results) {
    if (result.status === "resolved") {
      mappings.set(result.matchId, result.matchTeamIdToSeriesTeamId);
    }
  }
  const names = resolveConfiguredSeriesTeamNames(
    matches,
    { playerToSeriesTeamId: new Map(), matchTeamIdToSeriesTeamId: mappings },
    state,
  );
  const configuredIds = state.teams.map((team) =>
    score.teams.find((side) => names?.get(side.seriesTeamId) === team.name),
  );
  const [first, second] = configuredIds;
  if (first == null || second == null || first.seriesTeamId === second.seriesTeamId) {
    return null;
  }
  const ids: readonly [number, number] = [first.seriesTeamId, second.seriesTeamId];
  const projectedMatches: LiveTrackerConfiguredScores["matches"] = {};
  for (const match of matches) {
    const mapped = mapMatchScore(match, mappings.get(match.MatchId));
    const gameScore = orderedScore(mapped.primary, ids);
    const gameSubScore = mapped.secondary == null ? null : orderedScore(mapped.secondary, ids);
    if (gameScore == null || (mapped.secondary != null && gameSubScore == null)) {
      return null;
    }
    projectedMatches[match.MatchId] = { gameScore, gameSubScore };
  }
  return { seriesScore: [first.wins, second.wins], matches: projectedMatches };
}

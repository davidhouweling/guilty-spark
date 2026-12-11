import { compareDesc } from "date-fns";
import type { MatchStats } from "halo-infinite-api";
import type { ConfiguredTeamContext } from "@guilty-spark/shared/contracts/stats/detail";
import { getPlayerXuid, unwrapXuid } from "@guilty-spark/shared/halo/match-stats";
import { resolveSeriesTeamMapping } from "@guilty-spark/shared/halo/series-team-identity";
import type { MatchTeamRoster, SeriesTeamRoster } from "@guilty-spark/shared/halo/series-team-identity";
import type { ManualSeriesTeamMappings } from "./manual-series-team-mapping";

function getConfiguredRosters(context: ConfiguredTeamContext): SeriesTeamRoster[] | null {
  if (context.teams.length !== 2 || context.teams.some((team) => team.playerIds.length === 0)) {
    return null;
  }

  const seenPlayerIds = new Set<string>();
  const seenXuids = new Set<string>();
  const rosters: SeriesTeamRoster[] = [];
  for (const [seriesTeamId, team] of context.teams.entries()) {
    const xuids = new Set<string>();
    let unidentifiedPlayerCount = 0;
    for (const playerId of team.playerIds) {
      if (seenPlayerIds.has(playerId)) {
        return null;
      }
      seenPlayerIds.add(playerId);
      const xboxId = context.playersAssociationData[playerId]?.xboxId;
      const xuid = xboxId == null ? null : unwrapXuid(xboxId);
      if (xuid == null || !/^\d+$/.test(xuid)) {
        unidentifiedPlayerCount += 1;
      } else {
        if (seenXuids.has(xuid)) {
          return null;
        }
        seenXuids.add(xuid);
        xuids.add(xuid);
      }
    }
    rosters.push({ seriesTeamId, xuids, unidentifiedPlayerCount });
  }
  return rosters;
}

function getMatchRosters(match: MatchStats): MatchTeamRoster[] | null {
  if (match.Teams.length !== 2 || new Set(match.Teams.map((team) => team.TeamId)).size !== 2) {
    return null;
  }
  const rosters = new Map(match.Teams.map((team) => [team.TeamId, new Set<string>()]));
  const seenXuids = new Set<string>();
  for (const player of match.Players) {
    if (player.PlayerType !== 1 || !player.ParticipationInfo.PresentAtBeginning) {
      continue;
    }
    const xuid = getPlayerXuid(player);
    const roster = rosters.get(player.LastTeamId);
    if (!/^\d+$/.test(xuid) || seenXuids.has(xuid) || roster == null) {
      return null;
    }
    seenXuids.add(xuid);
    roster.add(xuid);
  }
  return [...rosters.entries()]
    .sort(([left], [right]) => left - right)
    .map(([matchTeamId, xuids]) => ({ matchTeamId, xuids }));
}

function matchesConfiguredRoster(expected: SeriesTeamRoster, actual: MatchTeamRoster): boolean {
  for (const xuid of expected.xuids) {
    if (!actual.xuids.has(xuid)) {
      return false;
    }
  }
  const unexpected = [...actual.xuids].filter((xuid) => !expected.xuids.has(xuid)).length;
  return unexpected === (expected.unidentifiedPlayerCount ?? 0);
}

function hasUniqueOrientation(expected: readonly SeriesTeamRoster[], actual: readonly MatchTeamRoster[]): boolean {
  const [expectedA, expectedB] = expected;
  const [actualA, actualB] = actual;
  if (expectedA == null || expectedB == null || actualA == null || actualB == null) {
    return false;
  }
  const same = matchesConfiguredRoster(expectedA, actualA) && matchesConfiguredRoster(expectedB, actualB);
  const swapped = matchesConfiguredRoster(expectedA, actualB) && matchesConfiguredRoster(expectedB, actualA);
  return same !== swapped;
}

/** Aligns configured roster order with numeric series IDs using the latest mapped match. */
export function resolveConfiguredSeriesTeamIds(
  matches: readonly MatchStats[],
  mappings: ManualSeriesTeamMappings,
  context: ConfiguredTeamContext,
): readonly [number, number] | null {
  const expectedRosters = getConfiguredRosters(context);
  if (expectedRosters == null || context.substitutions.some((event) => event.teamIndex >= context.teams.length)) {
    return null;
  }

  const [latest] = [...matches]
    .filter((match) => mappings.matchTeamIdToSeriesTeamId.has(match.MatchId))
    .sort((left, right) => compareDesc(left.MatchInfo.StartTime, right.MatchInfo.StartTime));
  if (latest == null) {
    return null;
  }
  const matchRosters = getMatchRosters(latest);
  const matchMapping = mappings.matchTeamIdToSeriesTeamId.get(latest.MatchId);
  if (matchRosters == null || matchMapping == null || !hasUniqueOrientation(expectedRosters, matchRosters)) {
    return null;
  }

  const orientation = resolveSeriesTeamMapping(expectedRosters, matchRosters);
  if (orientation == null) {
    return null;
  }
  const seriesTeamIds: number[] = [];
  for (const entry of orientation) {
    const seriesTeamId = matchMapping.get(entry.matchTeamId);
    if (seriesTeamId == null || seriesTeamIds[entry.seriesTeamId] != null) {
      return null;
    }
    seriesTeamIds[entry.seriesTeamId] = seriesTeamId;
  }
  const [first, second] = seriesTeamIds;
  return first == null || second == null || first === second ? null : [first, second];
}

/** Aligns optional configured labels once, from the latest match with a usable numeric mapping. */
export function resolveConfiguredSeriesTeamNames(
  matches: readonly MatchStats[],
  mappings: ManualSeriesTeamMappings,
  context: ConfiguredTeamContext,
): ReadonlyMap<number, string> | null {
  const seriesTeamIds = resolveConfiguredSeriesTeamIds(matches, mappings, context);
  if (seriesTeamIds == null) {
    return null;
  }
  const namesBySeriesTeamId = new Map<number, string>();
  for (const [teamIndex, team] of context.teams.entries()) {
    const seriesTeamId = seriesTeamIds[teamIndex];
    if (seriesTeamId == null || team.name.trim().length === 0) {
      return null;
    }
    namesBySeriesTeamId.set(seriesTeamId, team.name);
  }
  return namesBySeriesTeamId.size === 2 ? namesBySeriesTeamId : null;
}

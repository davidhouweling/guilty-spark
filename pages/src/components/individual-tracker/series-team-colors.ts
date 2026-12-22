import type { MatchDetail } from "@guilty-spark/shared/contracts/stats/detail";
import { unwrapXuid } from "@guilty-spark/shared/halo/match-stats";
import { resolveSeriesTeamMapping } from "@guilty-spark/shared/halo/series-team-identity";
import type { MatchTeamRoster } from "@guilty-spark/shared/halo/series-team-identity";
import type { TeamColor } from "../team-colors/team-colors";
import type { ViewerSeriesTab } from "./viewer/types";

export function presentMatchRosters(detail: MatchDetail | undefined): MatchTeamRoster[] {
  const rosters = new Map<number, Set<string>>();
  for (const player of detail?.players ?? []) {
    if (!player.participation.presentAtBeginning || player.lastMatchTeamId == null) {
      continue;
    }
    const roster = rosters.get(player.lastMatchTeamId) ?? new Set<string>();
    roster.add(unwrapXuid(player.playerId));
    rosters.set(player.lastMatchTeamId, roster);
  }
  return [...rosters].sort(([left], [right]) => left - right).map(([matchTeamId, xuids]) => ({ matchTeamId, xuids }));
}

export function resolveSourceTeamSlots(series: ViewerSeriesTab, detail: MatchDetail): ReadonlyMap<number, number> {
  const configured = series.teams.map((team) => ({
    seriesTeamId: team.id,
    xuids: new Set(team.players.flatMap((player) => (player.xboxId == null ? [] : [unwrapXuid(player.xboxId)]))),
    unidentifiedPlayerCount: team.players.filter((player) => player.xboxId == null).length,
  }));
  const rosters = presentMatchRosters(detail);
  if (
    configured.length !== 2 ||
    new Set(configured.map((team) => team.seriesTeamId)).size !== 2 ||
    configured.some((team) => team.xuids.size === 0) ||
    [...configured[0].xuids].some((xuid) => configured[1].xuids.has(xuid)) ||
    rosters.length !== 2 ||
    detail.teams.length !== 2 ||
    new Set(detail.teams.map((team) => team.matchTeamId)).size !== 2 ||
    detail.teams.some((team) => !rosters.some((roster) => roster.matchTeamId === team.matchTeamId)) ||
    [...rosters[0].xuids].some((xuid) => rosters[1].xuids.has(xuid))
  ) {
    return new Map();
  }
  const resolution = resolveSeriesTeamMapping(configured, rosters);
  if (resolution == null) {
    return new Map();
  }
  return new Map(
    resolution.map((entry) => [entry.matchTeamId, series.teams.findIndex((team) => team.id === entry.seriesTeamId)]),
  );
}

function collectSeriesTeamSlots(
  series: ViewerSeriesTab,
  details: readonly MatchDetail[],
): ReadonlyMap<number, number> | null {
  let result: Map<number, number> | null = null;
  for (const detail of details) {
    const slots = resolveSourceTeamSlots(series, detail);
    const mapped = new Map<number, number>();
    for (const team of detail.teams) {
      const slot = slots.get(team.matchTeamId);
      if (slot != null && team.seriesTeamId != null) {
        mapped.set(team.seriesTeamId, slot);
      }
    }
    if (mapped.size !== 2 || new Set(mapped.values()).size !== 2) {
      continue;
    }
    const previous = result;
    if (previous != null && [...mapped].some(([id, slot]) => previous.get(id) !== slot)) {
      return null;
    }
    result = mapped;
  }
  return result ?? new Map();
}

export function resolveSeriesTeamSlots(
  series: ViewerSeriesTab,
  details: readonly MatchDetail[],
): ReadonlyMap<number, number> {
  return collectSeriesTeamSlots(series, details) ?? new Map();
}

export function resolveMatchTeamSlots(
  series: ViewerSeriesTab,
  detail: MatchDetail,
  details: readonly MatchDetail[],
): ReadonlyMap<number, number> {
  const seriesSlots = collectSeriesTeamSlots(series, details);
  if (seriesSlots == null) {
    return new Map();
  }
  const direct = resolveSourceTeamSlots(series, detail);
  const mapped = new Map<number, number>();
  for (const team of detail.teams) {
    const slot = team.seriesTeamId == null ? undefined : seriesSlots.get(team.seriesTeamId);
    if (slot != null) {
      mapped.set(team.matchTeamId, slot);
    }
  }
  if (mapped.size !== 2 || new Set(mapped.values()).size !== 2 || detail.teams.length !== 2) {
    return direct;
  }
  if (direct.size === 2 && [...mapped].some(([id, slot]) => direct.get(id) !== slot)) {
    return new Map();
  }
  return mapped;
}

export function resolveDetailTeamColors(
  series: ViewerSeriesTab,
  details: readonly MatchDetail[],
): readonly TeamColor[] | undefined {
  if (series.teamColors == null) {
    return undefined;
  }
  const slots = resolveSeriesTeamSlots(series, details);
  const colors = [...slots]
    .sort(([left], [right]) => left - right)
    .flatMap(([, slot]) => series.teamColors?.[slot] ?? []);
  return colors.length === 2 ? colors : undefined;
}

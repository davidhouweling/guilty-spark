import type { SeriesDetailResponse } from "@guilty-spark/shared/contracts/stats/detail";
import { unwrapXuid } from "@guilty-spark/shared/halo/match-stats";

type AvailableInterval = Extract<
  Extract<NonNullable<SeriesDetailResponse["rosterChanges"]>, { status: "available" }>["intervals"][number],
  { status: "available" }
>;
type Change = AvailableInterval["changes"][number];

function playerNames(response: SeriesDetailResponse): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  const players = [
    ...(response.aggregation.status === "resolved" ? response.aggregation.players : []),
    ...response.matches.results.flatMap((result) => (result.status === "resolved" ? result.detail.players : [])),
  ];
  for (const player of players) {
    const name = player.gamertag?.trim();
    const xuid = player.xuid ?? unwrapXuid(player.playerId);
    if (/^\d+$/.test(xuid) && name != null && name.length > 0 && !names.has(xuid)) {
      names.set(xuid, name);
    }
  }
  return names;
}

function changeText(change: Change, interval: AvailableInterval, names: ReadonlyMap<string, string>): string {
  const name = (xuid: string): string => names.get(xuid) ?? "Unknown player";
  const added = change.addedXuids.map(name);
  const removed = change.removedXuids.map(name);
  const movesAcrossTeams = interval.changes.some(
    (other) =>
      other.seriesTeamId !== change.seriesTeamId &&
      (other.addedXuids.some((id) => change.removedXuids.includes(id)) ||
        other.removedXuids.some((id) => change.addedXuids.includes(id))),
  );
  if (change.confidence === "strong" && added.length === 1 && removed.length === 1 && !movesAcrossTeams) {
    return `${added[0]} subbed in for ${removed[0]}`;
  }
  return [removed.length ? `Left: ${removed.join(", ")}` : null, added.length ? `Joined: ${added.join(", ")}` : null]
    .filter((part) => part != null)
    .join("; ");
}

export function presentRosterChanges(
  response: SeriesDetailResponse,
  teamOverrides: ReadonlyMap<number, string>,
  hideTeamNames: boolean,
): ReadonlyMap<string, readonly string[]> {
  if (response.rosterChanges?.status !== "available") {
    return new Map();
  }
  const names = playerNames(response);
  const teams = new Map(
    response.aggregation.status === "resolved"
      ? response.aggregation.teams.map((team) => [team.seriesTeamId, team.name?.trim()])
      : [],
  );
  const notices = new Map<string, string[]>();
  for (const interval of response.rosterChanges.intervals) {
    if (interval.status !== "available") {
      continue;
    }
    const before = response.matches.matchIds.indexOf(interval.beforeMatchId);
    const after = response.matches.matchIds.indexOf(interval.afterMatchId);
    if (before < 0 || after < 0) {
      continue;
    }
    for (const change of interval.changes) {
      const text = changeText(change, interval, names);
      if (!text) {
        continue;
      }
      const confidence = change.confidence === "inferred" ? "Inferred roster change" : "Roster change";
      const label = teamOverrides.get(change.seriesTeamId) ?? teams.get(change.seriesTeamId);
      const team = hideTeamNames || label == null || label.length === 0 ? "Unknown team" : label;
      const list = notices.get(interval.afterMatchId) ?? [];
      list.push(
        `${confidence} between matches ${(before + 1).toString()} and ${(after + 1).toString()} (${team}): ${text}`,
      );
      notices.set(interval.afterMatchId, list);
    }
  }
  return notices;
}

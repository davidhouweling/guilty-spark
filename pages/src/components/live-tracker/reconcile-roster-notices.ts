import type { SeriesDetailResponse } from "@guilty-spark/shared/contracts/stats/detail";
import type { LiveTrackerStateMessage } from "@guilty-spark/shared/live-tracker/types";
import { unwrapXuid } from "@guilty-spark/shared/halo/match-stats";
import type { LiveTrackerSubstitutionRenderModel } from "./types";

type AnyInterval = Extract<
  NonNullable<SeriesDetailResponse["rosterChanges"]>,
  { status: "available" }
>["intervals"][number];
type Interval = Extract<AnyInterval, { status: "available" }>;
interface Barrier {
  status: "unavailable";
  beforeMatchId: string;
  afterMatchId: string;
  earliestTime: number | null;
}
type ReconciliationInterval = Interval | Barrier;
type Change = Interval["changes"][number];
interface Candidate {
  interval: Interval;
  change: Change;
}
interface Recorded {
  index: number;
  out: string | null;
  incoming: string | null;
  teamId: number | null;
  time: number;
}

function playerXuid(message: LiveTrackerStateMessage, playerId: string): string | null {
  const associations = message.data.playersAssociationData;
  const xboxId = associations?.[playerId]?.xboxId;
  if (xboxId == null) {
    return null;
  }
  const xuid = unwrapXuid(xboxId);
  if (!/^\d+$/.test(xuid)) {
    return null;
  }
  const matches = Object.values(associations ?? {}).filter(
    (player) => player.xboxId != null && unwrapXuid(player.xboxId) === xuid,
  );
  return matches.length === 1 ? xuid : null;
}

function mappedTeamId(
  message: LiveTrackerStateMessage,
  detail: SeriesDetailResponse,
  teamIndex: number,
): number | null {
  if (detail.aggregation.status !== "resolved") {
    return null;
  }
  const name = message.data.teams.at(teamIndex)?.name;
  if (
    name == null ||
    name.trim().length === 0 ||
    message.data.teams.filter((team) => team.name === name).length !== 1
  ) {
    return null;
  }
  const matches = detail.aggregation.teams.filter((team) => team.name === name);
  return matches.length === 1 ? (matches[0]?.seriesTeamId ?? null) : null;
}

function matchTimes(detail: SeriesDetailResponse, matchId: string): { start: number; end: number } | null {
  if (detail.matches.matchIds.filter((id) => id === matchId).length !== 1) {
    return null;
  }
  const results = detail.matches.results.filter((result) => result.matchId === matchId);
  const result = results.length === 1 ? results[0] : undefined;
  if (result?.status !== "resolved" || result.detail.matchId !== matchId) {
    return null;
  }
  const start = Date.parse(result.detail.startTime);
  const end = Date.parse(result.detail.endTime);
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? { start, end } : null;
}

function barrierFor(interval: AnyInterval, detail: SeriesDetailResponse): Barrier {
  const before = matchTimes(detail, interval.beforeMatchId);
  const after = matchTimes(detail, interval.afterMatchId);
  return {
    status: "unavailable",
    beforeMatchId: interval.beforeMatchId,
    afterMatchId: interval.afterMatchId,
    earliestTime: before != null && after != null && before.start < after.start ? before.start : null,
  };
}

function isReversed(
  candidate: Candidate,
  out: string,
  incoming: string,
  time: number,
  intervals: readonly ReconciliationInterval[],
): boolean {
  const observedOut = candidate.change.removedXuids.includes(out);
  const observedIn = candidate.change.addedXuids.includes(incoming);
  return intervals.some((interval) => {
    if (interval.status !== "available") {
      return false;
    }
    const laterTime = Date.parse(interval.beforeStartTime);
    if (
      laterTime < Date.parse(candidate.interval.beforeStartTime) ||
      (interval !== candidate.interval && Date.parse(interval.afterEndTime) > time)
    ) {
      return false;
    }
    return interval.changes.some(
      (change) =>
        (observedOut && change.addedXuids.includes(out)) || (observedIn && change.removedXuids.includes(incoming)),
    );
  });
}

function findCandidate(
  out: string,
  incoming: string,
  time: number,
  teamId: number,
  intervals: readonly ReconciliationInterval[],
): Candidate | null {
  if (!Number.isFinite(time)) {
    return null;
  }
  const candidates = intervals.flatMap((interval, index) => {
    // Unknown earlier changes may have been recorded late. A later unknown
    // change cannot affect a record before its first match has even started.
    if (
      interval.status !== "available" ||
      intervals.some(
        (other, otherIndex) =>
          other.status === "unavailable" &&
          (otherIndex < index ||
            other.earliestTime == null ||
            other.earliestTime < Date.parse(interval.beforeStartTime) ||
            time >= other.earliestTime),
      )
    ) {
      return [];
    }
    return interval.changes.flatMap((change) => {
      if (
        teamId !== change.seriesTeamId ||
        time < Date.parse(interval.afterEndTime) ||
        (!change.removedXuids.includes(out) && !change.addedXuids.includes(incoming))
      ) {
        return [];
      }
      const candidate = { interval, change };
      return isReversed(candidate, out, incoming, time, intervals) ? [] : [candidate];
    });
  });
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

function connectedChain(records: readonly Recorded[], start: string, end: string): readonly Recorded[] {
  // Only a unique, strictly ordered path between both observed endpoints
  // supports suppressing its intermediate records.
  const chain: Recorded[] = [];
  const visited = new Set<string>();
  let current = start;
  let previousTime = -Infinity;
  while (current !== end) {
    const player = current;
    if (
      visited.has(player) ||
      records.filter((record) => record.incoming === player).length !== (chain.length ? 1 : 0)
    ) {
      return [];
    }
    visited.add(player);
    const next = records.filter((record) => record.out === player);
    const record = next.length === 1 ? next[0] : undefined;
    if (record?.incoming == null || record.time <= previousTime) {
      return [];
    }
    chain.push(record);
    current = record.incoming;
    previousTime = record.time;
  }
  return records.filter((record) => record.incoming === end).length === 1 &&
    records.every((record) => record.out !== end)
    ? chain
    : [];
}

function coveredChains(
  records: readonly Recorded[],
  intervals: readonly ReconciliationInterval[],
): ReadonlySet<number> {
  const covered = new Set<number>();
  for (const interval of intervals) {
    if (interval.status !== "available") {
      continue;
    }
    for (const change of interval.changes) {
      if (change.removedXuids.length !== 1 || change.addedXuids.length !== 1) {
        continue;
      }
      const [start] = change.removedXuids;
      const [end] = change.addedXuids;
      const relevant = records.filter(
        (record) =>
          (record.teamId === change.seriesTeamId || record.teamId == null) &&
          (!Number.isFinite(record.time) ||
            (record.time >= Date.parse(interval.afterEndTime) && record.time <= Date.parse(interval.beforeStartTime))),
      );
      if (
        relevant.some(
          (record) =>
            record.teamId == null || record.out == null || record.incoming == null || !Number.isFinite(record.time),
        )
      ) {
        continue;
      }
      const chain = connectedChain(relevant, start, end);
      const last = chain.at(-1);
      const chainPlayers = new Set(chain.flatMap((record) => [record.out, record.incoming]));
      const crossTeamChange = interval.changes.some(
        (other) =>
          other.seriesTeamId !== change.seriesTeamId &&
          [...other.removedXuids, ...other.addedXuids].some((xuid) => chainPlayers.has(xuid)),
      );
      if (
        last == null ||
        crossTeamChange ||
        findCandidate(start, end, last.time, change.seriesTeamId, intervals)?.change !== change
      ) {
        continue;
      }
      for (const record of chain) {
        covered.add(record.index);
      }
    }
  }
  return covered;
}

export function reconcileRosterNotices(
  message: LiveTrackerStateMessage | null,
  detail: SeriesDetailResponse | null,
  substitutions: readonly LiveTrackerSubstitutionRenderModel[],
): readonly LiveTrackerSubstitutionRenderModel[] {
  if (message == null || detail?.rosterChanges?.status !== "available") {
    return substitutions;
  }
  const intervals = detail.rosterChanges.intervals.map((interval): ReconciliationInterval =>
    interval.status === "available" &&
    detail.matches.matchIds.includes(interval.beforeMatchId) &&
    detail.matches.matchIds.includes(interval.afterMatchId)
      ? interval
      : barrierFor(interval, detail),
  );
  const records = message.data.substitutions.map((recorded, index): Recorded => ({
    index,
    out: playerXuid(message, recorded.playerOutId),
    incoming: playerXuid(message, recorded.playerInId),
    teamId: mappedTeamId(message, detail, recorded.teamIndex),
    time: Date.parse(recorded.timestamp),
  }));
  const chains = coveredChains(records, intervals);
  return substitutions.filter((_substitution, index) => {
    const record = records.at(index);
    if (record == null) {
      return true;
    }
    return (
      record.out == null ||
      record.incoming == null ||
      record.teamId == null ||
      (!chains.has(index) && findCandidate(record.out, record.incoming, record.time, record.teamId, intervals) == null)
    );
  });
}

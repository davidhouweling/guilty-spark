import { getTime, isValid, parseISO } from "date-fns";
import type { MatchStats } from "halo-infinite-api";
import { getMatchDerivedRosters, resolveMatchDerivedSeriesTeams } from "./match-derived-series-team-mapping";
import type { MatchDerivedTeamResult } from "./match-derived-series-team-mapping";
import type { RosterChangeEvidence, RosterChangeInterval } from "./types";

type Resolved = Extract<MatchDerivedTeamResult, { status: "resolved" }>;
interface TimedMatch {
  match: MatchStats;
  start: number;
  end: number;
  result: MatchDerivedTeamResult;
  overlapping: boolean;
}
type TeamRosters = Map<number, ReadonlySet<string>>;

function completeParticipation(match: MatchStats): boolean {
  return match.Players.every((player) => {
    const info = player.ParticipationInfo;
    return (
      player.PlayerType === 1 &&
      Object.is(info.PresentAtBeginning, true) &&
      Object.is(info.PresentAtCompletion, true) &&
      Object.is(info.JoinedInProgress, false) &&
      Object.is(info.LeftInProgress, false) &&
      player.PlayerTeamStats.length === 1 &&
      player.PlayerTeamStats[0]?.TeamId === player.LastTeamId
    );
  });
}

function mappedRosters(match: MatchStats, result: Resolved): TeamRosters | null {
  const rosters = getMatchDerivedRosters(match);
  if (rosters == null || rosters.some((roster) => !Number.isSafeInteger(roster.teamId))) {
    return null;
  }
  const mapped: TeamRosters = new Map();
  for (const roster of rosters) {
    const seriesId = result.matchTeamIdToSeriesTeamId.get(roster.teamId);
    if (seriesId == null || mapped.has(seriesId)) {
      return null;
    }
    mapped.set(seriesId, roster.xuids);
  }
  return mapped.size === 2 ? mapped : null;
}

function intersectionSize(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  return [...left].filter((xuid) => right.has(xuid)).length;
}

// Require direct support on both sides and no opposing player evidence, rather than
// interpreting the resolver's strongest-first overlap margin as confidence.
function supportsOrientation(left: TeamRosters, right: TeamRosters): boolean {
  if (left.size !== 2 || right.size !== 2) {
    return false;
  }
  for (const [id, roster] of left) {
    const same = right.get(id);
    if (same == null || intersectionSize(roster, same) === 0) {
      return false;
    }
    for (const [otherId, other] of right) {
      if (otherId !== id && intersectionSize(roster, other) > 0) {
        return false;
      }
    }
  }
  return true;
}

function strongOrientation(entry: TimedMatch, all: readonly TimedMatch[]): boolean {
  if (entry.result.status !== "resolved" || !completeParticipation(entry.match)) {
    return false;
  }
  if (all.some((candidate) => candidate.result.status !== "resolved" || candidate.overlapping)) {
    return false;
  }
  const rosters = mappedRosters(entry.match, entry.result);
  const anchor = all.find(
    (candidate) => candidate.result.status === "resolved" && candidate.result.evidence.kind === "anchor",
  );
  if (rosters == null || anchor == null || anchor.overlapping || anchor.result.status !== "resolved") {
    return false;
  }
  const anchorRosters = mappedRosters(anchor.match, anchor.result);
  if (anchorRosters == null || !supportsOrientation(rosters, anchorRosters)) {
    return false;
  }
  for (const other of all) {
    if (other === entry || other.result.status !== "resolved") {
      continue;
    }
    const otherRosters = mappedRosters(other.match, other.result);
    if (other.overlapping || !completeParticipation(other.match) || otherRosters == null) {
      return false;
    }
    // Disconnected references are neutral, but any opposing overlap is contrary.
    for (const [id, roster] of rosters) {
      for (const [otherId, otherRoster] of otherRosters) {
        if (id !== otherId && intersectionSize(roster, otherRoster) > 0) {
          return false;
        }
      }
    }
  }
  return true;
}

function interval(before: TimedMatch, after: TimedMatch, all: readonly TimedMatch[]): RosterChangeInterval {
  const ids = { beforeMatchId: before.match.MatchId, afterMatchId: after.match.MatchId };
  if (
    before.overlapping ||
    after.overlapping ||
    before.result.status !== "resolved" ||
    after.result.status !== "resolved"
  ) {
    return { status: "unavailable", ...ids };
  }
  const left = mappedRosters(before.match, before.result);
  const right = mappedRosters(after.match, after.result);
  if (left == null || right == null || [...left.keys()].some((id) => !right.has(id))) {
    return { status: "unavailable", ...ids };
  }
  const strong = supportsOrientation(left, right) && strongOrientation(before, all) && strongOrientation(after, all);
  const changes: Extract<RosterChangeInterval, { status: "available" }>["changes"][number][] = [];
  for (const [seriesTeamId, oldRoster] of left) {
    const newRoster = right.get(seriesTeamId);
    if (newRoster == null) {
      return { status: "unavailable", ...ids };
    }
    const addedXuids = [...newRoster].filter((xuid) => !oldRoster.has(xuid)).sort();
    const removedXuids = [...oldRoster].filter((xuid) => !newRoster.has(xuid)).sort();
    if (addedXuids.length || removedXuids.length) {
      changes.push({
        seriesTeamId,
        addedXuids,
        removedXuids,
        confidence: strong && addedXuids.length === 1 && removedXuids.length === 1 ? "strong" : "inferred",
      });
    }
  }
  return {
    status: "available",
    ...ids,
    afterEndTime: before.match.MatchInfo.EndTime,
    beforeStartTime: after.match.MatchInfo.StartTime,
    changes,
  };
}

function validTime(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value);
}

/**
 * Null represents a known unavailable match. Unlisted matches cannot be detected.
 * Unplaceable matches make the whole chronology unavailable; no input order is
 * assumed. Timed unusable or overlapping matches remain barriers, not bridges.
 */
export function deriveRosterChangeEvidence(matches: readonly (MatchStats | null)[]): RosterChangeEvidence {
  if (matches.some((match) => match == null)) {
    return { status: "unavailable" };
  }
  const present = matches.filter((match): match is MatchStats => match != null);
  const results = resolveMatchDerivedSeriesTeams(present);
  const timed: TimedMatch[] = [];
  for (const [index, match] of present.entries()) {
    const start = parseISO(match.MatchInfo.StartTime);
    const end = parseISO(match.MatchInfo.EndTime);
    const result = results[index];
    if (
      !validTime(match.MatchInfo.StartTime) ||
      !validTime(match.MatchInfo.EndTime) ||
      !isValid(start) ||
      !isValid(end) ||
      getTime(end) <= getTime(start) ||
      result == null
    ) {
      return { status: "unavailable" };
    }
    timed.push({ match, start: getTime(start), end: getTime(end), result, overlapping: false });
  }
  timed.sort((a, b) => a.start - b.start);
  for (const [index, current] of timed.entries()) {
    for (const other of timed.slice(index + 1)) {
      if (other.start >= current.end) {
        break;
      }
      current.overlapping = true;
      other.overlapping = true;
    }
  }
  const intervals: RosterChangeInterval[] = [];
  for (let index = 1; index < timed.length; index += 1) {
    const before = timed[index - 1];
    const after = timed[index];
    if (before != null && after != null) {
      intervals.push(interval(before, after, timed));
    }
  }
  return { status: "available", intervals };
}

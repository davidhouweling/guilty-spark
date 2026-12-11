import type { MatchStats } from "halo-infinite-api";
import { getTime, isValid, parseISO } from "date-fns";
import { getPlayerXuid } from "@guilty-spark/shared/halo/match-stats";

interface Roster {
  teamId: number;
  xuids: Set<string>;
}
type Pair = readonly [Roster, Roster];
interface ReferenceEvidence {
  matchId: string;
  distance: number;
  referenceTeams: readonly [
    { matchTeamId: number; seriesTeamId: number; size: number },
    { matchTeamId: number; seriesTeamId: number; size: number },
  ];
  /** Rows follow candidateTeams; columns follow referenceTeams. */
  overlaps: readonly [readonly [number, number], readonly [number, number]];
  same: number;
  swapped: number;
}

export type MatchDerivedTeamResult =
  | { status: "invalid"; matchId: string }
  | { status: "ambiguous"; matchId: string }
  | {
      status: "resolved";
      matchId: string;
      matchTeamIdToSeriesTeamId: ReadonlyMap<number, number>;
      evidence:
        | { kind: "anchor" }
        | {
            kind: "overlap";
            candidateTeams: readonly [{ matchTeamId: number; size: number }, { matchTeamId: number; size: number }];
            references: readonly ReferenceEvidence[];
          };
    };

type ResolvedResult = Extract<MatchDerivedTeamResult, { status: "resolved" }>;
interface Candidate {
  index: number;
  matchId: string;
  time: number;
  rosters: Pair;
  resolution?: ResolvedResult;
}

export function getMatchDerivedRosters(match: MatchStats): Pair | null {
  if (match.Teams.length !== 2 || match.Teams[0]?.TeamId === match.Teams[1]?.TeamId) {
    return null;
  }
  const teams = [...match.Teams].sort((a, b) => a.TeamId - b.TeamId);
  const [first, second] = teams;
  if (first == null || second == null) {
    return null;
  }
  const rosters: Pair = [
    { teamId: first.TeamId, xuids: new Set<string>() },
    { teamId: second.TeamId, xuids: new Set<string>() },
  ];
  const seen = new Set<string>();
  for (const player of match.Players) {
    if (player.PlayerType !== 1) {
      continue;
    }
    const xuid = getPlayerXuid(player);
    const roster = rosters.find((entry) => entry.teamId === player.LastTeamId);
    if (!/^\d+$/.test(xuid) || seen.has(xuid) || roster == null) {
      return null;
    }
    seen.add(xuid);
    roster.xuids.add(xuid);
  }
  return rosters.every((roster) => roster.xuids.size > 0) ? rosters : null;
}

function overlap(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  let count = 0;
  for (const xuid of left) {
    if (right.has(xuid)) {
      count += 1;
    }
  }
  return count;
}

function compareRosters(
  candidate: Candidate,
  reference: Candidate,
  stableIds: readonly [number, number],
  distance: number,
): ReferenceEvidence {
  const mapping = reference.resolution?.matchTeamIdToSeriesTeamId;
  const [left, right] = reference.rosters;
  const [first, second] = mapping?.get(left.teamId) === stableIds[0] ? [left, right] : [right, left];
  const firstFirst = overlap(candidate.rosters[0].xuids, first.xuids);
  const firstSecond = overlap(candidate.rosters[0].xuids, second.xuids);
  const secondFirst = overlap(candidate.rosters[1].xuids, first.xuids);
  const secondSecond = overlap(candidate.rosters[1].xuids, second.xuids);
  return {
    matchId: reference.matchId,
    distance,
    referenceTeams: [
      { matchTeamId: first.teamId, seriesTeamId: stableIds[0], size: first.xuids.size },
      { matchTeamId: second.teamId, seriesTeamId: stableIds[1], size: second.xuids.size },
    ],
    overlaps: [
      [firstFirst, firstSecond],
      [secondFirst, secondSecond],
    ],
    same: firstFirst + secondSecond,
    swapped: firstSecond + secondFirst,
  };
}

function resolveCandidate(
  candidate: Candidate,
  position: number,
  candidates: readonly Candidate[],
  stableIds: readonly [number, number],
): { result: ResolvedResult; margin: number } | null {
  const references = candidates.flatMap((entry, index) =>
    entry.resolution == null ? [] : [compareRosters(candidate, entry, stableIds, Math.abs(position - index))],
  );
  const same = references.reduce((sum, entry) => sum + entry.same, 0);
  const swapped = references.reduce((sum, entry) => sum + entry.swapped, 0);
  if (same === swapped) {
    return null;
  }
  const [firstId, secondId] = same > swapped ? stableIds : [stableIds[1], stableIds[0]];
  return {
    margin: Math.abs(same - swapped),
    result: {
      status: "resolved",
      matchId: candidate.matchId,
      matchTeamIdToSeriesTeamId: new Map([
        [candidate.rosters[0].teamId, firstId],
        [candidate.rosters[1].teamId, secondId],
      ]),
      evidence: {
        kind: "overlap",
        candidateTeams: [
          { matchTeamId: candidate.rosters[0].teamId, size: candidate.rosters[0].xuids.size },
          { matchTeamId: candidate.rosters[1].teamId, size: candidate.rosters[1].xuids.size },
        ],
        references,
      },
    },
  };
}

/**
 * Best-effort roster continuity, not a probability or a permanent player affiliation.
 * Humans are grouped by their last match team using normalized numeric XUIDs, including
 * joiners; invalid or empty rosters cannot supply evidence. The first usable match
 * anchors the series IDs. Matches are ordered by start time, but output remains in input
 * order. Duplicate IDs, duplicate valid start times and invalid times are unusable.
 *
 * Each round compares both orientations with every resolved match, summing raw overlap.
 * Resolve the greatest absolute margin first; equal greatest margins resolve together
 * using the same snapshot. Recompute remaining matches until no nonzero margin remains.
 * No overlap, balanced evidence, or disconnected turnover stays ambiguous; raw team
 * IDs/order never break an orientation tie. Evidence records all comparisons available
 * when decided, with per-side overlaps, sizes, and distances in usable match positions.
 *
 * This strongest-first heuristic is not a global optimum or calibrated confidence.
 * Overlap can count the same player in several matches, and propagated decisions can be
 * wrong, especially across trades or turnover. Decisions are not revisited. Consumers
 * must assess confidence separately and must not infer Discord associations.
 */
export function resolveMatchDerivedSeriesTeams(matches: readonly MatchStats[]): MatchDerivedTeamResult[] {
  const counts = new Map<string, number>();
  for (const match of matches) {
    counts.set(match.MatchId, (counts.get(match.MatchId) ?? 0) + 1);
  }
  const results: MatchDerivedTeamResult[] = matches.map((match) => ({ status: "invalid", matchId: match.MatchId }));
  const candidates: Candidate[] = [];
  for (const [index, match] of matches.entries()) {
    const rosters = getMatchDerivedRosters(match);
    const start = parseISO(match.MatchInfo.StartTime);
    if (rosters == null || !isValid(start) || match.MatchId.length === 0 || counts.get(match.MatchId) !== 1) {
      continue;
    }
    candidates.push({ index, matchId: match.MatchId, time: getTime(start), rosters });
  }
  const timeCounts = new Map<number, number>();
  for (const candidate of candidates) {
    timeCounts.set(candidate.time, (timeCounts.get(candidate.time) ?? 0) + 1);
  }
  const chronological = candidates.filter((candidate) => timeCounts.get(candidate.time) === 1);
  chronological.sort((a, b) => a.time - b.time);
  const [anchor] = chronological;
  if (anchor == null) {
    return results;
  }
  const stableIds: readonly [number, number] = [anchor.rosters[0].teamId, anchor.rosters[1].teamId];
  anchor.resolution = {
    status: "resolved",
    matchId: anchor.matchId,
    matchTeamIdToSeriesTeamId: new Map(stableIds.map((id) => [id, id])),
    evidence: { kind: "anchor" },
  };
  let pending = true;
  while (pending) {
    const options: { candidate: Candidate; result: ResolvedResult; margin: number }[] = [];
    for (const [position, candidate] of chronological.entries()) {
      if (candidate.resolution != null) {
        continue;
      }
      const option = resolveCandidate(candidate, position, chronological, stableIds);
      if (option != null) {
        options.push({ candidate, ...option });
      }
    }
    if (options.length === 0) {
      pending = false;
      continue;
    }
    const maxMargin = options.reduce((maximum, option) => Math.max(maximum, option.margin), 0);
    for (const option of options) {
      if (option.margin === maxMargin) {
        option.candidate.resolution = option.result;
      }
    }
  }
  for (const candidate of chronological) {
    results[candidate.index] = candidate.resolution ?? { status: "ambiguous", matchId: candidate.matchId };
  }
  return results;
}

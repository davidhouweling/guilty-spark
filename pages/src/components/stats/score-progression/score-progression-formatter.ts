import { UnreachableError } from "@guilty-spark/shared/base/unreachable-error";
import type {
  CtfTimeline,
  DeathOverlay,
  KillRaceEvent,
  MatchAnalytics,
  TeamDeathEvent,
} from "@guilty-spark/shared/contracts/stats/match-analytics";
import { getTeamColorOrDefault } from "../../team-colors/team-colors";
import type { TeamColor } from "../../team-colors/team-colors";
import { getTeamNameWithOverride } from "./team-name";
import { extendToDuration } from "./extend-to-duration";
import {
  MATCH_SKEW_TOLERANCE_MS,
  buildFlagAdvantageOverlay,
  buildFlagChartPoints,
  buildFlagRunLegend,
  buildFlagRuns,
  isDrawableFlagRun,
} from "./modes/ctf/ctf-view-model";
import { buildKothHillWindows, buildKothHills, buildKothScoreSeries } from "./modes/koth/koth-view-model";
import { buildOddballRounds, buildOddballScoreSeries } from "./modes/oddball/oddball-view-model";
import {
  buildStrongholdsMarkers,
  buildZoneAdvantage,
  buildZoneControlStrip,
  buildZoneCountWindows,
} from "./modes/strongholds/strongholds-view-model";
import { buildSampledTeamLines } from "./sampled-team-lines";
import { HILL_PROGRESS_SCALE, ROUND_POINTS_SCALE, SCORE_SCALE } from "./score-scales";
import type {
  PlayerAdvantageData,
  ScoreDeltaData,
  ScoreLinesViewData,
  ScoreScale,
  ScoreProgressionPoint,
  ScoreProgressionTeamLine,
  ScoreProgressionViewData,
  ScoreSample,
} from "./types";

function buildScoreDelta(
  teamIds: readonly number[],
  events: readonly ScoreSample[],
  durationMs: number,
  lineType: ScoreDeltaData["lineType"],
): ScoreDeltaData | null {
  if (teamIds.length !== 2) {
    return null;
  }

  const [teamId0, teamId1] = teamIds;
  const key0 = String(teamId0);
  const key1 = String(teamId1);

  // trailing film events past the match end would leave an out-of-range sample and suppress
  // the terminal point
  const inMatchEvents = events.filter((event) => event.timestampMs <= durationMs);
  const points: ScoreProgressionPoint[] = [{ timestampMs: 0, score: 0 }];
  let minScore = 0;
  let maxScore = 0;
  let score0 = 0;
  let score1 = 0;

  for (const event of inMatchEvents) {
    // a team omitted from a sparse record carries its previous score forward (scores never drop)
    score0 = key0 in event.runningScores ? event.runningScores[key0] : score0;
    score1 = key1 in event.runningScores ? event.runningScores[key1] : score1;
    const score = score0 - score1;
    points.push({ timestampMs: event.timestampMs, score });
    if (score < minScore) {
      minScore = score;
    }
    if (score > maxScore) {
      maxScore = score;
    }
  }

  extendToDuration(points, durationMs);
  const range = maxScore - minScore;
  if (range === 0) {
    return null;
  }

  return { points, minScore, maxScore, lineType };
}

// producers clamp server-side; kept as boundary defense for payloads from an older api deploy
function inMatchDeathEvents(deathTimeline: readonly TeamDeathEvent[], durationMs: number): TeamDeathEvent[] {
  return deathTimeline.filter((death) => death.timestampMs <= durationMs);
}

function buildPlayerAdvantage(
  teamIds: readonly number[],
  { deathTimeline, respawnDurationMs }: DeathOverlay,
  durationMs: number,
  teamSize: number | null,
): PlayerAdvantageData | null {
  if (respawnDurationMs == null) {
    return null;
  }
  const inMatchDeaths = inMatchDeathEvents(deathTimeline, durationMs);
  if (teamIds.length !== 2 || inMatchDeaths.length === 0) {
    return null;
  }

  const [teamId0, teamId1] = teamIds;

  interface AdvantageEvent {
    timestampMs: number;
    teamId: number;
    delta: 1 | -1;
  }
  const events: AdvantageEvent[] = [];
  for (const death of inMatchDeaths) {
    events.push({ timestampMs: death.timestampMs, teamId: death.teamId, delta: 1 });
    const respawnTs = death.timestampMs + respawnDurationMs;
    if (respawnTs < durationMs) {
      events.push({ timestampMs: respawnTs, teamId: death.teamId, delta: -1 });
    }
  }
  events.sort((a, b) => a.timestampMs - b.timestampMs);

  const respawning = new Map<number, number>([
    [teamId0, 0],
    [teamId1, 0],
  ]);
  const points: ScoreProgressionPoint[] = [{ timestampMs: 0, score: 0 }];
  let minScore = 0;
  let maxScore = 0;
  let i = 0;

  while (i < events.length) {
    const ts = events[i].timestampMs;
    while (i < events.length && events[i].timestampMs === ts) {
      const { teamId, delta } = events[i];
      respawning.set(teamId, (respawning.get(teamId) ?? 0) + delta);
      i++;
    }
    const score = (respawning.get(teamId1) ?? 0) - (respawning.get(teamId0) ?? 0);
    points.push({ timestampMs: ts, score });
    if (score < minScore) {
      minScore = score;
    }
    if (score > maxScore) {
      maxScore = score;
    }
  }

  extendToDuration(points, durationMs);

  const range = maxScore - minScore;
  if (range === 0) {
    return null;
  }

  if (teamSize != null) {
    return { points, minScore: -teamSize, maxScore: teamSize };
  }
  return { points, minScore, maxScore };
}

function buildTeamLines(
  events: readonly KillRaceEvent[],
  teamIds: readonly number[],
  teamColorByTeamId: Map<number, string>,
  durationMs: number,
  teamNameByTeamId: ReadonlyMap<number, string>,
): ScoreProgressionTeamLine[] {
  const teamState = new Map(
    teamIds.map((teamId, slotIndex) => [
      teamId,
      {
        name: getTeamNameWithOverride(teamId, teamNameByTeamId),
        color: teamColorByTeamId.get(teamId) ?? getTeamColorOrDefault(undefined, slotIndex).hex,
        prevScore: 0,
        points: [{ timestampMs: 0, score: 0 }] as ScoreProgressionPoint[],
      },
    ]),
  );

  for (const event of events) {
    const newScore = event.runningScores[String(event.teamId)] ?? 0;

    for (const [teamId, state] of teamState) {
      if (teamId === event.teamId) {
        state.points.push({ timestampMs: event.timestampMs, score: state.prevScore });
        state.points.push({ timestampMs: event.timestampMs, score: newScore });
        state.prevScore = newScore;
      } else {
        state.points.push({ timestampMs: event.timestampMs, score: state.prevScore });
      }
    }
  }

  const teamLines: ScoreProgressionTeamLine[] = [];
  for (const [teamId, state] of teamState) {
    extendToDuration(state.points, durationMs);
    teamLines.push({ teamId, name: state.name, color: state.color, points: state.points });
  }
  return teamLines;
}

function mergeRunningScores(records: readonly Record<string, number>[]): Record<string, number> {
  const merged: Record<string, number> = {};
  for (const record of records) {
    Object.assign(merged, record);
  }
  return merged;
}

// boundary defense: a film clock can stamp the final capture a little past the duration, which
// is clamped onto the axis; anything further out is bad data and dropped
function clampEventsToDuration(events: readonly KillRaceEvent[], durationMs: number): KillRaceEvent[] {
  return events
    .filter((event) => event.timestampMs <= durationMs + MATCH_SKEW_TOLERANCE_MS)
    .map((event) => ({ ...event, timestampMs: Math.min(event.timestampMs, durationMs) }));
}

interface ResolvedTeams {
  readonly teamIds: number[];
  readonly teamColorByTeamId: Map<number, string>;
  readonly teamNameByTeamId: ReadonlyMap<number, string>;
}

function buildStepScoreLines(
  events: readonly KillRaceEvent[],
  teams: ResolvedTeams,
  playerAdvantage: PlayerAdvantageData | null,
  durationMs: number,
): ScoreLinesViewData {
  return {
    kind: "score-lines",
    durationMs,
    scoreScale: SCORE_SCALE,
    teamLines: buildTeamLines(events, teams.teamIds, teams.teamColorByTeamId, durationMs, teams.teamNameByTeamId),
    scoreDelta: buildScoreDelta(teams.teamIds, events, durationMs, "step"),
    playerAdvantage,
    markers: null,
    zoneAdvantage: null,
    roundBoundaries: [],
  };
}

function buildSampledScoreLines(
  samples: readonly ScoreSample[],
  roundBoundaries: readonly number[],
  scoreScale: ScoreScale,
  teams: ResolvedTeams,
  overlaySource: DeathOverlay,
  durationMs: number,
  teamSize: number | null,
): ScoreLinesViewData | null {
  // no samples means nothing reconstructable — offering the chart would render fake zero lines
  if (samples.length === 0) {
    return null;
  }
  return {
    kind: "score-lines",
    durationMs,
    scoreScale,
    teamLines: buildSampledTeamLines(
      samples,
      teams.teamIds,
      teams.teamColorByTeamId,
      durationMs,
      teams.teamNameByTeamId,
    ),
    scoreDelta: buildScoreDelta(teams.teamIds, samples, durationMs, "linear"),
    playerAdvantage: buildPlayerAdvantage(teams.teamIds, overlaySource, durationMs, teamSize),
    markers: null,
    zoneAdvantage: null,
    roundBoundaries,
  };
}

function resolveTeamsFromIds(
  teamIds: readonly number[],
  teamColors: readonly TeamColor[],
  teamNameByTeamId: ReadonlyMap<number, string>,
  neutralTeams: boolean,
): ResolvedTeams | null {
  if (teamIds.length === 0) {
    return null;
  }
  const sortedTeamIds = [...teamIds].sort((a, b) => a - b);
  const teamColorByTeamId = new Map(
    sortedTeamIds.map((teamId, slotIndex) => [
      teamId,
      neutralTeams
        ? slotIndex % 2 === 0
          ? "#b0b0b0"
          : "#606060"
        : (teamColors[slotIndex]?.hex ?? getTeamColorOrDefault(undefined, slotIndex).hex),
    ]),
  );
  const names = neutralTeams
    ? new Map(sortedTeamIds.map((id) => [id, `Match team ${id.toString()}`]))
    : teamNameByTeamId;
  return { teamIds: sortedTeamIds, teamColorByTeamId, teamNameByTeamId: names };
}

function resolveTeams(
  scoresByTeamId: Record<string, number> | undefined,
  teamColors: readonly TeamColor[],
  teamNameByTeamId: ReadonlyMap<number, string>,
  neutralTeams: boolean,
): ResolvedTeams | null {
  if (scoresByTeamId == null) {
    return null;
  }
  return resolveTeamsFromIds(Object.keys(scoresByTeamId).map(Number), teamColors, teamNameByTeamId, neutralTeams);
}

function rankByFrequency(teamIds: Iterable<number>): number[] {
  const counts = new Map<number, number>();
  for (const teamId of teamIds) {
    counts.set(teamId, (counts.get(teamId) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([teamId]) => teamId);
}

function drawableRunTeamIds(runs: CtfTimeline["runs"], durationMs: number): number[] {
  return runs.filter((run) => isDrawableFlagRun(run, durationMs)).flatMap((run) => [run.flagTeamId, run.carrierTeamId]);
}

function pickRosterTeamIds(primary: readonly number[], fallbacks: readonly (readonly number[])[]): number[] {
  const teamIds = new Set(primary);
  for (const teamId of fallbacks.flat()) {
    if (teamIds.size >= 2) {
      break;
    }
    teamIds.add(teamId);
  }
  return [...teamIds];
}

// the deaths carry the API's own team ids, so they outrank the film-decoded runs
function resolveCtfTeams(
  captureEvents: readonly KillRaceEvent[],
  timeline: CtfTimeline,
  teamCount: number,
  durationMs: number,
  teamColors: readonly TeamColor[],
  teamNameByTeamId: ReadonlyMap<number, string>,
  neutralTeams: boolean,
): ResolvedTeams | null {
  const captureTeamIds = Object.keys(mergeRunningScores(captureEvents.map((event) => event.runningScores))).map(Number);
  if (teamCount !== 2) {
    return resolveTeamsFromIds(captureTeamIds, teamColors, teamNameByTeamId, neutralTeams);
  }
  const teamIds = pickRosterTeamIds(captureTeamIds, [
    rankByFrequency(inMatchDeathEvents(timeline.deathTimeline, durationMs).map((death) => death.teamId)),
    rankByFrequency(drawableRunTeamIds(timeline.runs, durationMs)),
  ]);
  return resolveTeamsFromIds(teamIds, teamColors, teamNameByTeamId, neutralTeams);
}

function isFlagDecodeEmpty(timeline: CtfTimeline): boolean {
  return timeline.events.length === 0 && timeline.runs.length === 0;
}

function resolveFlagTeamIds(teamIds: readonly number[]): readonly [number, number] | null {
  if (teamIds.length !== 2) {
    return null;
  }
  const [firstTeamId, secondTeamId] = teamIds;
  return [firstTeamId, secondTeamId];
}

export function formatScoreProgression(
  scoreProgression: MatchAnalytics["scoreProgression"],
  teamColors: readonly TeamColor[],
  teamSize: number | null = null,
  teamNameByTeamId: ReadonlyMap<number, string> = new Map(),
  neutralTeams = false,
): ScoreProgressionViewData | null {
  if (scoreProgression === null) {
    return null;
  }

  const { durationMs, timeline, teamCount } = scoreProgression;

  switch (timeline.type) {
    case "kill-race": {
      const teams = resolveTeams(timeline.events.at(0)?.runningScores, teamColors, teamNameByTeamId, neutralTeams);
      if (teams == null) {
        return null;
      }
      // a trailing film event past the match end would push the lines beyond the x-axis
      const inMatchEvents = timeline.events.filter((event) => event.timestampMs <= durationMs);
      const playerAdvantage = buildPlayerAdvantage(teams.teamIds, timeline, durationMs, teamSize);
      return buildStepScoreLines(inMatchEvents, teams, playerAdvantage, durationMs);
    }
    case "koth": {
      const teams = resolveTeams(timeline.events.at(0)?.runningScores, teamColors, teamNameByTeamId, neutralTeams);
      if (teams == null) {
        return null;
      }
      const hillWindows = buildKothHillWindows(timeline, teams.teamIds, durationMs);
      const { samples, hillBoundaries } = buildKothScoreSeries(hillWindows, teams.teamIds, durationMs);
      return {
        kind: "koth",
        durationMs,
        hills: buildKothHills(timeline, hillWindows, teams.teamIds, teams.teamColorByTeamId, teams.teamNameByTeamId),
        scoreLines: buildSampledScoreLines(
          samples,
          hillBoundaries,
          HILL_PROGRESS_SCALE,
          teams,
          timeline,
          durationMs,
          teamSize,
        ),
      };
    }
    case "oddball": {
      const teams = resolveTeams(
        mergeRunningScores(timeline.rounds.map((round) => round.scores)),
        teamColors,
        teamNameByTeamId,
        neutralTeams,
      );
      if (teams == null) {
        return null;
      }
      const { samples, roundBoundaries } = buildOddballScoreSeries(timeline, teams.teamIds, durationMs);
      return {
        kind: "oddball",
        durationMs,
        rounds: buildOddballRounds(timeline, teams.teamIds, teams.teamColorByTeamId, teams.teamNameByTeamId),
        scoreLines: buildSampledScoreLines(
          samples,
          roundBoundaries,
          ROUND_POINTS_SCALE,
          teams,
          timeline,
          durationMs,
          teamSize,
        ),
      };
    }
    case "strongholds": {
      const teams = resolveTeams(
        mergeRunningScores(timeline.events.map((event) => event.runningScores)),
        teamColors,
        teamNameByTeamId,
        neutralTeams,
      );
      if (teams == null) {
        return null;
      }
      const teamLines = buildSampledTeamLines(
        timeline.events,
        teams.teamIds,
        teams.teamColorByTeamId,
        durationMs,
        teams.teamNameByTeamId,
      );
      // null rather than an empty array so "no markers" reads the same as modes without markers
      const markers = buildStrongholdsMarkers(timeline.zoneEvents, teamLines, durationMs);
      const zoneWindows = buildZoneCountWindows(timeline.zoneTimeline, teams.teamIds, durationMs);
      return {
        kind: "strongholds",
        zoneStrip: buildZoneControlStrip(zoneWindows, teamLines, durationMs),
        scoreLines: {
          kind: "score-lines",
          durationMs,
          scoreScale: SCORE_SCALE,
          teamLines,
          scoreDelta: buildScoreDelta(teams.teamIds, timeline.events, durationMs, "linear"),
          playerAdvantage: buildPlayerAdvantage(teams.teamIds, timeline, durationMs, teamSize),
          markers: markers.length > 0 ? markers : null,
          zoneAdvantage: buildZoneAdvantage(zoneWindows, durationMs),
          roundBoundaries: [],
        },
      };
    }
    case "ctf": {
      const captureEvents = clampEventsToDuration(timeline.events, durationMs);
      const teams = resolveCtfTeams(
        captureEvents,
        timeline,
        teamCount,
        durationMs,
        teamColors,
        teamNameByTeamId,
        neutralTeams,
      );
      if (teams == null) {
        return null;
      }
      const playerAdvantage = buildPlayerAdvantage(teams.teamIds, timeline, durationMs, teamSize);
      const scoreLines =
        captureEvents.length > 0 ? buildStepScoreLines(captureEvents, teams, playerAdvantage, durationMs) : null;
      const flagTeamIds = resolveFlagTeamIds(teams.teamIds);
      if (flagTeamIds == null) {
        return scoreLines;
      }
      const runs = buildFlagRuns(timeline, flagTeamIds, teams.teamColorByTeamId, durationMs, teams.teamNameByTeamId);
      if (runs.length === 0 && !isFlagDecodeEmpty(timeline)) {
        return scoreLines;
      }
      const [firstTeamId, secondTeamId] = flagTeamIds;
      return {
        kind: "ctf",
        durationMs,
        runs,
        points: buildFlagChartPoints(runs, durationMs),
        legend: buildFlagRunLegend(flagTeamIds, teams.teamColorByTeamId, teams.teamNameByTeamId),
        teamNames: [
          getTeamNameWithOverride(firstTeamId, teams.teamNameByTeamId),
          getTeamNameWithOverride(secondTeamId, teams.teamNameByTeamId),
        ],
        advantageOverlay: buildFlagAdvantageOverlay(runs, playerAdvantage),
        scoreLines,
      };
    }
    default: {
      throw new UnreachableError(timeline);
    }
  }
}

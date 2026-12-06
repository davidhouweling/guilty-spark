import { describe, expect, it } from "vitest";
import { MatchOutcome } from "halo-infinite-api";
import type { MatchStats } from "halo-infinite-api";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { seriesDetailContract } from "@guilty-spark/shared/contracts/stats/detail";
import type { MatchDetail, MatchDetailResult, SeriesDetailResponse } from "@guilty-spark/shared/contracts/stats/detail";
import { aFakeCoreStatsWith } from "@guilty-spark/shared/halo/fakes/data";
import { aMatchWithSwappableRosters, getMatchStats } from "../fakes/data";
import { aFakeSeriesDetailMatchWith } from "../fakes/series-detail.fake";
import { mapMatchDetail } from "../match-detail";
import { mapSeriesDetail } from "../series-detail";
import type { SeriesDetailOptions } from "../types";

function resolved(match: MatchStats): MatchDetailResult {
  return {
    status: "resolved",
    matchId: match.MatchId,
    detail: mapMatchDetail(match, { mapName: null, modeName: null, mapThumbnailUrl: null }),
  };
}

function detailAt(response: SeriesDetailResponse, index: number): MatchDetail {
  const result = Preconditions.checkExists(response.matches.results[index]);
  if (result.status !== "resolved") {
    throw new Error("Expected resolved match");
  }
  return result.detail;
}

function aggregate(
  response: SeriesDetailResponse,
): Extract<SeriesDetailResponse["aggregation"], { status: "resolved" }> {
  if (response.aggregation.status !== "resolved") {
    throw new Error("Expected resolved aggregation");
  }
  return response.aggregation;
}

function assemble(matches: MatchStats[], options: SeriesDetailOptions = {}): SeriesDetailResponse {
  return mapSeriesDetail(
    "series",
    matches.map((match) => match.MatchId),
    matches.map(resolved),
    matches,
    options,
  );
}

function rosterMatch(index: number, left: string[], right: string[]): MatchStats {
  const template = aFakeSeriesDetailMatchWith(index);
  const match = aMatchWithSwappableRosters({
    matchId: template.MatchId,
    startTime: template.MatchInfo.StartTime,
    mapAssetId: `map-${String(index)}`,
    team0PlayerIds: left,
    team1PlayerIds: right,
    team0Outcome: MatchOutcome.Win,
    team1Outcome: MatchOutcome.Loss,
  });
  return { ...match, MatchInfo: { ...match.MatchInfo, EndTime: template.MatchInfo.EndTime } };
}

describe("aFakeSeriesDetailMatchWith", () => {
  it.each([
    { index: 9, hour: "2024-01-01T09" },
    { index: 10, hour: "2024-01-01T10" },
    { index: 23, hour: "2024-01-01T23" },
    { index: 24, hour: "2024-01-02T00" },
    { index: 29, hour: "2024-01-02T05" },
  ])("returns valid detail timestamps for index $index", ({ index, hour }) => {
    const match = aFakeSeriesDetailMatchWith(index);
    expect(match.MatchInfo.StartTime).toBe(`${hour}:00:00.000Z`);
    expect(match.MatchInfo.EndTime).toBe(`${hour}:10:00.000Z`);
    const detail = detailAt(assemble([match]), 0);
    expect(detail.startTime).toBe(match.MatchInfo.StartTime);
    expect(detail.endTime).toBe(match.MatchInfo.EndTime);
  });
});

describe("series detail identity validation", () => {
  it("rejects a resolved match missing from raw inputs beyond the first batch", () => {
    const matches = Array.from({ length: 31 }, (_, index) => aFakeSeriesDetailMatchWith(index, index !== 0));
    expect(() =>
      mapSeriesDetail(
        "series",
        matches.map((match) => match.MatchId),
        matches.map(resolved),
        matches.slice(0, 30),
      ),
    ).toThrow("Raw matches must cover exactly the distinct resolved match IDs");
  });

  it.each(["teams", "players"])("rejects duplicate %s identities that omit a raw identity", (field) => {
    const match = aFakeSeriesDetailMatchWith(1);
    const result = resolved(match);
    if (result.status !== "resolved") {
      throw new Error("Expected resolved detail");
    }
    const { detail } = result;
    if (field === "teams") {
      detail.teams[1] = Preconditions.checkExists(detail.teams[0]);
    } else {
      detail.players[1] = Preconditions.checkExists(detail.players[0]);
    }
    expect(() => mapSeriesDetail("series", [match.MatchId], [result], [match])).toThrow(
      "Raw match roster identities must match the per-game detail",
    );
  });
});

describe("mapSeriesDetail", () => {
  it("retains both numeric Oddball score sections from a real raw fixture", () => {
    const match = Preconditions.checkExists(getMatchStats("cf0fb794-2df1-4ba1-9415-00000oddball"));
    const response = assemble([match]);
    const detail = detailAt(response, 0);
    expect(detail.score.primary?.metric).toBe("rounds-won");
    expect(detail.score.secondary?.metric).toBe("score");
    expect(detail.score.primary?.teams.map((team) => team.value)).toEqual(
      match.Teams.map((team) => team.Stats.CoreStats.RoundsWon),
    );
    expect(detail.score.secondary?.teams.map((team) => team.value)).toEqual(
      match.Teams.map((team) => team.Stats.CoreStats.Score),
    );
    expect(detail.score.secondary?.teams.map((team) => team.seriesTeamId)).toEqual(
      match.Teams.map((team) => team.TeamId),
    );
    expect(aggregate(response).gamesPlayed).toBe(1);
  });
  it("uses chronological anchors and actual IDs while preserving caller order and raw details", () => {
    const anchor = aFakeSeriesDetailMatchWith(0);
    const swapped = aFakeSeriesDetailMatchWith(1, true);
    const matches = [swapped, anchor];
    const originalMatches = structuredClone(matches);
    const results = matches.map(resolved);
    const originalResults = structuredClone(results);
    const response = mapSeriesDetail("series", ["match-1", "match-0"], results, matches);
    const detail = detailAt(response, 0);
    expect(response.matches.matchIds).toEqual(["match-1", "match-0"]);
    expect(detail.teams.map((team) => [team.matchTeamId, team.seriesTeamId])).toEqual([
      [7, 3],
      [3, 7],
    ]);
    expect(detail.score.primary?.teams).toEqual([
      { matchTeamId: 7, seriesTeamId: 3, value: 50 },
      { matchTeamId: 3, seriesTeamId: 7, value: 40 },
    ]);
    expect(detail.players.map((player) => player.teamStats.map((row) => [row.matchTeamId, row.seriesTeamId]))).toEqual([
      [[7, 3]],
      [[7, 3]],
      [[3, 7]],
      [[3, 7]],
    ]);
    expect(detail.players.map((player) => player.lastMatchTeamId)).toEqual([7, 7, 3, 3]);
    expect(aggregate(response)).toMatchObject({
      gamesPlayed: 2,
      completedGameCount: 2,
      teams: [
        { seriesTeamId: 3, gamesWon: 0 },
        { seriesTeamId: 7, gamesWon: 2 },
      ],
    });
    expect(matches).toEqual(originalMatches);
    expect(results).toEqual(originalResults);
    expect(detail.teams[0]?.stats).toEqual(
      mapMatchDetail(swapped, {
        mapName: null,
        modeName: null,
        mapThumbnailUrl: null,
      }).teams[0]?.stats,
    );
    expect(seriesDetailContract.parse(response)).toEqual(response);
    const json = JSON.stringify(response);
    expect(json).not.toContain("CoreStats");
    expect(json).not.toContain("rawMatch");
    expect(json).not.toContain("PlayerTeamStats");
  });

  it.each<SeriesDetailOptions>([
    {},
    { isManualSeries: true },
    { teamMappingMode: "exact-roster" },
    {
      teamMappingMode: "substitution-aware",
    },
  ])("aggregates a replacement and tie for non-configured consumers (%o)", (options) => {
    const matches = [
      aFakeSeriesDetailMatchWith(0),
      aFakeSeriesDetailMatchWith(1),
      aFakeSeriesDetailMatchWith(2),
      aFakeSeriesDetailMatchWith(3, true, true),
    ];
    matches[1] = {
      ...Preconditions.checkExists(matches[1]),
      Teams: Preconditions.checkExists(matches[1]).Teams.map((team): MatchStats["Teams"][number] => ({
        ...team,
        Outcome: MatchOutcome.Tie,
      })),
    };
    const response = assemble(matches, options);
    expect(detailAt(response, 3).teams.map((team) => team.seriesTeamId)).toEqual([3, 7]);
    expect(aggregate(response)).toMatchObject({
      gamesPlayed: 4,
      completedGameCount: 4,
      teams: [
        { seriesTeamId: 3, gamesWon: 0 },
        { seriesTeamId: 7, gamesWon: 3 },
      ],
    });
    expect(aggregate(response).players.find((player) => player.playerId === "0900000000000000")).toMatchObject({
      gamesPlayed: 1,
      teamStats: [{ seriesTeamId: 7, gamesPlayed: 1 }],
    });
    expect(aggregate(response).players.find((player) => player.playerId === "0200000000000000")?.gamesPlayed).toBe(3);
  });

  it("maps trades, side swaps and every player team-stat row consistently", () => {
    const first = rosterMatch(0, ["1", "2", "3", "4"], ["5", "6", "7", "8"]);
    const traded = rosterMatch(1, ["1", "2", "3", "5"], ["4", "6", "7", "8"]);
    const swapped = rosterMatch(2, ["4", "6", "7", "8"], ["1", "2", "3", "5"]);
    const player = Preconditions.checkExists(swapped.Players.find((entry) => entry.PlayerId === "5"));
    player.PlayerTeamStats.push({ ...Preconditions.checkExists(player.PlayerTeamStats[0]), TeamId: 0 });
    const response = assemble([swapped, first, traded]);
    expect(detailAt(response, 0).teams.map((team) => team.seriesTeamId)).toEqual([1, 0]);
    expect(detailAt(response, 0).players.find((entry) => entry.playerId === "5")?.teamStats).toMatchObject([
      { matchTeamId: 0, seriesTeamId: 1 },
      { matchTeamId: 1, seriesTeamId: 0 },
    ]);
    expect(aggregate(response).players.find((entry) => entry.playerId === "5")).toMatchObject({
      gamesPlayed: 3,
      teamStats: [
        { seriesTeamId: 0, gamesPlayed: 2 },
        { seriesTeamId: 1, gamesPlayed: 2 },
      ],
    });
    expect(aggregate(response).teams.map((team) => [team.seriesTeamId, team.gamesWon])).toEqual([
      [0, 2],
      [1, 1],
    ]);
  });

  it("follows gradual turnover and collapses mapped resumed games", () => {
    const matches = [
      rosterMatch(0, ["1", "2"], ["3", "4"]),
      rosterMatch(1, ["1", "5"], ["3", "6"]),
      rosterMatch(2, ["5", "7"], ["6", "8"]),
      rosterMatch(3, ["6", "8"], ["5", "7"]),
    ];
    const previous = Preconditions.checkExists(matches[2]);
    const resumed = Preconditions.checkExists(matches[3]);
    resumed.MatchInfo.MapVariant = previous.MatchInfo.MapVariant;
    const response = assemble(matches);
    expect(detailAt(response, 3).teams.map((team) => team.seriesTeamId)).toEqual([1, 0]);
    expect(aggregate(response)).toMatchObject({
      gamesPlayed: 4,
      completedGameCount: 3,
      teams: [
        { seriesTeamId: 0, gamesWon: 2 },
        { seriesTeamId: 1, gamesWon: 1 },
      ],
    });
  });

  it("declines balanced crossed rosters without discarding match details", () => {
    const anchor = aFakeSeriesDetailMatchWith(0);
    const crossed = aFakeSeriesDetailMatchWith(1);
    crossed.Players[0] = { ...Preconditions.checkExists(crossed.Players[0]), PlayerId: "0400000000000000" };
    crossed.Players[2] = { ...Preconditions.checkExists(crossed.Players[2]), PlayerId: "0100000000000000" };
    const response = assemble([anchor, crossed], { teamMappingMode: "substitution-aware" });
    expect(response.aggregation).toEqual({ status: "unavailable", reason: "ambiguous-team-mapping" });
    expect(detailAt(response, 0).teams.map((team) => team.seriesTeamId)).toEqual([null, null]);
  });

  it.each(["disconnected rosters", "coincident starts"])("retains details but declines totals for %s", (scenario) => {
    const anchor = rosterMatch(0, ["1", "2"], ["3", "4"]);
    const later =
      scenario === "disconnected rosters"
        ? rosterMatch(1, ["5", "6"], ["7", "8"])
        : rosterMatch(1, ["1", "2"], ["3", "4"]);
    if (scenario === "coincident starts") {
      later.MatchInfo.StartTime = anchor.MatchInfo.StartTime;
    }
    const response = assemble([anchor, later]);
    expect(response.aggregation).toEqual({ status: "unavailable", reason: "ambiguous-team-mapping" });
    expect(detailAt(response, 0).teams.map((team) => team.seriesTeamId)).toEqual([null, null]);
    expect(detailAt(response, 1).teams.map((team) => team.seriesTeamId)).toEqual([null, null]);
    expect(detailAt(response, 1).players).toEqual(
      mapMatchDetail(later, { mapName: null, modeName: null, mapThumbnailUrl: null }).players,
    );
  });

  it("preserves duplicates in the response without duplicating aggregate counts", () => {
    const match = aFakeSeriesDetailMatchWith(0);
    const swapped = aFakeSeriesDetailMatchWith(1, true, true);
    const response = mapSeriesDetail(
      "series",
      [swapped.MatchId, match.MatchId, swapped.MatchId],
      [resolved(swapped), resolved(match), resolved(swapped)],
      [match, swapped],
    );
    expect(response.matches.results.map((result) => result.matchId)).toEqual(["match-1", "match-0", "match-1"]);
    expect(detailAt(response, 0).teams.map((team) => team.seriesTeamId)).toEqual([3, 7]);
    expect(detailAt(response, 2)).toEqual(detailAt(response, 0));
    expect(aggregate(response).gamesPlayed).toBe(2);
    expect(aggregate(response).players.find((player) => player.playerId === "0900000000000000")?.gamesPlayed).toBe(1);
    expect(response.rosterChanges).toEqual({
      status: "available",
      intervals: [
        {
          status: "available",
          beforeMatchId: match.MatchId,
          afterMatchId: swapped.MatchId,
          afterEndTime: match.MatchInfo.EndTime,
          beforeStartTime: swapped.MatchInfo.StartTime,
          changes: [
            {
              seriesTeamId: 7,
              addedXuids: ["0900000000000000"],
              removedXuids: ["0200000000000000"],
              confidence: "strong",
            },
          ],
        },
      ],
    });
  });

  it("does not bridge a missing requested match between resolved matches", () => {
    const first = aFakeSeriesDetailMatchWith(0);
    const last = aFakeSeriesDetailMatchWith(2, true, true);
    const missing: MatchDetailResult = { status: "unavailable", matchId: "missing", reason: "fetch-failed" };
    const response = mapSeriesDetail(
      "series",
      [last.MatchId, "missing", first.MatchId, last.MatchId],
      [resolved(last), missing, resolved(first), resolved(last)],
      [last, first],
    );
    expect(response.rosterChanges).toEqual({ status: "unavailable" });
    expect(response.matches.results.map((result) => result.matchId)).toEqual([
      last.MatchId,
      "missing",
      first.MatchId,
      last.MatchId,
    ]);
  });

  it("preserves inferred changes and unavailable overlapping intervals", () => {
    const first = rosterMatch(0, ["1", "2", "3", "4"], ["5", "6", "7", "8"]);
    const second = rosterMatch(1, ["1", "2", "9", "10"], ["5", "6", "7", "8"]);
    expect(assemble([second, first]).rosterChanges).toMatchObject({
      status: "available",
      intervals: [
        {
          status: "available",
          changes: [{ seriesTeamId: 0, addedXuids: ["10", "9"], removedXuids: ["3", "4"], confidence: "inferred" }],
        },
      ],
    });
    first.MatchInfo.EndTime = second.MatchInfo.EndTime;
    expect(assemble([first, second]).rosterChanges).toEqual({
      status: "available",
      intervals: [{ status: "unavailable", beforeMatchId: first.MatchId, afterMatchId: second.MatchId }],
    });
  });

  it("keeps independently supported intervals when another timed match cannot be mapped", () => {
    const first = rosterMatch(0, ["1", "2", "3", "4"], ["5", "6", "7", "8"]);
    const invalid = rosterMatch(1, ["1", "2", "3", "4"], ["5", "6", "7", "8"]);
    invalid.Teams = invalid.Teams.slice(0, 1);
    invalid.Players = invalid.Players.filter((player) => player.LastTeamId === invalid.Teams[0]?.TeamId);
    const third = rosterMatch(2, ["1", "2", "3", "4"], ["5", "6", "7", "8"]);
    const fourth = rosterMatch(3, ["1", "2", "3", "9"], ["5", "6", "7", "8"]);
    const response = assemble([fourth, invalid, first, third]);

    expect(response.aggregation).toEqual({ status: "unavailable", reason: "ambiguous-team-mapping" });
    expect(response.rosterChanges).toMatchObject({
      status: "available",
      intervals: [
        { status: "unavailable", beforeMatchId: first.MatchId, afterMatchId: invalid.MatchId },
        { status: "unavailable", beforeMatchId: invalid.MatchId, afterMatchId: third.MatchId },
        {
          status: "available",
          beforeMatchId: third.MatchId,
          afterMatchId: fourth.MatchId,
          changes: [{ seriesTeamId: 0, addedXuids: ["9"], removedXuids: ["4"], confidence: "inferred" }],
        },
      ],
    });
  });

  it("preserves partial failures and duplicate order without success-shaped totals", () => {
    const match = aFakeSeriesDetailMatchWith(0);
    const missing: MatchDetailResult = { status: "unavailable", matchId: "missing", reason: "not-found" };
    const response = mapSeriesDetail(
      "series",
      ["missing", match.MatchId, "missing"],
      [missing, resolved(match), missing],
      [match],
    );
    expect(response.aggregation).toEqual({ status: "unavailable", reason: "incomplete-matches" });
    expect(response.matches.results[0]).toEqual(missing);
    expect(response.matches.results[2]).toEqual(missing);
    expect(detailAt(response, 1).teams.map((team) => team.seriesTeamId)).toEqual([7, 3]);
  });

  it("makes all series mappings null for crossed rosters with changed nonsequential IDs", () => {
    const anchor = aFakeSeriesDetailMatchWith(0);
    const later = aFakeSeriesDetailMatchWith(1);
    later.Players[0] = { ...Preconditions.checkExists(later.Players[0]), PlayerId: "0400000000000000" };
    later.Players[2] = { ...Preconditions.checkExists(later.Players[2]), PlayerId: "0100000000000000" };
    const changed = {
      ...later,
      Teams: later.Teams.map((team) => ({ ...team, TeamId: team.TeamId + 10 })),
      Players: later.Players.map((player) => ({
        ...player,
        LastTeamId: player.LastTeamId + 10,
        PlayerTeamStats: player.PlayerTeamStats.map((stats) => ({ ...stats, TeamId: stats.TeamId + 10 })),
      })),
    };
    const response = assemble([anchor, changed]);
    expect(response.aggregation).toEqual({ status: "unavailable", reason: "ambiguous-team-mapping" });
    expect(detailAt(response, 0).teams.map((team) => team.seriesTeamId)).toEqual([null, null]);
    expect(detailAt(response, 1).score.primary?.teams.map((team) => team.seriesTeamId)).toEqual([null, null]);
    expect(
      detailAt(response, 1).players.flatMap((player) => player.teamStats.map((stats) => stats.seriesTeamId)),
    ).toEqual([null, null, null, null]);
  });

  it("leaves one-team and unknown-team matches explicitly unresolved", () => {
    const match = aFakeSeriesDetailMatchWith(0);
    const oneTeam = {
      ...match,
      Teams: [Preconditions.checkExists(match.Teams[0])],
      Players: match.Players.slice(0, 2),
    };
    expect(assemble([oneTeam]).aggregation).toEqual({ status: "unavailable", reason: "ambiguous-team-mapping" });
    const unknownTeam = { ...match, Players: match.Players.map((player) => ({ ...player, LastTeamId: 99 })) };
    expect(assemble([unknownTeam]).aggregation).toEqual({ status: "unavailable", reason: "ambiguous-team-mapping" });
    const unknownStats = structuredClone(match);
    Preconditions.checkExists(unknownStats.Players[0]).PlayerTeamStats.push({
      ...Preconditions.checkExists(unknownStats.Players[0]?.PlayerTeamStats[0]),
      TeamId: 99,
    });
    const response = assemble([unknownStats]);
    expect(response.aggregation).toEqual({ status: "unavailable", reason: "ambiguous-team-mapping" });
    expect(response.rosterChanges).toEqual({ status: "unavailable" });
    expect(detailAt(response, 0).players).toEqual(
      mapMatchDetail(unknownStats, { mapName: null, modeName: null, mapThumbnailUrl: null }).players,
    );
  });

  it("rejects extra, duplicate, missing or incorrectly identified raw input and unordered results", () => {
    const match = aFakeSeriesDetailMatchWith(0);
    const other = aFakeSeriesDetailMatchWith(1);
    expect(() => mapSeriesDetail("series", [match.MatchId], [resolved(match)], [])).toThrow("Raw matches");
    expect(() => mapSeriesDetail("series", [match.MatchId], [resolved(match)], [other])).toThrow("Raw matches");
    expect(() => mapSeriesDetail("series", [match.MatchId], [resolved(match)], [match, other])).toThrow("Raw matches");
    expect(() => mapSeriesDetail("series", [match.MatchId], [resolved(match)], [match, match])).toThrow("Raw matches");
    expect(() =>
      mapSeriesDetail("series", [match.MatchId, other.MatchId], [resolved(other), resolved(match)], [match, other]),
    ).toThrow();
    expect(() =>
      mapSeriesDetail(
        "series",
        [match.MatchId],
        [resolved(match)],
        [{ ...other, MatchId: match.MatchId, Players: [] }],
      ),
    ).toThrow("Raw match roster");
  });

  it("propagates malformed aggregation computation instead of returning aggregation-failed", () => {
    const match = aFakeSeriesDetailMatchWith(0);
    const result = resolved(match);
    const malformed = {
      ...match,
      Teams: match.Teams.map((team) => ({
        ...team,
        Stats: { CoreStats: aFakeCoreStatsWith({ Kills: Number.NaN }) },
      })),
    };
    expect(() => mapSeriesDetail("series", [match.MatchId], [result], [malformed])).toThrow();
  });

  it("retains nullable context metadata without fabricating source information", () => {
    const match = aFakeSeriesDetailMatchWith(0);
    const response = assemble([match], { context: { title: "Manual series", subtitle: null }, isManualSeries: false });
    expect(response.context).toEqual({ title: "Manual series", subtitle: null });
    expect(assemble([match]).context).toBeUndefined();
    const unavailable: MatchDetailResult = { status: "unavailable", matchId: "missing", reason: "forbidden" };
    expect(mapSeriesDetail("series", ["missing"], [unavailable], []).aggregation).toEqual({
      status: "unavailable",
      reason: "incomplete-matches",
    });
  });
});

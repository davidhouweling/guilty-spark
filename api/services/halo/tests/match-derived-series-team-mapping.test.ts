import { describe, expect, it } from "vitest";
import type { MatchStats } from "halo-infinite-api";
import { aMatchWithSwappableRosters } from "../fakes/data";
import { resolveMatchDerivedSeriesTeams } from "../match-derived-series-team-mapping";

function match(index: number, left: string[], right: string[]): MatchStats {
  return aMatchWithSwappableRosters({
    matchId: `match-${String(index)}`,
    startTime: `2026-10-03T10:0${String(index)}:00Z`,
    mapAssetId: "map",
    team0PlayerIds: left,
    team1PlayerIds: right,
    team0Outcome: 0,
    team1Outcome: 0,
  });
}

function mappings(matches: MatchStats[]): string[] {
  return resolveMatchDerivedSeriesTeams(matches).map((result) =>
    result.status === "resolved" ? [...result.matchTeamIdToSeriesTeamId.values()].join(",") : result.status,
  );
}

describe("resolveMatchDerivedSeriesTeams", () => {
  it("anchors chronologically and retains input order across stable rosters and side swaps", () => {
    const first = match(0, ["1", "2"], ["3", "4"]);
    const second = match(1, ["1", "2"], ["3", "4"]);
    const third = match(2, ["3", "4"], ["1", "2"]);
    expect(mappings([third, first, second])).toEqual(["1,0", "0,1", "0,1"]);
    expect(mappings([first, third])).toEqual(["0,1", "1,0"]);
  });

  it("uses the anchor's actual team IDs as series IDs", () => {
    const matches = [match(0, ["1"], ["2"]), match(1, ["2"], ["1"])].map((entry) => ({
      ...entry,
      Teams: entry.Teams.map((team) => ({ ...team, TeamId: team.TeamId + 7 })),
      Players: entry.Players.map((player) => ({ ...player, LastTeamId: player.LastTeamId + 7 })),
    }));
    expect(mappings(matches)).toEqual(["7,8", "8,7"]);
  });

  it("handles one and two substitutions without a majority of the first roster", () => {
    const matches = [
      match(0, ["1", "2", "3", "4"], ["5", "6", "7", "8"]),
      match(1, ["1", "2", "3", "9"], ["5", "6", "7", "8"]),
      match(2, ["1", "2", "10", "11"], ["5", "6", "12", "13"]),
    ];
    expect(mappings(matches)).toEqual(["0,1", "0,1", "0,1"]);
  });

  it("uses the opposing roster when one side has fully turned over", () => {
    expect(mappings([match(0, ["1", "2"], ["3", "4"]), match(1, ["5", "6"], ["3", "4"])])).toEqual(["0,1", "0,1"]);
  });

  it("reports per-side overlap and roster sizes for both orientations", () => {
    const first = match(0, ["1", "2", "3"], ["4", "5"]);
    const second = match(1, ["4", "6"], ["1", "2", "7", "8"]);
    const [, result] = resolveMatchDerivedSeriesTeams([first, second]);
    expect(result).toMatchObject({
      status: "resolved",
      evidence: {
        candidateTeams: [
          { matchTeamId: 0, size: 2 },
          { matchTeamId: 1, size: 4 },
        ],
        references: [
          {
            matchId: "match-0",
            distance: 1,
            referenceTeams: [
              { matchTeamId: 0, seriesTeamId: 0, size: 3 },
              { matchTeamId: 1, seriesTeamId: 1, size: 2 },
            ],
            overlaps: [
              [0, 1],
              [2, 0],
            ],
            same: 0,
            swapped: 3,
          },
        ],
      },
    });
  });

  it("handles players trading sides without permanently assigning them", () => {
    const matches = [
      match(0, ["1", "2", "3", "4"], ["5", "6", "7", "8"]),
      match(1, ["1", "2", "3", "5"], ["4", "6", "7", "8"]),
      match(2, ["4", "6", "7", "8"], ["1", "2", "3", "5"]),
    ];
    expect(mappings(matches)).toEqual(["0,1", "0,1", "1,0"]);
  });

  it("follows gradual turnover with neighboring rosters rather than an accumulated first roster", () => {
    const matches = [
      match(0, ["1", "2"], ["3", "4"]),
      match(1, ["1", "5"], ["3", "6"]),
      match(2, ["5", "7"], ["6", "8"]),
      match(3, ["8", "6"], ["7", "5"]),
    ];
    expect(mappings(matches)).toEqual(["0,1", "0,1", "0,1", "1,0"]);
    expect(mappings([matches[0], matches[2]].filter((entry): entry is MatchStats => entry != null))).toEqual([
      "0,1",
      "ambiguous",
    ]);
  });

  it("normalizes wrapped XUIDs and ignores non-human players", () => {
    const first = match(0, ["1", "2"], ["3", "4"]);
    const second = match(1, ["xuid(3)", "xuid(4)"], ["xuid(1)", "xuid(2)"]);
    const [bot] = first.Players;
    if (bot == null) {
      throw new Error("Missing fixture player");
    }
    second.Players.push({ ...bot, PlayerId: "bot", PlayerType: 2, LastTeamId: 99 });
    expect(mappings([first, second])).toEqual(["0,1", "1,0"]);
  });

  it("leaves balanced trades and full turnover ambiguous rather than choosing raw sides", () => {
    const first = match(0, ["1", "2"], ["3", "4"]);
    const tie = match(1, ["1", "3"], ["2", "4"]);
    const turnover = match(2, ["5", "6"], ["7", "8"]);
    expect(mappings([first, tie, turnover])).toEqual(["0,1", "ambiguous", "ambiguous"]);
  });

  it("uses later independently resolved evidence to disambiguate an earlier tie", () => {
    const first = match(0, ["1", "2"], ["3", "4"]);
    const tie = match(1, ["1", "3"], ["2", "4"]);
    const later = match(2, ["1", "3", "5"], ["4", "6"]);
    const results = resolveMatchDerivedSeriesTeams([tie, later, first]);
    expect(mappings([tie, later, first])).toEqual(["0,1", "0,1", "0,1"]);
    expect(results[0]).toMatchObject({
      evidence: {
        kind: "overlap",
        references: [
          { matchId: "match-0", distance: 1, same: 2, swapped: 2 },
          { matchId: "match-2", distance: 1, same: 3, swapped: 0 },
        ],
      },
    });
  });

  it("uses stronger series evidence before a weak contradictory match can propagate", () => {
    const matches = [
      match(0, ["1", "2", "3", "4"], ["5", "6", "7", "8"]),
      match(1, ["1", "5", "9", "10"], ["2", "11", "12", "13"]),
      match(2, ["1", "3", "4", "9"], ["5", "6", "7", "8"]),
    ];
    expect(mappings(matches)).toEqual(["0,1", "ambiguous", "0,1"]);
  });

  it("resolves the later game before a weak contradictory neighboring game", () => {
    const matches = [
      match(0, ["1", "2", "3", "4"], ["5", "6", "7", "8"]),
      match(1, ["6", "5", "2", "11"], ["14", "10", "13", "12"]),
      match(2, ["9", "11", "3", "2"], ["7", "8", "6", "14"]),
    ];
    expect(mappings(matches)).toEqual(["0,1", "0,1", "0,1"]);
  });

  it("resolves equal margins from the same evidence snapshot", () => {
    const matches = [
      match(0, ["1", "2"], ["3", "4"]),
      match(1, ["1", "5"], ["3", "6"]),
      match(2, ["1", "6"], ["3", "5"]),
    ];
    const results = resolveMatchDerivedSeriesTeams(matches);
    expect(mappings(matches)).toEqual(["0,1", "0,1", "0,1"]);
    expect(results[1]).toMatchObject({ evidence: { references: [{ matchId: "match-0", distance: 1 }] } });
    expect(results[2]).toMatchObject({ evidence: { references: [{ matchId: "match-0", distance: 2 }] } });
  });

  it("preserves per-match mappings across input permutations and differing match team IDs", () => {
    expect.assertions(42);
    const matches = [
      match(0, ["1", "2", "3"], ["4", "5", "6"]),
      match(1, ["4", "5", "7"], ["1", "2", "8"]),
      match(2, ["1", "2", "8"], ["4", "5", "7"]),
    ].map((entry, index) => ({
      ...entry,
      Teams: entry.Teams.map((team) => ({ ...team, TeamId: team.TeamId + index * 3 })),
      Players: entry.Players.map((player) => ({ ...player, LastTeamId: player.LastTeamId + index * 3 })),
    }));
    const expected = new Map<string, number[][]>();
    expected.set("match-0", [
      [0, 0],
      [1, 1],
    ]);
    expected.set("match-1", [
      [3, 1],
      [4, 0],
    ]);
    expected.set("match-2", [
      [6, 0],
      [7, 1],
    ]);
    const permutations = [
      matches,
      [matches[0], matches[2], matches[1]],
      [matches[1], matches[0], matches[2]],
      [matches[1], matches[2], matches[0]],
      [matches[2], matches[0], matches[1]],
      [...matches].reverse(),
    ];
    for (const permutation of permutations) {
      const valid = permutation.filter((entry): entry is MatchStats => entry != null);
      const results = resolveMatchDerivedSeriesTeams(valid);
      expect(results.map((result) => result.matchId)).toEqual(valid.map((entry) => entry.MatchId));
      for (const result of results) {
        expect(result.status).toBe("resolved");
        if (result.status === "resolved") {
          expect([...result.matchTeamIdToSeriesTeamId]).toEqual(expected.get(result.matchId));
        }
      }
    }
  });

  it("rejects malformed rosters and anchors at the first usable match", () => {
    const base = match(0, ["1", "2"], ["3", "4"]);
    const noTeam = { ...base, Teams: base.Teams.slice(0, 1) };
    const repeated = match(1, ["1", "xuid(1)"], ["3"]);
    const empty = match(2, ["1"], []);
    const invalidPlayer = match(3, ["1", "not-a-xuid"], ["3"]);
    const valid = match(4, ["1"], ["3"]);
    const last = match(5, ["3"], ["1"]);
    expect(mappings([noTeam, repeated, empty, invalidPlayer, valid, last])).toEqual([
      "invalid",
      "invalid",
      "invalid",
      "invalid",
      "0,1",
      "1,0",
    ]);
  });

  it("rejects duplicate team IDs and human players assigned outside the match teams", () => {
    const first = match(0, ["1"], ["2"]);
    const duplicateTeams = { ...first, Teams: [first.Teams[0], first.Teams[0]].filter((team) => team != null) };
    const second = match(1, ["1"], ["2"]);
    second.Players = second.Players.map((player) => ({ ...player, LastTeamId: 99 }));
    expect(mappings([duplicateTeams, second])).toEqual(["invalid", "invalid"]);
  });

  it("rejects duplicate match IDs and invalid timestamps", () => {
    const first = match(0, ["1"], ["2"]);
    const duplicate = { ...match(1, ["1"], ["2"]), MatchId: first.MatchId };
    const invalidTime = match(2, ["1"], ["2"]);
    invalidTime.MatchInfo.StartTime = "not-a-date";
    expect(mappings([first, duplicate, invalidTime])).toEqual(["invalid", "invalid", "invalid"]);
    expect(mappings([])).toEqual([]);
  });

  it("does not use arbitrary match order when start times coincide", () => {
    const first = match(0, ["1"], ["2"]);
    const simultaneous = { ...match(1, ["2"], ["1"]), MatchInfo: first.MatchInfo };
    const later = match(2, ["2"], ["1"]);
    expect(mappings([first, simultaneous, later])).toEqual(["invalid", "invalid", "0,1"]);
    expect(mappings([simultaneous, first, later])).toEqual(["invalid", "invalid", "0,1"]);
  });
});

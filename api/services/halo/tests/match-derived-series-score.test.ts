import { describe, expect, it } from "vitest";
import { MatchOutcome } from "halo-infinite-api";
import type { MatchStats } from "halo-infinite-api";
import { aMatchWithSwappableRosters } from "../fakes/data";
import { resolveMatchDerivedSeriesScore } from "../match-derived-series-score";

function aMatch(
  index: number,
  left: string[],
  right: string[],
  outcomes: readonly [number, number],
  mapAssetId = `map-${String(index)}`,
): MatchStats {
  return aMatchWithSwappableRosters({
    matchId: `match-${String(index)}`,
    startTime: `2026-10-03T10:0${String(index)}:00Z`,
    mapAssetId,
    team0PlayerIds: left,
    team1PlayerIds: right,
    team0Outcome: outcomes[0],
    team1Outcome: outcomes[1],
  });
}

describe("resolveMatchDerivedSeriesScore", () => {
  it("anchors chronologically and counts side swaps, substitutions and trades independently of request order", () => {
    const first = aMatch(0, ["1", "2", "3", "4"], ["5", "6", "7", "8"], [MatchOutcome.Win, MatchOutcome.Loss]);
    const second = aMatch(1, ["5", "6", "7", "9"], ["1", "2", "3", "10"], [MatchOutcome.Loss, MatchOutcome.Win]);
    const third = aMatch(2, ["1", "2", "3", "5"], ["4", "6", "7", "8"], [MatchOutcome.Loss, MatchOutcome.Win]);
    const fourth = aMatch(3, ["4", "6", "7", "8"], ["1", "2", "3", "5"], [MatchOutcome.Win, MatchOutcome.Loss]);
    const matches = [first, second, third, fourth].map((match, index) => ({
      ...match,
      Teams: match.Teams.map((team) => ({ ...team, TeamId: team.TeamId + 7 + index * 2 })).reverse(),
      Players: match.Players.map((player) => ({ ...player, LastTeamId: player.LastTeamId + 7 + index * 2 })),
    }));
    const expected = {
      status: "resolved",
      teams: [
        { seriesTeamId: 7, wins: 2 },
        { seriesTeamId: 8, wins: 2 },
      ],
    };
    expect(resolveMatchDerivedSeriesScore(matches)).toEqual(expected);
    expect(resolveMatchDerivedSeriesScore([...matches].reverse())).toEqual(expected);
    expect(
      resolveMatchDerivedSeriesScore([
        ...matches.slice(1, 2),
        ...matches.slice(0, 1),
        ...matches.slice(3),
        ...matches.slice(2, 3),
      ]),
    ).toEqual(expected);
  });

  it("counts ties as zero and collapses distinct resumed match IDs using the final outcome", () => {
    const first = aMatch(0, ["1", "2"], ["3", "4"], [MatchOutcome.Win, MatchOutcome.Loss], "same-map");
    const resumed = aMatch(1, ["3", "4"], ["1", "2"], [MatchOutcome.Win, MatchOutcome.Loss], "same-map");
    const tie = aMatch(2, ["1", "2"], ["3", "4"], [MatchOutcome.Tie, MatchOutcome.Tie]);
    expect(resolveMatchDerivedSeriesScore([tie, first, resumed])).toEqual({
      status: "resolved",
      teams: [
        { seriesTeamId: 0, wins: 0 },
        { seriesTeamId: 1, wins: 1 },
      ],
    });
  });

  it("returns unavailable for genuinely ambiguous continuity", () => {
    const first = aMatch(0, ["1", "2"], ["3", "4"], [MatchOutcome.Win, MatchOutcome.Loss]);
    const balanced = aMatch(1, ["1", "3"], ["2", "4"], [MatchOutcome.Win, MatchOutcome.Loss]);
    expect(resolveMatchDerivedSeriesScore([first, balanced])).toEqual({ status: "unavailable" });
  });

  it("counts a known DNF as no win but rejects an unknown outcome even in a collapsed game", () => {
    const first = aMatch(0, ["1"], ["2"], [MatchOutcome.Win, MatchOutcome.DidNotFinish], "same-map");
    const resumed = aMatch(1, ["1"], ["2"], [MatchOutcome.DidNotFinish, MatchOutcome.Win], "same-map");
    expect(resolveMatchDerivedSeriesScore([first, resumed])).toEqual({
      status: "resolved",
      teams: [
        { seriesTeamId: 0, wins: 0 },
        { seriesTeamId: 1, wins: 1 },
      ],
    });
    const unknownFirst = aMatch(0, ["1"], ["2"], [0, MatchOutcome.DidNotFinish], "same-map");
    expect(resolveMatchDerivedSeriesScore([unknownFirst, resumed])).toEqual({ status: "unavailable" });
  });

  it("rejects repeated raw IDs even if identical, rather than choosing a conflicting representation", () => {
    const first = aMatch(0, ["1"], ["2"], [MatchOutcome.Win, MatchOutcome.Loss]);
    const conflicting = aMatch(0, ["1"], ["2"], [MatchOutcome.Tie, MatchOutcome.Tie]);
    expect(resolveMatchDerivedSeriesScore([first, first])).toEqual({ status: "unavailable" });
    expect(resolveMatchDerivedSeriesScore([first, conflicting])).toEqual({ status: "unavailable" });
    expect(resolveMatchDerivedSeriesScore([conflicting, first])).toEqual({ status: "unavailable" });
  });

  it("rejects empty or non-two-team inputs, incomplete outcomes and unusable collapse keys", () => {
    const first = aMatch(0, ["1"], ["2"], [MatchOutcome.Win, MatchOutcome.Loss]);
    const missingOutcome = aMatch(0, ["1"], ["2"], [MatchOutcome.Win, 0]);
    const missingMap = {
      ...first,
      MatchInfo: { ...first.MatchInfo, MapVariant: { ...first.MatchInfo.MapVariant, AssetId: "" } },
    };
    expect(resolveMatchDerivedSeriesScore([])).toEqual({ status: "unavailable" });
    expect(resolveMatchDerivedSeriesScore([{ ...first, Teams: first.Teams.slice(0, 1) }])).toEqual({
      status: "unavailable",
    });
    expect(resolveMatchDerivedSeriesScore([{ ...first, Teams: [...first.Teams, ...first.Teams] }])).toEqual({
      status: "unavailable",
    });
    expect(resolveMatchDerivedSeriesScore([missingOutcome])).toEqual({ status: "unavailable" });
    expect(resolveMatchDerivedSeriesScore([missingMap])).toEqual({ status: "unavailable" });
  });

  it("rejects invalid raw team identities and indistinguishable chronology", () => {
    const first = aMatch(0, ["1"], ["2"], [MatchOutcome.Win, MatchOutcome.Loss]);
    const duplicateTeam = { ...first, Teams: first.Teams.map((team) => ({ ...team, TeamId: 0 })) };
    const outsideTeam = { ...first, Players: first.Players.map((player) => ({ ...player, LastTeamId: 99 })) };
    const second = aMatch(1, ["1"], ["2"], [MatchOutcome.Win, MatchOutcome.Loss]);
    const simultaneous = { ...second, MatchInfo: { ...second.MatchInfo, StartTime: first.MatchInfo.StartTime } };
    expect(resolveMatchDerivedSeriesScore([duplicateTeam])).toEqual({ status: "unavailable" });
    expect(resolveMatchDerivedSeriesScore([outsideTeam])).toEqual({ status: "unavailable" });
    expect(resolveMatchDerivedSeriesScore([first, simultaneous])).toEqual({ status: "unavailable" });
  });
});

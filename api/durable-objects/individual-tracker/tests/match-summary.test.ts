import { describe, expect, it } from "vitest";
import {
  aFakeCoreStatsWith,
  aFakeMatchStatsWith,
  aFakePlayerWith,
  aFakeTeamWith,
} from "@guilty-spark/shared/halo/fakes/data";
import { buildTrackerMatchSummary } from "../match-summary";

describe("buildTrackerMatchSummary", () => {
  it("preserves source match scores and rosters without attributing a player's result to an observer", () => {
    const match = aFakeMatchStatsWith({
      Players: [
        aFakePlayerWith({ PlayerId: "xuid(111)", LastTeamId: 0 }),
        aFakePlayerWith({ PlayerId: "xuid(222)", LastTeamId: 1 }),
      ],
      Teams: [
        aFakeTeamWith({
          TeamId: 0,
          Outcome: 2,
          Stats: { ...aFakeTeamWith().Stats, CoreStats: aFakeCoreStatsWith({ Score: 50 }) },
        }),
        aFakeTeamWith({
          TeamId: 1,
          Outcome: 3,
          Stats: { ...aFakeTeamWith().Stats, CoreStats: aFakeCoreStatsWith({ Score: 42 }) },
        }),
      ],
    });

    const summary = buildTrackerMatchSummary({
      matchId: "match-1",
      match,
      player: null,
      mapName: "Live Fire",
      mapBackgroundUrl: "https://example.com/map",
      matchmakingPlaylist: null,
    });

    expect(summary).toMatchObject({
      matchId: "match-1",
      outcome: "Unknown",
      score: "50:42",
      teamRosterSignature: "0:111|1:222",
      teamOutcomes: [2, 3],
      mapName: "Live Fire",
      killsDeathsAssistsKda: "-:-:- (-)",
      damageDealtTakenRatio: "-:- (-)",
    });
    expect(summary).not.toHaveProperty("kills");
    expect(summary).not.toHaveProperty("damageDealt");
  });
});

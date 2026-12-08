import { describe, expect, it, vi } from "vitest";
import { aFakeMatchDetailWith } from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import {
  aFakeMedalWith,
  aFakePlayerTeamStatsWith,
  aFakePlayerWith,
  aFakeStatWith,
  aFakeTeamWith,
} from "@guilty-spark/shared/contracts/stats/fakes/detail-primitives.fake";
import { aFakeSeriesMatchesServiceWith } from "../../../services/series-matches/fakes/series-matches.fake";
import { CoreMatchStatsPresenter } from "../core-match-stats-presenter";
import { StatsDetailController } from "../stats-detail-controller";
import { aFakeScoreProgressionWith } from "../../../components/stats/score-progression/fakes/score-progression.fake";

describe("CoreMatchStatsPresenter", () => {
  it("presents the core service fixture with pending names, medals and assets", async () => {
    const core = await aFakeSeriesMatchesServiceWith().getMatchCore("match-1");
    const result = new CoreMatchStatsPresenter(new StatsDetailController()).present(core);

    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") {
      throw new Error("Expected resolved core");
    }
    expect(result.matchId).toBe("match-1");
    expect(result.assets).toEqual({ status: "pending" });
    expect(result.data.flatMap((team) => team.players.map((player) => player.name))).toEqual([
      { status: "pending", label: "Loading player…" },
      { status: "pending", label: "Loading player…" },
    ]);
    expect(result.data[0].teamMedals).toEqual({ status: "pending", counts: [{ id: 1, count: 2 }] });
    expect(result.data[0].players[0].medals).toEqual({ status: "pending", counts: [{ id: 1, count: 2 }] });
  });

  it("uses match-local membership and shared stat formatting without treating pending metadata as resolved", () => {
    const detail = aFakeMatchDetailWith({
      teamCount: 2,
      teams: [
        aFakeTeamWith({
          matchTeamId: 42,
          seriesTeamId: 0,
          playerIds: ["human", "bot", "missing"],
          stats: [aFakeStatWith({ value: 20 })],
          medals: [],
        }),
        aFakeTeamWith({
          matchTeamId: 7,
          seriesTeamId: 1,
          playerIds: ["human"],
          stats: [aFakeStatWith({ value: 10 })],
        }),
      ],
      players: [
        aFakePlayerWith({
          playerId: "human",
          gamertag: "Not yet resolved",
          teamStats: [
            aFakePlayerTeamStatsWith({
              matchTeamId: 7,
              stats: [aFakeStatWith({ value: 9 })],
              medals: [aFakeMedalWith({ id: 3, count: 4 })],
            }),
            aFakePlayerTeamStatsWith({
              matchTeamId: 42,
              stats: [aFakeStatWith({ value: 2 })],
              medals: [],
            }),
          ],
        }),
        aFakePlayerWith({
          playerId: "bot",
          playerType: 2,
          teamStats: [aFakePlayerTeamStatsWith({ matchTeamId: 42, stats: [aFakeStatWith({ value: 5 })] })],
        }),
      ],
    });
    const controller = new StatsDetailController("en-US");
    const result = new CoreMatchStatsPresenter(controller).present({
      status: "resolved",
      matchId: detail.matchId,
      detail,
      enrichment: { playerNames: "pending", medalMetadata: "pending", assets: "pending" },
    });
    if (result.status !== "resolved") {
      throw new Error("Expected resolved core");
    }

    const expected = controller.mapMatchDetailToStatsWithPlayerIds(detail);
    expect(result.data.map((team) => team.teamId)).toEqual([42, 7]);
    expect(result.data.map((team) => team.teamStats)).toEqual(expected.map((team) => team.teamStats));
    expect(result.data.map((team) => team.players.map((player) => player.values))).toEqual(
      expected.map((team) => team.players.map((player) => player.values)),
    );
    expect(result.data[0].players[0].values[0]).toMatchObject({
      value: 2,
      bestInTeam: false,
      bestInMatch: false,
    });
    expect(result.data[1].players[0].values[0]).toMatchObject({
      value: 9,
      bestInTeam: true,
      bestInMatch: true,
    });
    expect(result.data[0].players.map(({ playerId, name }) => ({ playerId, name }))).toEqual([
      { playerId: "human", name: { status: "pending", label: "Loading player…" } },
      { playerId: "bot", name: { status: "resolved", label: "Bot" } },
    ]);
    expect(result.data[0].teamMedals).toEqual({ status: "pending", counts: [] });
    expect(result.data[0].players[0].medals).toEqual({ status: "pending", counts: [] });
    expect(result.data[1].players[0].medals).toEqual({ status: "pending", counts: [{ id: 3, count: 4 }] });
  });

  it("preserves unavailable match reasons without inventing a table", () => {
    const result = new CoreMatchStatsPresenter(new StatsDetailController()).present({
      status: "unavailable",
      matchId: "missing",
      reason: "forbidden",
    });
    expect(result).toEqual({ status: "unavailable", matchId: "missing", reason: "forbidden" });
  });

  it("associates team medals by match team ID when mapped rows are reordered", () => {
    const detail = aFakeMatchDetailWith({
      teams: [
        aFakeTeamWith({ matchTeamId: 42, playerIds: [], medals: [aFakeMedalWith({ id: 1, count: 2 })] }),
        aFakeTeamWith({ matchTeamId: 7, playerIds: [], medals: [aFakeMedalWith({ id: 3, count: 4 })] }),
      ],
      players: [],
    });
    const controller = new StatsDetailController();
    const mapped = controller.mapMatchDetailToStatsWithPlayerIds(detail).reverse();
    vi.spyOn(controller, "mapMatchDetailToStatsWithPlayerIds").mockReturnValue(mapped);
    const result = new CoreMatchStatsPresenter(controller).present({
      status: "resolved",
      matchId: detail.matchId,
      detail,
      enrichment: { playerNames: "pending", medalMetadata: "pending", assets: "pending" },
    });
    if (result.status !== "resolved") {
      throw new Error("Expected resolved core");
    }
    expect(result.data.map(({ teamId, teamMedals }) => ({ teamId, teamMedals }))).toEqual([
      { teamId: 7, teamMedals: { status: "pending", counts: [{ id: 3, count: 4 }] } },
      { teamId: 42, teamMedals: { status: "pending", counts: [{ id: 1, count: 2 }] } },
    ]);
  });

  it("formats core analytics with pending identities and match-local neutral teams", async () => {
    const core = await aFakeSeriesMatchesServiceWith().getMatchCore("match-1");
    if (core.status !== "resolved") {
      throw new Error("Expected resolved core");
    }
    const result = new StatsDetailController().mapMatchDetailToAnalytics(core.detail, {
      killMatrix: { "1234567890:unmatched": { count: 3, perfects: 1 } },
      scoreProgression: aFakeScoreProgressionWith(),
      teamColors: [{ id: "red", name: "red", hex: "#ff0000" }],
      teamSize: null,
      pendingCore: true,
    });
    expect(result.killMatrixPivotData.tableRows[0]).toMatchObject({
      killerGamertag: "Loading player…",
      kills: new Map([["unmatched", 3]]),
    });
    expect(result.killMatrixPivotData.columnHeaders[0].gamertag).toBe("Loading player…");
    expect(result.crossTeamKillMatrixData).toBeNull();
    if (result.scoreProgressionViewData?.kind !== "score-lines") {
      throw new Error("Expected score lines");
    }
    expect(result.scoreProgressionViewData.teamLines.map(({ name, color }) => ({ name, color }))).toEqual([
      { name: "Match team 0", color: "#b0b0b0" },
      { name: "Match team 1", color: "#606060" },
    ]);
  });
});

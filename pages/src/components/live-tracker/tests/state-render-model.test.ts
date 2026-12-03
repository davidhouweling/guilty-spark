import { describe, expect, it } from "vitest";
import { sampleLiveTrackerStateMessage } from "@guilty-spark/shared/live-tracker/fakes/data";
import { GameVariantCategory } from "halo-infinite-api";
import { toLiveTrackerStateRenderModel } from "../state-render-model";

describe("toLiveTrackerStateRenderModel", () => {
  it("maps teams and matches with stable ordering", () => {
    expect.assertions(12);
    const model = toLiveTrackerStateRenderModel(sampleLiveTrackerStateMessage, {});

    expect(model.type).toBe("neatqueue");
    expect(model.queueNumber).toBe(sampleLiveTrackerStateMessage.data.queueNumber);
    expect(model.status).toBe(sampleLiveTrackerStateMessage.data.status);

    expect(model.teams.length).toBe(2);
    expect(model.teams[0]?.name).toBe("Team 1");
    expect(model.teams[1]?.name).toBe("Team 2");

    expect(model.teams[0]?.players.length).toBe(4);
    expect(model.teams[0]?.players[0]?.id).toBe("998023469566533633");

    expect(model.matches.length).toBe(5);

    // Sorted by endTime ascending (ISO strings)
    expect(model.matches[0]?.endTime).toBe("2026-03-28T10:02:25.185Z");
    expect(model.matches[0]?.matchId).toBe("3d203681-2950-46a9-b6ae-d9da82d3d0d5");
    expect(model.matches[model.matches.length - 1]?.endTime).toBe("2026-03-28T11:07:51.805Z");
  });

  it("normalizes invalid series score values to 0:0", () => {
    const fallbackSeriesData = {
      seriesId: {
        guildId: sampleLiveTrackerStateMessage.data.guildId,
        queueNumber: sampleLiveTrackerStateMessage.data.queueNumber,
      },
      teams: [],
      seriesScore: "-",
      matchIds: [],
      startTime: sampleLiveTrackerStateMessage.data.lastUpdateTime,
      lastUpdateTime: sampleLiveTrackerStateMessage.data.lastUpdateTime,
    };

    const message = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        seriesScore: "-",
        seriesData: {
          ...(sampleLiveTrackerStateMessage.data.seriesData ?? fallbackSeriesData),
          seriesScore: "-",
        },
      },
    };

    const model = toLiveTrackerStateRenderModel(message, {});

    expect(model.seriesScore).toBe("0:0");
    expect(model.seriesData?.seriesScore).toBe("0:0");
  });

  it("renders explicit unavailable scores without changing resolved scores", () => {
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        seriesScore: null,
        seriesData: {
          seriesId: { guildId: "guild", queueNumber: 1 },
          teams: [],
          seriesScore: null,
          matchIds: [],
          startTime: "2024-01-01T10:00:00Z",
          lastUpdateTime: "2024-01-01T10:00:00Z",
        },
      },
    };
    const model = toLiveTrackerStateRenderModel(message, {});
    expect(model.seriesScore).toBe("Unavailable");
    expect(model.seriesData?.seriesScore).toBe("Unavailable");

    const resolved = toLiveTrackerStateRenderModel({ ...message, data: { ...message.data, seriesScore: "2:1" } }, {});
    expect(resolved.seriesScore).toBe("2:1");
  });

  it("restores legacy mode metadata and collapses resumed matches for planned slots", () => {
    const first = sampleLiveTrackerStateMessage.data.matchSummaries.at(0);
    const second = sampleLiveTrackerStateMessage.data.matchSummaries.at(1);
    if (first == null || second == null) {
      throw new Error("Expected sample matches");
    }
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        matchSummaries: [
          { ...first, gameInfo: undefined },
          { ...second, gameInfo: undefined, gameMap: "Actual Map", gameType: "Actual Mode" },
        ],
        rawMatches: {
          [first.matchId]: {
            MatchId: first.matchId,
            Teams: [],
            Players: [],
            MatchInfo: {
              StartTime: first.startTime,
              EndTime: first.endTime,
              MapVariant: { AssetId: "map-a", VersionId: "v1" },
              GameVariantCategory: GameVariantCategory.MultiplayerOddball,
            },
          },
          [second.matchId]: {
            MatchId: second.matchId,
            Teams: [],
            Players: [],
            MatchInfo: {
              StartTime: second.startTime,
              EndTime: second.endTime,
              MapVariant: { AssetId: "map-a", VersionId: "v1" },
              GameVariantCategory: GameVariantCategory.MultiplayerOddball,
            },
          },
        },
        plannedMaps: [
          { mode: "Slayer", map: "Planned Map" },
          { mode: "Oddball", map: "Next Map" },
        ],
      },
    };

    const model = toLiveTrackerStateRenderModel(message, {});

    expect(model.matches.map((match) => match.gameInfo?.gameVariantCategory)).toEqual([
      GameVariantCategory.MultiplayerOddball,
      GameVariantCategory.MultiplayerOddball,
    ]);
    expect(model.plannedGames).toEqual([
      {
        gameNumber: 2,
        mode: "Oddball",
        map: "Next Map",
        gameMapThumbnailUrl: "data:,",
        gameModeIconUrl: "data:,",
      },
    ]);
  });

  it("counts resumed matches from summary metadata when raw matches have expired", () => {
    const first = sampleLiveTrackerStateMessage.data.matchSummaries.at(0);
    const second = sampleLiveTrackerStateMessage.data.matchSummaries.at(1);
    if (first == null || second == null) {
      throw new Error("Expected sample matches");
    }
    const gameInfo = { mapAssetId: "map-a", mapVersionId: "v1", gameVariantCategory: 1 };
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        matchSummaries: [
          { ...first, gameInfo },
          { ...second, gameInfo },
        ],
        rawMatches: {},
        plannedMaps: [
          { mode: "Slayer", map: "Played Map" },
          { mode: "Oddball", map: "Next Map" },
        ],
      },
    };

    expect(toLiveTrackerStateRenderModel(message, {}).plannedGames).toEqual([
      expect.objectContaining({ gameNumber: 2, mode: "Oddball", map: "Next Map" }),
    ]);
  });

  it("keeps games distinct when their condensed map versions or modes differ", () => {
    const first = sampleLiveTrackerStateMessage.data.matchSummaries.at(0);
    const second = sampleLiveTrackerStateMessage.data.matchSummaries.at(1);
    if (first == null || second == null) {
      throw new Error("Expected sample matches");
    }
    const gameInfo = { mapAssetId: "map-a", mapVersionId: "v1", gameVariantCategory: 1 };
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        matchSummaries: [
          { ...first, gameInfo },
          { ...second, gameInfo: { ...gameInfo, mapVersionId: "v2" } },
          { ...second, matchId: "third", gameInfo: { ...gameInfo, mapVersionId: "v2", gameVariantCategory: 2 } },
        ],
        rawMatches: {},
        plannedMaps: [
          { mode: "Slayer", map: "One" },
          { mode: "Slayer", map: "Two" },
          { mode: "Oddball", map: "Three" },
          { mode: "CTF", map: "Next Map" },
        ],
      },
    };

    expect(toLiveTrackerStateRenderModel(message, {}).plannedGames).toEqual([
      expect.objectContaining({ gameNumber: 4, mode: "CTF", map: "Next Map" }),
    ]);
  });

  it("keeps all planned slots before the first game and removes them on clear", () => {
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: { ...sampleLiveTrackerStateMessage.data, matchSummaries: [], rawMatches: {} },
    };
    const model = toLiveTrackerStateRenderModel(message, {});

    expect(model.plannedGames).toHaveLength(sampleLiveTrackerStateMessage.data.plannedMaps?.length ?? 0);
    expect(
      toLiveTrackerStateRenderModel({ ...message, data: { ...message.data, plannedMaps: [] } }, {}).plannedGames,
    ).toEqual([]);
  });

  it("uses a completed match thumbnail for a planned map with the same name", () => {
    const firstSummary = sampleLiveTrackerStateMessage.data.matchSummaries.at(0);
    if (firstSummary == null) {
      throw new Error("Expected sample match summary");
    }
    const summary = {
      ...firstSummary,
      gameMap: "Recharge",
      gameMapThumbnailUrl: "https://example.com/recharge.png",
    };
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        matchSummaries: [summary],
        rawMatches: {},
        plannedMaps: [{ mode: "Strongholds", map: "Recharge" }],
      },
    };

    expect(toLiveTrackerStateRenderModel(message, {}).plannedGames[0]?.gameMapThumbnailUrl).toBe(
      "https://example.com/recharge.png",
    );
  });
});

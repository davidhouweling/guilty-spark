import { describe, expect, it } from "vitest";
import { discordSeriesStatsContract } from "../discord-series";

describe("discordSeriesStatsContract", () => {
  it("accepts a resolved payload without medalMetadata", () => {
    const parsed = discordSeriesStatsContract.safeParse({
      status: "resolved",
      guildId: "123456789012345678",
      queueNumber: 7777,
      matchIds: ["match-1"],
      renderData: {
        title: "Queue #7777 Series Stats",
        subtitle: "NeatQueue League",
        seriesScore: "1:0",
        teams: [
          { name: "Eagle", players: ["Player One"] },
          { name: "Cobra", players: ["Player Two"] },
        ],
        matches: [
          {
            matchId: "match-1",
            gameTypeAndMap: "Slayer: Live Fire",
            gameVariantCategory: 0,
            gameType: "Slayer",
            gameMap: "Live Fire",
            gameMapThumbnailUrl: "data:,",
            duration: "10m 00s",
            gameScore: "50:45",
            gameSubScore: null,
            startTime: "2026-01-01T00:00:00.000Z",
            endTime: "2026-01-01T00:10:00.000Z",
            playerXuidToGametag: {},
            rawMatch: {},
          },
        ],
      },
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success || parsed.data.status !== "resolved") {
      throw new Error("Expected resolved payload");
    }
    const { renderData } = parsed.data;
    expect(
      discordSeriesStatsContract.safeParse({ ...parsed.data, renderData: { ...renderData, seriesScore: null } })
        .success,
    ).toBe(true);
    expect(
      discordSeriesStatsContract.safeParse({ ...parsed.data, renderData: { ...renderData, seriesScore: "" } }).success,
    ).toBe(false);
    expect(
      discordSeriesStatsContract.safeParse({ ...parsed.data, renderData: { ...renderData, seriesScore: "  " } })
        .success,
    ).toBe(false);
  });
});

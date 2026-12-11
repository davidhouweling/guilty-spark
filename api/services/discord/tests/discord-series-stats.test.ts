import { describe, expect, it, vi } from "vitest";
import { Locale } from "discord-api-types/v10";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { MatchOutcome } from "halo-infinite-api";
import { mapMatchDetail } from "../../halo/match-detail";
import { mapSeriesDetail } from "../../halo/series-detail";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import {
  buildDiscordSeriesRenderDataFromMatches,
  extractTeamsFromSeriesOverviewEmbed,
  getDiscordSeriesStatsCacheKey,
  getDiscordSeriesStatsMatchIdsKey,
} from "../discord-series-stats";
import { aFakeDiscordServiceWith } from "../fakes/discord.fake";
import { aFakeHaloServiceWith } from "../../halo/fakes/halo.fake";
import { aFakeLogServiceWith } from "../../log/fakes/log.fake";
import { getMatchStats, aMatchWithSwappableRosters } from "../../halo/fakes/data";
import { guild } from "../fakes/data";
import { getDiscordSeriesScore } from "../discord-series-score";

describe("getDiscordSeriesScore()", () => {
  it("preserves empty and non-two-team legacy scores without guessing for mixed inputs", () => {
    const haloService = aFakeHaloServiceWith();
    const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
    const multiTeamMatch = {
      ...match,
      Teams: [...match.Teams, { ...Preconditions.checkExists(match.Teams[0]), TeamId: 2 }],
    };
    expect(getDiscordSeriesScore([], haloService, "en-US", true)).toBe(haloService.getSeriesScore([], "en-US", true));
    expect(getDiscordSeriesScore([multiTeamMatch], haloService, "en-US")).toBe(
      haloService.getSeriesScore([multiTeamMatch], "en-US"),
    );
    expect(getDiscordSeriesScore([match, multiTeamMatch], haloService, "en-US")).toBeNull();
  });
});

describe("extractTeamsFromSeriesOverviewEmbed()", () => {
  it("parses team mentions and preserves unlinked gamertags", () => {
    const teams = extractTeamsFromSeriesOverviewEmbed({
      description:
        "**Eagle:** <@111> <@!222> gamertag05 gamertag09\n**Cobra:** <@333>\n\n-# Start time: <t:1:f> | End time: <t:2:f>",
    });

    expect(teams).toEqual([
      { name: "Eagle", playerIds: ["111", "222"], unlinkedGamertags: ["gamertag05 gamertag09"] },
      { name: "Cobra", playerIds: ["333"], unlinkedGamertags: [] },
    ]);
  });

  it("returns no teams when the description has no team lines", () => {
    expect(extractTeamsFromSeriesOverviewEmbed({ description: "-# Start time: <t:1:f>" })).toEqual([]);
    expect(extractTeamsFromSeriesOverviewEmbed({})).toEqual([]);
  });
});

describe("buildDiscordSeriesRenderDataFromMatches()", () => {
  it("uses the guild's preferred locale instead of a hardcoded locale", async () => {
    const discordService = aFakeDiscordServiceWith();
    vi.spyOn(discordService, "getGuild").mockResolvedValue({ ...guild, preferred_locale: Locale.German });

    const haloService = aFakeHaloServiceWith();
    const getMatchScoreSpy = vi.spyOn(haloService, "getMatchScore");

    const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));

    await buildDiscordSeriesRenderDataFromMatches({
      discordService,
      logService: aFakeLogServiceWith(),
      haloService,
      guildId: "fake-guild-id",
      queueNumber: 1,
      matches: [match],
    });

    expect(getMatchScoreSpy).toHaveBeenCalledWith(match, Locale.German, [match]);
  });

  it("matches archived totals across a side swap and replacement", async () => {
    const first = aMatchWithSwappableRosters({
      matchId: "first",
      startTime: "2026-10-03T10:00:00Z",
      mapAssetId: "map-1",
      team0PlayerIds: ["1", "2"],
      team1PlayerIds: ["3", "4"],
      team0Outcome: MatchOutcome.Win,
      team1Outcome: MatchOutcome.Loss,
    });
    const second = aMatchWithSwappableRosters({
      matchId: "second",
      startTime: "2026-10-03T10:15:00Z",
      mapAssetId: "map-2",
      team0PlayerIds: ["3", "4"],
      team1PlayerIds: ["1", "5"],
      team0Outcome: MatchOutcome.Loss,
      team1Outcome: MatchOutcome.Win,
    });
    const matches = [first, second].map((match) => ({
      ...match,
      MatchInfo: { ...match.MatchInfo, EndTime: "2026-10-03T11:00:00Z" },
    }));
    const haloService = aFakeHaloServiceWith();
    vi.spyOn(haloService, "getPlayerXuidsToGametags").mockResolvedValue(
      new Map([
        ["1", "One"],
        ["3", "Three"],
        ["4", "Four"],
        ["5", "Five"],
      ]),
    );
    const renderData = await buildDiscordSeriesRenderDataFromMatches({
      discordService: aFakeDiscordServiceWith(),
      logService: aFakeLogServiceWith(),
      haloService,
      guildId: "guild",
      queueNumber: 1,
      matches,
      locale: "en-US",
    });
    const detail = mapSeriesDetail(
      "series",
      matches.map((match) => match.MatchId),
      matches.map((match) => ({
        status: "resolved",
        matchId: match.MatchId,
        detail: mapMatchDetail(match, { mapName: null, modeName: null, mapThumbnailUrl: null }),
      })),
      matches,
    );
    expect(detail.aggregation.status).toBe("resolved");
    if (detail.aggregation.status !== "resolved") {
      throw new Error("Expected resolved archive aggregation");
    }
    expect(renderData.seriesScore).toBe(detail.aggregation.teams.map((team) => team.gamesWon).join(":"));
    expect(renderData.seriesScore).toBe("2:0");
    expect(renderData.teams.map((team) => team.name)).toEqual(["Eagle", "Cobra"]);
    expect(renderData.teams.map((team) => team.players)).toEqual([
      ["One", "Five"],
      ["Three", "Four"],
    ]);
  });

  it("keeps tie and resumed-game totals aligned across Discord and archive details", async () => {
    const matches = [
      aMatchWithSwappableRosters({
        matchId: "first",
        startTime: "2026-10-03T10:00:00Z",
        mapAssetId: "map-1",
        team0PlayerIds: ["1", "2"],
        team1PlayerIds: ["3", "4"],
        team0Outcome: MatchOutcome.Win,
        team1Outcome: MatchOutcome.Loss,
      }),
      aMatchWithSwappableRosters({
        matchId: "tie",
        startTime: "2026-10-03T10:15:00Z",
        mapAssetId: "map-2",
        team0PlayerIds: ["3", "4"],
        team1PlayerIds: ["1", "2"],
        team0Outcome: MatchOutcome.Tie,
        team1Outcome: MatchOutcome.Tie,
      }),
      aMatchWithSwappableRosters({
        matchId: "resumed-start",
        startTime: "2026-10-03T10:30:00Z",
        mapAssetId: "map-3",
        team0PlayerIds: ["1", "2"],
        team1PlayerIds: ["3", "4"],
        team0Outcome: MatchOutcome.Win,
        team1Outcome: MatchOutcome.Loss,
      }),
      aMatchWithSwappableRosters({
        matchId: "resumed-final",
        startTime: "2026-10-03T10:35:00Z",
        mapAssetId: "map-3",
        team0PlayerIds: ["3", "4"],
        team1PlayerIds: ["1", "2"],
        team0Outcome: MatchOutcome.Win,
        team1Outcome: MatchOutcome.Loss,
      }),
    ].map((match) => ({
      ...match,
      MatchInfo: { ...match.MatchInfo, EndTime: "2026-10-03T11:00:00Z" },
    }));
    const detail = mapSeriesDetail(
      "series",
      matches.map((match) => match.MatchId),
      matches.map((match) => ({
        status: "resolved" as const,
        matchId: match.MatchId,
        detail: mapMatchDetail(match, { mapName: null, modeName: null, mapThumbnailUrl: null }),
      })),
      matches,
    );
    const renderData = await buildDiscordSeriesRenderDataFromMatches({
      discordService: aFakeDiscordServiceWith(),
      logService: aFakeLogServiceWith(),
      haloService: aFakeHaloServiceWith(),
      guildId: "guild",
      queueNumber: 1,
      matches,
      locale: "en-US",
    });

    expect(detail.aggregation).toMatchObject({
      status: "resolved",
      gamesPlayed: 4,
      completedGameCount: 3,
      teams: [{ gamesWon: 1 }, { gamesWon: 1 }],
    });
    expect(renderData.seriesScore).toBe("1:1");
    expect(renderData.seriesScore).toBe(
      detail.aggregation.status === "resolved" ? detail.aggregation.teams.map((team) => team.gamesWon).join(":") : null,
    );
  });

  it("omits an ambiguous total while retaining per-game scores", async () => {
    const matches = [
      aMatchWithSwappableRosters({
        matchId: "first",
        startTime: "2026-10-03T10:00:00Z",
        mapAssetId: "map-1",
        team0PlayerIds: ["1", "2"],
        team1PlayerIds: ["3", "4"],
        team0Outcome: MatchOutcome.Win,
        team1Outcome: MatchOutcome.Loss,
      }),
      aMatchWithSwappableRosters({
        matchId: "balanced",
        startTime: "2026-10-03T10:15:00Z",
        mapAssetId: "map-2",
        team0PlayerIds: ["1", "3"],
        team1PlayerIds: ["2", "4"],
        team0Outcome: MatchOutcome.Win,
        team1Outcome: MatchOutcome.Loss,
      }),
    ].map((match) => ({
      ...match,
      MatchInfo: { ...match.MatchInfo, EndTime: "2026-10-03T11:00:00Z" },
    }));
    const renderData = await buildDiscordSeriesRenderDataFromMatches({
      discordService: aFakeDiscordServiceWith(),
      logService: aFakeLogServiceWith(),
      haloService: aFakeHaloServiceWith(),
      guildId: "guild",
      queueNumber: 1,
      matches,
      locale: "en-US",
    });
    const detail = mapSeriesDetail(
      "series",
      matches.map((match) => match.MatchId),
      matches.map((match) => ({
        status: "resolved" as const,
        matchId: match.MatchId,
        detail: mapMatchDetail(match, { mapName: null, modeName: null, mapThumbnailUrl: null }),
      })),
      matches,
    );
    expect(renderData.seriesScore).toBeNull();
    expect(renderData.matches.map((match) => match.gameScore)).toEqual(["3:0", "3:0"]);
    expect(detail.aggregation).toEqual({ status: "unavailable", reason: "ambiguous-team-mapping" });
    expect(
      detail.matches.results.map((result) =>
        result.status === "resolved" ? result.detail.teams.map((team) => team.seriesTeamId) : [],
      ),
    ).toEqual([
      [null, null],
      [null, null],
    ]);
    expect(
      detail.matches.results.map((result) =>
        result.status === "resolved" ? result.detail.score.primary?.teams.map((team) => team.value) : [],
      ),
    ).toEqual([
      [3, 0],
      [3, 0],
    ]);

    const first = Preconditions.checkExists(matches[0]);
    const incompleteDetail = mapSeriesDetail(
      "series",
      matches.map((match) => match.MatchId),
      [
        {
          status: "resolved",
          matchId: first.MatchId,
          detail: mapMatchDetail(first, { mapName: null, modeName: null, mapThumbnailUrl: null }),
        },
        { status: "unavailable", matchId: "balanced", reason: "fetch-failed" },
      ],
      [first],
    );
    expect(incompleteDetail.aggregation).toEqual({ status: "unavailable", reason: "incomplete-matches" });
  });

  it("maps manual substitute scores and series outcomes on a cache rebuild", async () => {
    const discordService = aFakeDiscordServiceWith();
    const haloService = aFakeHaloServiceWith();
    const anchorMatch = aMatchWithSwappableRosters({
      matchId: "manual-anchor",
      startTime: "2026-10-03T10:00:00Z",
      mapAssetId: "manual-map-1",
      team0PlayerIds: ["0100000000000000", "0200000000000000"],
      team1PlayerIds: ["0400000000000000", "0800000000000000"],
      team0Outcome: MatchOutcome.Win.valueOf(),
      team1Outcome: MatchOutcome.Loss.valueOf(),
    });

    const substituteMatch = aMatchWithSwappableRosters({
      matchId: "manual-substitute",
      startTime: "2026-10-03T10:15:00Z",
      mapAssetId: "manual-map-2",
      team0PlayerIds: ["0400000000000000", "0800000000000000"],
      team1PlayerIds: ["0100000000000000", "0900000000000000"],
      team0Outcome: MatchOutcome.Loss.valueOf(),
      team1Outcome: MatchOutcome.Win.valueOf(),
    });
    const matches = [anchorMatch, substituteMatch].map((match, matchIndex) => ({
      ...match,
      Teams: match.Teams.map((team, teamIndex) => ({
        ...team,
        TeamId: team.TeamId + 2,
        Stats: {
          ...team.Stats,
          CoreStats: {
            ...team.Stats.CoreStats,
            Score: matchIndex === 0 ? (teamIndex === 0 ? 50 : 20) : teamIndex === 0 ? 15 : 40,
          },
        },
      })),
      Players: match.Players.map((player) => ({
        ...player,
        LastTeamId: player.LastTeamId + 2,
        PlayerTeamStats: player.PlayerTeamStats.map((teamStats) => ({
          ...teamStats,
          TeamId: teamStats.TeamId + 2,
        })),
      })),
    }));

    const renderData = await buildDiscordSeriesRenderDataFromMatches({
      discordService,
      logService: aFakeLogServiceWith(),
      haloService,
      guildId: "fake-guild-id",
      queueNumber: 42,
      matches,
      locale: "en-US",
      isManualSeries: true,
    });

    expect(renderData.seriesScore).toBe("2:0");
    expect(renderData.matches.map((match) => match.gameScore)).toEqual(["50:20", "40:15"]);
    expect(renderData.teams.map((team) => team.name)).toEqual(["Hades", "Valkyrie"]);
    expect(renderData.matches[1]?.rawMatch).toMatchObject({ Teams: [{ TeamId: 2 }, { TeamId: 3 }] });
    expect(renderData.matches[1]?.seriesMatch).toMatchObject({ Teams: [{ TeamId: 2 }, { TeamId: 3 }] });
    expect(renderData.matches[1]?.rawMatch).not.toEqual(renderData.matches[1]?.seriesMatch);
  });

  it("preserves a manually entered override only for its Eagle and Cobra labels", async () => {
    const match = aMatchWithSwappableRosters({
      matchId: "manual",
      startTime: "2026-10-03T10:00:00Z",
      mapAssetId: "map",
      team0PlayerIds: ["1"],
      team1PlayerIds: ["2"],
      team0Outcome: MatchOutcome.Win,
      team1Outcome: MatchOutcome.Loss,
    });
    const args = {
      discordService: aFakeDiscordServiceWith(),
      logService: aFakeLogServiceWith(),
      haloService: aFakeHaloServiceWith(),
      guildId: "guild",
      queueNumber: 1,
      locale: "en-US",
      isManualSeries: true,
      seriesScore: "3:1",
    };
    const swapped = aMatchWithSwappableRosters({
      matchId: "swapped",
      startTime: "2026-10-03T10:15:00Z",
      mapAssetId: "map-2",
      team0PlayerIds: ["2"],
      team1PlayerIds: ["1"],
      team0Outcome: MatchOutcome.Loss,
      team1Outcome: MatchOutcome.Win,
    });
    const result = await buildDiscordSeriesRenderDataFromMatches({ ...args, matches: [match, swapped] });
    expect(result.seriesScore).toBe("3:1");
    expect(result.teams.map((team) => team.name)).toEqual(["Eagle", "Cobra"]);
    expect(result.matches[1]?.seriesMatch).toMatchObject({
      Players: [
        { PlayerId: "2", LastTeamId: 1 },
        { PlayerId: "1", LastTeamId: 0 },
      ],
    });
    const otherTeams = {
      ...match,
      Teams: match.Teams.map((team) => ({ ...team, TeamId: team.TeamId + 2 })),
      Players: match.Players.map((player) => ({
        ...player,
        LastTeamId: player.LastTeamId + 2,
        PlayerTeamStats: player.PlayerTeamStats.map((stats) => ({ ...stats, TeamId: stats.TeamId + 2 })),
      })),
    };
    expect((await buildDiscordSeriesRenderDataFromMatches({ ...args, matches: [otherTeams] })).seriesScore).toBe("1:0");
  });

  it("preserves match-derived team orientation with a manual traded-roster override", async () => {
    const anchor = aMatchWithSwappableRosters({
      matchId: "trade-anchor",
      startTime: "2026-10-03T10:00:00Z",
      mapAssetId: "trade-map-1",
      team0PlayerIds: ["1", "2", "3", "4"],
      team1PlayerIds: ["5", "6", "7", "8"],
      team0Outcome: MatchOutcome.Win,
      team1Outcome: MatchOutcome.Loss,
    });
    const final = aMatchWithSwappableRosters({
      matchId: "trade-final",
      startTime: "2026-10-03T10:15:00Z",
      mapAssetId: "trade-map-2",
      team0PlayerIds: ["5", "6", "1", "9"],
      team1PlayerIds: ["2", "3", "4", "7"],
      team0Outcome: MatchOutcome.Loss,
      team1Outcome: MatchOutcome.Win,
    });
    const result = await buildDiscordSeriesRenderDataFromMatches({
      discordService: aFakeDiscordServiceWith(),
      logService: aFakeLogServiceWith(),
      haloService: aFakeHaloServiceWith(),
      guildId: "guild",
      queueNumber: 42,
      locale: "en-US",
      matches: [anchor, final],
      isManualSeries: true,
      seriesScore: "3:1",
    });

    expect(result.seriesScore).toBe("3:1");
    expect(result.teams).toMatchObject([
      { name: "Eagle", players: ["gamertag2", "gamertag3", "gamertag4", "gamertag7"] },
      { name: "Cobra", players: ["gamertag5", "gamertag6", "gamertag1", "gamertag9"] },
    ]);
  });

  it("preserves match-derived team orientation for a manual override when a middle match is disconnected", async () => {
    const anchor = aMatchWithSwappableRosters({
      matchId: "trade-anchor",
      startTime: "2026-10-03T10:00:00Z",
      mapAssetId: "trade-map-1",
      team0PlayerIds: ["1", "2", "3", "4"],
      team1PlayerIds: ["5", "6", "7", "8"],
      team0Outcome: MatchOutcome.Win,
      team1Outcome: MatchOutcome.Loss,
    });
    const disconnected = aMatchWithSwappableRosters({
      matchId: "disconnected-middle",
      startTime: "2026-10-03T10:10:00Z",
      mapAssetId: "trade-map-middle",
      team0PlayerIds: ["50", "51", "52", "53"],
      team1PlayerIds: ["54", "55", "56", "57"],
      team0Outcome: MatchOutcome.Win,
      team1Outcome: MatchOutcome.Loss,
    });
    const final = aMatchWithSwappableRosters({
      matchId: "trade-final",
      startTime: "2026-10-03T10:15:00Z",
      mapAssetId: "trade-map-2",
      team0PlayerIds: ["5", "6", "1", "9"],
      team1PlayerIds: ["2", "3", "4", "7"],
      team0Outcome: MatchOutcome.Loss,
      team1Outcome: MatchOutcome.Win,
    });
    const result = await buildDiscordSeriesRenderDataFromMatches({
      discordService: aFakeDiscordServiceWith(),
      logService: aFakeLogServiceWith(),
      haloService: aFakeHaloServiceWith(),
      guildId: "guild",
      queueNumber: 42,
      locale: "en-US",
      matches: [anchor, disconnected, final],
      isManualSeries: true,
      seriesScore: "3:1",
    });

    expect(result.seriesScore).toBe("3:1");
    expect(result.teams).toMatchObject([
      { name: "Eagle", players: ["gamertag2", "gamertag3", "gamertag4", "gamertag7"] },
      { name: "Cobra", players: ["gamertag5", "gamertag6", "gamertag1", "gamertag9"] },
    ]);
  });
});

describe("getDiscordSeriesStatsCacheKey()", () => {
  it("uses the guild and queue number as the stats identity", () => {
    expect(getDiscordSeriesStatsCacheKey("guild-1", 7777)).toBe("stats:discord:series:guild-1:7777");
    expect(getDiscordSeriesStatsMatchIdsKey("guild-1", 7777)).toBe("stats:discord:series:guild-1:7777:match-ids");
  });
});

describe("DiscordService.cacheDiscordSeriesMatchIds()", () => {
  it("stores the manual series match-id lookup by guild and queue number", async () => {
    const env = aFakeEnvWith();
    const discordService = aFakeDiscordServiceWith({ env });
    const putSpy = vi.spyOn(env.APP_DATA, "put");
    const matchIds = ["match-one", "match-two"];

    await discordService.cacheDiscordSeriesMatchIds("guild-1", 7777, matchIds);

    expect(putSpy).toHaveBeenCalledWith(getDiscordSeriesStatsMatchIdsKey("guild-1", 7777), JSON.stringify(matchIds));
  });
});

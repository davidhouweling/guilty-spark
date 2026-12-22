import { describe, expect, it } from "vitest";
import type { StreamerViewSettings } from "@guilty-spark/shared/individual-tracker/streamer-view-settings";
import {
  aFakeSeriesDetailResponseWith,
  aFakeSeriesPlayerWith,
  aFakeSeriesTeamWith,
} from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import { gameModeIconSrc } from "../../game-mode-icon";
import type {
  IndividualTrackerViewerRenderModel,
  ViewerMatchTab,
  ViewerSeriesDetailsState,
  ViewerSeriesTab,
  ViewerTimelineItem,
} from "../../viewer/types";
import { IndividualTrackerOverlayPresenter } from "../individual-tracker-overlay-presenter";
import { MATCHMAKING_SUMMARY_TAB_SERIES_ID } from "../types";
import { aFakeCondensedMatchStatsWith } from "../fakes/overlay-match-stats.fake";
import haloTrophyIconPng from "../../../../assets/halo-trophy-icon.png";
import { getTeamColorOrDefault } from "../../../team-colors/team-colors";

function aRenderModelWith(
  overrides: Partial<IndividualTrackerViewerRenderModel> = {},
): IndividualTrackerViewerRenderModel {
  return {
    trackerId: "tracker-1",
    displayName: "TrackedPlayer",
    gamertag: "TrackedPlayer",
    status: "active",
    isLive: true,
    hasActiveSeries: false,
    activeSeriesContext: undefined,
    lastUpdateTime: "2026-01-01T00:00:00.000Z",
    timeline: [],
    accumulated: { total: 0, wins: 0, losses: 0, ties: 0 },
    statsHighlights: undefined,
    preSeriesPlayerInfo: undefined,
    teamColors: [
      { id: "eagle", name: "Eagle", hex: "#0066CC" },
      { id: "cobra", name: "Cobra", hex: "#CC0000" },
    ],
    ...overrides,
  };
}

function aMatchWith(overrides: Partial<ViewerMatchTab> = {}): ViewerMatchTab {
  return {
    matchId: overrides.matchId ?? "match-1",
    mapName: overrides.mapName ?? "Live Fire",
    mapBackgroundUrl: overrides.mapBackgroundUrl ?? "data:,",
    gameVariantCategory: overrides.gameVariantCategory ?? 6,
    isMatchmaking: overrides.isMatchmaking ?? false,
    gameModeName: overrides.gameModeName ?? "Slayer",
    duration: overrides.duration ?? "10m",
    outcome: overrides.outcome ?? "Win",
    score: overrides.score ?? "50:42",
    killsDeathsAssistsKda: overrides.killsDeathsAssistsKda ?? "10:7:4 (1.62)",
    damageDealtTakenRatio: overrides.damageDealtTakenRatio ?? "4,200:3,900 (1.08)",
    colorHex: overrides.colorHex,
    startTime: overrides.startTime ?? "2026-01-01T00:00:00.000Z",
    endTime: overrides.endTime ?? "2026-01-01T00:10:00.000Z",
  };
}

function aSeriesWith(overrides: Partial<ViewerSeriesTab> = {}): ViewerSeriesTab {
  const matches = overrides.matches ?? [
    aMatchWith({ matchId: "series-match-1" }),
    aMatchWith({ matchId: "series-match-2" }),
  ];

  return {
    id: overrides.id ?? "series-1",
    title: overrides.title ?? "Eagle vs Cobra",
    subtitle: overrides.subtitle ?? "Best of 3",
    guildIconUrl: overrides.guildIconUrl ?? null,
    isActive: overrides.isActive ?? false,
    teams: overrides.teams ?? [],
    teamColors: overrides.teamColors,
    seriesOverview: overrides.seriesOverview ?? { score: overrides.score ?? "2:1", matches: [], teams: [] },
    matchBackgroundUrls: overrides.matchBackgroundUrls ?? matches.map(() => "data:,"),
    score: overrides.score ?? "2:1",
    duration: overrides.duration ?? "30m",
    killsDeathsAssistsKda: overrides.killsDeathsAssistsKda ?? "20:14:9 (1.88)",
    damageDealtTakenRatio: overrides.damageDealtTakenRatio ?? "11,200:9,500 (1.18)",
    startTime: overrides.startTime ?? "2026-01-01T00:00:00.000Z",
    endTime: overrides.endTime ?? "2026-01-01T00:30:00.000Z",
    matches,
    plannedMatches: overrides.plannedMatches ?? [],
    iconMatches: overrides.iconMatches ?? matches,
    colorHex: overrides.colorHex,
  };
}

function aLoadedSeriesDetailsWith(
  seriesId: string,
  data = aFakeSeriesDetailResponseWith({ seriesId }),
): ViewerSeriesDetailsState {
  return { status: "loaded", seriesId, data, analyticsByMatchId: new Map() };
}

describe("individual-tracker-overlay-presenter", () => {
  const presenter = new IndividualTrackerOverlayPresenter();

  it("finds the active series in timeline", () => {
    const timeline: ViewerTimelineItem[] = [
      { type: "series", series: aSeriesWith({ id: "series-old", isActive: false }) },
      { type: "match", match: aMatchWith({ matchId: "solo" }) },
      { type: "series", series: aSeriesWith({ id: "series-active", isActive: true }) },
    ];

    const activeSeries = presenter.getActiveSeries(timeline);
    expect(activeSeries?.id).toBe("series-active");
  });

  it("builds a first series tab before active-series match tabs", () => {
    const activeSeries = aSeriesWith({
      id: "series-active",
      isActive: true,
      matches: [
        aMatchWith({ matchId: "a", gameVariantCategory: 6 }),
        aMatchWith({ matchId: "b", gameVariantCategory: 8 }),
      ],
    });

    const timeline: ViewerTimelineItem[] = [
      { type: "series", series: aSeriesWith({ id: "series-old", isActive: false }) },
      { type: "series", series: activeSeries },
      { type: "match", match: aMatchWith({ matchId: "outside-series" }) },
    ];

    const tabs = presenter.buildTabs(timeline);

    expect(tabs).toHaveLength(3);
    expect(tabs[0]?.type).toBe("series");
    expect(tabs[1]?.type).toBe("match");
    expect(tabs[2]?.type).toBe("match");
    if (tabs[0]?.type === "series") {
      expect(tabs[0].label).toBe("Series score");
      expect(tabs[0].teamColor).toBeUndefined();
      expect(tabs[0].icons).toEqual([]);
    }
    expect(
      tabs.map((tab) =>
        tab.type === "series" ? tab.seriesId : tab.type === "match" ? tab.matchId : `upcoming-${tab.index.toString()}`,
      ),
    ).toEqual(["series-active", "a", "b"]);
  });

  it("omits the in-series summary tab when inSeriesShowSeriesTab is disabled", () => {
    const activeSeries = aSeriesWith({
      id: "series-active",
      isActive: true,
      matches: [
        aMatchWith({ matchId: "a", gameVariantCategory: 6 }),
        aMatchWith({ matchId: "b", gameVariantCategory: 8 }),
      ],
      plannedMatches: [
        { matchNumber: 1, mode: "Slayer", map: "Played Map", played: true, gameModeIconUrl: null },
        { matchNumber: 2, mode: "Oddball", map: "Upcoming Map", played: false, gameModeIconUrl: null },
      ],
    });
    const model = presenter.present({
      renderModel: aRenderModelWith({
        hasActiveSeries: true,
        activeSeriesContext: {
          title: "Series",
          subtitle: "Bo3",
          teams: [],
        },
        timeline: [{ type: "series", series: activeSeries }],
      }),
      streamerSettings: {
        styleFlags: {
          inSeriesShowSeriesTab: false,
        },
      } satisfies StreamerViewSettings,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(
      model.tabs.map((tab) =>
        tab.type === "match"
          ? tab.matchId
          : tab.type === "series"
            ? tab.seriesId
            : `upcoming-${tab.index.toString()}:${tab.label}`,
      ),
    ).toEqual(["a", "b", "upcoming-2:Oddball: Upcoming Map"]);
    expect(model.tabs.every((tab) => tab.type !== "series")).toBe(true);
  });

  it("builds series-consolidated tabs with per-match mode icons when no active series", () => {
    const completedSeries = aSeriesWith({
      id: "series-complete",
      isActive: false,
      matches: [
        aMatchWith({ matchId: "s1", gameVariantCategory: 6 }),
        aMatchWith({ matchId: "s2", gameVariantCategory: 7 }),
      ],
    });

    const timeline: ViewerTimelineItem[] = [
      { type: "series", series: completedSeries },
      { type: "match", match: aMatchWith({ matchId: "solo", gameVariantCategory: 8 }) },
    ];

    const tabs = presenter.buildTabs(timeline);

    expect(tabs).toHaveLength(3);
    const [summaryTab, seriesTab, matchTab] = tabs;
    expect(summaryTab.type).toBe("series");
    if (summaryTab.type === "series") {
      expect(summaryTab.seriesId).toBe(MATCHMAKING_SUMMARY_TAB_SERIES_ID);
      expect(summaryTab.label).toBe("Won:Loss");
      expect(summaryTab.score).toBe("0:0");
      expect(summaryTab.teamColor).toBeUndefined();
      expect(summaryTab.icons).toEqual([]);
    }

    expect(seriesTab.type).toBe("series");
    if (seriesTab.type === "series") {
      expect(seriesTab.seriesId).toBe("series-complete");
      expect(seriesTab.label).toBe("Eagle vs Cobra - Best of 3");
      expect(seriesTab.icons).toEqual([
        { src: gameModeIconSrc(6), dimmed: false },
        { src: gameModeIconSrc(7), dimmed: false },
      ]);
    }

    expect(matchTab.type).toBe("match");
    if (matchTab.type === "match") {
      expect(matchTab.icon).toBe(gameModeIconSrc(8));
    }
  });

  it("does not create overlay history tabs for empty terminal series", () => {
    const timeline: ViewerTimelineItem[] = [
      {
        type: "series",
        series: {
          ...aSeriesWith({ id: "empty-terminal", matches: [] }),
          emptyMessage: "No tracked matches are available for this series.",
          sourceStatusLabel: "Stopped",
        },
      },
      { type: "match", match: aMatchWith({ matchId: "standalone" }) },
    ];

    const tabs = presenter.buildTabs(timeline);

    expect(tabs.some((tab) => tab.type === "series" && tab.seriesId === "empty-terminal")).toBe(false);
    expect(tabs.some((tab) => tab.type === "match" && tab.matchId === "standalone")).toBe(true);
  });

  it("omits the subtitle from a matchmaking series tab's label when there is none", () => {
    const completedSeries = aSeriesWith({
      id: "series-no-subtitle",
      isActive: false,
      title: "Eagle vs Cobra",
      subtitle: "",
    });

    const timeline: ViewerTimelineItem[] = [{ type: "series", series: completedSeries }];

    const tabs = presenter.buildTabs(timeline);
    const seriesTab = tabs.find((tab) => tab.type === "series" && tab.seriesId === "series-no-subtitle");

    expect(seriesTab?.type).toBe("series");
    if (seriesTab?.type === "series") {
      expect(seriesTab.label).toBe("Eagle vs Cobra");
    }
  });

  it("omits matchmaking summary tabs when matchmakingShowSummaryTab is disabled", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [
          { type: "series", series: aSeriesWith({ id: "series-complete", isActive: false }) },
          { type: "match", match: aMatchWith({ matchId: "solo", gameVariantCategory: 8 }) },
        ],
      }),
      streamerSettings: {
        styleFlags: {
          matchmakingShowSummaryTab: false,
        },
      } satisfies StreamerViewSettings,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.tabs).toHaveLength(1);
    expect(model.tabs[0]?.type).toBe("match");
    if (model.tabs[0]?.type === "match") {
      expect(model.tabs[0].matchId).toBe("solo");
    }
  });

  it("limits visible history tabs by maxPreviousGamesToShow while keeping the summary tab", () => {
    const timeline: ViewerTimelineItem[] = [
      { type: "match", match: aMatchWith({ matchId: "m-0" }) },
      { type: "match", match: aMatchWith({ matchId: "m-1" }) },
      { type: "match", match: aMatchWith({ matchId: "m-2" }) },
      { type: "match", match: aMatchWith({ matchId: "m-3" }) },
      { type: "match", match: aMatchWith({ matchId: "m-4" }) },
    ];

    const model = presenter.present({
      renderModel: aRenderModelWith({ timeline }),
      streamerSettings: {
        visibleSections: {
          maxPreviousGamesToShow: 3,
        },
      } satisfies StreamerViewSettings,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(
      model.tabs.map((tab) =>
        tab.type === "series" ? tab.seriesId : tab.type === "match" ? tab.matchId : `upcoming-${tab.index.toString()}`,
      ),
    ).toEqual([MATCHMAKING_SUMMARY_TAB_SERIES_ID, "m-2", "m-3", "m-4"]);
  });

  it("keeps all upcoming tabs outside the history limit and ticker groups", () => {
    const activeSeries = aSeriesWith({
      id: "series-active",
      isActive: true,
      matches: [aMatchWith({ matchId: "m0", mapName: "Aquarius" }), aMatchWith({ matchId: "m1", mapName: "Streets" })],
      plannedMatches: [
        { matchNumber: 1, mode: "Slayer", map: "Aquarius", played: true, gameModeIconUrl: null },
        { matchNumber: 2, mode: "Slayer", map: "Streets", played: true, gameModeIconUrl: null },
        { matchNumber: 3, mode: "Oddball", map: "Recharge", played: false, gameModeIconUrl: null },
        { matchNumber: 4, mode: "Strongholds", map: "Origin", played: false, gameModeIconUrl: null },
      ],
    });

    const model = presenter.present({
      renderModel: aRenderModelWith({
        hasActiveSeries: true,
        timeline: [{ type: "series", series: activeSeries }],
      }),
      streamerSettings: {
        visibleSections: { maxPreviousGamesToShow: 1 },
      } satisfies StreamerViewSettings,
      matchStatsByMatchId: new Map([["m1", aFakeCondensedMatchStatsWith("m1")]]),
      selectedMatchId: null,
    });

    expect(
      model.tabs.map((tab) =>
        tab.type === "series"
          ? `series:${tab.index.toString()}`
          : tab.type === "match"
            ? `match:${tab.index.toString()}`
            : `upcoming:${tab.index.toString()}`,
      ),
    ).toEqual(["series:-1", "match:1", "upcoming:2", "upcoming:3"]);
    expect(model.tickerMatchGroups.map((group) => group.matchIndex)).toEqual([1]);
  });

  it("respects per-state show tabs toggles", () => {
    const activeSeries = aSeriesWith({
      id: "series-active",
      isActive: true,
      matches: [aMatchWith({ matchId: "in-series-match" })],
    });

    const inSeriesModel = presenter.present({
      renderModel: aRenderModelWith({
        hasActiveSeries: true,
        activeSeriesContext: {
          title: "Series",
          subtitle: "Bo3",
          teams: [],
        },
        timeline: [{ type: "series", series: activeSeries }],
      }),
      streamerSettings: {
        visibleSections: {
          showTabs: true,
        },
        styleFlags: {
          inSeriesShowTabs: false,
        },
      } satisfies StreamerViewSettings,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(inSeriesModel.showTabs).toBe(false);

    const matchmakingModel = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [{ type: "match", match: aMatchWith({ matchId: "mm-match" }) }],
      }),
      streamerSettings: {
        visibleSections: {
          showTabs: true,
        },
        styleFlags: {
          matchmakingShowTabs: false,
        },
      } satisfies StreamerViewSettings,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(matchmakingModel.showTabs).toBe(false);
  });

  it("applies series tab color from the aggregated tracked-player outcome", () => {
    const timeline: ViewerTimelineItem[] = [
      {
        type: "series",
        series: aSeriesWith({
          id: "series-loss",
          isActive: false,
          matches: [
            aMatchWith({ matchId: "m-1", outcome: "Loss", colorHex: "#AA0011", isMatchmaking: true }),
            aMatchWith({ matchId: "m-2", outcome: "Loss", colorHex: "#AA0011", isMatchmaking: true }),
            aMatchWith({ matchId: "m-3", outcome: "Win", colorHex: "#00AA11", isMatchmaking: true }),
          ],
        }),
      },
    ];

    const seriesTab = presenter
      .buildTabs(timeline)
      .find((tab) => tab.type === "series" && tab.seriesId === "series-loss");

    if (seriesTab == null) {
      throw new Error("Expected series-loss tab to exist");
    }

    expect(seriesTab.type).toBe("series");
    if (seriesTab.type === "series") {
      expect(seriesTab.teamColor).toBe("#AA0011");
    }
  });

  it("dims lost icons for both matchmaking and custom series tabs", () => {
    const timeline: ViewerTimelineItem[] = [
      {
        type: "series",
        series: aSeriesWith({
          id: "series-matchmaking",
          isActive: false,
          matches: [
            aMatchWith({ matchId: "mm-1", outcome: "Win", isMatchmaking: true }),
            aMatchWith({ matchId: "mm-2", outcome: "Loss", isMatchmaking: true }),
          ],
        }),
      },
      {
        type: "series",
        series: aSeriesWith({
          id: "series-custom",
          isActive: false,
          matches: [
            aMatchWith({ matchId: "custom-1", outcome: "Loss", isMatchmaking: false }),
            aMatchWith({ matchId: "custom-2", outcome: "Win", isMatchmaking: false }),
          ],
        }),
      },
    ];

    const tabs = presenter.buildTabs(timeline);
    const matchmakingTab = tabs.find((tab) => tab.type === "series" && tab.seriesId === "series-matchmaking");
    const customTab = tabs.find((tab) => tab.type === "series" && tab.seriesId === "series-custom");

    expect(matchmakingTab?.type).toBe("series");
    if (matchmakingTab?.type === "series") {
      expect(matchmakingTab.icons).toEqual([
        { src: gameModeIconSrc(6), dimmed: false },
        { src: gameModeIconSrc(6), dimmed: true },
      ]);
    }

    expect(customTab?.type).toBe("series");
    if (customTab?.type === "series") {
      expect(customTab.icons).toEqual([
        { src: gameModeIconSrc(6), dimmed: true },
        { src: gameModeIconSrc(6), dimmed: false },
      ]);
    }
  });

  it("builds the consolidated series tab's icons from iconMatches, not the full matches list", () => {
    const fullMatches = [
      aMatchWith({ matchId: "m1", gameVariantCategory: 6 }),
      aMatchWith({ matchId: "m2", gameVariantCategory: 7 }),
      aMatchWith({ matchId: "m3", gameVariantCategory: 7 }),
    ];
    const timeline: ViewerTimelineItem[] = [
      {
        type: "series",
        series: aSeriesWith({
          id: "series-rematch",
          isActive: false,
          matches: fullMatches,
          iconMatches: [fullMatches[0], fullMatches[2]],
        }),
      },
    ];

    const tabs = presenter.buildTabs(timeline);
    const seriesTab = tabs.find((tab) => tab.type === "series" && tab.seriesId === "series-rematch");

    expect(seriesTab?.type).toBe("series");
    if (seriesTab?.type === "series") {
      expect(seriesTab.icons).toEqual([
        { src: gameModeIconSrc(6), dimmed: false },
        { src: gameModeIconSrc(7), dimmed: false },
      ]);
    }
  });

  it("assigns unique negative indices for each series tab", () => {
    const timeline: ViewerTimelineItem[] = [
      { type: "series", series: aSeriesWith({ id: "series-a", isActive: false }) },
      { type: "series", series: aSeriesWith({ id: "series-b", isActive: false }) },
      { type: "match", match: aMatchWith({ matchId: "solo" }) },
    ];

    const tabs = presenter.buildTabs(timeline);
    const seriesTabs = tabs.filter((tab) => tab.type === "series");

    expect(seriesTabs).toHaveLength(3);
    if (seriesTabs.length === 3) {
      expect(seriesTabs[0].index).toBe(-1);
      expect(seriesTabs[1].index).toBe(-2);
      expect(seriesTabs[2].index).toBe(-3);
    }
  });

  it("uses Won:Loss stats highlight value for the first matchmaking summary tab", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [{ type: "match", match: aMatchWith({ matchId: "solo" }) }],
        statsHighlights: [{ label: "Won:Loss", value: "5:3" }],
      }),
      streamerSettings: undefined,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    const [firstTab] = model.tabs;
    expect(firstTab.type).toBe("series");
    if (firstTab.type === "series") {
      expect(firstTab.seriesId).toBe(MATCHMAKING_SUMMARY_TAB_SERIES_ID);
      expect(firstTab.label).toBe("Won:Loss");
      expect(firstTab.score).toBe("5:3");
      expect(firstTab.teamColor).toBeUndefined();
      expect(firstTab.icons).toEqual([]);
    }
  });

  it("omits the player-only summary tab for identity-free trackers but keeps completed series", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        gamertag: null,
        timeline: [
          {
            type: "series",
            series: aSeriesWith({ id: "completed-series", title: "NeatQueue series", isActive: false }),
          },
        ],
      }),
      streamerSettings: undefined,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.tabs.some((tab) => tab.type === "series" && tab.seriesId === MATCHMAKING_SUMMARY_TAB_SERIES_ID)).toBe(
      false,
    );
    expect(model.tabs.some((tab) => tab.type === "series" && tab.seriesId === "completed-series")).toBe(true);
  });

  it("falls back to accumulated win/loss when Won:Loss stats highlight is missing", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [{ type: "match", match: aMatchWith({ matchId: "solo" }) }],
        accumulated: { total: 8, wins: 5, losses: 3, ties: 0 },
        statsHighlights: undefined,
      }),
      streamerSettings: undefined,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    const [firstTab] = model.tabs;
    expect(firstTab.type).toBe("series");
    if (firstTab.type === "series") {
      expect(firstTab.seriesId).toBe(MATCHMAKING_SUMMARY_TAB_SERIES_ID);
      expect(firstTab.score).toBe("5:3");
    }
  });

  it("returns a series score tab when active series exists but has no matches", () => {
    const activeSeries = aSeriesWith({
      id: "series-active",
      isActive: true,
      score: "0:0",
      matches: [],
    });

    const tabs = presenter.buildTabs([], activeSeries);

    expect(tabs).toHaveLength(1);
    const [seriesTab] = tabs;
    expect(seriesTab.type).toBe("series");
    if (seriesTab.type === "series") {
      expect(seriesTab.label).toBe("Series score");
      expect(seriesTab.score).toBe("0:0");
      expect(seriesTab.index).toBe(-1);
      expect(seriesTab.teamColor).toBeUndefined();
      expect(seriesTab.icons).toEqual([]);
    }
  });

  it("builds pre-series ticker group only when ticker is enabled and active series has no matches", () => {
    const groups = presenter.buildPreSeriesTickerGroup({
      showTicker: true,
      showPreSeriesInfo: true,
      activeSeries: aSeriesWith({ matches: [], isActive: true }),
      playerName: "TrackedPlayer",
      discordName: null,
      gamertag: "TrackedPlayer",
      preSeriesPlayerInfo: undefined,
    });

    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe("Player Info");
    expect(groups[0].rows[0].showTeamIcon).toBe(false);
    expect(groups[0].rows[0].gamertag).toBe("TrackedPlayer");
  });

  it("hides the pre-series ticker group when pre-series info is disabled", () => {
    const groups = presenter.buildPreSeriesTickerGroup({
      showTicker: true,
      showPreSeriesInfo: false,
      activeSeries: aSeriesWith({ matches: [], isActive: true }),
      playerName: "TrackedPlayer",
      discordName: null,
      gamertag: "TrackedPlayer",
      preSeriesPlayerInfo: undefined,
    });

    expect(groups).toHaveLength(0);
  });

  it("shows per-player rank info rows when pre-series with active teams", () => {
    const groups = presenter.buildPreSeriesTickerGroup({
      showTicker: true,
      showPreSeriesInfo: true,
      activeSeries: aSeriesWith({
        matches: [],
        isActive: true,
        title: "Eagle vs Cobra",
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [
              {
                discordName: "DiscordPlayer1",
                gamertag: "Player1",
                currentRank: 1550,
                currentRankTier: "Diamond",
                currentRankSubTier: 2,
                allTimePeakRank: 1625,
                esra: 1502.4,
                lastRankedGamePlayed: "2026-01-01T00:00:00.000Z",
              },
              { discordName: null, gamertag: "Player2" },
            ],
          },
          {
            id: 1,
            name: "Cobra",
            players: [{ discordName: "DiscordPlayer3", gamertag: "Player3", esra: 1400 }],
          },
        ],
      }),
      playerName: "TrackedPlayer",
      discordName: null,
      gamertag: "TrackedPlayer",
      preSeriesPlayerInfo: undefined,
    });

    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe("Eagle vs Cobra");
    expect(groups[0].rows).toHaveLength(3);

    const [playerWithData, playerWithoutData, opposingPlayer] = groups[0].rows;
    expect(playerWithData.type).toBe("player");
    expect(playerWithData.teamId).toBe(0);
    expect(playerWithData.gamertag).toBe("Player1");
    expect(playerWithData.stats.map((stat) => stat.name)).toEqual([
      "Current rank",
      "Peak rank",
      "ESRA",
      "Last ranked match played",
    ]);
    expect(playerWithData.stats[0].display).toBe("1,550");
    expect(playerWithData.stats[1].display).toBe("1,625");
    expect(playerWithData.stats[2].display).toBe("1,502");

    expect(playerWithoutData.gamertag).toBe("Player2");
    expect(playerWithoutData.stats).toEqual([
      {
        name: "Player information",
        value: 0,
        bestInTeam: false,
        bestInMatch: false,
        display: "No data",
      },
    ]);

    expect(opposingPlayer.teamId).toBe(1);
    expect(opposingPlayer.gamertag).toBe("Player3");
    expect(opposingPlayer.stats[2].name).toBe("ESRA");
    expect(opposingPlayer.stats[2].display).toBe("1,400");
  });

  it("uses pre-series player info in matchmaking pre-series ticker when available", () => {
    const groups = presenter.buildPreSeriesTickerGroup({
      showTicker: true,
      showPreSeriesInfo: true,
      activeSeries: null,
      playerName: "TrackedPlayer",
      discordName: null,
      gamertag: "TrackedPlayer",
      preSeriesPlayerInfo: {
        currentRank: 1550,
        currentRankTier: "Diamond",
        currentRankSubTier: 2,
        currentRankMeasurementMatchesRemaining: null,
        currentRankInitialMeasurementMatches: null,
        allTimePeakRank: 1625,
        esra: 1502.4,
        lastRankedGamePlayed: "2026-01-01T00:00:00.000Z",
      },
    });

    expect(groups).toHaveLength(1);
    expect(groups[0].rows[0]?.stats[0]?.name).toBe("Current rank");
    expect(groups[0].rows[0]?.stats[0]?.display).toBe("1,550");
    expect(groups[0].rows[0]?.stats[1]?.name).toBe("Peak rank");
    expect(groups[0].rows[0]?.stats[1]?.display).toBe("1,625");
    expect(groups[0].rows[0]?.stats[2]?.name).toBe("ESRA");
    expect(groups[0].rows[0]?.stats[2]?.display).toBe("1,502");
    expect(groups[0].rows[0]?.stats[3]?.name).toBe("Last ranked match played");
  });

  it("maps pre-series tracked-player ticker row to the tracked-player color slot", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        hasActiveSeries: true,
        activeSeriesContext: {
          title: "Alpha vs Beta",
          subtitle: "Bo3",
          teams: [],
        },
        teamColors: [
          { id: "tracked", name: "Tracked", hex: "#00AA11" },
          { id: "enemy", name: "Enemy", hex: "#AA0011" },
        ],
      }),
      streamerSettings: {
        visibleSections: {
          showTicker: true,
        },
      } satisfies StreamerViewSettings,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.tickerMatchGroups).toHaveLength(1);
    expect(model.tickerMatchGroups[0]?.rows[0]?.teamId).toBe(0);
    expect(model.teamColors[0]?.hex).toBe("#00AA11");
  });

  it("maps player perspective colors onto team positions when tracked player is on team 1", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        gamertag: "TrackedPlayer",
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              teams: [
                {
                  id: 0,
                  name: "Alpha",
                  players: [{ discordName: "AlphaPlayer", gamertag: "AlphaTag" }],
                },
                {
                  id: 1,
                  name: "Beta",
                  players: [{ discordName: "TrackedPlayer", gamertag: "TrackedPlayer" }],
                },
              ],
            }),
          },
        ],
        teamColors: [
          { id: "tracked", name: "Tracked", hex: "#00AA11" },
          { id: "enemy", name: "Enemy", hex: "#AA0011" },
        ],
      }),
      streamerSettings: undefined,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.teamColors[0]?.hex).toBe("#AA0011");
    expect(model.teamColors[1]?.hex).toBe("#00AA11");
  });

  it("applies a local team color without changing the other team's player-perspective default", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        gamertag: "TrackedPlayer",
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              teams: [
                { id: 8, name: "Alpha", color: "jade", players: [] },
                { id: 4, name: "Beta", players: [{ discordName: null, gamertag: "TrackedPlayer" }] },
              ],
            }),
          },
        ],
        teamColors: [
          { id: "tracked", name: "Tracked", hex: "#00AA11" },
          { id: "enemy", name: "Enemy", hex: "#AA0011" },
        ],
      }),
      streamerSettings: undefined,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.teamColors.map((color) => color.hex)).toEqual(["#8AFFBE", "#00AA11"]);
  });

  it("does not match an identity-free tracker to a player with no gamertag", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        gamertag: null,
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              teams: [
                { id: 0, name: "Alpha", players: [{ discordName: "Alpha", gamertag: "Alpha" }] },
                { id: 1, name: "Beta", players: [{ discordName: "Beta", gamertag: null }] },
              ],
            }),
          },
        ],
        teamColors: [
          { id: "first", name: "First", hex: "#00AA11" },
          { id: "second", name: "Second", hex: "#AA0011" },
        ],
      }),
      streamerSettings: undefined,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.teamColors.map((color) => color.hex)).toEqual(["#00AA11", "#AA0011"]);
  });

  it("does not show a placeholder player when an identity-free tracker has no roster", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({ gamertag: null }),
      streamerSettings: { visibleSections: { showTicker: true } },
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.tickerMatchGroups).toEqual([]);
  });

  it("does not show a blank pre-series ticker for identity-free trackers with empty rosters", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        gamertag: null,
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              matches: [],
              teams: [
                { id: 0, name: "Alpha", players: [] },
                { id: 1, name: "Beta", players: [] },
              ],
            }),
          },
        ],
      }),
      streamerSettings: { visibleSections: { showTicker: true } },
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.tickerMatchGroups).toEqual([]);
  });

  it("preserves team index colors in observer mode when tracked player is on team 1", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        gamertag: "TrackedPlayer",
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              teams: [
                {
                  id: 0,
                  name: "Eagle",
                  players: [{ discordName: "EaglePlayer", gamertag: "EagleTag" }],
                },
                {
                  id: 1,
                  name: "Cobra",
                  players: [{ discordName: "TrackedPlayer", gamertag: "TrackedPlayer" }],
                },
              ],
            }),
          },
        ],
        teamColors: [
          { id: "eagle", name: "Eagle", hex: "#00AA11" },
          { id: "cobra", name: "Cobra", hex: "#AA0011" },
        ],
      }),
      streamerSettings: { styleFlags: { colorMode: "observer" } },
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.teamColors[0]?.hex).toBe("#00AA11");
    expect(model.teamColors[1]?.hex).toBe("#AA0011");
  });

  it("builds top-section team details with xbox-only names when discord names are hidden", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              teams: [
                { id: 0, name: "Alpha", players: [{ discordName: "DiscordAlpha", gamertag: "XboxAlpha" }] },
                { id: 1, name: "Beta", players: [{ discordName: "DiscordBeta", gamertag: "XboxBeta" }] },
              ],
            }),
          },
        ],
      }),
      streamerSettings: {
        visibleSections: {
          showDiscordNames: false,
          showXboxNames: true,
        },
      } satisfies StreamerViewSettings,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.topSection?.teamLeft?.players).toEqual([{ key: "DiscordAlpha:XboxAlpha", label: "XboxAlpha" }]);
    expect(model.topSection?.teamRight?.players).toEqual([{ key: "DiscordBeta:XboxBeta", label: "XboxBeta" }]);
  });

  it("does not fall back to xbox names when discord-only mode is enabled", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              teams: [
                { id: 0, name: "Alpha", players: [{ discordName: null, gamertag: "XboxAlpha" }] },
                { id: 1, name: "Beta", players: [{ discordName: "DiscordBeta", gamertag: "XboxBeta" }] },
              ],
            }),
          },
        ],
      }),
      streamerSettings: {
        visibleSections: {
          showDiscordNames: true,
          showXboxNames: false,
        },
      } satisfies StreamerViewSettings,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.topSection?.teamLeft?.players).toEqual([{ key: "none:XboxAlpha", label: "Unknown" }]);
    expect(model.topSection?.teamRight?.players).toEqual([{ key: "DiscordBeta:XboxBeta", label: "DiscordBeta" }]);
  });

  it("omits player rows entirely when both discord and xbox names are hidden", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              teams: [
                { id: 0, name: "Alpha", players: [{ discordName: "DiscordAlpha", gamertag: "XboxAlpha" }] },
                { id: 1, name: "Beta", players: [{ discordName: "DiscordBeta", gamertag: "XboxBeta" }] },
              ],
            }),
          },
        ],
      }),
      streamerSettings: {
        visibleSections: {
          showDiscordNames: false,
          showXboxNames: false,
        },
      } satisfies StreamerViewSettings,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.topSection?.teamLeft?.players).toEqual([]);
    expect(model.topSection?.teamRight?.players).toEqual([]);
  });

  it("deduplicates top-section player keys when display names repeat", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              teams: [
                {
                  id: 0,
                  name: "Alpha",
                  players: [
                    { discordName: "Same", gamertag: "Tag" },
                    { discordName: "Same", gamertag: "Tag" },
                  ],
                },
                {
                  id: 1,
                  name: "Beta",
                  players: [{ discordName: "Other", gamertag: "OtherTag" }],
                },
              ],
            }),
          },
        ],
      }),
      streamerSettings: undefined,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.topSection?.teamLeft?.players).toEqual([
      { key: "Same:Tag", label: "Tag" },
      { key: "Same:Tag:1", label: "Tag" },
    ]);
  });

  it("sets disableTeamPlayerNames in top section when style flag is enabled", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              teams: [
                { id: 0, name: "Alpha", players: [{ discordName: "AlphaDiscord", gamertag: "AlphaTag" }] },
                { id: 1, name: "Beta", players: [{ discordName: "BetaDiscord", gamertag: "BetaTag" }] },
              ],
            }),
          },
        ],
      }),
      streamerSettings: {
        styleFlags: {
          disableTeamPlayerNames: true,
        },
      },
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.topSection?.disableTeamPlayerNames).toBe(true);
  });

  it("defaults disableTeamPlayerNames to false in top section", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              teams: [
                { id: 0, name: "Alpha", players: [{ discordName: "AlphaDiscord", gamertag: "AlphaTag" }] },
                { id: 1, name: "Beta", players: [{ discordName: "BetaDiscord", gamertag: "BetaTag" }] },
              ],
            }),
          },
        ],
      }),
      streamerSettings: undefined,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.topSection?.disableTeamPlayerNames).toBe(false);
  });

  it("uses series guild icon url in top section when available", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              guildIconUrl: "https://cdn.example.com/server-icon.png",
              teams: [
                { id: 0, name: "Alpha", players: [{ discordName: "AlphaDiscord", gamertag: "AlphaTag" }] },
                { id: 1, name: "Beta", players: [{ discordName: "BetaDiscord", gamertag: "BetaTag" }] },
              ],
            }),
          },
        ],
      }),
      streamerSettings: undefined,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.topSection?.iconUrl).toBe("https://cdn.example.com/server-icon.png");
  });

  it("uses activeSeriesContext guild icon url for top section when no active series tab exists", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        hasActiveSeries: true,
        activeSeriesContext: {
          title: "Alpha vs Beta",
          subtitle: "Bo3",
          guildIconUrl: "https://cdn.example.com/context-icon.png",
          teams: [
            { id: 0, name: "Alpha", players: [{ discordName: "AlphaDiscord", gamertag: "AlphaTag" }] },
            { id: 1, name: "Beta", players: [{ discordName: "BetaDiscord", gamertag: "BetaTag" }] },
          ],
        },
        timeline: [],
      }),
      streamerSettings: undefined,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.topSection?.iconUrl).toBe("https://cdn.example.com/context-icon.png");
  });

  it("uses local trophy icon fallback when series guild icon url is missing", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              guildIconUrl: null,
              teams: [
                { id: 0, name: "Alpha", players: [{ discordName: "AlphaDiscord", gamertag: "AlphaTag" }] },
                { id: 1, name: "Beta", players: [{ discordName: "BetaDiscord", gamertag: "BetaTag" }] },
              ],
            }),
          },
        ],
      }),
      streamerSettings: undefined,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.topSection?.iconUrl).toBe(haloTrophyIconPng.src);
  });

  it("hides top-section icon when showServerIcon is disabled", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              guildIconUrl: "https://cdn.example.com/server-icon.png",
              teams: [
                { id: 0, name: "Alpha", players: [{ discordName: "AlphaDiscord", gamertag: "AlphaTag" }] },
                { id: 1, name: "Beta", players: [{ discordName: "BetaDiscord", gamertag: "BetaTag" }] },
              ],
            }),
          },
        ],
      }),
      streamerSettings: {
        visibleSections: {
          showServerIcon: false,
        },
      },
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.topSection?.iconUrl).toBeNull();
  });

  it("shows matchmaking stats highlights by default when provided by viewer settings", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        statsHighlights: [{ label: "KDA", value: "3.2" }],
      }),
      streamerSettings: undefined,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.topSection).toBeNull();
    expect(model.statsHighlights).toEqual([{ label: "KDA", value: "3.2" }]);
  });

  it("hides matchmaking stats highlights when overlay toggle is disabled", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        statsHighlights: [{ label: "KDA", value: "3.2" }],
      }),
      streamerSettings: {
        styleFlags: {
          matchmakingShowStatsHighlights: false,
        },
      } satisfies StreamerViewSettings,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.topSection).toBeNull();
    expect(model.statsHighlights).toEqual([]);
  });

  it("builds the active-series ticker group from condensed aggregation", () => {
    const matchId = "series-match-1";
    const activeSeries = aSeriesWith({
      id: "series-active",
      isActive: true,
      matches: [aMatchWith({ matchId })],
    });
    const renderModel = aRenderModelWith({
      hasActiveSeries: true,
      activeSeriesContext: { title: "Series", subtitle: "Bo3", teams: [] },
      timeline: [{ type: "series", series: activeSeries }],
    });
    const options = {
      renderModel,
      matchStatsByMatchId: new Map(),
      seriesDetailsById: new Map([["series-active", aLoadedSeriesDetailsWith("series-active")]]),
      selectedMatchId: null,
    };

    const model = presenter.present({ ...options, streamerSettings: undefined });

    expect(model.tickerMatchGroups).toHaveLength(1);
    const [seriesGroup] = model.tickerMatchGroups;
    expect(seriesGroup.label).toBe("Series Stats");
    expect(seriesGroup.matchIndex).toBe(-1);
    expect(seriesGroup.rows.some((row) => row.type === "team")).toBe(true);
    expect(seriesGroup.rows.some((row) => row.type === "player")).toBe(true);

    const filtered = presenter.present({
      ...options,
      renderModel: { ...renderModel, gamertag: "Spartan One" },
      streamerSettings: {
        styleFlags: { inSeriesMyStatsOnly: true },
      } satisfies StreamerViewSettings,
    });
    const [filteredSeriesGroup] = filtered.tickerMatchGroups;
    expect(filteredSeriesGroup.rows).toHaveLength(1);
    expect(filteredSeriesGroup.rows[0]).toMatchObject({
      type: "player",
      name: "Spartan One",
    });

    const identityFree = presenter.present({
      ...options,
      renderModel: { ...renderModel, gamertag: null },
      streamerSettings: { styleFlags: { inSeriesMyStatsOnly: true } },
    });
    expect(identityFree.tickerMatchGroups[0].rows).toEqual(seriesGroup.rows);
  });

  it("maps series and swapped match ticker colors by roster identity and falls back when unresolved", () => {
    const original = aFakeCondensedMatchStatsWith("m1");
    const first = {
      ...original,
      detail: {
        ...original.detail,
        players: original.detail.players.map((player) =>
          player.lastMatchTeamId === 19 ? { ...player, playerId: "xuid(5555555555)" } : player,
        ),
      },
    };
    const second = aFakeCondensedMatchStatsWith("m2");
    const swapped = {
      ...second,
      detail: {
        ...second.detail,
        teams: second.detail.teams.map((team) => ({ ...team, seriesTeamId: team.seriesTeamId === 0 ? 1 : 0 })),
        players: second.detail.players.map((player) => ({
          ...player,
          lastMatchTeamId: player.lastMatchTeamId === 7 ? 19 : 7,
        })),
      },
    };
    const teams = [
      { id: 8, name: "Alpha", color: "jade", players: [{ xboxId: "9876543210", discordName: null, gamertag: null }] },
      {
        id: 9,
        name: "Beta",
        color: "cerise",
        players: [{ xboxId: "1234567890", discordName: null, gamertag: null }],
      },
    ];
    const series = aSeriesWith({
      id: "s1",
      isActive: true,
      teams,
      teamColors: [getTeamColorOrDefault("jade", 0), getTeamColorOrDefault("cerise", 1)],
      matches: [aMatchWith({ matchId: "m1" }), aMatchWith({ matchId: "m2" })],
    });
    const response = aFakeSeriesDetailResponseWith({
      matches: {
        matchIds: ["m1", "m2"],
        results: [first.detail, swapped.detail].map((detail) => ({
          status: "resolved",
          matchId: detail.matchId,
          detail,
        })),
      },
    });
    const renderModel = aRenderModelWith({ gamertag: null, timeline: [{ type: "series", series }] });
    const options = {
      renderModel,
      streamerSettings: undefined,
      selectedMatchId: null,
      matchStatsByMatchId: new Map([
        ["m1", first],
        ["m2", swapped],
      ]),
      seriesDetailsById: new Map([["s1", aLoadedSeriesDetailsWith("s1", response)]]),
    };
    const groups = presenter.present(options).tickerMatchGroups;
    expect(
      groups.map((group) =>
        group.rows.filter((row) => row.type === "team").map((row) => [row.teamId, row.teamColorIndex]),
      ),
    ).toEqual([
      [
        [0, 1],
        [1, 0],
      ],
      [
        [7, 1],
        [19, 0],
      ],
      [
        [7, 0],
        [19, 1],
      ],
    ]);
    expect(groups.map((group) => group.teamColors?.map((color) => color.hex))).toEqual([
      ["#8AFFBE", "#C43AAC"],
      ["#8AFFBE", "#C43AAC"],
      ["#8AFFBE", "#C43AAC"],
    ]);
    const conflicting = {
      ...response,
      matches: {
        ...response.matches,
        results: [
          { status: "resolved" as const, matchId: "m1", detail: original.detail },
          {
            status: "resolved" as const,
            matchId: "m2",
            detail: {
              ...swapped.detail,
              teams: swapped.detail.teams.map((team) => ({
                ...team,
                seriesTeamId: team.seriesTeamId === 0 ? 1 : 0,
              })),
            },
          },
        ],
      },
    };
    const conflictGroups = presenter.present({
      ...options,
      seriesDetailsById: new Map([["s1", aLoadedSeriesDetailsWith("s1", conflicting)]]),
    }).tickerMatchGroups;
    expect(conflictGroups.every((group) => group.teamColors?.[0]?.hex === "#0066CC")).toBe(true);
    const preSeries = presenter.buildPreSeriesTickerGroup({
      showTicker: true,
      showPreSeriesInfo: true,
      activeSeries: { ...series, matches: [] },
      playerName: null,
      discordName: null,
      gamertag: null,
      preSeriesPlayerInfo: undefined,
    });
    expect(preSeries[0]?.rows.map((row) => [row.teamId, row.teamColorIndex])).toEqual([
      [8, 0],
      [9, 1],
    ]);
    const unresolved = { ...series, teams: teams.map((team) => ({ ...team, players: [] })) };
    const fallback = presenter.present({
      ...options,
      renderModel: { ...renderModel, timeline: [{ type: "series", series: unresolved }] },
    });
    expect(fallback.tickerMatchGroups.every((group) => group.teamColors?.[0]?.hex === "#0066CC")).toBe(true);
    expect(fallback.tickerMatchGroups.every((group) => group.rows.every((row) => row.teamColorIndex == null))).toBe(
      true,
    );
    const trackedOnSecond = {
      ...unresolved,
      teams: [
        unresolved.teams[0],
        { ...unresolved.teams[1], players: [{ discordName: null, gamertag: "TrackedPlayer" }] },
      ],
    };
    const playerFallback = presenter.present({
      ...options,
      renderModel: {
        ...renderModel,
        gamertag: "TrackedPlayer",
        timeline: [{ type: "series", series: trackedOnSecond }],
      },
    });
    expect(playerFallback.tickerMatchGroups[0]?.teamColors?.map((color) => color.hex)).toEqual(["#CC0000", "#0066CC"]);
  });

  it("filters a partial-series participant by gamertag while retaining the games-played suffix", () => {
    const activeSeries = aSeriesWith({ id: "series-active", isActive: true });
    const response = aFakeSeriesDetailResponseWith({
      seriesId: activeSeries.id,
      aggregation: {
        status: "resolved",
        gamesPlayed: 3,
        completedGameCount: 3,
        teams: [aFakeSeriesTeamWith()],
        players: [aFakeSeriesPlayerWith({ teamStats: [{ seriesTeamId: 0, gamesPlayed: 1, stats: [], medals: [] }] })],
      },
    });
    const model = presenter.present({
      renderModel: aRenderModelWith({
        gamertag: "Spartan One",
        hasActiveSeries: true,
        timeline: [{ type: "series", series: activeSeries }],
      }),
      streamerSettings: { styleFlags: { inSeriesMyStatsOnly: true } },
      matchStatsByMatchId: new Map(),
      seriesDetailsById: new Map([[activeSeries.id, aLoadedSeriesDetailsWith(activeSeries.id, response)]]),
      selectedMatchId: null,
    });

    expect(model.tickerMatchGroups[0]?.rows).toMatchObject([
      { type: "player", name: "Spartan One (1/3 games)", gamertag: "Spartan One" },
    ]);
  });

  it("omits unavailable aggregation from series ticker totals", () => {
    const activeSeries = aSeriesWith({ id: "series-active", isActive: true });
    const response = aFakeSeriesDetailResponseWith({
      seriesId: "series-active",
      aggregation: { status: "unavailable", reason: "ambiguous-team-mapping" },
    });
    const model = presenter.present({
      renderModel: aRenderModelWith({
        hasActiveSeries: true,
        timeline: [{ type: "series", series: activeSeries }],
      }),
      streamerSettings: undefined,
      matchStatsByMatchId: new Map(),
      seriesDetailsById: new Map([["series-active", aLoadedSeriesDetailsWith("series-active", response)]]),
      selectedMatchId: null,
    });

    expect(model.tickerMatchGroups.some((group) => group.label === "Series Stats")).toBe(false);
  });

  it("omits the series stats group when no series match stats are loaded", () => {
    const activeSeries = aSeriesWith({
      id: "series-active",
      isActive: true,
      matches: [aMatchWith({ matchId: "series-match-1" })],
    });

    const model = presenter.present({
      renderModel: aRenderModelWith({
        hasActiveSeries: true,
        activeSeriesContext: {
          title: "Series",
          subtitle: "Bo3",
          teams: [],
        },
        timeline: [{ type: "series", series: activeSeries }],
      }),
      streamerSettings: undefined,
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.tickerMatchGroups.some((group) => group.label === "Series Stats")).toBe(false);
  });

  it("shows only the tracked player row in matchmaking ticker when matchmakingMyStatsOnly is enabled", () => {
    const matchId = "matchmaking-1";

    const model = presenter.present({
      renderModel: aRenderModelWith({
        gamertag: "Spartan One",
        timeline: [{ type: "match", match: aMatchWith({ matchId }) }],
      }),
      streamerSettings: {
        styleFlags: {
          matchmakingMyStatsOnly: true,
        },
      },
      matchStatsByMatchId: new Map([[matchId, aFakeCondensedMatchStatsWith(matchId)]]),
      selectedMatchId: null,
    });

    const rows = model.tickerMatchGroups[0]?.rows ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.type).toBe("player");
    expect(rows[0]?.name).toBe("Spartan One");
  });

  it("uses player perspective ticker color slot for matchmaking tracked-player rows", () => {
    const matchId = "matchmaking-1";

    const model = presenter.present({
      renderModel: aRenderModelWith({
        gamertag: "Spartan Two",
        timeline: [{ type: "match", match: aMatchWith({ matchId }) }],
        teamColors: [
          { id: "tracked", name: "Tracked", hex: "#00AA11" },
          { id: "enemy", name: "Enemy", hex: "#AA0011" },
        ],
      }),
      streamerSettings: {
        styleFlags: {
          matchmakingMyStatsOnly: true,
        },
      },
      matchStatsByMatchId: new Map([[matchId, aFakeCondensedMatchStatsWith(matchId)]]),
      selectedMatchId: null,
    });

    const rows = model.tickerMatchGroups[0]?.rows ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.teamId).toBe(19);
    expect(rows[0]?.teamColorIndex).toBe(0);
  });

  it("shows only the tracked player row in-series ticker when inSeriesMyStatsOnly is enabled", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        gamertag: "Spartan One",
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              matches: [aMatchWith({ matchId: "series-match-1" })],
            }),
          },
        ],
      }),
      streamerSettings: {
        styleFlags: {
          inSeriesMyStatsOnly: true,
        },
      },
      matchStatsByMatchId: new Map([["series-match-1", aFakeCondensedMatchStatsWith("series-match-1")]]),
      selectedMatchId: "series-match-1",
    });

    const rows = model.tickerMatchGroups[0]?.rows ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.type).toBe("player");
    expect(rows[0]?.name).toBe("Spartan One");
  });

  it("builds ticker groups for each loaded match and rotates by tab labels", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [
          { type: "match", match: aMatchWith({ matchId: "match-1", mapName: "Live Fire" }) },
          { type: "match", match: aMatchWith({ matchId: "match-2", mapName: "Streets" }) },
        ],
      }),
      streamerSettings: {
        visibleSections: {
          showTicker: true,
        },
      } satisfies StreamerViewSettings,
      matchStatsByMatchId: new Map([
        ["match-1", aFakeCondensedMatchStatsWith("match-1")],
        ["match-2", aFakeCondensedMatchStatsWith("match-2")],
      ]),
      selectedMatchId: null,
    });

    expect(model.tickerMatchGroups).toHaveLength(2);
    expect(model.tickerMatchGroups[0]?.label).toBe("Live Fire");
    expect(model.tickerMatchGroups[1]?.label).toBe("Streets");
    expect(model.tickerMatchGroups[0]?.rows.length).toBeGreaterThan(0);
    expect(model.tickerMatchGroups[1]?.rows.length).toBeGreaterThan(0);
  });

  it("applies ticker stat and medal filters from streamer settings", () => {
    const matchId = "match-filtered";

    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [{ type: "match", match: aMatchWith({ matchId, mapName: "Live Fire" }) }],
      }),
      streamerSettings: {
        visibleSections: {
          showTicker: true,
        },
        styleFlags: {
          selectedSlayerStats: ["Kills"],
          showObjectiveStats: false,
          medalRarityFilter: [0],
        },
      } satisfies StreamerViewSettings,
      matchStatsByMatchId: new Map([[matchId, aFakeCondensedMatchStatsWith(matchId)]]),
      selectedMatchId: null,
    });

    const rows = model.tickerMatchGroups[0]?.rows ?? [];
    const playerRow = rows.find((row) => row.type === "player");

    expect(playerRow?.stats.map((stat) => stat.name)).toEqual(["Kills"]);
    expect(playerRow?.medals.map((medal) => medal.name)).toEqual(["Double Kill"]);
  });

  it("hides ticker in-series when inSeriesShowTicker is false", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith({
        timeline: [
          {
            type: "series",
            series: aSeriesWith({
              isActive: true,
              matches: [aMatchWith({ matchId: "series-match-1" })],
            }),
          },
        ],
      }),
      streamerSettings: {
        styleFlags: {
          inSeriesShowTicker: false,
        },
      },
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.showTicker).toBe(false);
  });

  it("hides ticker in matchmaking when matchmakingShowTicker is false", () => {
    const model = presenter.present({
      renderModel: aRenderModelWith(),
      streamerSettings: {
        styleFlags: {
          matchmakingShowTicker: false,
        },
      },
      matchStatsByMatchId: new Map(),
      selectedMatchId: null,
    });

    expect(model.showTicker).toBe(false);
  });
});

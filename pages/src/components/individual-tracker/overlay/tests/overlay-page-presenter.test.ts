import { describe, expect, it, vi } from "vitest";
import { aFakeSeriesDetailResponseWith } from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import { waitFor } from "@testing-library/react";
import { ComponentLoaderStatus } from "../../../component-loader/component-loader";
import { aFakeMatchAnalyticsServiceWith } from "../../../../services/stats/fakes/match-analytics.fake";
import { aFakeSeriesMatchesServiceWith } from "../../../../services/series-matches/fakes/series-matches.fake";
import type { ViewerMatchTab, ViewerSeriesTab, ViewerTimelineItem } from "../../viewer/types";
import { aFakeViewerSeriesDetailWith } from "../../viewer/fakes/series-detail.fake";
import { OverlayPagePresenter } from "../overlay-page-presenter";
import { OverlayPageStore } from "../overlay-page-store";
import { getTeamColorOrDefault } from "../../../team-colors/team-colors";
import { aFakeCondensedMatchStatsWith } from "../fakes/overlay-match-stats.fake";
import { aFakeScoreProgressionWith } from "../../../stats/score-progression/fakes/score-progression.fake";

function aMatchTabWith(overrides: Partial<ViewerMatchTab> = {}): ViewerMatchTab {
  return {
    matchId: "match-1",
    mapName: "Live Fire",
    mapBackgroundUrl: "https://example.com/live-fire.jpg",
    gameVariantCategory: 6,
    isMatchmaking: false,
    gameModeName: "Slayer",
    duration: "10m",
    outcome: "Win",
    score: "50:42",
    killsDeathsAssistsKda: "10:7:4 (1.62)",
    damageDealtTakenRatio: "4,200:3,900 (1.08)",
    colorHex: undefined,
    startTime: "2026-01-01T00:00:00.000Z",
    endTime: "2026-01-01T00:10:00.000Z",
    ...overrides,
  };
}

function aSeriesTabWith(overrides: Partial<ViewerSeriesTab> = {}): ViewerSeriesTab {
  return {
    id: "series-1",
    title: "Alpha vs Beta",
    subtitle: "Best of 3",
    isActive: false,
    teams: [],
    seriesOverview: { score: "1:0", matches: [], teams: [] },
    matchBackgroundUrls: [],
    score: "1:0",
    duration: "10m",
    killsDeathsAssistsKda: "10:7:4 (1.62)",
    damageDealtTakenRatio: "4,200:3,900 (1.08)",
    startTime: "2026-01-01T00:00:00.000Z",
    endTime: "2026-01-01T00:10:00.000Z",
    matches: [],
    plannedMatches: [],
    iconMatches: [],
    colorHex: undefined,
    ...overrides,
  };
}

function aPresenter(): OverlayPagePresenter {
  const store = new OverlayPageStore();
  return new OverlayPagePresenter({
    store,
    matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
    seriesMatchesService: aFakeSeriesMatchesServiceWith(),
  });
}

describe("OverlayPagePresenter", () => {
  it("maps a substituted selected match and refreshes panel colors and score progression", () => {
    const store = new OverlayPageStore();
    const presenter = new OverlayPagePresenter({
      store,
      matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
      seriesMatchesService: aFakeSeriesMatchesServiceWith(),
    });
    const first = aFakeCondensedMatchStatsWith("m1");
    const earlier = {
      ...first,
      detail: {
        ...first.detail,
        players: first.detail.players.map((player) =>
          player.lastMatchTeamId === 19 ? { ...player, playerId: "xuid(5555555555)" } : player,
        ),
      },
    };
    const later = aFakeCondensedMatchStatsWith("m2").detail;
    const swapped = {
      ...later,
      teams: later.teams.map((team) => ({ ...team, seriesTeamId: team.seriesTeamId === 0 ? 1 : 0 })),
      players: later.players.map((player) => ({ ...player, lastMatchTeamId: player.lastMatchTeamId === 7 ? 19 : 7 })),
    };
    const series = aSeriesTabWith({
      id: "s1",
      matches: [aMatchTabWith({ matchId: "m1" }), aMatchTabWith({ matchId: "m2" })],
      teams: [
        { id: 8, name: "Alpha", players: [{ xboxId: "9876543210", discordName: null, gamertag: null }] },
        { id: 9, name: "Beta", players: [{ xboxId: "1234567890", discordName: null, gamertag: null }] },
      ],
      teamColors: [getTeamColorOrDefault("jade", 0), getTeamColorOrDefault("cerise", 1)],
    });
    const response = aFakeSeriesDetailResponseWith({
      matches: {
        matchIds: ["m1", "m2"],
        results: [earlier.detail, swapped].map((detail) => ({ status: "resolved", matchId: detail.matchId, detail })),
      },
    });
    const scoreProgression = aFakeScoreProgressionWith({
      timeline: {
        type: "kill-race",
        events: [{ timestampMs: 5000, teamId: 7, runningScores: { "7": 1, "19": 0 } }],
        deathTimeline: [],
        respawnDurationMs: 8000,
      },
    });
    store.setSelectedMatchId("m1");
    store.setMatchStatsState("m1", earlier);
    store.setSeriesDetailsState("s1", {
      status: "loaded",
      seriesId: "s1",
      data: response,
      analyticsByMatchId: new Map(),
    });
    const present = (
      value: ViewerSeriesTab,
    ): Extract<ReturnType<typeof presenter.present>["matchStatsPanelState"], { status: "loaded" }> => {
      const state = presenter.present(store.getSnapshot(), [{ type: "series", series: value }]).matchStatsPanelState;
      if (state?.status !== "loaded") {
        throw new Error("Expected loaded match");
      }
      return state;
    };
    expect(present(series).scoreProgressionViewData).toBeNull();
    store.setSeriesDetailsState("s1", {
      status: "loaded",
      seriesId: "s1",
      data: response,
      analyticsByMatchId: new Map([
        ["m1", { scoreProgression: { status: ComponentLoaderStatus.LOADED, data: scoreProgression } }],
      ]),
    });
    const panel = present(series);
    expect([panel.teamColors?.[7]?.hex, panel.teamColors?.[19]?.hex]).toEqual(["#C43AAC", "#8AFFBE"]);
    expect(panel.scoreProgressionViewData).toMatchObject({
      kind: "score-lines",
      teamLines: [
        { teamId: 7, color: "#C43AAC" },
        { teamId: 19, color: "#8AFFBE" },
      ],
    });
    const updated = present({
      ...series,
      teamColors: [getTeamColorOrDefault("mint", 0), getTeamColorOrDefault("jade", 1)],
    });
    expect([updated.teamColors?.[7]?.id, updated.teamColors?.[19]?.id]).toEqual(["jade", "mint"]);
    expect(updated.scoreProgressionViewData).toMatchObject({ teamLines: [{ color: "#8AFFBE" }, { color: "#23ED7D" }] });
    expect(present({ ...series, teamColors: undefined }).teamColors).toBeUndefined();
    store.setSeriesDetailsState("s1", {
      status: "loaded",
      seriesId: "s1",
      data: {
        ...response,
        matches: {
          matchIds: ["m1", "m2"],
          results: [
            { status: "resolved", matchId: "m1", detail: first.detail },
            { status: "resolved", matchId: "m2", detail: { ...swapped, teams: later.teams } },
          ],
        },
      },
      analyticsByMatchId: new Map(),
    });
    expect(present(series).teamColors).toBeUndefined();
    store.setSeriesDetailsState("s1", { status: "loading" });
    expect(present(series).teamColors).toBeUndefined();
    store.setSeriesDetailsState("s1", {
      status: "loaded",
      seriesId: "s1",
      data: {
        ...response,
        matches: { matchIds: ["m1"], results: [{ status: "resolved", matchId: "m1", detail: earlier.detail }] },
      },
      analyticsByMatchId: new Map(),
    });
    expect(present(series).teamColors).toBeUndefined();
    presenter.dispose();
  });

  it("loads condensed details when a selected match is not in the timeline", async () => {
    const store = new OverlayPageStore();
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const getMatchDetails = vi.spyOn(seriesMatchesService, "getMatchDetails");

    const presenter = new OverlayPagePresenter({
      store,
      matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
      seriesMatchesService,
      trackerId: "tracker-1",
    });

    presenter.selectMatch("match-1");

    await waitFor(() => {
      expect(store.getSnapshot().matchStatsByMatchId.get("match-1")?.status).toBe("condensed");
    });

    const model = presenter.present(store.getSnapshot());
    expect(model.selectedMatchId).toBe("match-1");
    expect(model.matchStatsState?.status).toBe("condensed");
    expect(model.matchStatsPanelState?.status).toBe("loaded");

    presenter.selectMatch("match-1");
    expect(getMatchDetails).toHaveBeenCalledOnce();
    expect(getMatchDetails).toHaveBeenCalledWith(["match-1"], "tracker-1");
  });

  it("reports selected-match detail failures", async () => {
    const store = new OverlayPageStore();
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    vi.spyOn(seriesMatchesService, "getMatchDetails").mockRejectedValue(new Error("boom"));

    const presenter = new OverlayPagePresenter({
      store,
      matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
      seriesMatchesService,
    });

    presenter.selectMatch("match-1");

    await waitFor(() => {
      expect(store.getSnapshot().matchStatsByMatchId.get("match-1")?.status).toBe("error");
    });

    const model = presenter.present(store.getSnapshot());
    expect(model.selectedMatchId).toBe("match-1");
    expect(model.matchStatsState?.status).toBe("error");
    expect(model.matchStatsPanelState?.status).toBe("error");
  });

  it("keeps condensed details when selected-match analytics fail", async () => {
    const store = new OverlayPageStore();
    const matchAnalyticsService = aFakeMatchAnalyticsServiceWith();
    vi.spyOn(matchAnalyticsService, "getBatchMatchAnalytics").mockRejectedValue(new Error("analytics down"));

    const presenter = new OverlayPagePresenter({
      store,
      matchAnalyticsService,
      seriesMatchesService: aFakeSeriesMatchesServiceWith(),
    });

    presenter.selectMatch("match-1");

    await waitFor(() => {
      const state = store.getSnapshot().matchStatsByMatchId.get("match-1");
      expect(state?.status).toBe("condensed");
      if (state?.status === "condensed") {
        expect(state.panel.scoreProgressionStatus).toBe(ComponentLoaderStatus.ERROR);
      }
    });

    const model = presenter.present(store.getSnapshot());
    expect(model.matchStatsState?.status).toBe("condensed");
    expect(model.matchStatsPanelState).toMatchObject({
      status: "loaded",
      scoreProgressionStatus: ComponentLoaderStatus.ERROR,
    });
  });

  it("loads selected-match details before analytics resolves", async () => {
    const store = new OverlayPageStore();
    const matchAnalyticsService = aFakeMatchAnalyticsServiceWith();
    let resolveAnalytics: ((value: Record<string, null>) => void) | undefined;
    const analyticsPromise = new Promise<Record<string, null>>((resolve) => {
      resolveAnalytics = resolve;
    });
    vi.spyOn(matchAnalyticsService, "getBatchMatchAnalytics").mockImplementation(async () => analyticsPromise);

    const presenter = new OverlayPagePresenter({
      store,
      matchAnalyticsService,
      seriesMatchesService: aFakeSeriesMatchesServiceWith(),
    });

    presenter.selectMatch("match-1");

    await waitFor(() => {
      const state = store.getSnapshot().matchStatsByMatchId.get("match-1");
      expect(state?.status).toBe("condensed");
      if (state?.status === "condensed") {
        expect(state.panel.scoreProgressionStatus).toBe(ComponentLoaderStatus.LOADING);
      }
    });

    resolveAnalytics?.({ "match-1": null });

    await waitFor(() => {
      const state = store.getSnapshot().matchStatsByMatchId.get("match-1");
      expect(state?.status).toBe("condensed");
      if (state?.status === "condensed") {
        expect(state.panel.scoreProgressionStatus).toBe(ComponentLoaderStatus.LOADED);
      }
    });
  });

  it("selects a series by id", () => {
    const store = new OverlayPageStore();
    const presenter = new OverlayPagePresenter({
      store,
      matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
      seriesMatchesService: aFakeSeriesMatchesServiceWith(),
    });

    presenter.selectSeries("series-1");

    expect(store.getSnapshot().selectedSeriesId).toBe("series-1");
  });

  it("clears selection with a single store notification", () => {
    const store = new OverlayPageStore();
    const presenter = new OverlayPagePresenter({
      store,
      matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
      seriesMatchesService: aFakeSeriesMatchesServiceWith(),
    });
    const listener = vi.fn<() => void>();
    const unsubscribe = store.subscribe(listener);

    presenter.selectSeries("series-1");
    listener.mockClear();

    presenter.deselect();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().selectedMatchId).toBeNull();
    expect(store.getSnapshot().selectedSeriesId).toBeNull();
    unsubscribe();
  });

  describe("preloadTimelineMatchStats", () => {
    it("shows match errors when the series detail request fails before or after selection", async () => {
      const store = new OverlayPageStore();
      const seriesMatchesService = aFakeSeriesMatchesServiceWith();
      vi.spyOn(seriesMatchesService, "getSeriesDetail").mockRejectedValue(new Error("series unavailable"));
      const presenter = new OverlayPagePresenter({
        store,
        matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
        seriesMatchesService,
      });
      const series = aSeriesTabWith({
        matches: [aMatchTabWith({ matchId: "match-1" }), aMatchTabWith({ matchId: "match-2" })],
      });
      const timeline: readonly ViewerTimelineItem[] = [{ type: "series", series }];

      presenter.preloadTimelineMatchStats(timeline);
      presenter.selectMatch("match-1", timeline);
      await waitFor(() => {
        expect(presenter.present(store.getSnapshot()).matchStatsPanelState).toEqual({
          status: "error",
          message: "Failed to load match stats",
        });
      });
      presenter.selectMatch("match-2", timeline);
      expect(presenter.present(store.getSnapshot()).matchStatsPanelState).toEqual({
        status: "error",
        message: "Failed to load match stats",
      });
    });

    it("loads condensed series details and analytics only for visible panels", async () => {
      const store = new OverlayPageStore();
      const seriesMatchesService = aFakeSeriesMatchesServiceWith();
      const getMatchDetails = vi.spyOn(seriesMatchesService, "getMatchDetails");
      const getSeriesDetail = vi.spyOn(seriesMatchesService, "getSeriesDetail");
      const matchAnalyticsService = aFakeMatchAnalyticsServiceWith();
      const getAnalytics = vi.spyOn(matchAnalyticsService, "getBatchMatchAnalytics");
      const presenter = new OverlayPagePresenter({
        store,
        matchAnalyticsService,
        seriesMatchesService,
      });
      const series = aSeriesTabWith({
        matches: [aMatchTabWith({ matchId: "series-match-1" }), aMatchTabWith({ matchId: "series-match-2" })],
      });
      const timeline: readonly ViewerTimelineItem[] = [{ type: "series", series }];

      presenter.preloadTimelineMatchStats(timeline);
      expect(getAnalytics).not.toHaveBeenCalled();

      await waitFor(() => {
        expect(store.getSnapshot().matchStatsByMatchId.get("series-match-1")?.status).toBe("condensed");
        expect(store.getSnapshot().matchStatsByMatchId.get("series-match-2")?.status).toBe("condensed");
        expect(store.getSnapshot().seriesDetailsById.get("series-1")?.status).toBe("loaded");
      });
      expect(getMatchDetails).not.toHaveBeenCalled();
      expect(getSeriesDetail).toHaveBeenCalledOnce();
      expect(getSeriesDetail).toHaveBeenCalledWith(
        "series-1",
        ["series-match-1", "series-match-2"],
        undefined,
        "substitution-aware",
      );
      expect(getAnalytics).not.toHaveBeenCalled();
      presenter.selectSeries("series-1");
      presenter.loadSeriesAnalytics("series-1", "killMatrix");
      await waitFor(() => {
        expect(getAnalytics).toHaveBeenCalledOnce();
      });
      expect(getAnalytics).toHaveBeenCalledWith(["series-match-1", "series-match-2"], ["killMatrix"]);
      presenter.selectMatch("series-match-1", timeline);
      await waitFor(() => {
        expect(getAnalytics).toHaveBeenCalledTimes(2);
      });
      expect(getAnalytics).toHaveBeenLastCalledWith(["series-match-1"], ["scoreProgression"]);
      expect(presenter.buildSeriesStatsPanelState(series, store.getSnapshot().seriesDetailsById)?.status).toBe(
        "loaded",
      );
    });

    it.each(["rejected", "missing"] as const)(
      "stops automatic retries for %s series analytics and permits a selection retry",
      async (failure) => {
        const store = new OverlayPageStore();
        const analytics = aFakeMatchAnalyticsServiceWith();
        const getAnalytics = vi.spyOn(analytics, "getBatchMatchAnalytics");
        if (failure === "rejected") {
          getAnalytics.mockRejectedValue(new Error("analytics down"));
        } else {
          getAnalytics.mockResolvedValue({ "match-1": null });
        }
        const presenter = new OverlayPagePresenter({
          store,
          matchAnalyticsService: analytics,
          seriesMatchesService: aFakeSeriesMatchesServiceWith(),
        });
        const timeline: readonly ViewerTimelineItem[] = [
          { type: "series", series: aSeriesTabWith({ matches: [aMatchTabWith()] }) },
        ];
        presenter.preloadTimelineMatchStats(timeline);
        presenter.selectMatch("match-1", timeline);
        await waitFor(() => {
          expect(presenter.present(store.getSnapshot()).matchStatsPanelState).toMatchObject({
            status: "loaded",
            scoreProgressionStatus: ComponentLoaderStatus.ERROR,
          });
        });
        expect(getAnalytics).toHaveBeenCalledTimes(1);
        presenter.selectMatch("match-1", timeline);
        await waitFor(() => {
          expect(getAnalytics).toHaveBeenCalledTimes(2);
        });
        presenter.dispose();
      },
    );

    it.each([false, true])(
      "reloads selected standalone analytics after leaving a series (series retained: %s)",
      async (retainSeries) => {
        const store = new OverlayPageStore();
        const analytics = aFakeMatchAnalyticsServiceWith();
        let resolveOld: ((value: Record<string, null>) => void) | undefined;
        const getAnalytics = vi.spyOn(analytics, "getBatchMatchAnalytics").mockImplementationOnce(
          async () =>
            new Promise((resolve) => {
              resolveOld = resolve;
            }),
        );
        const seriesMatchesService = aFakeSeriesMatchesServiceWith();
        const getMatchDetails = vi.spyOn(seriesMatchesService, "getMatchDetails");
        const presenter = new OverlayPagePresenter({
          store,
          matchAnalyticsService: analytics,
          seriesMatchesService,
        });
        const match = aMatchTabWith();
        const remaining = aMatchTabWith({ matchId: "match-2" });
        const series = aSeriesTabWith({ matches: [match, remaining] });
        const timeline: readonly ViewerTimelineItem[] = [{ type: "series", series }];
        presenter.preloadTimelineMatchStats(timeline);
        presenter.selectMatch(match.matchId, timeline);
        await waitFor(() => {
          expect(getAnalytics).toHaveBeenCalledTimes(1);
        });

        const nextTimeline: ViewerTimelineItem[] = [{ type: "match", match }];
        if (retainSeries) {
          nextTimeline.push({ type: "series", series: aSeriesTabWith({ matches: [remaining] }) });
        }
        presenter.preloadTimelineMatchStats(nextTimeline);
        await waitFor(() => {
          expect(presenter.present(store.getSnapshot()).matchStatsPanelState).toMatchObject({
            status: "loaded",
            scoreProgressionStatus: ComponentLoaderStatus.LOADED,
          });
        });
        expect(getMatchDetails).toHaveBeenCalledWith(["match-1"], undefined);
        expect(getAnalytics).toHaveBeenCalledTimes(2);
        resolveOld?.({ "match-1": null });
        await Promise.resolve();
        expect(presenter.present(store.getSnapshot()).matchStatsPanelState).toMatchObject({
          status: "loaded",
          scoreProgressionStatus: ComponentLoaderStatus.LOADED,
        });
        presenter.dispose();
      },
    );

    it("keeps standalone tables and ticker data available when analytics fails", async () => {
      const store = new OverlayPageStore();
      const seriesMatchesService = aFakeSeriesMatchesServiceWith();
      const getMatchDetails = vi.spyOn(seriesMatchesService, "getMatchDetails");
      const matchAnalyticsService = aFakeMatchAnalyticsServiceWith();
      const getAnalytics = vi
        .spyOn(matchAnalyticsService, "getBatchMatchAnalytics")
        .mockRejectedValue(new Error("analytics down"));
      const presenter = new OverlayPagePresenter({
        store,
        matchAnalyticsService,
        seriesMatchesService,
        trackerId: "tracker-1",
      });

      const timeline: readonly ViewerTimelineItem[] = [
        { type: "match", match: aMatchTabWith() },
        { type: "match", match: aMatchTabWith({ matchId: "match-2" }) },
      ];
      presenter.preloadTimelineMatchStats(timeline);
      await waitFor(() => {
        expect(store.getSnapshot().matchStatsByMatchId.get("match-1")?.status).toBe("condensed");
        expect(store.getSnapshot().matchStatsByMatchId.get("match-2")?.status).toBe("condensed");
      });
      expect(getAnalytics).not.toHaveBeenCalled();
      presenter.selectMatch("match-1", timeline);
      presenter.selectMatch("match-1", timeline);
      await waitFor(() => {
        const panel = presenter.present(store.getSnapshot()).matchStatsPanelState;
        if (panel?.status !== "loaded") {
          throw new Error("expected loaded panel");
        }
        expect(panel.data[0]?.players[0]?.name).toBe("Spartan One");
        expect(panel.killMatrixStatus).toBe(ComponentLoaderStatus.ERROR);
        expect(panel.scoreProgressionStatus).toBe(ComponentLoaderStatus.ERROR);
      });
      expect(getMatchDetails).toHaveBeenCalledTimes(2);
      expect(getMatchDetails).toHaveBeenCalledWith(["match-1"], "tracker-1");
      expect(getAnalytics).toHaveBeenCalledOnce();
      expect(getAnalytics).toHaveBeenCalledWith(["match-1"], ["killMatrix", "scoreProgression"], "tracker-1");
    });

    it("ignores a stale standalone response after a match joins a series", async () => {
      const store = new OverlayPageStore();
      const seriesMatchesService = aFakeSeriesMatchesServiceWith();
      const response = await seriesMatchesService.getMatchDetails(["match-1"]);
      let resolveDetails: ((value: typeof response) => void) | undefined;
      vi.spyOn(seriesMatchesService, "getMatchDetails").mockImplementation(
        async () =>
          new Promise((resolve) => {
            resolveDetails = resolve;
          }),
      );
      const presenter = new OverlayPagePresenter({
        store,
        matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
        seriesMatchesService,
      });
      const match = aMatchTabWith();
      presenter.preloadTimelineMatchStats([{ type: "match", match }]);
      presenter.preloadTimelineMatchStats([{ type: "series", series: aSeriesTabWith({ matches: [match] }) }]);
      await waitFor(() => {
        expect(store.getSnapshot().matchStatsByMatchId.get("match-1")?.status).toBe("condensed");
      });
      resolveDetails?.(response);
      await Promise.resolve();
      expect(store.getSnapshot().matchStatsByMatchId.get("match-1")?.status).toBe("condensed");
    });

    it("does not load analytics when selection closes before detail resolves", async () => {
      const store = new OverlayPageStore();
      const matchAnalyticsService = aFakeMatchAnalyticsServiceWith();
      const getAnalytics = vi.spyOn(matchAnalyticsService, "getBatchMatchAnalytics");
      const seriesMatchesService = aFakeSeriesMatchesServiceWith();
      const response = await seriesMatchesService.getMatchDetails(["match-1"]);
      let resolveDetails: ((value: typeof response) => void) | undefined;
      vi.spyOn(seriesMatchesService, "getMatchDetails").mockImplementation(
        async () =>
          new Promise((resolve) => {
            resolveDetails = resolve;
          }),
      );
      const presenter = new OverlayPagePresenter({
        store,
        matchAnalyticsService,
        seriesMatchesService,
      });
      const timeline: readonly ViewerTimelineItem[] = [{ type: "match", match: aMatchTabWith() }];
      presenter.preloadTimelineMatchStats(timeline);
      presenter.selectMatch("match-1", timeline);
      presenter.deselect();
      resolveDetails?.(response);
      await waitFor(() => {
        expect(store.getSnapshot().matchStatsByMatchId.get("match-1")?.status).toBe("condensed");
      });
      expect(getAnalytics).not.toHaveBeenCalled();
    });

    it("reports unavailable unknown-match details as an error", async () => {
      const store = new OverlayPageStore();
      const seriesMatchesService = aFakeSeriesMatchesServiceWith();
      const getMatchDetails = vi.spyOn(seriesMatchesService, "getMatchDetails").mockResolvedValue({
        matchIds: ["match-1"],
        results: [{ status: "unavailable", matchId: "match-1", reason: "forbidden" }],
      });
      const presenter = new OverlayPagePresenter({
        store,
        matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
        seriesMatchesService,
      });

      presenter.selectMatch("match-1");
      await waitFor(() => {
        expect(presenter.present(store.getSnapshot()).matchStatsPanelState).toEqual({
          status: "error",
          message: "Failed to load match stats",
        });
      });
      expect(getMatchDetails).toHaveBeenCalledWith(["match-1"], undefined);
    });

    it("keeps the active unknown-match selection when an earlier detail response arrives late", async () => {
      const store = new OverlayPageStore();
      const seriesMatchesService = aFakeSeriesMatchesServiceWith();
      const firstResponse = await seriesMatchesService.getMatchDetails(["match-1"]);
      const secondResponse = await seriesMatchesService.getMatchDetails(["match-2"]);
      let resolveFirst: ((value: typeof firstResponse) => void) | undefined;
      const getMatchDetails = vi.spyOn(seriesMatchesService, "getMatchDetails").mockImplementation(async (matchIds) => {
        if (matchIds[0] === "match-1") {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return secondResponse;
      });
      const presenter = new OverlayPagePresenter({
        store,
        matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
        seriesMatchesService,
      });

      presenter.selectMatch("match-1");
      presenter.selectMatch("match-2");
      await waitFor(() => {
        expect(presenter.present(store.getSnapshot()).matchStatsState?.status).toBe("condensed");
      });
      resolveFirst?.(firstResponse);
      await Promise.resolve();

      expect(presenter.present(store.getSnapshot())).toMatchObject({
        selectedMatchId: "match-2",
        matchStatsState: { status: "condensed", detail: { matchId: "match-2" } },
      });
      expect(getMatchDetails).toHaveBeenCalledTimes(2);
    });

    it("renders standalone tables before analytics and ignores analytics after reset", async () => {
      const store = new OverlayPageStore();
      const matchAnalyticsService = aFakeMatchAnalyticsServiceWith();
      let resolveAnalytics: ((value: Record<string, null>) => void) | undefined;
      vi.spyOn(matchAnalyticsService, "getBatchMatchAnalytics").mockImplementation(
        async () =>
          new Promise((resolve) => {
            resolveAnalytics = resolve;
          }),
      );
      const presenter = new OverlayPagePresenter({
        store,
        matchAnalyticsService,
        seriesMatchesService: aFakeSeriesMatchesServiceWith(),
      });

      presenter.selectMatch("match-1", [{ type: "match", match: aMatchTabWith() }]);
      await waitFor(() => {
        const panel = presenter.present(store.getSnapshot()).matchStatsPanelState;
        if (panel?.status !== "loaded") {
          throw new Error("expected loaded panel");
        }
        expect(panel.data[0]?.players[0]?.name).toBe("Spartan One");
        expect(panel.scoreProgressionStatus).toBe(ComponentLoaderStatus.LOADING);
      });
      presenter.reset();
      resolveAnalytics?.({ "match-1": null });
      await Promise.resolve();
      expect(store.getSnapshot().matchStatsByMatchId.size).toBe(0);
    });
  });

  describe("findSelectedMatch", () => {
    it("returns null when no match is selected", () => {
      expect(aPresenter().findSelectedMatch([], null)).toBeNull();
    });

    it("finds a standalone match tab by id", () => {
      const match = aMatchTabWith({ matchId: "match-1" });
      const timeline: readonly ViewerTimelineItem[] = [{ type: "match", match }];

      expect(aPresenter().findSelectedMatch(timeline, "match-1")).toBe(match);
    });

    it("finds a match nested inside a series entry", () => {
      const seriesMatch = aMatchTabWith({ matchId: "series-match-1" });
      const timeline: readonly ViewerTimelineItem[] = [
        { type: "series", series: aSeriesTabWith({ matches: [seriesMatch] }) },
      ];

      expect(aPresenter().findSelectedMatch(timeline, "series-match-1")).toBe(seriesMatch);
    });

    it("returns null when the selected match id isn't in the timeline", () => {
      const timeline: readonly ViewerTimelineItem[] = [{ type: "match", match: aMatchTabWith({ matchId: "match-1" }) }];

      expect(aPresenter().findSelectedMatch(timeline, "missing")).toBeNull();
    });
  });

  describe("findSelectedSeries", () => {
    it("returns null when no series is selected", () => {
      expect(aPresenter().findSelectedSeries([], null)).toBeNull();
    });

    it("finds a series entry by id", () => {
      const series = aSeriesTabWith({ id: "series-1" });
      const timeline: readonly ViewerTimelineItem[] = [{ type: "series", series }];

      expect(aPresenter().findSelectedSeries(timeline, "series-1")).toBe(series);
    });

    it("returns null when the selected series id isn't in the timeline", () => {
      const timeline: readonly ViewerTimelineItem[] = [{ type: "series", series: aSeriesTabWith({ id: "series-1" }) }];

      expect(aPresenter().findSelectedSeries(timeline, "missing")).toBeNull();
    });
  });

  describe("buildSeriesStatsPanelState", () => {
    it("uses mapped local colors for the selected series and defaults when identity is unresolved", () => {
      const teams = [
        {
          id: 8,
          name: "Alpha",
          players: ["3333333333", "4444444444"].map((xboxId) => ({ xboxId, discordName: null, gamertag: null })),
        },
        {
          id: 9,
          name: "Beta",
          players: ["1111111111", "2222222222"].map((xboxId) => ({ xboxId, discordName: null, gamertag: null })),
        },
      ];
      const series = aSeriesTabWith({
        teams,
        teamColors: [getTeamColorOrDefault("jade", 0), getTeamColorOrDefault("cerise", 1)],
        matches: [aMatchTabWith({ matchId: "match-1" })],
      });
      const data = aFakeViewerSeriesDetailWith(["match-1"]);
      const states = new Map([
        ["series-1", { status: "loaded" as const, seriesId: "series-1", data, analyticsByMatchId: new Map() }],
      ]);
      const present = (value: ViewerSeriesTab): string[] => {
        const state = aPresenter().buildSeriesStatsPanelState(value, states);
        if (state?.status !== "loaded") {
          throw new Error("Expected loaded stats");
        }
        return state.viewModel.teams.map((team) => team.teamColorHex);
      };
      expect(present(series)).toEqual(["#C43AAC", "#8AFFBE"]);
      const defaults = present({ ...series, teamColors: undefined });
      expect(present({ ...series, teams: teams.map((team) => ({ ...team, players: [] })) })).toEqual(defaults);
    });

    it("returns null when there is no selected series", () => {
      expect(aPresenter().buildSeriesStatsPanelState(null, new Map())).toBeNull();
    });

    it("returns null when the series has no matches yet", () => {
      const series = aSeriesTabWith({ matches: [] });

      expect(aPresenter().buildSeriesStatsPanelState(series, new Map())).toBeNull();
    });

    it("returns loading while condensed series details are pending", () => {
      const series = aSeriesTabWith({ matches: [aMatchTabWith({ matchId: "match-1" })] });
      const seriesDetailsById = new Map([["series-1", { status: "loading" as const }]]);

      expect(aPresenter().buildSeriesStatsPanelState(series, seriesDetailsById)).toEqual({ status: "loading" });
    });

    it("returns the series detail error", () => {
      const series = aSeriesTabWith({ matches: [aMatchTabWith({ matchId: "match-1" })] });
      const seriesDetailsById = new Map([["series-1", { status: "error" as const, message: "Failed to load series" }]]);

      expect(aPresenter().buildSeriesStatsPanelState(series, seriesDetailsById)).toEqual({
        status: "error",
        message: "Failed to load series",
      });
    });

    it("preserves match details while marking ambiguous series totals unavailable", () => {
      const series = aSeriesTabWith({
        title: "Alpha vs Beta",
        subtitle: "Best of 3",
        matches: [aMatchTabWith({ matchId: "match-1" })],
      });
      const response = aFakeViewerSeriesDetailWith(["match-1"], {
        aggregation: { status: "unavailable", reason: "ambiguous-team-mapping" },
      });
      const seriesDetailsById = new Map([
        [
          "series-1",
          { status: "loaded" as const, seriesId: "series-1", data: response, analyticsByMatchId: new Map() },
        ],
      ]);

      const state = aPresenter().buildSeriesStatsPanelState(series, seriesDetailsById);

      expect(state?.status).toBe("loaded");
      if (state?.status !== "loaded") {
        throw new Error("expected loaded series stats state");
      }
      expect(state.seriesId).toBe("series-1");
      expect(state.viewModel.title).toBe("Alpha vs Beta");
      expect(state.viewModel.subtitle).toBe("Best of 3");
      expect(state.viewModel.seriesScore).toBe("Unavailable");
      expect(state.viewModel.seriesStats).toBeNull();
      expect(state.viewModel.seriesStatsWarning).toContain("team identities could not be matched reliably");
      expect(state.viewModel.matchDetails[0]?.data).not.toBeNull();
    });
  });
});

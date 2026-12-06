import "@testing-library/jest-dom/vitest";

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { aFakeMatchDetailWith } from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import {
  aFakeMedalWith,
  aFakePlayerTeamStatsWith,
  aFakePlayerWith,
  aFakeStatWith,
  aFakeTeamWith,
} from "@guilty-spark/shared/contracts/stats/fakes/detail-primitives.fake";

vi.mock("../../../icons/team-icon", () => ({
  TeamIcon: ({ teamId }: { teamId: number }): React.ReactNode => (
    <span data-testid={`team-icon-${teamId.toString()}`} />
  ),
}));
vi.mock("../../../icons/medal-icon", () => ({
  MedalIcon: (): React.ReactNode => null,
}));
import type { StreamerViewSettings } from "@guilty-spark/shared/individual-tracker/streamer-view-settings";
import {
  aFakeTrackerMatchSummaryWith,
  aFakeTrackerSeriesGroupWith,
  aFakeTrackerViewStateWith,
} from "../../../../services/individual-tracker/fakes/view.fake";
import { ComponentLoaderStatus } from "../../../component-loader/component-loader";
import { aFakeMatchStatsWith } from "../../../../controllers/stats/fakes/data";
import { StatsDetailController } from "../../../../controllers/stats/stats-detail-controller";
import { buildViewerRenderModel } from "../../viewer/viewer-render-model";
import { IndividualTrackerOverlayPresenter } from "../individual-tracker-overlay-presenter";
import type { MatchStatsState } from "../individual-tracker-overlay-presenter";
import { IndividualTrackerOverlay } from "../individual-tracker-overlay";
import { OverlayPagePresenter } from "../overlay-page-presenter";
import { OverlayPageStore } from "../overlay-page-store";
import { projectStandaloneMatchStats } from "../standalone-match-stats";
import { aFakeHaloClientWith } from "../../../../services/fakes/halo-client.fake";
import { HaloMedalMetadataResolver } from "../../../../services/halo/medal-metadata-resolver";
import { aFakeMatchAnalyticsServiceWith } from "../../../../services/stats/fakes/match-analytics.fake";
import { aFakeSeriesMatchesServiceWith } from "../../../../services/series-matches/fakes/series-matches.fake";
import containerStyles from "../../../container/container.module.css";
import { aFakeSeriesDetailWithRosterChanges } from "../../../series-stats/fakes/series-detail-team-swap.fake";
import { SeriesDetailStatsViewModelPresenter } from "../../../series-stats/series-detail-stats-view-model-presenter";

function aRenderModel(
  overrides?: Parameters<typeof aFakeTrackerViewStateWith>[0],
): ReturnType<typeof buildViewerRenderModel> {
  return buildViewerRenderModel({ view: aFakeTrackerViewStateWith(overrides) });
}

function findTimelineMatch(
  timeline: ReturnType<typeof buildViewerRenderModel>["timeline"],
  matchId: string | null,
): React.ComponentProps<typeof IndividualTrackerOverlay>["selectedMatch"] {
  if (matchId == null) {
    return null;
  }

  for (const item of timeline) {
    if (item.type === "match" && item.match.matchId === matchId) {
      return item.match;
    }

    if (item.type === "series") {
      const seriesMatch = item.series.matches.find((match) => match.matchId === matchId);
      if (seriesMatch != null) {
        return seriesMatch;
      }
    }
  }

  return null;
}

function findTimelineSeries(
  timeline: ReturnType<typeof buildViewerRenderModel>["timeline"],
  seriesId: string | null,
): React.ComponentProps<typeof IndividualTrackerOverlay>["selectedSeries"] {
  if (seriesId == null) {
    return null;
  }

  for (const item of timeline) {
    if (item.type === "series" && item.series.id === seriesId) {
      return item.series;
    }
  }

  return null;
}

function aPropsWith(options?: {
  renderModel?: ReturnType<typeof buildViewerRenderModel>;
  streamerSettings?: StreamerViewSettings;
  matchStatsState?: MatchStatsState;
  matchStatsPanelState?: React.ComponentProps<typeof IndividualTrackerOverlay>["matchStatsPanelState"];
  seriesStatsPanelState?: React.ComponentProps<typeof IndividualTrackerOverlay>["seriesStatsPanelState"];
  selectedMatchId?: string | null;
  selectedSeriesId?: string | null;
  onSelectMatch?: (matchId: string) => void;
  onSelectSeries?: (seriesId: string) => void;
  onDeselect?: () => void;
}): React.ComponentProps<typeof IndividualTrackerOverlay> {
  const presenter = new IndividualTrackerOverlayPresenter();
  const renderModel = options?.renderModel ?? aRenderModel({ matches: [], series: [] });
  const streamerSettings = options?.streamerSettings;
  const matchStatsState = options?.matchStatsState ?? null;
  const selectedMatchId = options?.selectedMatchId ?? null;
  const selectedSeriesId = options?.selectedSeriesId ?? null;
  const matchStatsByMatchId =
    selectedMatchId != null && matchStatsState != null ? new Map([[selectedMatchId, matchStatsState]]) : new Map();
  const selectedMatch = findTimelineMatch(renderModel.timeline, selectedMatchId);
  const selectedSeries = findTimelineSeries(renderModel.timeline, selectedSeriesId);

  return {
    viewModel: presenter.present({
      renderModel,
      streamerSettings,
      matchStatsByMatchId,
      selectedMatchId,
    }),
    isPanelOpen: presenter.isPanelOpen(
      selectedMatchId,
      matchStatsState,
      selectedSeriesId,
      options?.seriesStatsPanelState ?? null,
    ),
    matchesLength: renderModel.accumulated.total,
    matchStatsPanelState: options?.matchStatsPanelState ?? null,
    seriesStatsPanelState: options?.seriesStatsPanelState ?? null,
    selectedMatch,
    selectedSeries,
    selectedMatchId,
    selectedSeriesId,
    onSelectMatch: options?.onSelectMatch ?? ((): void => undefined),
    onSelectSeries: options?.onSelectSeries ?? ((): void => undefined),
    onSeriesAnalyticsTabSelected: (): void => undefined,
    onDeselect: options?.onDeselect ?? ((): void => undefined),
  };
}

function installTeamDetailsSwapSpy(): {
  triggerAllSwaps: () => void;
  restore: () => void;
} {
  const teamDetailsSwapHandlers: (() => void)[] = [];
  const setIntervalSpy = vi
    .spyOn(globalThis, "setInterval")
    .mockImplementation((handler: TimerHandler): ReturnType<typeof setInterval> => {
      if (typeof handler === "function") {
        teamDetailsSwapHandlers.push((): void => {
          Reflect.apply(handler, globalThis, []);
        });
      }

      // Return a valid timer object for Node typing in tests.
      return setTimeout((): void => undefined, 60_000);
    });

  return {
    triggerAllSwaps: (): void => {
      expect(teamDetailsSwapHandlers.length).toBeGreaterThan(0);
      act(() => {
        for (const swapHandler of teamDetailsSwapHandlers) {
          swapHandler();
        }
      });
    },
    restore: (): void => {
      setIntervalSpy.mockRestore();
    },
  };
}

describe("IndividualTrackerOverlay", () => {
  it("shows the shared inferred changes on a selected series match without requesting raw stats", async () => {
    const data = aFakeSeriesDetailWithRosterChanges();
    const store = new OverlayPageStore();
    const haloClient = aFakeHaloClientWith();
    const rawFetch = vi.spyOn(haloClient, "getMatchStats");
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    vi.spyOn(seriesMatchesService, "getSeriesDetail").mockResolvedValue(data);
    const presenter = new OverlayPagePresenter({
      store,
      haloClient,
      medalMetadataResolver: new HaloMedalMetadataResolver(haloClient),
      matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
      seriesMatchesService,
    });
    const renderModel = aRenderModel({
      matches: data.matches.matchIds.map((matchId) => aFakeTrackerMatchSummaryWith({ matchId })),
      series: [aFakeTrackerSeriesGroupWith({ id: data.seriesId, matchIds: data.matches.matchIds })],
    });
    const expected = new SeriesDetailStatsViewModelPresenter(new StatsDetailController())
      .present(data)
      .matchDetails.find((detail) => detail.matchId === "match-two")?.rosterNotices;
    expect(expected).toHaveLength(2);
    presenter.preloadTimelineMatchStats(renderModel.timeline);
    await waitFor(() => {
      expect(store.getSnapshot().seriesDetailsById.get(data.seriesId)?.status).toBe("loaded");
    });
    presenter.selectMatch("match-two", renderModel.timeline);
    await waitFor(() => {
      expect(presenter.present(store.getSnapshot()).matchStatsPanelState?.status).toBe("loaded");
    });
    const model = presenter.present(store.getSnapshot());
    expect(model.matchStatsPanelState).toMatchObject({ status: "loaded", rosterNotices: expected });
    const { rerender } = render(
      <IndividualTrackerOverlay
        {...aPropsWith({
          renderModel,
          selectedMatchId: "match-two",
          matchStatsState: model.matchStatsState ?? undefined,
          matchStatsPanelState: model.matchStatsPanelState,
        })}
      />,
    );
    expect(screen.getAllByText(/^Inferred roster change/).map((notice) => notice.textContent)).toEqual(expected);
    expect(rawFetch).not.toHaveBeenCalled();
    store.setSeriesDetailsState(data.seriesId, { status: "loading" });
    const refreshing = presenter.present(store.getSnapshot());
    rerender(
      <IndividualTrackerOverlay
        {...aPropsWith({
          renderModel,
          selectedMatchId: "match-two",
          matchStatsState: refreshing.matchStatsState ?? undefined,
          matchStatsPanelState: refreshing.matchStatsPanelState,
        })}
      />,
    );
    expect(screen.queryByText(/roster change between matches/)).not.toBeInTheDocument();
    store.setSeriesDetailsState(data.seriesId, {
      status: "loaded",
      seriesId: data.seriesId,
      data,
      analyticsByMatchId: new Map(),
    });
    presenter.selectMatch("match-one", renderModel.timeline);
    const earlier = presenter.present(store.getSnapshot());
    rerender(
      <IndividualTrackerOverlay
        {...aPropsWith({
          renderModel,
          selectedMatchId: "match-one",
          matchStatsState: earlier.matchStatsState ?? undefined,
          matchStatsPanelState: earlier.matchStatsPanelState,
        })}
      />,
    );
    expect(screen.queryByText(/roster change between matches/)).not.toBeInTheDocument();
    presenter.dispose();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("shows projected standalone medals without warning on the overlay or fetching raw stats", async () => {
    const first = aFakePlayerWith({
      playerId: "first",
      gamertag: "Same",
      teamStats: [
        aFakePlayerTeamStatsWith({
          stats: [aFakeStatWith({ value: 7 })],
          medals: [
            aFakeMedalWith({ name: "Known", sortingWeight: 50, totalPersonalScoreAwarded: 200 }),
            aFakeMedalWith({ name: "Omitted", sortingWeight: null }),
          ],
        }),
      ],
    });
    const second = aFakePlayerWith({
      playerId: "second",
      gamertag: "Same",
      teamStats: [
        aFakePlayerTeamStatsWith({
          stats: [aFakeStatWith({ value: 42 })],
          medals: [
            aFakeMedalWith({ name: "Zero", sortingWeight: null, totalPersonalScoreAwarded: 0 }),
            aFakeMedalWith({ name: "Filtered", sortingWeight: 150 }),
            aFakeMedalWith({ name: "Known", sortingWeight: null, count: 4 }),
          ],
        }),
      ],
    });
    const detail = aFakeMatchDetailWith({
      teams: [aFakeTeamWith({ playerIds: ["first", "second"] })],
      players: [second, first],
    });
    const store = new OverlayPageStore();
    const haloClient = aFakeHaloClientWith();
    const rawFetch = vi.spyOn(haloClient, "getMatchStats");
    const matchAnalyticsService = aFakeMatchAnalyticsServiceWith();
    const analytics = vi.spyOn(matchAnalyticsService, "getBatchMatchAnalytics");
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const details = vi.spyOn(seriesMatchesService, "getMatchDetails").mockResolvedValue({
      matchIds: ["match-1"],
      results: [{ status: "resolved", matchId: "match-1", detail }],
    });
    const presenter = new OverlayPagePresenter({
      store,
      haloClient,
      medalMetadataResolver: new HaloMedalMetadataResolver(haloClient),
      matchAnalyticsService,
      seriesMatchesService,
    });
    const renderModel = aRenderModel({
      gamertag: "Same",
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "match-1" })],
      series: [],
    });
    presenter.preloadTimelineMatchStats(renderModel.timeline);
    await waitFor(() => {
      expect(store.getSnapshot().matchStatsByMatchId.get("match-1")?.status).toBe("condensed");
    });
    expect(analytics).not.toHaveBeenCalled();
    presenter.selectMatch("match-1", renderModel.timeline);
    await waitFor(() => {
      expect(analytics).toHaveBeenCalledOnce();
    });
    const state = store.getSnapshot().matchStatsByMatchId.get("match-1");
    const panel = presenter.present(store.getSnapshot()).matchStatsPanelState;
    if (state?.status !== "condensed" || panel?.status !== "loaded") {
      throw new Error("expected standalone match");
    }
    const props = aPropsWith({
      renderModel,
      streamerSettings: { styleFlags: { matchmakingMyStatsOnly: true, medalRarityFilter: [0] } },
      selectedMatchId: "match-1",
      matchStatsState: state,
      matchStatsPanelState: panel,
    });
    const rows = props.viewModel.tickerMatchGroups.flatMap((group) => group.rows);
    expect(rows.map((row) => [row.stats[0]?.value, row.medals])).toEqual([
      [7, [{ name: "Known", count: 2 }]],
      [42, [{ name: "Zero", count: 2 }]],
    ]);
    expect(panel.data[0].players.map((player) => player.medals.map((medal) => medal.name))).toEqual([
      ["Known", "Omitted"],
      ["Filtered", "Zero", "Known"],
    ]);
    expect(panel.data[0].teamMedals).toEqual([
      { name: "Filtered", count: 2, sortingWeight: 150 },
      { name: "Known", count: 6, sortingWeight: 50 },
      { name: "Omitted", count: 2, sortingWeight: 0 },
      { name: "Zero", count: 2, sortingWeight: 0 },
    ]);
    expect(
      new IndividualTrackerOverlayPresenter().present({
        renderModel,
        streamerSettings: undefined,
        matchStatsByMatchId: store.getSnapshot().matchStatsByMatchId,
        selectedMatchId: null,
      }).tickerMatchGroups[0]?.hasUnavailableMedals,
    ).toBe(true);
    const consoleError = vi.spyOn(console, "error");
    const { rerender } = render(<IndividualTrackerOverlay {...props} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(consoleError).not.toHaveBeenCalled();
    rerender(<IndividualTrackerOverlay {...props} viewModel={{ ...props.viewModel, showTicker: false }} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    rerender(<IndividualTrackerOverlay {...props} viewModel={{ ...props.viewModel, tickerMatchGroups: [] }} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const [unknownGroup] = props.viewModel.tickerMatchGroups;
    const knownGroup = { ...unknownGroup, matchIndex: 99, hasUnavailableMedals: false };
    rerender(
      <IndividualTrackerOverlay
        {...props}
        viewModel={{ ...props.viewModel, tickerMatchGroups: [knownGroup, unknownGroup] }}
      />,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    rerender(
      <IndividualTrackerOverlay
        {...props}
        viewModel={{ ...props.viewModel, tickerMatchGroups: [unknownGroup, knownGroup] }}
      />,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const cleanPlayer = {
      ...second,
      gamertag: "Clean",
      teamStats: second.teamStats.map((stats) => ({
        ...stats,
        medals: stats.medals.filter((medal) => medal.name !== "Known"),
      })),
    };
    const cleanState = {
      ...state,
      tickerData: projectStandaloneMatchStats({ ...detail, players: [first, cleanPlayer] }, new StatsDetailController())
        .teams,
    };
    const filtered = new IndividualTrackerOverlayPresenter().present({
      renderModel: { ...renderModel, gamertag: "Clean" },
      streamerSettings: { styleFlags: { matchmakingMyStatsOnly: true } },
      matchStatsByMatchId: new Map([["match-1", cleanState]]),
      selectedMatchId: "match-1",
    });
    expect(filtered.tickerMatchGroups[0]?.hasUnavailableMedals).toBe(false);
    rerender(<IndividualTrackerOverlay {...props} viewModel={filtered} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(details).toHaveBeenCalledOnce();
    expect(rawFetch).not.toHaveBeenCalled();
  });

  it("renders without crashing when the timeline is empty", () => {
    const { container } = render(<IndividualTrackerOverlay {...aPropsWith()} />);

    expect(container.firstChild).toBeInTheDocument();
  });

  it("renders without crashing when the timeline has items", () => {
    const { container } = render(
      <IndividualTrackerOverlay
        {...aPropsWith({ renderModel: aRenderModel({ matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" })] }) })}
      />,
    );

    expect(container.firstChild).toBeInTheDocument();
  });

  it("keeps the stats panel closed when a match is selected but stats are still loading", () => {
    render(
      <IndividualTrackerOverlay
        {...aPropsWith({
          renderModel: aRenderModel({ matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" })] }),
          matchStatsState: { status: "loading" },
          matchStatsPanelState: { status: "loading" },
          selectedMatchId: "m-1",
        })}
      />,
    );

    expect(screen.queryByRole("button", { name: "Close" })).not.toBeInTheDocument();
  });

  it("opens the stats panel when stats are loaded for a selected match", () => {
    render(
      <IndividualTrackerOverlay
        {...aPropsWith({
          renderModel: aRenderModel({ matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" })] }),
          matchStatsState: {
            status: "loaded",
            stats: aFakeMatchStatsWith(),
            playerMap: new Map([
              ["1111111111", "Alpha"],
              ["2222222222", "Bravo"],
              ["3333333333", "Charlie"],
              ["4444444444", "Delta"],
            ]),
            medalMetadata: {},
            analytics: null,
            analyticsStatus: ComponentLoaderStatus.LOADED,
          },
          selectedMatchId: "m-1",
        })}
      />,
    );

    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("opens the stats panel when stats fail to load so the error is visible", () => {
    render(
      <IndividualTrackerOverlay
        {...aPropsWith({
          renderModel: aRenderModel({ matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" })] }),
          matchStatsState: { status: "error", message: "Network failure" },
          matchStatsPanelState: { status: "error", message: "Network failure" },
          selectedMatchId: "m-1",
        })}
      />,
    );

    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(screen.getByText("Network failure")).toBeInTheDocument();
  });

  it("renders series panel content when series state exists and the summary tab is active", () => {
    render(
      <IndividualTrackerOverlay
        {...aPropsWith({
          renderModel: aRenderModel({
            matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1", isMatchmaking: true })],
          }),
          selectedSeriesId: "series-1",
          seriesStatsPanelState: { status: "loading" },
        })}
      />,
    );

    expect(screen.getByText("Loading series stats...")).toBeInTheDocument();
  });

  it("uses the available panel width for series content", () => {
    render(
      <IndividualTrackerOverlay
        {...aPropsWith({
          renderModel: aRenderModel({
            matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1", isMatchmaking: true })],
          }),
          selectedSeriesId: "series-1",
          seriesStatsPanelState: {
            status: "loaded",
            seriesId: "series-1",
            viewModel: {
              title: "Series",
              subtitle: "",
              seriesScore: "0:0",
              matchSummaries: [],
              teams: [
                { seriesTeamId: 0, name: "Eagle", players: ["Spartan One"], teamColorHex: "#FE3939" },
                { seriesTeamId: 1, name: "Cobra", players: ["Spartan Two"], teamColorHex: "#00AAFF" },
              ],
              seriesStats: null,
              matchDetails: [],
            },
          },
        })}
      />,
    );

    expect(screen.getByRole("heading", { name: "Series overview" }).parentElement).toHaveClass(containerStyles.wide);
  });

  it("deselects when clicking the matchmaking summary tab", async () => {
    const onDeselect = vi.fn();

    render(
      <IndividualTrackerOverlay
        {...aPropsWith({
          renderModel: aRenderModel({
            matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1", isMatchmaking: true })],
          }),
          selectedSeriesId: "series-1",
          seriesStatsPanelState: { status: "loading" },
          onDeselect,
        })}
      />,
    );

    await userEvent.click(screen.getByText("Won:Loss"));

    expect(onDeselect).toHaveBeenCalledOnce();
  });

  it("calls onDeselect when the close button is clicked", async () => {
    const onDeselect = vi.fn();

    render(
      <IndividualTrackerOverlay
        {...aPropsWith({
          renderModel: aRenderModel({ matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" })] }),
          matchStatsState: {
            status: "loaded",
            stats: aFakeMatchStatsWith(),
            playerMap: new Map([
              ["1111111111", "Alpha"],
              ["2222222222", "Bravo"],
              ["3333333333", "Charlie"],
              ["4444444444", "Delta"],
            ]),
            medalMetadata: {},
            analytics: null,
            analyticsStatus: ComponentLoaderStatus.LOADED,
          },
          selectedMatchId: "m-1",
          onDeselect,
        })}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Close" }));

    expect(onDeselect).toHaveBeenCalledOnce();
  });

  it("renders active series team details using display-name fallbacks", () => {
    const teamDetailsSwap = installTeamDetailsSwapSpy();

    render(
      <IndividualTrackerOverlay
        {...aPropsWith({
          renderModel: aRenderModel({
            matches: [
              aFakeTrackerMatchSummaryWith({ matchId: "m-1" }),
              aFakeTrackerMatchSummaryWith({ matchId: "m-2" }),
            ],
            series: [
              aFakeTrackerSeriesGroupWith({
                id: "series-1",
                title: "Alpha vs Beta",
                subtitle: "Bo3",
                matchIds: ["m-1", "m-2"],
                score: "1:0",
              }),
            ],
            hasActiveSeries: true,
            activeSeriesContext: {
              title: "Alpha vs Beta",
              subtitle: "Bo3",
              teams: [
                {
                  id: 0,
                  name: "Alpha",
                  players: [
                    { discordId: null, discordName: "Discord Name", gamertag: "Gamertag Name", xboxId: null },
                    { discordId: null, discordName: null, gamertag: "Xbox Only", xboxId: null },
                  ],
                },
                {
                  id: 1,
                  name: "Beta",
                  players: [{ discordId: null, discordName: null, gamertag: null, xboxId: null }],
                },
              ],
            },
          }),
        })}
      />,
    );

    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.queryByText(/Gamertag Name/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Xbox Only/)).not.toBeInTheDocument();

    teamDetailsSwap.triggerAllSwaps();

    expect(screen.getByText(/Gamertag Name/)).toBeInTheDocument();
    expect(screen.getByText(/Xbox Only/)).toBeInTheDocument();
    expect(screen.getByText("Beta")).toBeInTheDocument();
    expect(screen.getByText("Unknown")).toBeInTheDocument();

    teamDetailsSwap.restore();
  });

  it("maps team details by team id regardless of active-series team order", () => {
    const teamDetailsSwap = installTeamDetailsSwapSpy();

    render(
      <IndividualTrackerOverlay
        {...aPropsWith({
          renderModel: aRenderModel({
            matches: [
              aFakeTrackerMatchSummaryWith({ matchId: "m-1" }),
              aFakeTrackerMatchSummaryWith({ matchId: "m-2" }),
            ],
            series: [
              aFakeTrackerSeriesGroupWith({
                id: "series-1",
                title: "Alpha vs Beta",
                subtitle: "Bo3",
                matchIds: ["m-1", "m-2"],
                score: "1:0",
              }),
            ],
            hasActiveSeries: true,
            activeSeriesContext: {
              title: "Alpha vs Beta",
              subtitle: "Bo3",
              teams: [
                {
                  id: 1,
                  name: "Beta",
                  players: [{ discordId: null, discordName: null, gamertag: "Beta Player", xboxId: null }],
                },
                {
                  id: 2,
                  name: "Gamma",
                  players: [{ discordId: null, discordName: null, gamertag: "Ignored Player", xboxId: null }],
                },
                {
                  id: 0,
                  name: "Alpha",
                  players: [{ discordId: null, discordName: null, gamertag: "Alpha Player", xboxId: null }],
                },
              ],
            },
          }),
        })}
      />,
    );

    const leftTeamContainer = screen.getByTestId("team-icon-0").parentElement;
    const rightTeamContainer = screen.getByTestId("team-icon-1").parentElement;

    expect(leftTeamContainer?.textContent).toContain("Alpha");
    expect(rightTeamContainer?.textContent).toContain("Beta");

    teamDetailsSwap.triggerAllSwaps();

    expect(leftTeamContainer?.textContent).toContain("Alpha Player");
    expect(rightTeamContainer?.textContent).toContain("Beta Player");
    expect(screen.queryByText("Ignored Player")).not.toBeInTheDocument();

    teamDetailsSwap.restore();
  });

  it("shows a 0:0 series tab and no waiting banner when in-series has no matches yet and ticker is disabled", () => {
    const renderModel = aRenderModel({
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo3",
        teams: [],
      },
      matches: [],
      series: [],
    });
    const streamerSettings: StreamerViewSettings = {
      visibleSections: {
        showTicker: false,
      },
    };

    render(<IndividualTrackerOverlay {...aPropsWith({ renderModel, streamerSettings })} />);

    expect(screen.getByRole("button", { name: /series score/i })).toBeInTheDocument();
    expect(screen.queryByText("Waiting for first match to complete...")).not.toBeInTheDocument();
  });

  it("shows player pre-series ticker with no team icon when in-series has no matches and ticker is enabled", () => {
    const renderModel = aRenderModel({
      gamertag: "TrackedPlayer",
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo3",
        teams: [],
      },
      matches: [],
      series: [],
    });
    const streamerSettings: StreamerViewSettings = {
      visibleSections: {
        showTicker: true,
      },
    };

    render(<IndividualTrackerOverlay {...aPropsWith({ renderModel, streamerSettings })} />);

    expect(screen.getByText("Player Info")).toBeInTheDocument();
    expect(screen.getByText("TrackedPlayer")).toBeInTheDocument();
    expect(screen.queryByText("Waiting for first match to complete...")).not.toBeInTheDocument();
    expect(screen.queryByTestId("team-icon-0")).not.toBeInTheDocument();
  });

  it("hides the tracked gamertag in pre-series ticker when xbox names are hidden", () => {
    const renderModel = aRenderModel({
      gamertag: "TrackedPlayer",
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo3",
        teams: [],
      },
      matches: [],
      series: [],
    });
    const streamerSettings: StreamerViewSettings = {
      visibleSections: {
        showTicker: true,
        showXboxNames: false,
      },
    };

    render(<IndividualTrackerOverlay {...aPropsWith({ renderModel, streamerSettings })} />);

    expect(screen.getByText("Player Info")).toBeInTheDocument();
    expect(screen.queryByText("TrackedPlayer")).not.toBeInTheDocument();
  });

  it("respects visibility settings for tabs and top section content", () => {
    const renderModel = aRenderModel({
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Custom Series Title",
        subtitle: "Custom Series Subtitle",
        teams: [
          {
            id: 0,
            name: "Alpha",
            players: [{ discordId: null, discordName: "AlphaDiscord", gamertag: "AlphaTag", xboxId: null }],
          },
          {
            id: 1,
            name: "Beta",
            players: [{ discordId: null, discordName: "BetaDiscord", gamertag: "BetaTag", xboxId: null }],
          },
        ],
      },
      matches: [],
      series: [],
    });

    const streamerSettings: StreamerViewSettings = {
      visibleSections: {
        showTabs: false,
        showTitle: false,
        showSubtitle: false,
        showTeamDetails: false,
      },
      styleFlags: {
        showPreSeriesInfo: false,
      },
    };

    render(<IndividualTrackerOverlay {...aPropsWith({ renderModel, streamerSettings })} />);

    expect(screen.queryByRole("button", { name: /series score/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Custom Series Title")).not.toBeInTheDocument();
    expect(screen.queryByText("Custom Series Subtitle")).not.toBeInTheDocument();
    expect(screen.queryByTestId("team-icon-0")).not.toBeInTheDocument();
    expect(screen.queryByTestId("team-icon-1")).not.toBeInTheDocument();
  });

  it("uses xbox names in team details when discord names are hidden", () => {
    const teamDetailsSwap = installTeamDetailsSwapSpy();

    const renderModel = aRenderModel({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" }), aFakeTrackerMatchSummaryWith({ matchId: "m-2" })],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "series-1",
          title: "Alpha vs Beta",
          subtitle: "Bo3",
          matchIds: ["m-1", "m-2"],
          score: "1:0",
        }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo3",
        teams: [
          {
            id: 0,
            name: "Alpha",
            players: [{ discordId: null, discordName: "DiscordAlpha", gamertag: "XboxAlpha", xboxId: null }],
          },
          {
            id: 1,
            name: "Beta",
            players: [{ discordId: null, discordName: "DiscordBeta", gamertag: "XboxBeta", xboxId: null }],
          },
        ],
      },
    });

    const streamerSettings: StreamerViewSettings = {
      visibleSections: {
        showDiscordNames: false,
        showXboxNames: true,
      },
    };

    render(<IndividualTrackerOverlay {...aPropsWith({ renderModel, streamerSettings })} />);

    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.getByText("Beta")).toBeInTheDocument();

    teamDetailsSwap.triggerAllSwaps();

    expect(screen.getByText("XboxAlpha")).toBeInTheDocument();
    expect(screen.getByText("XboxBeta")).toBeInTheDocument();
    expect(screen.queryByText("DiscordAlpha")).not.toBeInTheDocument();
    expect(screen.queryByText("DiscordBeta")).not.toBeInTheDocument();

    teamDetailsSwap.restore();
  });

  it("shows only team names when both discord and xbox names are hidden", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const renderModel = aRenderModel({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" }), aFakeTrackerMatchSummaryWith({ matchId: "m-2" })],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "series-1",
          title: "Alpha vs Beta",
          subtitle: "Bo3",
          matchIds: ["m-1", "m-2"],
          score: "1:0",
        }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo3",
        teams: [
          {
            id: 0,
            name: "Alpha",
            players: [{ discordId: null, discordName: "DiscordAlpha", gamertag: "XboxAlpha", xboxId: null }],
          },
          {
            id: 1,
            name: "Beta",
            players: [{ discordId: null, discordName: "DiscordBeta", gamertag: "XboxBeta", xboxId: null }],
          },
        ],
      },
    });

    const streamerSettings: StreamerViewSettings = {
      visibleSections: {
        showDiscordNames: false,
        showXboxNames: false,
      },
    };

    render(<IndividualTrackerOverlay {...aPropsWith({ renderModel, streamerSettings })} />);

    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.getByText("Beta")).toBeInTheDocument();
    expect(screen.queryByText("DiscordAlpha")).not.toBeInTheDocument();
    expect(screen.queryByText("XboxAlpha")).not.toBeInTheDocument();
    expect(screen.queryByText("DiscordBeta")).not.toBeInTheDocument();
    expect(screen.queryByText("XboxBeta")).not.toBeInTheDocument();
    expect(setIntervalSpy).not.toHaveBeenCalled();
  });

  it("shows only team names when disableTeamPlayerNames is enabled", () => {
    const renderModel = aRenderModel({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" }), aFakeTrackerMatchSummaryWith({ matchId: "m-2" })],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "series-1",
          title: "Alpha vs Beta",
          subtitle: "Bo3",
          matchIds: ["m-1", "m-2"],
          score: "1:0",
        }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo3",
        teams: [
          {
            id: 0,
            name: "Alpha",
            players: [{ discordId: null, discordName: "DiscordAlpha", gamertag: "XboxAlpha", xboxId: null }],
          },
          {
            id: 1,
            name: "Beta",
            players: [{ discordId: null, discordName: "DiscordBeta", gamertag: "XboxBeta", xboxId: null }],
          },
        ],
      },
    });

    const streamerSettings: StreamerViewSettings = {
      visibleSections: {
        showDiscordNames: true,
        showXboxNames: true,
      },
      styleFlags: {
        disableTeamPlayerNames: true,
      },
    };

    render(<IndividualTrackerOverlay {...aPropsWith({ renderModel, streamerSettings })} />);

    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.getByText("Beta")).toBeInTheDocument();
    expect(screen.queryByText("DiscordAlpha")).not.toBeInTheDocument();
    expect(screen.queryByText("XboxAlpha")).not.toBeInTheDocument();
    expect(screen.queryByText("DiscordBeta")).not.toBeInTheDocument();
    expect(screen.queryByText("XboxBeta")).not.toBeInTheDocument();
  });

  it("shows player names when team names are missing even with disableTeamPlayerNames enabled", () => {
    const renderModel = aRenderModel({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" }), aFakeTrackerMatchSummaryWith({ matchId: "m-2" })],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "series-1",
          title: "Alpha vs Beta",
          subtitle: "Bo3",
          matchIds: ["m-1", "m-2"],
          score: "1:0",
        }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo3",
        teams: [
          {
            id: 0,
            name: "",
            players: [{ discordId: null, discordName: "DiscordAlpha", gamertag: "XboxAlpha", xboxId: null }],
          },
          {
            id: 1,
            name: "",
            players: [{ discordId: null, discordName: "DiscordBeta", gamertag: "XboxBeta", xboxId: null }],
          },
        ],
      },
    });

    const streamerSettings: StreamerViewSettings = {
      visibleSections: {
        showDiscordNames: true,
        showXboxNames: true,
      },
      styleFlags: {
        disableTeamPlayerNames: true,
      },
    };

    render(<IndividualTrackerOverlay {...aPropsWith({ renderModel, streamerSettings })} />);

    expect(screen.getByText("DiscordAlpha")).toBeInTheDocument();
    expect(screen.getByText("DiscordBeta")).toBeInTheDocument();
  });

  it("renders the server icon when showServerIcon is enabled", () => {
    const renderModel = aRenderModel({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" }), aFakeTrackerMatchSummaryWith({ matchId: "m-2" })],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "series-1",
          title: "Alpha vs Beta",
          subtitle: "Bo3",
          guildIconUrl: "https://cdn.example.com/server-icon.png",
          matchIds: ["m-1", "m-2"],
          score: "1:0",
        }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo3",
        guildIconUrl: "https://cdn.example.com/server-icon.png",
        teams: [
          {
            id: 0,
            name: "Alpha",
            players: [{ discordId: null, discordName: "DiscordAlpha", gamertag: "XboxAlpha", xboxId: null }],
          },
          {
            id: 1,
            name: "Beta",
            players: [{ discordId: null, discordName: "DiscordBeta", gamertag: "XboxBeta", xboxId: null }],
          },
        ],
      },
    });

    render(<IndividualTrackerOverlay {...aPropsWith({ renderModel })} />);

    expect(screen.getByRole("img", { name: "Server" })).toHaveAttribute(
      "src",
      "https://cdn.example.com/server-icon.png",
    );
  });

  it("hides the server icon when showServerIcon is disabled", () => {
    const renderModel = aRenderModel({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" }), aFakeTrackerMatchSummaryWith({ matchId: "m-2" })],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "series-1",
          title: "Alpha vs Beta",
          subtitle: "Bo3",
          guildIconUrl: "https://cdn.example.com/server-icon.png",
          matchIds: ["m-1", "m-2"],
          score: "1:0",
        }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo3",
        guildIconUrl: "https://cdn.example.com/server-icon.png",
        teams: [
          {
            id: 0,
            name: "Alpha",
            players: [{ discordId: null, discordName: "DiscordAlpha", gamertag: "XboxAlpha", xboxId: null }],
          },
          {
            id: 1,
            name: "Beta",
            players: [{ discordId: null, discordName: "DiscordBeta", gamertag: "XboxBeta", xboxId: null }],
          },
        ],
      },
    });

    const streamerSettings: StreamerViewSettings = {
      visibleSections: {
        showServerIcon: false,
      },
    };

    render(<IndividualTrackerOverlay {...aPropsWith({ renderModel, streamerSettings })} />);

    expect(screen.queryByRole("img", { name: "Server" })).not.toBeInTheDocument();
  });
});

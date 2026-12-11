import "@testing-library/jest-dom/vitest";

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { aFakeSeriesDetailResponseWith } from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import { sampleLiveTrackerStateMessage } from "@guilty-spark/shared/live-tracker/fakes/data";
import { StatsDetailController } from "../../../../controllers/stats/stats-detail-controller";
import { SeriesDetailStatsViewModelPresenter } from "../../../series-stats/series-detail-stats-view-model-presenter";
import type { TeamColor } from "../../../team-colors/team-colors";
import type { StreamerOverlayProps } from "../streamer-overlay";
import { LiveTrackerProvider } from "../../live-tracker-context";
import type { LiveTrackerProviderProps } from "../../live-tracker-context";
import { ComponentLoaderStatus } from "../../../component-loader/component-loader";
import type { LiveTrackerViewModel } from "../../types";
import { DEFAULT_ALL_SETTINGS } from "../../settings/types";

vi.mock("../../live-tracker-context", async () => {
  const actual = await vi.importActual("../../live-tracker-context");
  return {
    ...actual,
  };
});

vi.mock("../../../stats/match-stats", () => ({
  MatchStats: (): React.ReactNode => <div data-testid="match-stats">Match Stats</div>,
}));

vi.mock("../../../stats/series-stats", () => ({
  SeriesStats: (): React.ReactNode => <div data-testid="series-stats">Series Stats</div>,
}));

vi.mock("../../../information-ticker/information-ticker", () => ({
  InformationTicker: ({
    currentMatchGroup,
  }: {
    readonly currentMatchGroup: {
      readonly label: string;
      readonly rows: readonly {
        readonly name: string | null;
        readonly stats: readonly { readonly name: string; readonly display: string }[];
      }[];
    };
  }): React.ReactNode => (
    <div data-testid="information-ticker">
      {currentMatchGroup.label}{" "}
      {JSON.stringify(
        currentMatchGroup.rows.map(({ name, stats }) => ({
          name,
          stats: stats.map(({ name: statName, display }) => ({ name: statName, display })),
        })),
      )}
    </div>
  ),
}));

vi.mock("../../../player-pre-series-info/player-pre-series-info", () => ({
  PlayerPreSeriesInfo: (): React.ReactNode => <div data-testid="player-pre-series-info">Player Pre Series Info</div>,
}));

vi.mock("../../../scrolling-content/scrolling-content", () => ({
  ScrollingContent: ({ children }: { children: React.ReactNode }): React.ReactNode => (
    <div data-testid="scrolling-content">{children}</div>
  ),
}));

vi.mock("../../../icons/rank-icon", () => ({
  RankIcon: (): React.ReactNode => <div data-testid="rank-icon">Rank</div>,
}));

// Mock TeamIcon to avoid PNG import issues in tests
vi.mock("../../../icons/team-icon", () => ({
  TeamIcon: (): React.ReactNode => <div data-testid="team-icon">Team</div>,
}));

const { StreamerOverlay } = await import("../streamer-overlay");

const defaultParams = { type: "team" as const, server: "test-server", queue: "5" };

function aFakeLiveTrackerViewModelWith(overrides?: Partial<LiveTrackerViewModel>): LiveTrackerViewModel {
  return {
    title: "Test Guild",
    subtitle: "Queue 5",
    iconUrl: "data:,",
    statusText: "active",
    statusClassName: "status-active",
    sortedSubstitutions: [],
    matchSubstitutions: { byMatchId: new Map(), trailing: [] },
    availablePlayers: [],
    params: defaultParams,
    seriesDetail: null,
    seriesDetailStatus: ComponentLoaderStatus.PENDING,
    seriesDetailError: null,
    matchCoreById: new Map(),
    reconciledMatches: [],
    pendingMatchHeaders: [],
    seriesAnalyticsByMatchId: new Map(),
    detailViewModel: null,
    allMatchStats: [],
    seriesStats: null,
    analyticsStatus: ComponentLoaderStatus.LOADED,
    allMatchKillMatrix: [],
    seriesKillMatrix: null,
    livePreSeriesPlayersAssociationData: null,
    livePreSeriesStatus: ComponentLoaderStatus.PENDING,
    livePreSeriesError: null,
    state: {
      type: "neatqueue",
      guildName: "Test Guild",
      guildId: "test-guild-id",
      guildIcon: "data:,",
      queueNumber: 5,
      status: "active",
      lastUpdateTime: "2025-01-01T00:00:00.000Z",
      teams: [
        {
          name: "Team 1",
          players: [{ id: "player1", displayName: "player_one" }],
        },
        {
          name: "Team 2",
          players: [{ id: "player2", displayName: "player_two" }],
        },
      ],
      matches: [],
      plannedGames: [],
      substitutions: [],
      seriesScore: "0:0",
      medalMetadata: { 1: { name: "Killing Spree", sortingWeight: 1500 } },
      playersAssociationData: {},
    },
    ...overrides,
  };
}

const defaultProviderProps: Omit<LiveTrackerProviderProps, "children"> = {
  params: defaultParams,
  model: aFakeLiveTrackerViewModelWith(),
  allMatchStats: [] as { matchId: string; data: never[] }[],
  seriesStats: null,
  analyticsStatus: ComponentLoaderStatus.LOADED,
  allMatchKillMatrix: [],
  seriesKillMatrix: null,
  onAnalyticsTabSelected: vi.fn(),
  onRetrySeriesDetails: vi.fn(),
  onRetryLivePreSeries: vi.fn(),
};

describe("StreamerOverlay", () => {
  afterEach(() => {
    cleanup();
  });

  const teamColors: TeamColor[] = [
    { id: "eagle", name: "Eagle", hex: "#0066CC" },
    { id: "cobra", name: "Cobra", hex: "#CC0000" },
  ];

  const gameModeIconUrl = (gameMode: string): string => `https://example.com/icons/${gameMode}.png`;

  const defaultProps: StreamerOverlayProps = {
    teamColors,
    gameModeIconUrl,
    settings: DEFAULT_ALL_SETTINGS,
    settingsUi: <div>Settings UI</div>,
  };

  it("shows derived and independent recorded notices on series and match panels", () => {
    const base = aFakeLiveTrackerViewModelWith();
    const state = Preconditions.checkExists(base.state);
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const detail = new SeriesDetailStatsViewModelPresenter(new StatsDetailController()).present(
      aFakeSeriesDetailResponseWith(),
    );
    const recorded = {
      playerOutId: "a",
      playerOutDisplayName: "Original",
      playerInId: "b",
      playerInDisplayName: "Replacement",
      teamName: "Alpha",
      timestamp: "2025-01-01T00:00:00Z",
    };
    const model = aFakeLiveTrackerViewModelWith({
      state: { ...state, matches: [{ ...summary, matchId: "match-one", gameMap: "NoticeMap" }] },
      detailViewModel: {
        ...detail,
        matchDetails: detail.matchDetails.map((match) => ({ ...match, rosterNotices: ["Observed net change"] })),
      },
      matchSubstitutions: { byMatchId: new Map([["match-one", [recorded]]]), trailing: [] },
    });
    render(
      <LiveTrackerProvider {...defaultProviderProps} model={model}>
        <StreamerOverlay {...defaultProps} />
      </LiveTrackerProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Series score/ }));
    expect(screen.getByText("Observed net change")).toBeInTheDocument();
    expect(screen.getByText(/subbed in for/)).toHaveTextContent("Replacement subbed in for Original");
    fireEvent.click(screen.getByRole("button", { name: /NoticeMap/ }));
    expect(screen.getByText("Observed net change")).toBeInTheDocument();
    expect(screen.getByText(/subbed in for/)).toHaveTextContent("Replacement subbed in for Original");
  });

  it("uses captured pre-series values for the ticker instead of broadcast profile values", () => {
    const capturedPlayer = {
      discordId: "captured-id",
      discordName: "Captured Discord",
      xboxId: "captured-xbox",
      gamertag: "Captured Xbox",
      currentRank: 1500,
      currentRankTier: "Onyx",
      currentRankSubTier: null,
      currentRankMeasurementMatchesRemaining: null,
      currentRankInitialMeasurementMatches: null,
      allTimePeakRank: null,
      esra: null,
      lastRankedGamePlayed: null,
    };
    const model = aFakeLiveTrackerViewModelWith({
      livePreSeriesPlayersAssociationData: { one: capturedPlayer, two: capturedPlayer },
      state: {
        type: "neatqueue",
        guildName: "Test Guild",
        guildId: "test-guild-id",
        guildIcon: "data:,",
        queueNumber: 5,
        status: "active",
        seriesStartedAt: "2026-11-06T00:00:00.000Z",
        lastUpdateTime: "2025-01-01T00:00:00.000Z",
        teams: [
          { name: "Team 1", players: [{ id: "one", displayName: "One" }] },
          { name: "Team 2", players: [{ id: "two", displayName: "Two" }] },
        ],
        matches: [],
        plannedGames: [],
        substitutions: [],
        seriesScore: "0:0",
        medalMetadata: {},
        playersAssociationData: {
          one: { ...capturedPlayer, discordName: "Legacy Discord", gamertag: "Legacy Xbox", currentRank: 9999 },
          two: { ...capturedPlayer, discordName: "Legacy Discord", gamertag: "Legacy Xbox", currentRank: 9999 },
        },
      },
    });

    render(
      <LiveTrackerProvider {...defaultProviderProps} model={model}>
        <StreamerOverlay {...defaultProps} />
      </LiveTrackerProvider>,
    );

    const ticker = screen.getByTestId("information-ticker");
    expect(ticker).toHaveTextContent("Captured Xbox");
    expect(ticker).toHaveTextContent("1,500");
    expect(ticker).not.toHaveTextContent("Legacy Xbox");
    expect(ticker).not.toHaveTextContent("9999");
  });

  it.each([
    { roster: "mixed captured/null", currentRank: 1500, unavailableCount: 1 },
    { roster: "all-null", currentRank: null, unavailableCount: 2 },
  ])("keeps unavailable players visible in a $roster pre-series ticker", ({ currentRank, unavailableCount }) => {
    const { state } = aFakeLiveTrackerViewModelWith();
    if (state == null) {
      throw new Error("Expected NeatQueue state");
    }
    const unavailablePlayer = {
      discordId: "",
      discordName: "Player Two",
      xboxId: null,
      gamertag: null,
      currentRank: null,
      currentRankTier: null,
      currentRankSubTier: null,
      currentRankMeasurementMatchesRemaining: null,
      currentRankInitialMeasurementMatches: null,
      allTimePeakRank: null,
      esra: null,
      lastRankedGamePlayed: null,
    };
    const model = aFakeLiveTrackerViewModelWith({
      livePreSeriesStatus: ComponentLoaderStatus.LOADED,
      livePreSeriesPlayersAssociationData: {
        player1: { ...unavailablePlayer, discordName: "Player One", currentRank },
        player2: unavailablePlayer,
      },
      state: { ...state, seriesStartedAt: "2026-11-06T00:00:00.000Z" },
    });

    render(
      <LiveTrackerProvider {...defaultProviderProps} model={model}>
        <StreamerOverlay {...defaultProps} />
      </LiveTrackerProvider>,
    );

    const ticker = screen.getByTestId("information-ticker");
    expect(ticker).toHaveTextContent("Player One");
    expect(ticker).toHaveTextContent("Player Two");
    expect(ticker.textContent.match(/"display":"No data"/g)).toHaveLength(unavailableCount);
    expect(ticker).toHaveTextContent(currentRank == null ? "No data" : "1,500");
  });

  it("shows failed captured data in the pre-series ticker", () => {
    const { state } = aFakeLiveTrackerViewModelWith();
    if (state == null) {
      throw new Error("Expected NeatQueue state");
    }
    const model = aFakeLiveTrackerViewModelWith({
      livePreSeriesStatus: ComponentLoaderStatus.ERROR,
      livePreSeriesError: "Captured player info is unavailable",
      state: {
        ...state,
        seriesStartedAt: "2026-11-06T00:00:00.000Z",
      },
    });

    render(
      <LiveTrackerProvider {...defaultProviderProps} model={model}>
        <StreamerOverlay {...defaultProps} />
      </LiveTrackerProvider>,
    );

    expect(screen.getByTestId("information-ticker")).toHaveTextContent(
      "Captured player info unavailable — open series panel to retry",
    );
  });

  it("renders no data message when state is null", () => {
    const model = aFakeLiveTrackerViewModelWith({ state: null });

    render(
      <LiveTrackerProvider {...defaultProviderProps} model={model}>
        <StreamerOverlay {...defaultProps} />
      </LiveTrackerProvider>,
    );

    expect(screen.getByText("Streamer overlay is only available for NeatQueue trackers")).toBeInTheDocument();
  });

  it("renders streamer overlay with settings UI", () => {
    render(
      <LiveTrackerProvider {...defaultProviderProps}>
        <StreamerOverlay {...defaultProps} />
      </LiveTrackerProvider>,
    );

    expect(screen.getByText("Settings UI")).toBeInTheDocument();
    expect(screen.getByText("Test Guild")).toBeInTheDocument();
  });

  it("renders information ticker when showTicker is enabled and matches exist", () => {
    const model = aFakeLiveTrackerViewModelWith({
      state: {
        type: "neatqueue",
        guildName: "Test Guild",
        guildId: "test-guild-id",
        guildIcon: "data:,",
        queueNumber: 5,
        status: "active",
        lastUpdateTime: "2025-01-01T00:00:00.000Z",
        teams: [
          { name: "Team 1", players: [{ id: "player1", displayName: "player_one" }] },
          { name: "Team 2", players: [{ id: "player2", displayName: "player_two" }] },
        ],
        matches: [
          {
            matchId: "match1",
            gameTypeAndMap: "Slayer: Aquarius",
            gameType: "Slayer",
            gameMap: "Aquarius",
            gameMapThumbnailUrl: "data:,",
            duration: "10m 0s",
            gameScore: "50:49",
            gameSubScore: null,
            startTime: "2024-12-31T23:50:00.000Z",
            endTime: "2025-01-01T00:00:00.000Z",
          },
        ],
        substitutions: [],
        plannedGames: [],
        seriesScore: "1:0",
        medalMetadata: { 1: { name: "Killing Spree", sortingWeight: 1500 } },
        playersAssociationData: null,
      },
    });

    const allMatchStats = [
      {
        matchId: "match1",
        data: [
          {
            teamId: 0,
            teamStats: [],
            players: [
              {
                name: "Player One",
                values: [],
                medals: [],
              },
            ],
            teamMedals: [],
          },
        ],
      },
    ];

    render(
      <LiveTrackerProvider {...defaultProviderProps} model={model} allMatchStats={allMatchStats}>
        <StreamerOverlay {...defaultProps} />
      </LiveTrackerProvider>,
    );

    expect(screen.getAllByTestId("information-ticker").length).toBeGreaterThan(0);
  });

  it("renders with matches data", () => {
    const model = aFakeLiveTrackerViewModelWith({
      state: {
        type: "neatqueue",
        guildName: "Test Guild",
        guildId: "test-guild-id",
        guildIcon: "data:,",
        queueNumber: 5,
        status: "active",
        lastUpdateTime: "2025-01-01T00:00:00.000Z",
        teams: [
          { name: "Team 1", players: [{ id: "player1", displayName: "player_one" }] },
          { name: "Team 2", players: [{ id: "player2", displayName: "player_two" }] },
        ],
        matches: [
          {
            matchId: "match1",
            gameTypeAndMap: "Slayer: Aquarius",
            gameType: "Slayer",
            gameMap: "Aquarius",
            gameMapThumbnailUrl: "data:,",
            duration: "10m 0s",
            gameScore: "50:49",
            gameSubScore: null,
            startTime: "2024-12-31T23:50:00.000Z",
            endTime: "2025-01-01T00:00:00.000Z",
          },
        ],
        substitutions: [],
        plannedGames: [],
        seriesScore: "1:0",
        medalMetadata: { 1: { name: "Killing Spree", sortingWeight: 1500 } },
        playersAssociationData: null,
      },
    });

    const allMatchStats = [{ matchId: "match1", data: null }];

    render(
      <LiveTrackerProvider {...defaultProviderProps} model={model} allMatchStats={allMatchStats}>
        <StreamerOverlay {...defaultProps} />
      </LiveTrackerProvider>,
    );

    expect(screen.getAllByText("Test Guild").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Series score").length).toBeGreaterThan(0);
  });
});

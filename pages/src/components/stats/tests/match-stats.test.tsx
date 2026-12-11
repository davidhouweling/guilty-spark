import "@testing-library/jest-dom/vitest";

import { describe, expect, it, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, within } from "@testing-library/react";

import type { AnalyticsModule } from "@guilty-spark/shared/contracts/stats/match-analytics";
import { aFakeMatchDetailWith } from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import {
  aFakePlayerTeamStatsWith,
  aFakePlayerWith,
  aFakeTeamWith,
} from "@guilty-spark/shared/contracts/stats/fakes/detail-primitives.fake";
import { MatchStats } from "../match-stats";
import { CoreMatchStatsPresenter, presentCoreMatchTable } from "../../../controllers/stats/core-match-stats-presenter";
import { StatsDetailController } from "../../../controllers/stats/stats-detail-controller";
import {
  aFakeMatchStatsDataWith,
  aFakeMatchStatsPlayerDataWith,
  aFakeMatchStatsValuesWith,
} from "../../../controllers/stats/fakes/component-data";
import { ComponentLoaderStatus } from "../../component-loader/component-loader";
import tableStyles from "../../table/table.module.css";
import type { TeamColor } from "../../team-colors/team-colors";
import type { ScoreProgressionViewData } from "../score-progression/types";
import { SCORE_SCALE } from "../score-progression/score-scales";

afterEach(() => {
  cleanup();
});

vi.mock("../score-progression/create", () => ({
  createScoreProgression: (): (() => React.ReactNode) => (): React.ReactNode => <div>Score Progression Chart</div>,
}));

vi.mock("../../icons/team-icon", () => ({
  TeamIcon: ({ teamId }: { teamId: number }): React.ReactNode => (
    <div data-testid={`team-icon-${teamId.toString()}`}>Team {teamId.toString()}</div>
  ),
}));

vi.mock("../../icons/medal-icon", () => ({
  MedalIcon: ({ medalName }: { medalName: string }): React.ReactNode => (
    <div data-testid={`medal-icon-${medalName}`}>{medalName}</div>
  ),
}));

describe("MatchStats", () => {
  const teamColors: TeamColor[] = [
    { id: "eagle", name: "Eagle", hex: "#0066CC" },
    { id: "cobra", name: "Cobra", hex: "#CC0000" },
  ];

  it("renders core statistics with explicit pending enrichment and match-local teams until full data arrives", () => {
    const detail = aFakeMatchDetailWith({
      teams: [aFakeTeamWith({ matchTeamId: 42, playerIds: ["xuid"] })],
      players: [
        aFakePlayerWith({
          playerId: "xuid",
          gamertag: "Full name",
          teamStats: [aFakePlayerTeamStatsWith({ matchTeamId: 42 })],
        }),
      ],
    });
    const controller = new StatsDetailController();
    const core = new CoreMatchStatsPresenter(controller).present({
      status: "resolved",
      matchId: detail.matchId,
      detail,
      enrichment: { playerNames: "pending", medalMetadata: "pending", assets: "pending" },
    });
    if (core.status !== "resolved") {
      throw new Error("Expected core match");
    }
    const header = {
      id: detail.matchId,
      backgroundImageUrl: "https://example.com/background.png",
      gameModeIconUrl: "https://example.com/icon.png",
      gameModeAlt: "",
      matchNumber: 1,
      gameTypeAndMap: "Match",
      duration: "",
      score: "Unavailable",
      startTime: detail.startTime,
      endTime: detail.endTime,
    };
    const coreColors = [...teamColors];
    const [firstColor] = teamColors;
    coreColors[42] = firstColor;
    const { rerender } = render(
      <MatchStats {...header} {...presentCoreMatchTable(core.data)} teamColors={coreColors} />,
    );

    expect(screen.getByText("Loading player…")).toBeInTheDocument();
    expect(screen.queryByText("xuid")).not.toBeInTheDocument();
    expect(screen.getAllByText("Match team 42").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Loading medals…").length).toBeGreaterThan(0);
    expect(screen.queryByTestId("team-icon-42")).not.toBeInTheDocument();
    expect(screen.getByText("Loading player…").closest("tr")).not.toHaveAttribute("style");
    expect(within(screen.getByLabelText("Player statistics")).queryByRole("button", { name: "Player" })).toBeNull();
    expect(within(screen.getByLabelText("Player statistics")).queryByRole("button", { name: "Medals" })).toBeNull();
    expect(
      within(screen.getByLabelText("Player statistics")).getByText(core.data[0].players[0].values[0].display),
    ).toBeInTheDocument();

    const fullData = controller.mapMatchDetailToStats(detail).map((team) => ({ ...team, teamId: 0 }));
    rerender(<MatchStats {...header} data={fullData} teamColors={teamColors} />);
    expect(screen.getByText("Full name")).toBeInTheDocument();
    expect(screen.queryByText("Loading player…")).not.toBeInTheDocument();
    expect(screen.queryByText("Loading medals…")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("team-icon-0").length).toBeGreaterThan(0);
    expect(
      within(screen.getByLabelText("Player statistics")).getByRole("button", { name: "Medals" }),
    ).toBeInTheDocument();
  });

  it("renders match header with title and metadata", () => {
    const data = [aFakeMatchStatsDataWith({ teamId: 0 }), aFakeMatchStatsDataWith({ teamId: 1 })];

    render(
      <MatchStats
        data={data}
        id="match-1"
        backgroundImageUrl="https://example.com/bg.jpg"
        gameModeIconUrl="https://example.com/icon.png"
        gameModeAlt="Slayer"
        matchNumber={1}
        gameTypeAndMap="Slayer: Aquarius"
        duration="10m 30s"
        score="50:49"
        startTime="2024-01-01T00:00:00.000Z"
        endTime="2024-01-01T00:10:30.000Z"
      />,
    );

    expect(screen.getByText(/Match 1: Slayer: Aquarius/)).toBeInTheDocument();
    expect(screen.getByText(/50:49/)).toBeInTheDocument();
    expect(screen.getByText(/10m 30s/)).toBeInTheDocument();
  });

  it("renders team totals table when team stats are present", () => {
    const data = [aFakeMatchStatsDataWith({ teamId: 0 }), aFakeMatchStatsDataWith({ teamId: 1 })];

    render(
      <MatchStats
        data={data}
        id="match-1"
        backgroundImageUrl="https://example.com/bg.jpg"
        gameModeIconUrl="https://example.com/icon.png"
        gameModeAlt="Slayer"
        matchNumber={1}
        gameTypeAndMap="Slayer: Aquarius"
        duration="10m 30s"
        score="50:49"
        startTime="2024-01-01T00:00:00.000Z"
        endTime="2024-01-01T00:10:30.000Z"
      />,
    );

    const teamTotalsElements = screen.getAllByText("Team Totals");
    expect(teamTotalsElements.length).toBeGreaterThan(0);
    expect(screen.getByLabelText("Team statistics")).toBeInTheDocument();
  });

  it("does not render team totals when no team stats are present", () => {
    const data = [aFakeMatchStatsDataWith({ teamId: 0, teamStats: [] })];

    render(
      <MatchStats
        data={data}
        id="match-1"
        backgroundImageUrl="https://example.com/bg.jpg"
        gameModeIconUrl="https://example.com/icon.png"
        gameModeAlt="Slayer"
        matchNumber={1}
        gameTypeAndMap="Slayer: Aquarius"
        duration="10m 30s"
        score="50:49"
        startTime="2024-01-01T00:00:00.000Z"
        endTime="2024-01-01T00:10:30.000Z"
      />,
    );

    const teamTotalsElements = screen.queryAllByText("Team Totals");
    expect(teamTotalsElements).toHaveLength(0);
  });

  it("renders player stats table", () => {
    const data = [
      aFakeMatchStatsDataWith({
        teamId: 0,
        players: [
          aFakeMatchStatsPlayerDataWith({ name: "PlayerAlpha" }),
          aFakeMatchStatsPlayerDataWith({ name: "PlayerBeta" }),
        ],
      }),
    ];

    render(
      <MatchStats
        data={data}
        id="match-1"
        backgroundImageUrl="https://example.com/bg.jpg"
        gameModeIconUrl="https://example.com/icon.png"
        gameModeAlt="Slayer"
        matchNumber={1}
        gameTypeAndMap="Slayer: Aquarius"
        duration="10m 30s"
        score="50:49"
        startTime="2024-01-01T00:00:00.000Z"
        endTime="2024-01-01T00:10:30.000Z"
      />,
    );

    const playersElements = screen.getAllByText("Players");
    expect(playersElements.length).toBeGreaterThan(0);
    const playerStatisticsTable = screen.getByLabelText("Player statistics");
    expect(playerStatisticsTable).toBeInTheDocument();
    expect(within(playerStatisticsTable).getByRole("button", { name: "Player" })).toBeInTheDocument();
    expect(within(playerStatisticsTable).queryByRole("button", { name: "Gamertag" })).not.toBeInTheDocument();
    expect(within(playerStatisticsTable).queryByRole("button", { name: "Team" })).not.toBeInTheDocument();
    expect(screen.getByText("PlayerAlpha")).toBeInTheDocument();
    expect(screen.getByText("PlayerBeta")).toBeInTheDocument();
  });

  it("renders stats with duplicate labels using their distinct keys", () => {
    const kills = aFakeMatchStatsValuesWith({
      key: "kills",
      name: "Combat",
      value: 10,
      display: "10 kills",
      bestInMatch: true,
      bestInTeam: true,
    });
    const deaths = aFakeMatchStatsValuesWith({
      key: "deaths",
      name: "Combat",
      value: 2,
      display: "2 deaths",
    });
    const player = aFakeMatchStatsPlayerDataWith({ values: [kills, deaths] });
    const data = [aFakeMatchStatsDataWith({ teamStats: [kills, deaths], players: [player] })];

    render(
      <MatchStats
        data={data}
        id="match-1"
        backgroundImageUrl="https://example.com/background.png"
        gameModeIconUrl="https://example.com/icon.png"
        gameModeAlt=""
        matchNumber={1}
        gameTypeAndMap=""
        duration=""
        score=""
        startTime=""
        endTime=""
      />,
    );

    const teamTable = screen.getByLabelText("Team statistics");
    const playerTable = screen.getByLabelText("Player statistics");
    expect(within(teamTable).getByText("10 kills")).toHaveClass(tableStyles.bestInMatch);
    expect(within(teamTable).getByText("2 deaths")).not.toHaveClass(tableStyles.bestInMatch);
    expect(within(playerTable).getByText("10 kills")).toHaveClass(tableStyles.bestInTeam);
    expect(within(playerTable).getByText("2 deaths")).not.toHaveClass(tableStyles.bestInTeam);
  });

  it("formats start and end times as locale strings", () => {
    const data = [aFakeMatchStatsDataWith({ teamId: 0 })];
    const startTime = "2024-01-15T14:30:00.000Z";
    const endTime = "2024-01-15T14:45:00.000Z";

    render(
      <MatchStats
        data={data}
        id="match-1"
        backgroundImageUrl="https://example.com/bg.jpg"
        gameModeIconUrl="https://example.com/icon.png"
        gameModeAlt="Slayer"
        matchNumber={1}
        gameTypeAndMap="Slayer: Aquarius"
        duration="15m 0s"
        score="50:49"
        startTime={startTime}
        endTime={endTime}
      />,
    );

    const expectedStartTime = new Date(startTime).toLocaleString();
    const expectedEndTime = new Date(endTime).toLocaleString();

    expect(screen.getByText(expectedStartTime)).toBeInTheDocument();
    expect(screen.getByText(expectedEndTime)).toBeInTheDocument();
  });

  it("applies team colors to table rows when provided", () => {
    const data = [aFakeMatchStatsDataWith({ teamId: 0 }), aFakeMatchStatsDataWith({ teamId: 1 })];

    const { container } = render(
      <MatchStats
        data={data}
        id="match-1"
        backgroundImageUrl="https://example.com/bg.jpg"
        gameModeIconUrl="https://example.com/icon.png"
        gameModeAlt="Slayer"
        matchNumber={1}
        gameTypeAndMap="Slayer: Aquarius"
        duration="10m 30s"
        score="50:49"
        startTime="2024-01-01T00:00:00.000Z"
        endTime="2024-01-01T00:10:30.000Z"
        teamColors={teamColors}
      />,
    );

    const rows = container.querySelectorAll("tbody tr");
    expect(rows.length).toBeGreaterThan(0);
  });

  it("renders with game mode icon", () => {
    const data = [aFakeMatchStatsDataWith({ teamId: 0 })];

    render(
      <MatchStats
        data={data}
        id="match-1"
        backgroundImageUrl="https://example.com/bg.jpg"
        gameModeIconUrl="https://example.com/icon.png"
        gameModeAlt="Slayer Mode"
        matchNumber={1}
        gameTypeAndMap="Slayer: Aquarius"
        duration="10m 30s"
        score="50:49"
        startTime="2024-01-01T00:00:00.000Z"
        endTime="2024-01-01T00:10:30.000Z"
      />,
    );

    const icon = screen.getByAltText("Slayer Mode");
    expect(icon).toBeInTheDocument();
    expect(icon).toHaveAttribute("src", "https://example.com/icon.png");
  });

  it("falls back to Players tab when Timeline is active and scoreProgressionViewData becomes null", () => {
    const data = [aFakeMatchStatsDataWith({ teamId: 0 })];
    const scoreProgressionViewData: ScoreProgressionViewData = {
      kind: "score-lines",
      durationMs: 600000,
      scoreScale: SCORE_SCALE,
      teamLines: [],
      scoreDelta: null,
      playerAdvantage: null,
      markers: null,
      zoneAdvantage: null,
      roundBoundaries: [],
    };
    const baseProps = {
      data,
      id: "match-1",
      backgroundImageUrl: "https://example.com/bg.jpg",
      gameModeIconUrl: "https://example.com/icon.png",
      gameModeAlt: "Slayer",
      matchNumber: 1,
      gameTypeAndMap: "Slayer: Aquarius",
      duration: "10m 30s",
      score: "50:49",
      startTime: "2024-01-01T00:00:00.000Z",
      endTime: "2024-01-01T00:10:30.000Z",
    };

    const { rerender } = render(<MatchStats {...baseProps} scoreProgressionViewData={scoreProgressionViewData} />);

    fireEvent.click(screen.getByRole("tab", { name: "Timeline" }));
    expect(screen.getByText("Score Progression Chart")).toBeInTheDocument();

    rerender(<MatchStats {...baseProps} scoreProgressionViewData={null} />);

    expect(screen.getByLabelText("Player statistics")).toBeInTheDocument();
    expect(screen.queryByText("Score Progression Chart")).not.toBeInTheDocument();
  });

  it("shows kill matrix empty state when kill matrix tab is selected", () => {
    const data = [aFakeMatchStatsDataWith({ teamId: 0 })];

    render(
      <MatchStats
        data={data}
        id="match-1"
        backgroundImageUrl="https://example.com/bg.jpg"
        gameModeIconUrl="https://example.com/icon.png"
        gameModeAlt="Slayer Mode"
        matchNumber={1}
        gameTypeAndMap="Slayer: Aquarius"
        duration="10m 30s"
        score="50:49"
        startTime="2024-01-01T00:00:00.000Z"
        endTime="2024-01-01T00:10:30.000Z"
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Kill Matrix" }));

    expect(screen.getByText("Kill matrix data is not available for this match yet.")).toBeInTheDocument();
  });

  it("requests the selected analytics module when an analytics tab is selected", () => {
    const data = [aFakeMatchStatsDataWith({ teamId: 0 })];
    const onAnalyticsTabSelected = vi.fn<(module: AnalyticsModule) => void>();

    render(
      <MatchStats
        data={data}
        id="match-1"
        backgroundImageUrl="https://example.com/bg.jpg"
        gameModeIconUrl="https://example.com/icon.png"
        gameModeAlt="Slayer"
        matchNumber={1}
        gameTypeAndMap="Slayer: Aquarius"
        duration="10m 30s"
        score="50:49"
        startTime="2024-01-01T00:00:00.000Z"
        endTime="2024-01-01T00:10:30.000Z"
        killMatrixStatus={ComponentLoaderStatus.PENDING}
        scoreProgressionStatus={ComponentLoaderStatus.PENDING}
        onAnalyticsTabSelected={onAnalyticsTabSelected}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Timeline" }));
    fireEvent.click(screen.getByRole("tab", { name: "Kill Matrix" }));

    expect(onAnalyticsTabSelected).toHaveBeenNthCalledWith(1, "scoreProgression");
    expect(onAnalyticsTabSelected).toHaveBeenNthCalledWith(2, "killMatrix");
  });

  it("shows timeline tab with loading state while analytics is loading", () => {
    const data = [aFakeMatchStatsDataWith({ teamId: 0 })];

    render(
      <MatchStats
        data={data}
        id="match-1"
        backgroundImageUrl="https://example.com/bg.jpg"
        gameModeIconUrl="https://example.com/icon.png"
        gameModeAlt="Slayer"
        matchNumber={1}
        gameTypeAndMap="Slayer: Aquarius"
        duration="10m 30s"
        score="50:49"
        startTime="2024-01-01T00:00:00.000Z"
        endTime="2024-01-01T00:10:30.000Z"
        scoreProgressionViewData={null}
        scoreProgressionStatus={ComponentLoaderStatus.LOADING}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Timeline" }));

    expect(screen.getByText("Loading timeline...")).toBeInTheDocument();
  });

  it("keeps timeline tab visible when analytics load completes without timeline data", () => {
    const data = [aFakeMatchStatsDataWith({ teamId: 0 })];

    render(
      <MatchStats
        data={data}
        id="match-1"
        backgroundImageUrl="https://example.com/bg.jpg"
        gameModeIconUrl="https://example.com/icon.png"
        gameModeAlt="Slayer"
        matchNumber={1}
        gameTypeAndMap="Slayer: Aquarius"
        duration="10m 30s"
        score="50:49"
        startTime="2024-01-01T00:00:00.000Z"
        endTime="2024-01-01T00:10:30.000Z"
        scoreProgressionViewData={null}
        scoreProgressionStatus={ComponentLoaderStatus.LOADED}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Timeline" }));

    expect(screen.getByText("Timeline data is not available for this match.")).toBeInTheDocument();
  });
});

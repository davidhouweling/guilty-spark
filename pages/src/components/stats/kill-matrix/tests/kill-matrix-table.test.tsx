import "@testing-library/jest-dom/vitest";

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { aFakeSeriesDetailWithTeamSwap } from "../../../series-stats/fakes/series-detail-team-swap.fake";
import { SeriesDetailStatsViewModelPresenter } from "../../../series-stats/series-detail-stats-view-model-presenter";
import { StatsDetailController } from "../../../../controllers/stats/stats-detail-controller";
import { ComponentLoaderStatus } from "../../../component-loader/component-loader";
import { KillMatrixFormatter } from "../../../../controllers/stats/kill-matrix/kill-matrix-formatter";
import { EMPTY_KILL_MATRIX_PIVOT_DATA } from "../../../../controllers/stats/kill-matrix/types";
import type { KillMatrixCrossTeamData } from "../../../../controllers/stats/kill-matrix/types";
import { KillMatrixTable } from "../kill-matrix-table";

vi.mock("../../../../assets/team/eagle.png", () => ({ default: { src: "eagle.png" } }));
vi.mock("../../../../assets/team/cobra.png", () => ({ default: { src: "cobra.png" } }));
vi.mock("../../../../assets/team/hazard.png", () => ({ default: { src: "hazard.png" } }));

describe("KillMatrixTable", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders empty message when there are no rows", () => {
    render(
      <KillMatrixTable
        pivotData={KillMatrixFormatter.pivot([])}
        ariaLabel="Kill matrix"
        emptyMessage="No kill matrix data."
      />,
    );

    expect(screen.getByText("No kill matrix data.")).toBeInTheDocument();
  });

  it("renders rows when data exists with axis labels", () => {
    const pivotData = KillMatrixFormatter.pivot([
      {
        key: "111:222",
        killer: { xuid: "111", gamertag: "Alpha", teamId: 0 },
        victim: { xuid: "222", gamertag: "Bravo", teamId: 1 },
        count: 3,
        perfects: 0,
        classification: "enemy-kill",
      },
    ]);

    render(<KillMatrixTable pivotData={pivotData} ariaLabel="Kill matrix" emptyMessage="No kill matrix data." />);

    expect(screen.getByLabelText("Kill matrix")).toBeInTheDocument();
    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.getByText("Bravo")).toBeInTheDocument();
    expect(screen.getByText("Kills")).toBeInTheDocument();
    expect(screen.getByText("Deaths")).toBeInTheDocument();
  });

  it("uses neutral match-team labels in the matrix and head-to-head dialog", async () => {
    const user = userEvent.setup();
    const pivotData = KillMatrixFormatter.pivot([
      {
        key: "111:222",
        killer: { xuid: "111", gamertag: "Loading player…", teamId: 7 },
        victim: { xuid: "222", gamertag: "Loading player…", teamId: 9 },
        count: 3,
        perfects: 1,
        classification: "enemy-kill",
      },
    ]);
    const { rerender } = render(
      <KillMatrixTable pivotData={pivotData} ariaLabel="Kill matrix" emptyMessage="Empty" neutralTeams={true} />,
    );
    expect(screen.queryByRole("img", { name: "Team 8" })).not.toBeInTheDocument();
    expect(screen.getByText("Match team 7")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Loading player… vs Loading player… head to head" }));
    const dialog = screen.getByRole("dialog", { name: "Head to head" });
    expect(within(dialog).getByText("Match team 9")).toBeInTheDocument();
    expect(within(dialog).queryByRole("img")).not.toBeInTheDocument();
    const fullData = KillMatrixFormatter.pivot([
      {
        key: "111:222",
        killer: { xuid: "111", gamertag: "Alpha", teamId: 0 },
        victim: { xuid: "222", gamertag: "Bravo", teamId: 1 },
        count: 3,
        perfects: 1,
        classification: "enemy-kill",
      },
    ]);
    rerender(
      <KillMatrixTable pivotData={fullData} ariaLabel="Kill matrix" emptyMessage="Empty" neutralTeams={false} />,
    );
    expect(screen.queryByRole("dialog", { name: "Head to head" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Alpha vs Bravo head to head" }));
    const fullDialog = screen.getByRole("dialog", { name: "Head to head" });
    expect(within(fullDialog).getByText("Alpha")).toBeInTheDocument();
    expect(within(fullDialog).getByText("Bravo")).toBeInTheDocument();
    expect(within(fullDialog).queryByText("Loading player…")).not.toBeInTheDocument();
  });

  it("renders the full series matrix with latest team labels when cross-team layout is requested after swaps", async () => {
    const user = userEvent.setup();
    const model = new SeriesDetailStatsViewModelPresenter(new StatsDetailController()).present(
      aFakeSeriesDetailWithTeamSwap(),
      new Map([
        [
          "match-one",
          { killMatrix: { status: ComponentLoaderStatus.LOADED, data: { "111:333": { count: 4, perfects: 1 } } } },
        ],
        [
          "match-two",
          { killMatrix: { status: ComponentLoaderStatus.LOADED, data: { "111:333": { count: 6, perfects: 2 } } } },
        ],
      ]),
    );
    const stats = Preconditions.checkExists(model.seriesStats);
    render(
      <KillMatrixTable
        pivotData={stats.killMatrixPivotData}
        transposedPivotData={stats.transposedKillMatrixPivotData}
        crossTeamData={stats.crossTeamKillMatrixData ?? undefined}
        teamColors={stats.teamColors}
        ariaLabel="Series kill matrix"
        emptyMessage="No kill matrix data."
        status={stats.killMatrixStatus}
        useCrossTeamLayout={true}
      />,
    );

    expect(screen.queryByText("No kill matrix data.")).not.toBeInTheDocument();
    expect(screen.getAllByRole("img", { name: "Team 2" })).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Alpha vs Charlie head to head" })).toHaveTextContent("10");
    expect(screen.getByRole("button", { name: "Alpha vs Charlie head to head" }).closest("td")).toHaveStyle({
      "--row-team-color": "#3B9DFF",
      "--col-team-color": "#3B9DFF",
    });
    const table = screen.getByRole("table", { name: "Series kill matrix" });
    await user.click(within(table).getByRole("button", { name: "" }));
    expect(screen.getByRole("button", { name: "Charlie vs Alpha head to head" })).toHaveTextContent("10");
    await user.click(screen.getByRole("button", { name: "Charlie vs Alpha head to head" }));
    expect(screen.getByRole("dialog", { name: "Head to head" })).toBeInTheDocument();
  });

  it("renders duplicate display labels with distinct kill counts", () => {
    const pivotData = KillMatrixFormatter.pivot([
      {
        key: "111:222",
        killer: { xuid: "111", gamertag: "Alpha", teamId: 0 },
        victim: { xuid: "222", gamertag: "*Unknown*", teamId: 1 },
        count: 3,
        perfects: 0,
        classification: "enemy-kill",
      },
      {
        key: "111:333",
        killer: { xuid: "111", gamertag: "Alpha", teamId: 0 },
        victim: { xuid: "333", gamertag: "*Unknown*", teamId: 1 },
        count: 7,
        perfects: 0,
        classification: "enemy-kill",
      },
    ]);

    render(<KillMatrixTable pivotData={pivotData} ariaLabel="Kill matrix" emptyMessage="No kill matrix data." />);

    const table = screen.getByRole("table", { name: "Kill matrix" });
    expect(screen.getAllByText("*Unknown*")).toHaveLength(2);
    expect(Array.from(table.querySelectorAll("tbody tr td"), (cell) => cell.textContent.trim())).toEqual([
      "Alpha",
      "3",
      "7",
    ]);
  });

  it("shows shimmer skeleton when status is loading", () => {
    render(
      <KillMatrixTable
        pivotData={EMPTY_KILL_MATRIX_PIVOT_DATA}
        ariaLabel="Kill matrix"
        emptyMessage="No kill matrix data."
        status={ComponentLoaderStatus.LOADING}
      />,
    );

    const shimmer = screen.getByRole("region", { name: "Kill matrix" });
    expect(shimmer).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText("No kill matrix data.")).not.toBeInTheDocument();
  });

  it("shows NxN shimmer table using default 8 players when playerHeaders is an empty array", () => {
    render(
      <KillMatrixTable
        pivotData={EMPTY_KILL_MATRIX_PIVOT_DATA}
        ariaLabel="Kill matrix"
        emptyMessage="No kill matrix data."
        status={ComponentLoaderStatus.LOADING}
        playerHeaders={[]}
      />,
    );

    const shimmer = screen.getByRole("region", { name: "Kill matrix" });
    expect(shimmer).toHaveAttribute("aria-busy", "true");
    // (N+1)^2 cells: 1 killer header + N victim headers + N rows × (1 label + N cells)
    expect(shimmer.querySelectorAll("th, td")).toHaveLength(81);
  });

  it("shows NxN shimmer table using playerHeaders when provided", () => {
    render(
      <KillMatrixTable
        pivotData={EMPTY_KILL_MATRIX_PIVOT_DATA}
        ariaLabel="Kill matrix"
        emptyMessage="No kill matrix data."
        status={ComponentLoaderStatus.LOADING}
        playerHeaders={[
          { gamertag: "Alpha", teamId: null },
          { gamertag: "Bravo", teamId: null },
          { gamertag: "Charlie", teamId: null },
        ]}
      />,
    );

    const shimmer = screen.getByRole("region", { name: "Kill matrix" });
    expect(shimmer).toHaveAttribute("aria-busy", "true");
    // 3 players: (3+1)^2 = 16 cells; each name appears in header row + row label
    expect(shimmer.querySelectorAll("th, td")).toHaveLength(16);
    expect(screen.getAllByText("Alpha")).toHaveLength(2);
    expect(screen.getAllByText("Bravo")).toHaveLength(2);
    expect(screen.getAllByText("Charlie")).toHaveLength(2);
  });

  it("shows emptyMessage when status is error and no errorMessage is provided", () => {
    render(
      <KillMatrixTable
        pivotData={EMPTY_KILL_MATRIX_PIVOT_DATA}
        ariaLabel="Kill matrix"
        emptyMessage="Kill matrix data is not available."
        status={ComponentLoaderStatus.ERROR}
      />,
    );

    expect(screen.getByText("Kill matrix data is not available.")).toBeInTheDocument();
  });

  it("shows errorMessage instead of emptyMessage when status is error and errorMessage is provided", () => {
    render(
      <KillMatrixTable
        pivotData={EMPTY_KILL_MATRIX_PIVOT_DATA}
        ariaLabel="Kill matrix"
        emptyMessage="Kill matrix data is not available."
        errorMessage="Failed to load kill matrix data."
        status={ComponentLoaderStatus.ERROR}
      />,
    );

    expect(screen.getByText("Failed to load kill matrix data.")).toBeInTheDocument();
    expect(screen.queryByText("Kill matrix data is not available.")).not.toBeInTheDocument();
  });

  it("shows empty message when status is loaded and no data", () => {
    render(
      <KillMatrixTable
        pivotData={EMPTY_KILL_MATRIX_PIVOT_DATA}
        ariaLabel="Kill matrix"
        emptyMessage="No kill matrix data."
        status={ComponentLoaderStatus.LOADED}
      />,
    );

    expect(screen.getByText("No kill matrix data.")).toBeInTheDocument();
  });

  it("renders team icons for killer row labels and victim column headers", () => {
    const pivotData = KillMatrixFormatter.pivot([
      {
        key: "111:222",
        killer: { xuid: "111", gamertag: "Alpha", teamId: 0 },
        victim: { xuid: "222", gamertag: "Bravo", teamId: 1 },
        count: 3,
        perfects: 0,
        classification: "enemy-kill",
      },
    ]);

    render(<KillMatrixTable pivotData={pivotData} ariaLabel="Kill matrix" emptyMessage="No kill matrix data." />);

    expect(screen.getByRole("img", { name: "Team 1" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Team 2" })).toBeInTheDocument();
  });

  it("renders team icons after toggling to deaths view and back", async () => {
    const user = userEvent.setup();
    const rows = [
      {
        key: "111:222",
        killer: { xuid: "111", gamertag: "Alpha", teamId: 0 },
        victim: { xuid: "222", gamertag: "Bravo", teamId: 1 },
        count: 3,
        perfects: 0,
        classification: "enemy-kill" as const,
      },
    ];
    const pivotData = KillMatrixFormatter.pivot(rows);
    const transposedPivotData = KillMatrixFormatter.transpose(rows);

    render(
      <KillMatrixTable
        pivotData={pivotData}
        ariaLabel="Kill matrix"
        emptyMessage="No kill matrix data."
        transposedPivotData={transposedPivotData}
      />,
    );

    expect(screen.getByRole("img", { name: "Team 1" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Team 2" })).toBeInTheDocument();
    expect(screen.getByText("Kills")).toBeInTheDocument();
    expect(screen.getByText("Deaths")).toBeInTheDocument();

    const getToggleButton = (): HTMLElement => {
      const table = screen.getByRole("table", { name: "Kill matrix" });
      const toggleButton = table.querySelector("thead th button");
      expect(toggleButton).toBeInTheDocument();

      return toggleButton as HTMLElement;
    };

    await user.click(getToggleButton());

    expect(screen.getByRole("img", { name: "Team 1" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Team 2" })).toBeInTheDocument();
    expect(screen.getByText("Kills")).toBeInTheDocument();
    expect(screen.getByText("Deaths")).toBeInTheDocument();

    await user.click(getToggleButton());

    expect(screen.getByRole("img", { name: "Team 1" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Team 2" })).toBeInTheDocument();
    expect(screen.getByText("Kills")).toBeInTheDocument();
    expect(screen.getByText("Deaths")).toBeInTheDocument();
  });

  it("applies team color background to killer cells and victim column headers when teamColors provided", () => {
    const teamColors = [
      { id: "salmon", name: "Salmon", hex: "#FE3939" },
      { id: "cerulean", name: "Cerulean", hex: "#3B9DFF" },
    ];
    const pivotData = KillMatrixFormatter.pivot([
      {
        key: "111:222",
        killer: { xuid: "111", gamertag: "Alpha", teamId: 0 },
        victim: { xuid: "222", gamertag: "Bravo", teamId: 1 },
        count: 3,
        perfects: 0,
        classification: "enemy-kill",
      },
    ]);

    render(
      <KillMatrixTable
        pivotData={pivotData}
        ariaLabel="Kill matrix"
        emptyMessage="No kill matrix data."
        teamColors={teamColors}
      />,
    );

    const table = screen.getByRole("table", { name: "Kill matrix" });
    const headers = table.querySelectorAll("thead th");
    const victimHeader = Array.from(headers).find((th) => th.textContent.includes("Bravo"));
    expect(victimHeader).toHaveStyle({ "--col-team-color": "#3B9DFF" });

    const killerCell = table.querySelector("tbody tr td:first-child");
    expect(killerCell).toHaveStyle({ "--row-team-color": "#FE3939" });
  });

  it("keeps the same matrix when toggle button is clicked without transposedPivotData", async () => {
    const user = userEvent.setup();
    const pivotData = KillMatrixFormatter.pivot([
      {
        key: "111:222",
        killer: { xuid: "111", gamertag: "Alpha", teamId: 0 },
        victim: { xuid: "222", gamertag: "Bravo", teamId: 1 },
        count: 3,
        perfects: 0,
        classification: "enemy-kill",
      },
    ]);

    render(<KillMatrixTable pivotData={pivotData} ariaLabel="Kill matrix" emptyMessage="No kill matrix data." />);

    const table = screen.getByRole("table", { name: "Kill matrix" });
    const headerLabelBefore = table.querySelector("thead th:nth-child(2)")?.textContent.trim();
    const rowLabelBefore = table.querySelector("tbody tr td:first-child")?.textContent.trim();
    const toggleButton = table.querySelector("thead th button");

    expect(toggleButton).toBeInTheDocument();

    await user.click(toggleButton as HTMLElement);

    const nextTable = screen.getByRole("table", { name: "Kill matrix" });
    const headerLabelAfter = nextTable.querySelector("thead th:nth-child(2)")?.textContent.trim();
    const rowLabelAfter = nextTable.querySelector("tbody tr td:first-child")?.textContent.trim();

    expect(headerLabelAfter).toBe(headerLabelBefore);
    expect(rowLabelAfter).toBe(rowLabelBefore);
  });

  describe("cross-team mode", () => {
    const crossTeamData: KillMatrixCrossTeamData = {
      tableRows: [
        {
          playerId: "111",
          playerGamertag: "Alpha",
          playerTeamId: 0,
          cells: new Map([["222", { kills: 3, deaths: 1, killPerfects: 0, deathPerfects: 0 }]]),
        },
      ],
      columnHeaders: [{ gamertag: "Bravo", teamId: 1, xuid: "222" }],
      footnote: { betrayals: 2, suicides: 1 },
    };
    const swappedCrossTeamData: KillMatrixCrossTeamData = {
      tableRows: [
        {
          playerId: "222",
          playerGamertag: "Bravo",
          playerTeamId: 1,
          cells: new Map([["111", { kills: 1, deaths: 3, killPerfects: 0, deathPerfects: 0 }]]),
        },
      ],
      columnHeaders: [{ gamertag: "Alpha", teamId: 0, xuid: "111" }],
      footnote: { betrayals: 2, suicides: 1 },
    };

    it("renders kills:deaths in each cell", () => {
      render(
        <KillMatrixTable
          pivotData={EMPTY_KILL_MATRIX_PIVOT_DATA}
          ariaLabel="Kill matrix"
          emptyMessage="No kill matrix data."
          crossTeamData={crossTeamData}
          swappedCrossTeamData={swappedCrossTeamData}
        />,
      );

      const table = screen.getByRole("table", { name: "Kill matrix" });
      const firstDataCell = table.querySelector("tbody tr td:nth-child(2)");
      expect(firstDataCell).toBeInTheDocument();
      expect(firstDataCell?.textContent).toBe("3:1");
    });

    it("renders duplicate display labels with distinct cross-team counts", () => {
      const data: KillMatrixCrossTeamData = {
        tableRows: [
          {
            playerId: "111",
            playerGamertag: "Alpha",
            playerTeamId: 0,
            cells: new Map([
              ["222", { kills: 3, deaths: 0, killPerfects: 0, deathPerfects: 0 }],
              ["333", { kills: 7, deaths: 0, killPerfects: 0, deathPerfects: 0 }],
            ]),
          },
        ],
        columnHeaders: [
          { gamertag: "*Unknown*", teamId: 1, xuid: "222" },
          { gamertag: "*Unknown*", teamId: 1, xuid: "333" },
        ],
        footnote: null,
      };

      render(
        <KillMatrixTable
          pivotData={EMPTY_KILL_MATRIX_PIVOT_DATA}
          ariaLabel="Kill matrix"
          emptyMessage="No kill matrix data."
          crossTeamData={data}
        />,
      );

      const table = screen.getByRole("table", { name: "Kill matrix" });
      expect(screen.getAllByText("*Unknown*")).toHaveLength(2);
      expect(Array.from(table.querySelectorAll("tbody tr td"), (cell) => cell.textContent.trim())).toEqual([
        "Alpha",
        "3:0",
        "7:0",
      ]);
    });

    it("swap button switches which team is on rows vs columns", async () => {
      const user = userEvent.setup();

      render(
        <KillMatrixTable
          pivotData={EMPTY_KILL_MATRIX_PIVOT_DATA}
          ariaLabel="Kill matrix"
          emptyMessage="No kill matrix data."
          crossTeamData={crossTeamData}
          swappedCrossTeamData={swappedCrossTeamData}
        />,
      );

      const table = screen.getByRole("table", { name: "Kill matrix" });
      const getFirstRowLabel = (): string => (table.querySelector("tbody tr td:first-child")?.textContent ?? "").trim();

      expect(getFirstRowLabel()).toContain("Alpha");

      const toggleButton = table.querySelector("thead th button");
      expect(toggleButton).toBeInTheDocument();
      await user.click(toggleButton as HTMLElement);

      expect(getFirstRowLabel()).toContain("Bravo");
    });

    it("shows footnote listing excluded betrayals and suicides", () => {
      render(
        <KillMatrixTable
          pivotData={EMPTY_KILL_MATRIX_PIVOT_DATA}
          ariaLabel="Kill matrix"
          emptyMessage="No kill matrix data."
          crossTeamData={crossTeamData}
          swappedCrossTeamData={swappedCrossTeamData}
        />,
      );

      expect(screen.getByText(/Excluded from table/)).toBeInTheDocument();
    });

    it("does not show footnote when there are no betrayals or suicides", () => {
      const cleanCrossTeamData: KillMatrixCrossTeamData = { ...crossTeamData, footnote: null };

      render(
        <KillMatrixTable
          pivotData={EMPTY_KILL_MATRIX_PIVOT_DATA}
          ariaLabel="Kill matrix"
          emptyMessage="No kill matrix data."
          crossTeamData={cleanCrossTeamData}
          swappedCrossTeamData={swappedCrossTeamData}
        />,
      );

      expect(screen.queryByText(/Excluded from table/)).not.toBeInTheDocument();
    });

    it("opens the h2h dialog with kills and deaths when a cross-team cell is clicked", async () => {
      const user = userEvent.setup();

      render(
        <KillMatrixTable
          pivotData={EMPTY_KILL_MATRIX_PIVOT_DATA}
          ariaLabel="Kill matrix"
          emptyMessage="No kill matrix data."
          crossTeamData={crossTeamData}
          swappedCrossTeamData={swappedCrossTeamData}
        />,
      );

      const table = screen.getByRole("table", { name: "Kill matrix" });
      const cellButton = table.querySelector("tbody tr td:nth-child(2) button");
      expect(cellButton).toBeInTheDocument();
      await user.click(cellButton as HTMLElement);

      const dialog = screen.getByRole("dialog", { name: "Head to head" });
      expect(within(dialog).getByText("Alpha")).toBeInTheDocument();
      expect(within(dialog).getByText("Bravo")).toBeInTheDocument();
      expect(within(dialog).getByText("Kills")).toBeInTheDocument();
    });

    it("shows 4 placeholder data columns in cross-team shimmer when playerHeaders is not provided", () => {
      render(
        <KillMatrixTable
          pivotData={EMPTY_KILL_MATRIX_PIVOT_DATA}
          ariaLabel="Kill matrix"
          emptyMessage="No kill matrix data."
          status={ComponentLoaderStatus.LOADING}
          crossTeamData={crossTeamData}
        />,
      );

      const shimmer = screen.getByRole("region", { name: "Kill matrix" });
      expect(shimmer).toHaveAttribute("aria-busy", "true");
      // 1 xyHeader col + 4 fallback data cols = 5 cols; 4 fallback rows → 5 + 4×5 = 25 cells
      expect(shimmer.querySelectorAll("th, td")).toHaveLength(25);
    });

    it("shows team-vs-team shimmer before cross-team data has loaded", () => {
      render(
        <KillMatrixTable
          pivotData={EMPTY_KILL_MATRIX_PIVOT_DATA}
          ariaLabel="Kill matrix"
          emptyMessage="No kill matrix data."
          status={ComponentLoaderStatus.LOADING}
          playerHeaders={[
            { gamertag: "Alpha", teamId: 0 },
            { gamertag: "Bravo", teamId: 0 },
            { gamertag: "Charlie", teamId: 1 },
            { gamertag: "Delta", teamId: 1 },
          ]}
          useCrossTeamLayout={true}
        />,
      );

      const shimmer = screen.getByRole("region", { name: "Kill matrix" });
      expect(shimmer).toHaveAttribute("aria-busy", "true");
      expect(shimmer.querySelectorAll("th, td")).toHaveLength(9);
      expect(screen.getAllByText("Alpha")).toHaveLength(1);
      expect(screen.getAllByText("Bravo")).toHaveLength(1);
      expect(screen.getAllByText("Charlie")).toHaveLength(1);
      expect(screen.getAllByText("Delta")).toHaveLength(1);
    });
  });

  describe("h2h dialog", () => {
    const baseRow = {
      key: "111:222",
      killer: { xuid: "111", gamertag: "Alpha", teamId: 0 },
      victim: { xuid: "222", gamertag: "Bravo", teamId: 1 },
      count: 4,
      perfects: 1,
      classification: "enemy-kill" as const,
    };

    it("opens the h2h dialog with both players and kills when a pivot cell is clicked", async () => {
      const user = userEvent.setup();
      const pivotData = KillMatrixFormatter.pivot([baseRow]);

      render(<KillMatrixTable pivotData={pivotData} ariaLabel="Kill matrix" emptyMessage="No kill matrix data." />);

      const table = screen.getByRole("table", { name: "Kill matrix" });
      const cellButton = table.querySelector("tbody tr td:nth-child(2) button");
      expect(cellButton).toBeInTheDocument();
      await user.click(cellButton as HTMLElement);

      const dialog = screen.getByRole("dialog", { name: "Head to head" });
      expect(within(dialog).getByText("Alpha")).toBeInTheDocument();
      expect(within(dialog).getByText("Bravo")).toBeInTheDocument();
      expect(within(dialog).getByText("Kills")).toBeInTheDocument();
    });

    it("shows perfects row when at least one player has a perfect", async () => {
      const user = userEvent.setup();
      const pivotData = KillMatrixFormatter.pivot([baseRow]);

      render(<KillMatrixTable pivotData={pivotData} ariaLabel="Kill matrix" emptyMessage="No kill matrix data." />);

      const table = screen.getByRole("table", { name: "Kill matrix" });
      const cellButton = table.querySelector("tbody tr td:nth-child(2) button");
      await user.click(cellButton as HTMLElement);

      expect(screen.getByText("Perfects")).toBeInTheDocument();
    });

    it("shows perfects row even when both players have zero perfects against each other", async () => {
      const user = userEvent.setup();
      const pivotData = KillMatrixFormatter.pivot([{ ...baseRow, perfects: 0 }]);

      render(<KillMatrixTable pivotData={pivotData} ariaLabel="Kill matrix" emptyMessage="No kill matrix data." />);

      const table = screen.getByRole("table", { name: "Kill matrix" });
      const cellButton = table.querySelector("tbody tr td:nth-child(2) button");
      await user.click(cellButton as HTMLElement);

      expect(screen.getByText("Perfects")).toBeInTheDocument();
    });

    it("dialog closes when onClose fires", async () => {
      const user = userEvent.setup();
      const pivotData = KillMatrixFormatter.pivot([baseRow]);

      render(<KillMatrixTable pivotData={pivotData} ariaLabel="Kill matrix" emptyMessage="No kill matrix data." />);

      const table = screen.getByRole("table", { name: "Kill matrix" });
      const cellButton = table.querySelector("tbody tr td:nth-child(2) button");
      await user.click(cellButton as HTMLElement);
      expect(screen.getByRole("dialog", { name: "Head to head" })).toBeInTheDocument();

      await user.keyboard("{Escape}");
      expect(screen.queryByRole("dialog", { name: "Head to head" })).not.toBeInTheDocument();
    });

    it("shows canonical kill counts in transposed mode — row player's kills are not swapped with column player's", async () => {
      const user = userEvent.setup();
      const rows = [
        { ...baseRow, count: 4, perfects: 0 },
        {
          key: "222:111",
          killer: { xuid: "222", gamertag: "Bravo", teamId: 1 },
          victim: { xuid: "111", gamertag: "Alpha", teamId: 0 },
          count: 2,
          perfects: 0,
          classification: "enemy-kill" as const,
        },
      ];
      const pivotData = KillMatrixFormatter.pivot(rows);
      const transposedPivotData = KillMatrixFormatter.transpose(rows);

      render(
        <KillMatrixTable
          pivotData={pivotData}
          ariaLabel="Kill matrix"
          emptyMessage="No kill matrix data."
          transposedPivotData={transposedPivotData}
        />,
      );

      const getToggleButton = (): HTMLElement => {
        const table = screen.getByRole("table", { name: "Kill matrix" });
        const btn = table.querySelector("thead th button");
        expect(btn).toBeInTheDocument();
        return btn as HTMLElement;
      };

      await user.click(getToggleButton());

      const bravoVsAlphaButton = screen.getByRole("button", { name: "Bravo vs Alpha head to head" });
      await user.click(bravoVsAlphaButton);

      const dialog = screen.getByRole("dialog", { name: "Head to head" });
      const valueCells = dialog.querySelectorAll(
        "tbody tr:first-child td:first-child, tbody tr:first-child td:last-child",
      );
      const aKills = valueCells[0].textContent;
      const bKills = valueCells[1].textContent;
      // Bravo (playerA) killed Alpha 2 times; Alpha (playerB) killed Bravo 4 times
      expect(aKills).toBe("2");
      expect(bKills).toBe("4");
    });
  });

  it("toggles between kills and deaths view when toggle button is clicked", async () => {
    const user = userEvent.setup();
    const rows = [
      {
        key: "111:222",
        killer: { xuid: "111", gamertag: "Alpha", teamId: 0 },
        victim: { xuid: "222", gamertag: "Bravo", teamId: 1 },
        count: 3,
        perfects: 0,
        classification: "enemy-kill" as const,
      },
    ];
    const pivotData = KillMatrixFormatter.pivot(rows);
    const transposedPivotData = KillMatrixFormatter.transpose(rows);

    render(
      <KillMatrixTable
        pivotData={pivotData}
        ariaLabel="Kill matrix"
        emptyMessage="No kill matrix data."
        transposedPivotData={transposedPivotData}
      />,
    );

    const getHeaderAndRowLabels = (): { readonly headerLabel: string; readonly rowLabel: string } => {
      const table = screen.getByRole("table", { name: "Kill matrix" });
      const headerLabel = table.querySelector("thead th:nth-child(2)")?.textContent.trim();
      const rowLabel = table.querySelector("tbody tr td:first-child")?.textContent.trim();

      expect(headerLabel).toBeDefined();
      expect(rowLabel).toBeDefined();

      return { headerLabel: headerLabel ?? "", rowLabel: rowLabel ?? "" };
    };

    expect(screen.getByText("Kills")).toBeInTheDocument();
    expect(screen.getByText("Deaths")).toBeInTheDocument();
    expect(getHeaderAndRowLabels()).toEqual({ headerLabel: "Bravo", rowLabel: "Alpha" });

    const getToggleButton = (): HTMLElement => {
      const table = screen.getByRole("table", { name: "Kill matrix" });
      const toggleButton = table.querySelector("thead th button");
      expect(toggleButton).toBeInTheDocument();

      return toggleButton as HTMLElement;
    };

    await user.click(getToggleButton());

    expect(screen.getByText("Kills")).toBeInTheDocument();
    expect(screen.getByText("Deaths")).toBeInTheDocument();
    expect(getHeaderAndRowLabels()).toEqual({ headerLabel: "Alpha", rowLabel: "Bravo" });

    await user.click(getToggleButton());

    expect(getHeaderAndRowLabels()).toEqual({ headerLabel: "Bravo", rowLabel: "Alpha" });
  });
});

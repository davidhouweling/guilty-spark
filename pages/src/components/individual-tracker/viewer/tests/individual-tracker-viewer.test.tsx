import "@testing-library/jest-dom/vitest";

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AnalyticsModule } from "@guilty-spark/shared/contracts/stats/match-analytics";
import { getStreamerViewTeamColorIds } from "@guilty-spark/shared/individual-tracker/streamer-view-settings";
import { EMPTY_KILL_MATRIX_PIVOT_DATA } from "../../../../controllers/stats/kill-matrix/types";
import { ComponentLoaderStatus } from "../../../component-loader/component-loader";
import {
  aFakeTrackerMatchSummaryWith,
  aFakeTrackerSeriesGroupWith,
  aFakeTrackerViewStateWith,
} from "../../../../services/individual-tracker/fakes/view.fake";
import type { TrackerViewConnectionStatus } from "../../../../services/individual-tracker/view-types";
import { buildViewerRenderModel } from "../viewer-render-model";
import type { IndividualTrackerViewerRenderModel, ViewerEntryState, ViewerTimelineItem } from "../types";
import { IndividualTrackerViewer } from "../individual-tracker-viewer";
import { aFakeViewerSeriesDetailWith } from "../fakes/series-detail.fake";
import { aFakeSeriesDetailWithRosterChanges } from "../../../series-stats/fakes/series-detail-team-swap.fake";
import { SeriesDetailStatsViewModelPresenter } from "../../../series-stats/series-detail-stats-view-model-presenter";
import { StatsDetailController } from "../../../../controllers/stats/stats-detail-controller";
import { getTeamColorOrDefault } from "../../../team-colors/team-colors";

vi.mock("react-time-ago", () => ({
  default: ({ date }: { date: Date }): React.ReactNode => <span>{date.toISOString()}</span>,
}));

vi.mock("../../../icons/team-icon", () => ({
  TeamIcon: ({ teamId }: { teamId: number }): React.ReactNode => (
    <div data-testid={`team-icon-${teamId.toString()}`}>Team {teamId.toString()}</div>
  ),
}));

vi.mock("../../../icons/rank-icon", () => ({
  RankIcon: (): React.ReactNode => <div data-testid="rank-icon">Rank</div>,
}));

function aModel(view: ReturnType<typeof aFakeTrackerViewStateWith>): IndividualTrackerViewerRenderModel {
  const { teamColorId, enemyColorId } = getStreamerViewTeamColorIds(view.streamerSettings);
  return buildViewerRenderModel({ view, preferredTeamColorId: teamColorId, preferredEnemyColorId: enemyColorId });
}

function renderViewer(
  view: ReturnType<typeof aFakeTrackerViewStateWith>,
  connectionStatus: TrackerViewConnectionStatus = "connected",
  canManage = true,
  expandedEntryKeys: ReadonlySet<string> = new Set(),
  entryStates: ReadonlyMap<string, ViewerEntryState> = new Map(),
  renderModel = aModel(view),
): void {
  render(
    <IndividualTrackerViewer
      renderModel={renderModel}
      connectionStatus={connectionStatus}
      expandedEntryKeys={expandedEntryKeys}
      entryStates={entryStates}
      canManage={canManage}
      refreshPending={false}
      onToggleEntry={() => undefined}
      onBackToManage={() => undefined}
      onRefresh={() => undefined}
    />,
  );
}

describe("IndividualTrackerViewer", () => {
  afterEach(() => {
    cleanup();
  });

  it("uses source-order colors for pre-match roster rows", () => {
    const view = aFakeTrackerViewStateWith({
      hasActiveSeries: true,
      matches: [],
      series: [],
      activeSeriesContext: {
        title: "Series",
        subtitle: null,
        teams: [
          {
            id: 8,
            name: "Alpha",
            color: "jade",
            players: [{ xboxId: "1", discordId: null, discordName: null, gamertag: "AlphaPlayer" }],
          },
          {
            id: 9,
            name: "Beta",
            players: [{ xboxId: "2", discordId: null, discordName: null, gamertag: "BetaPlayer" }],
          },
        ],
      },
    });
    const model = aModel(view);
    const series = model.timeline.find((item) => item.type === "series");
    if (series?.type !== "series") {
      throw new Error("Expected series");
    }
    renderViewer(view, "connected", true, new Set([`series:${series.series.id}`]));
    expect(screen.getByRole("row", { name: /AlphaPlayer/ })).toHaveStyle("--row-color: #8AFFBE");
    expect(screen.getByRole("row", { name: /BetaPlayer/ })).toHaveStyle(`--row-color: ${model.teamColors[1].hex}`);
  });

  it("uses identity-mapped detail colors for expanded series stats", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1" }), aFakeTrackerMatchSummaryWith({ matchId: "m2" })],
      series: [aFakeTrackerSeriesGroupWith({ id: "s1", matchIds: ["m1", "m2"] })],
    });
    const data = aFakeViewerSeriesDetailWith(["m1", "m2"]);
    const state: ViewerEntryState = {
      kind: "series",
      state: { status: "loaded", seriesId: "s1", data, analyticsByMatchId: new Map() },
    };
    const model = aModel(view);
    const timeline = model.timeline.map((item) =>
      item.type === "series"
        ? {
            ...item,
            series: {
              ...item.series,
              teamColors: [getTeamColorOrDefault("jade", 0), getTeamColorOrDefault("cerise", 1)],
              detailTeamColors: [getTeamColorOrDefault("cerise", 1), getTeamColorOrDefault("jade", 0)],
            },
          }
        : item,
    );
    renderViewer(view, "connected", true, new Set(["series:s1"]), new Map([["series:s1", state]]), {
      ...model,
      timeline,
    });
    const rows = screen.getAllByRole("row");
    expect(rows.some((row) => row.style.getPropertyValue("--row-color") === "#C43AAC")).toBe(true);
    expect(rows.some((row) => row.style.getPropertyValue("--row-color") === "#8AFFBE")).toBe(true);
    expect(rows.find((row) => row.textContent.includes("Spartan One"))).toHaveStyle("--row-color: #C43AAC");
  });

  it.each([true, false])("keeps shared roster notices in expanded managed/public series: %s", (canManage) => {
    const data = aFakeSeriesDetailWithRosterChanges();
    const view = aFakeTrackerViewStateWith({
      matches: data.matches.matchIds.map((matchId) => aFakeTrackerMatchSummaryWith({ matchId })),
      series: [aFakeTrackerSeriesGroupWith({ id: data.seriesId, matchIds: data.matches.matchIds })],
    });
    const entryStates = new Map<string, ViewerEntryState>([
      [
        `series:${data.seriesId}`,
        {
          kind: "series",
          state: { status: "loaded", seriesId: data.seriesId, data, analyticsByMatchId: new Map() },
        },
      ],
    ]);
    const expected = new SeriesDetailStatsViewModelPresenter(new StatsDetailController())
      .present(data)
      .matchDetails.find((detail) => detail.matchId === "match-two")?.rosterNotices;
    expect(expected).toHaveLength(2);
    renderViewer(view, "connected", canManage, new Set([`series:${data.seriesId}`]), entryStates);
    expect(screen.getAllByText(/^Inferred roster change/).map((notice) => notice.textContent)).toEqual(expected);
  });

  it.each([true, false])("shows the ticker medal warning in an expanded match only when needed: %s", (unavailable) => {
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" })],
      series: [],
    });
    const entryStates = new Map<string, ViewerEntryState>([
      [
        "match:m-1",
        {
          kind: "match",
          state: {
            status: "loaded",
            matchId: "m-1",
            gameVariantCategory: 6,
            gameMapThumbnailUrl: "data:,",
            duration: "PT5M",
            startTime: "2024-01-01T00:00:00Z",
            endTime: "2024-01-01T00:05:00Z",
            data: [],
            hasUnavailableTickerMedals: unavailable,
            killMatrixPivotData: EMPTY_KILL_MATRIX_PIVOT_DATA,
            transposedKillMatrixPivotData: EMPTY_KILL_MATRIX_PIVOT_DATA,
            crossTeamKillMatrixData: null,
            swappedCrossTeamKillMatrixData: null,
            killMatrixStatus: ComponentLoaderStatus.PENDING,
            scoreProgressionStatus: ComponentLoaderStatus.PENDING,
            scoreProgressionViewData: null,
          },
        },
      ],
    ]);
    renderViewer(view, "connected", true, new Set(["match:m-1"]), entryStates);
    const warning = screen.queryByText(
      "Some medal rarity data is unavailable; affected medals are omitted from the overlay ticker.",
    );
    if (unavailable) {
      expect(warning).toBeInTheDocument();
    } else {
      expect(warning).not.toBeInTheDocument();
    }
  });

  it("renders the gamertag and active status", () => {
    const view = aFakeTrackerViewStateWith({
      gamertag: "Spartan One",
      isLive: false,
      matches: [
        aFakeTrackerMatchSummaryWith({ matchId: "m-1", outcome: "Win" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m-2", outcome: "Loss" }),
      ],
    });

    renderViewer(view);

    expect(screen.getByText("Spartan One Tracker")).toBeInTheDocument();
    expect(screen.getByText("Active")).toBeInTheDocument();
  });

  it("renders a standalone match entry with its map and score", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m-1",
          mapName: "Aquarius",
          score: "50:30",
          killsDeathsAssistsKda: "20:10:7 (2.23)",
          damageDealtTakenRatio: "6,100:4,900 (1.24)",
        }),
      ],
    });

    renderViewer(view);

    expect(screen.getByText("Slayer: Aquarius")).toBeInTheDocument();
    expect(screen.getByText("50:30")).toBeInTheDocument();
    expect(screen.getByText("20:10:7 (2.23)")).toBeInTheDocument();
    expect(screen.getByText("6,100:4,900 (1.24)")).toBeInTheDocument();
    expect(screen.getByAltText("Slayer")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /match/i })).toBeInTheDocument();
  });

  it("renders matchmaking playlist subtitle when available", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m-1",
          mapName: "Recharge",
          isMatchmaking: true,
          matchmakingPlaylist: "Ranked Arena",
        }),
      ],
    });

    renderViewer(view);

    expect(screen.getByText("Ranked Arena")).toBeInTheDocument();
  });

  it("renders matches newest to oldest when the API returns newest first", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({ matchId: "m-newest", mapName: "Newest" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m-oldest", mapName: "Oldest" }),
      ],
    });

    renderViewer(view);

    const buttons = screen.getAllByRole("button", { name: /match/i });
    expect(buttons[0]).toHaveTextContent("Newest");
    expect(buttons[1]).toHaveTextContent("Oldest");
  });

  it("renders a series entry with title and score", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m-1",
          mapAssetId: "map-asset-1",
          gameVariantCategory: 6,
          killsDeathsAssistsKda: "11:8:4 (1.54)",
          damageDealtTakenRatio: "4,400:3,900 (1.13)",
        }),
        aFakeTrackerMatchSummaryWith({
          matchId: "m-2",
          mapAssetId: "map-asset-2",
          gameVariantCategory: 7,
          killsDeathsAssistsKda: "9:7:5 (1.52)",
          damageDealtTakenRatio: "3,800:3,600 (1.06)",
        }),
      ],
      series: [
        aFakeTrackerSeriesGroupWith({
          matchIds: ["m-1", "m-2"],
          title: "Ranked Series",
          score: "1:1",
          killsDeathsAssistsKda: "20:15:9 (1.53)",
          damageDealtTakenRatio: "8,200:7,500 (1.09)",
        }),
      ],
    });

    renderViewer(view);

    expect(screen.getByText("Ranked Series")).toBeInTheDocument();
    expect(screen.getByText("1:1")).toBeInTheDocument();
    expect(within(screen.getByLabelText("Series Ranked Series")).getAllByRole("img")).toHaveLength(2);
    expect(screen.getByText("20:15:9 (1.53)")).toBeInTheDocument();
    expect(screen.getByText("8,200:7,500 (1.09)")).toBeInTheDocument();
    expect(screen.getByText(/End time/)).toBeInTheDocument();
  });

  it("appends upcoming planned matches to archived series overview tiles", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({ matchId: "m-1", mapName: "Actual Live Fire", mapAssetId: "map-1" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m-2", mapName: "Actual Streets", mapAssetId: "map-2" }),
      ],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "series-archive",
          matchIds: ["m-1", "m-2"],
          title: "Archived Series",
          plannedMaps: [
            { mode: "Slayer", map: "Planned Live Fire" },
            { mode: "Oddball", map: "Planned Streets" },
            { mode: "Neutral Bomb", map: "Recharge" },
          ],
        }),
      ],
    });

    renderViewer(view, "connected", true, new Set(["series:series-archive"]));

    const seriesMatches = screen.getByRole("list", { name: "Series score tiles" });
    const [firstMatch, secondMatch, upcomingMatch] = within(seriesMatches).getAllByRole("listitem");
    expect(firstMatch).toHaveTextContent("Actual Live Fire");
    expect(firstMatch).not.toHaveTextContent("Upcoming");
    expect(secondMatch).toHaveTextContent("Actual Streets");
    expect(upcomingMatch).toHaveTextContent("Neutral Bomb: Recharge");
    expect(screen.queryByText("Map plan")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Eagle" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Cobra" })).toBeInTheDocument();
  });

  it("does not render a duplicate overview when series stats are loaded", () => {
    const view = {
      ...aFakeTrackerViewStateWith({
        matches: [
          aFakeTrackerMatchSummaryWith({ matchId: "m-1", mapName: "Shared Overview Map" }),
          aFakeTrackerMatchSummaryWith({ matchId: "m-2", mapName: "Second Match Map" }),
        ],
        series: [
          {
            ...aFakeTrackerSeriesGroupWith({
              id: "series-loaded",
              matchIds: ["m-1", "m-2"],
              title: "Loaded Series",
              score: "1:0",
              plannedMaps: [
                { mode: "Slayer", map: "Live Fire" },
                { mode: "Slayer", map: "Aquarius" },
                { mode: "Oddball", map: "Upcoming Recharge" },
              ],
            }),
            teams: [
              {
                id: 0,
                name: "Configured Alpha",
                players: [
                  {
                    discordId: null,
                    discordName: "Configured Player",
                    gamertag: "Configured Gamer",
                    xboxId: "1234567890",
                  },
                ],
              },
              { id: 1, name: "Configured Beta", players: [] },
            ],
          },
        ],
      }),
      streamerSettings: { styleFlags: { playerTeamColor: "jade", playerEnemyColor: "lavender" } },
    };
    const data = aFakeViewerSeriesDetailWith(["m-1", "m-2"]);
    const entryStates = new Map<string, ViewerEntryState>([
      [
        "series:series-loaded",
        { kind: "series", state: { status: "loaded", seriesId: "series-loaded", data, analyticsByMatchId: new Map() } },
      ],
    ]);

    renderViewer(view, "connected", true, new Set(["series:series-loaded"]), entryStates);

    expect(screen.getAllByRole("list", { name: "Series score tiles" })).toHaveLength(1);
    expect(screen.getAllByText("Shared Overview Map")).toHaveLength(1);
    expect(screen.getByText("Matches")).toBeInTheDocument();
    expect(screen.getByLabelText("Series Loaded Series")).toBeInTheDocument();
    expect(screen.getByText("Oddball: Upcoming Recharge")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Configured Alpha" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Configured Beta" })).toBeInTheDocument();
    expect(screen.getByText("Configured Player")).toBeInTheDocument();
    const table = screen.getByRole("table", { name: "Accumulated team statistics" });
    expect(table.querySelector("tbody tr")?.getAttribute("style")).toContain("#8AFFBE");
  });

  it.each([true, false])("shows a series ticker medal warning when needed: %s", (unavailable) => {
    const view = aFakeTrackerViewStateWith({
      matches: ["m-1", "m-2"].map((matchId) => aFakeTrackerMatchSummaryWith({ matchId })),
      series: [aFakeTrackerSeriesGroupWith({ id: "series-1", matchIds: ["m-1", "m-2"] })],
    });
    const data = aFakeViewerSeriesDetailWith(["m-1", "m-2"]);
    const states = new Map<string, ViewerEntryState>([
      [
        "series:series-1",
        {
          kind: "series",
          state: {
            status: "loaded",
            seriesId: "series-1",
            data,
            analyticsByMatchId: new Map(),
            hasUnavailableTickerMedals: unavailable,
          },
        },
      ],
    ]);
    renderViewer(view, "connected", true, new Set(["series:series-1"]), states);
    const warning = screen.queryByText(
      "Some medal rarity data is unavailable; affected medals are omitted from the overlay ticker.",
    );
    if (unavailable) {
      expect(warning).toBeInTheDocument();
    } else {
      expect(warning).not.toBeInTheDocument();
    }
  });

  it.each([
    {
      reason: "incomplete-matches",
      warning: "Series totals are unavailable because some match details could not be resolved.",
    },
    {
      reason: "ambiguous-team-mapping",
      warning: "Series totals are unavailable because team identities could not be matched reliably.",
    },
  ] satisfies readonly {
    reason: "incomplete-matches" | "ambiguous-team-mapping";
    warning: string;
  }[])("renders $reason without totals and forwards only the selected match timeline", async ({ reason, warning }) => {
    const user = userEvent.setup();
    const data = aFakeViewerSeriesDetailWith(["m-1", "m-2"], {
      aggregation: { status: "unavailable", reason },
    });
    data.matches.results[1] = { status: "unavailable", matchId: "m-2", reason: "forbidden" };
    const view = aFakeTrackerViewStateWith({
      matches: ["m-1", "m-2"].map((matchId) => aFakeTrackerMatchSummaryWith({ matchId })),
      series: [aFakeTrackerSeriesGroupWith({ id: "series-1", matchIds: ["m-1", "m-2"] })],
    });
    const onLoadAnalytics = vi.fn<(item: ViewerTimelineItem, module: AnalyticsModule, matchId?: string) => void>();
    render(
      <IndividualTrackerViewer
        renderModel={aModel(view)}
        connectionStatus="connected"
        expandedEntryKeys={new Set(["series:series-1"])}
        entryStates={
          new Map([
            [
              "series:series-1",
              {
                kind: "series",
                state: { status: "loaded", seriesId: "series-1", data, analyticsByMatchId: new Map() },
              },
            ],
          ])
        }
        canManage={false}
        refreshPending={false}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
        onLoadAnalytics={onLoadAnalytics}
      />,
    );
    expect(screen.queryByRole("table", { name: "Accumulated team statistics" })).not.toBeInTheDocument();
    expect(screen.getByText(warning)).toBeInTheDocument();
    expect(screen.getByText("Failed to load detailed stats for match m-2.")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Timeline" }));
    expect(onLoadAnalytics).toHaveBeenCalledWith(
      expect.objectContaining({ type: "series" }),
      "scoreProgression",
      "m-1",
    );
  });

  it("scrolls only newly expanded non-latest entries into view", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({ matchId: "m-newest", mapName: "Newest" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m-middle", mapName: "Middle" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m-oldest", mapName: "Oldest" }),
      ],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "series-1",
          matchIds: ["m-newest", "m-middle"],
          title: "Ranked Series",
        }),
      ],
    });
    const model = aModel(view);
    const scrolledElements: HTMLElement[] = [];
    const originalScrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: function (this: HTMLElement): void {
        scrolledElements.push(this);
      },
    });
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    scrollIntoView.mockImplementation(function (this: HTMLElement): void {
      scrolledElements.push(this);
    });
    const { rerender } = render(
      <IndividualTrackerViewer
        renderModel={model}
        connectionStatus="connected"
        expandedEntryKeys={new Set()}
        entryStates={new Map()}
        canManage={false}
        refreshPending={false}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    const oldestMatchHeader = screen.getByRole("button", { name: /Match .*Oldest/ });
    const seriesHeader = screen.getByRole("button", { name: "Series Ranked Series" });

    rerender(
      <IndividualTrackerViewer
        renderModel={model}
        connectionStatus="connected"
        expandedEntryKeys={new Set(["match:m-oldest"])}
        entryStates={new Map()}
        canManage={false}
        refreshPending={false}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrolledElements[0]).toBe(oldestMatchHeader.parentElement?.parentElement);

    rerender(
      <IndividualTrackerViewer
        renderModel={model}
        connectionStatus="connected"
        expandedEntryKeys={new Set(["match:m-oldest", "series:series-1"])}
        entryStates={new Map()}
        canManage={false}
        refreshPending={false}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    expect(scrolledElements[1]).toBe(seriesHeader.parentElement?.parentElement);
    scrollIntoView.mockRestore();

    if (originalScrollIntoViewDescriptor === undefined) {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    } else {
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoViewDescriptor);
    }
  });

  it("collapses a consecutive same-map/mode rematch to one icon in the series header", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m-1",
          startTime: "2100-01-01T00:00:00.000Z",
          mapAssetId: "map-asset-1",
          gameVariantCategory: 6,
        }),
        aFakeTrackerMatchSummaryWith({
          matchId: "m-2",
          startTime: "2100-01-01T00:10:00.000Z",
          mapAssetId: "map-asset-1",
          gameVariantCategory: 6,
        }),
      ],
      series: [
        aFakeTrackerSeriesGroupWith({
          matchIds: ["m-1", "m-2"],
          title: "Rematch Series",
          score: "0:1",
        }),
      ],
    });

    renderViewer(view);

    expect(within(screen.getByLabelText("Series Rematch Series")).getAllByRole("img")).toHaveLength(1);
  });

  it("renders In progress for an active series", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({ matchId: "m-1", outcome: "Win" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m-2", outcome: "Loss" }),
      ],
      series: [
        aFakeTrackerSeriesGroupWith({ matchIds: ["m-1", "m-2"], title: "Ranked Series", subtitle: "Best of 3" }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Ranked Series",
        subtitle: "Best of 3",
        teams: [],
      },
    });

    renderViewer(view);

    expect(screen.getByText("In progress")).toBeInTheDocument();
    expect(screen.getByText(/Start time/)).toBeInTheDocument();
    expect(screen.queryByText(/End time/)).not.toBeInTheDocument();
  });

  it("mutes a lost match's icon while its series is still active", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m-1",
          mapAssetId: "map-asset-1",
          gameVariantCategory: 6,
          outcome: "Win",
        }),
        aFakeTrackerMatchSummaryWith({
          matchId: "m-2",
          mapAssetId: "map-asset-2",
          gameVariantCategory: 7,
          outcome: "Loss",
        }),
      ],
      series: [
        aFakeTrackerSeriesGroupWith({ matchIds: ["m-1", "m-2"], title: "Ranked Series", subtitle: "Best of 3" }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Ranked Series",
        subtitle: "Best of 3",
        teams: [],
      },
    });

    renderViewer(view);

    const seriesEntry = within(screen.getByLabelText("Series Ranked Series"));
    expect(seriesEntry.getAllByRole("img")).toHaveLength(2);
    expect(seriesEntry.getByAltText("Slayer").className).not.toContain("seriesModeIconMuted");
    expect(seriesEntry.getByAltText("Attrition").className).toContain("seriesModeIconMuted");
  });

  it("mutes a lost match's icon once its series has completed", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m-1",
          mapAssetId: "map-asset-1",
          gameVariantCategory: 6,
          outcome: "Win",
        }),
        aFakeTrackerMatchSummaryWith({
          matchId: "m-2",
          mapAssetId: "map-asset-2",
          gameVariantCategory: 7,
          outcome: "Loss",
        }),
      ],
      series: [
        aFakeTrackerSeriesGroupWith({ matchIds: ["m-1", "m-2"], title: "Completed Series", subtitle: "Best of 3" }),
      ],
    });

    renderViewer(view);

    const seriesEntry = within(screen.getByLabelText("Series Completed Series"));
    expect(seriesEntry.getAllByRole("img")).toHaveLength(2);
    expect(seriesEntry.getByAltText("Slayer").className).not.toContain("seriesModeIconMuted");
    expect(seriesEntry.getByAltText("Attrition").className).toContain("seriesModeIconMuted");
  });

  it("marks only the most recent series as In progress when active context is missing", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({ matchId: "m-1", outcome: "Win" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m-2", outcome: "Win" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m-3", outcome: "Win" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m-4", outcome: "Loss" }),
      ],
      series: [
        aFakeTrackerSeriesGroupWith({ id: "series-older", title: "Older Series", matchIds: ["m-1", "m-2"] }),
        aFakeTrackerSeriesGroupWith({ id: "series-recent", title: "Recent Series", matchIds: ["m-3", "m-4"] }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: undefined,
    });

    renderViewer(view);

    expect(screen.getAllByText("In progress")).toHaveLength(1);
    expect(screen.getByLabelText("Series Recent Series")).toHaveTextContent("In progress");
    expect(screen.getByLabelText("Series Older Series")).not.toHaveTextContent("In progress");
  });

  it("renders a Live badge when the tracker is live", () => {
    const view = aFakeTrackerViewStateWith({ isLive: true });

    renderViewer(view);

    expect(screen.getByText("Live")).toBeInTheDocument();
  });

  it("renders stats highlights under the Tracked Gameplay heading", () => {
    const view = aFakeTrackerViewStateWith({
      statsHighlights: [
        {
          label: "Current Rank",
          value: "1,567",
          rankIcon: {
            rankTier: "Onyx",
            subTier: 0,
            measurementMatchesRemaining: 0,
            initialMeasurementMatches: 10,
          },
        },
        { label: "KDA", value: "3.4" },
      ],
    });

    renderViewer(view, "connected", false);

    const trackedGameplayHeading = screen.getByRole("heading", { name: "Tracked Gameplay" });
    const statsList = screen.getByLabelText("Stats highlights");

    expect(statsList).toBeInTheDocument();
    expect(trackedGameplayHeading.compareDocumentPosition(statsList) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Accumulated Stats" })).not.toBeInTheDocument();
  });

  it("uses the 8-item grid modifier when eight stats highlights are present", () => {
    const view = aFakeTrackerViewStateWith({
      statsHighlights: [
        { label: "1", value: "1" },
        { label: "2", value: "2" },
        { label: "3", value: "3" },
        { label: "4", value: "4" },
        { label: "5", value: "5" },
        { label: "6", value: "6" },
        { label: "7", value: "7" },
        { label: "8", value: "8" },
      ],
    });

    renderViewer(view, "connected", false);

    expect(screen.getByLabelText("Stats highlights").className).toMatch(/gridEightItems/);
  });

  it("renders an empty state when there are no matches", () => {
    const view = aFakeTrackerViewStateWith({ matches: [], series: [] });

    renderViewer(view);

    expect(screen.getByText("No matches tracked yet.")).toBeInTheDocument();
  });

  it("renders an active pre-series panel instead of empty state when an active series has no matches", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [],
      series: [],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Ranked Series",
        subtitle: "Best of 5",
        plannedMaps: [{ mode: "Slayer", map: "Live Fire" }],
        teams: [
          {
            id: 0,
            name: "Alpha",
            players: [{ discordId: null, discordName: "AlphaOne", gamertag: "AlphaTag", xboxId: null }],
          },
          {
            id: 1,
            name: "Beta",
            players: [{ discordId: null, discordName: null, gamertag: "BetaTag", xboxId: null }],
          },
        ],
      },
    });

    const model = aModel(view);
    const [pendingSeries] = model.timeline;
    const pendingSeriesId = pendingSeries.type === "series" ? pendingSeries.series.id : null;
    const expandedEntryKeys = pendingSeriesId == null ? new Set<string>() : new Set([`series:${pendingSeriesId}`]);

    render(
      <IndividualTrackerViewer
        renderModel={model}
        connectionStatus="connected"
        expandedEntryKeys={expandedEntryKeys}
        entryStates={new Map()}
        canManage={true}
        refreshPending={false}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.queryByText("No matches tracked yet.")).not.toBeInTheDocument();
    expect(screen.getByText("Series is active and waiting for the first tracked match.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Series scores" })).toHaveTextContent("0:0");
    expect(screen.getByText("Player Info")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Alpha" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Beta" })).toBeInTheDocument();
    expect(screen.getByLabelText("Player information")).toBeInTheDocument();
    expect(screen.getAllByText("AlphaOne").length).toBeGreaterThan(0);
    expect(screen.getAllByText("BetaTag").length).toBeGreaterThan(0);
    expect(screen.getByText("In progress")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Series score tiles" })).toHaveTextContent("Slayer: Live Fire");
  });

  it("shows a stopped empty series without saying it is still active", () => {
    const view = aFakeTrackerViewStateWith({
      hasActiveSeries: false,
      matches: [],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "stopped",
          matchIds: [],
          sourceOutcome: "stopped",
          sourceStartedAt: "2024-01-01T00:00:00.000Z",
        }),
      ],
    });
    const model = aModel(view);
    render(
      <IndividualTrackerViewer
        renderModel={model}
        connectionStatus="connected"
        expandedEntryKeys={new Set(["series:stopped"])}
        entryStates={new Map()}
        canManage={true}
        refreshPending={false}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );
    expect(screen.getByText("No tracked matches are available for this series.")).toBeInTheDocument();
    expect(screen.getByText("Stopped")).toBeInTheDocument();
    expect(screen.queryByText("Series is active and waiting for the first tracked match.")).not.toBeInTheDocument();
  });

  it("renders additional tracked matches message when active pre-series has no grouped series matches", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1", mapName: "Aquarius" })],
      series: [],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Ranked Series",
        subtitle: "Best of 5",
        teams: [
          {
            id: 0,
            name: "Alpha",
            players: [{ discordId: "discord-alpha", discordName: "AlphaOne", gamertag: "AlphaTag", xboxId: null }],
          },
        ],
      },
    });

    const model = aModel(view);
    const pendingSeries = model.timeline.find(
      (item): item is Extract<(typeof model.timeline)[number], { type: "series" }> => item.type === "series",
    );
    const pendingSeriesId = pendingSeries?.series.id ?? null;
    const expandedEntryKeys = pendingSeriesId == null ? new Set<string>() : new Set([`series:${pendingSeriesId}`]);

    render(
      <IndividualTrackerViewer
        renderModel={model}
        connectionStatus="connected"
        expandedEntryKeys={expandedEntryKeys}
        entryStates={new Map()}
        canManage={true}
        refreshPending={false}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.getByText("Series is active and waiting for additional tracked matches.")).toBeInTheDocument();
  });

  it("renders reconnecting status in the badge for disconnected state", () => {
    const view = aFakeTrackerViewStateWith({ gamertag: "Spartan One" });

    renderViewer(view, "disconnected");

    expect(screen.getByText("Reconnecting")).toBeInTheDocument();
  });

  it("disables refresh when connection is disconnected", () => {
    const view = aFakeTrackerViewStateWith({ gamertag: "Spartan One", status: "active" });

    renderViewer(view, "disconnected");

    expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
    expect(screen.getByText(/Next update:\s*reconnecting/i)).toBeInTheDocument();
  });

  it("renders without crashing when timestamps are not valid dates", () => {
    const view = aFakeTrackerViewStateWith({
      gamertag: "Spartan One",
      lastUpdateTime: "",
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1", startTime: "not-a-date" })],
      series: [aFakeTrackerSeriesGroupWith({ matchIds: ["m-1"], title: "Bad Dates" })],
    });

    renderViewer(view);

    expect(screen.getByText("Spartan One Tracker")).toBeInTheDocument();
    expect(screen.getByText("Last update: unknown | Next update: unavailable")).toBeInTheDocument();
    expect(screen.getAllByText("unknown").length).toBeGreaterThan(0);
  });

  it("hides manage actions when management is unavailable", () => {
    const view = aFakeTrackerViewStateWith({ gamertag: "Spartan One" });

    renderViewer(view, "connected", false);

    expect(screen.queryByRole("button", { name: "Back to manager" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
  });

  it("renders a custom title suffix instead of Tracker when provided", () => {
    const view = aFakeTrackerViewStateWith({ gamertag: "Spartan One" });

    render(
      <IndividualTrackerViewer
        renderModel={aModel(view)}
        connectionStatus="connected"
        expandedEntryKeys={new Set()}
        entryStates={new Map()}
        canManage={false}
        refreshPending={false}
        titleSuffix="Match History"
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.getByText("Spartan One Match History")).toBeInTheDocument();
    expect(screen.queryByText("Spartan One Tracker")).not.toBeInTheDocument();
  });

  it("renders the title as an h1 by default", () => {
    const view = aFakeTrackerViewStateWith({ gamertag: "Spartan One" });

    renderViewer(view, "connected", true);

    expect(screen.getByRole("heading", { level: 1, name: "Spartan One Tracker" })).toBeInTheDocument();
  });

  it("renders the title as an h2 when titleTagName is set, for pages with their own page-level h1", () => {
    const view = aFakeTrackerViewStateWith({ gamertag: "Spartan One" });

    render(
      <IndividualTrackerViewer
        renderModel={aModel(view)}
        connectionStatus="connected"
        expandedEntryKeys={new Set()}
        entryStates={new Map()}
        canManage={false}
        refreshPending={false}
        titleTagName="h2"
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.getByRole("heading", { level: 2, name: "Spartan One Tracker" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 1 })).not.toBeInTheDocument();
  });

  it("does not show a 'new entries' banner for timeline growth when disableNewEntryTracking is set", () => {
    const view = aFakeTrackerViewStateWith({ matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" })] });

    const { rerender } = render(
      <IndividualTrackerViewer
        renderModel={aModel(view)}
        connectionStatus="connected"
        expandedEntryKeys={new Set()}
        entryStates={new Map()}
        canManage={false}
        refreshPending={false}
        disableNewEntryTracking={true}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    Object.defineProperty(window, "scrollY", { value: 300, configurable: true });
    window.dispatchEvent(new Event("scroll"));

    const grownView = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" }), aFakeTrackerMatchSummaryWith({ matchId: "m-2" })],
    });

    rerender(
      <IndividualTrackerViewer
        renderModel={aModel(grownView)}
        connectionStatus="connected"
        expandedEntryKeys={new Set()}
        entryStates={new Map()}
        canManage={false}
        refreshPending={false}
        disableNewEntryTracking={true}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.queryByText(/new\)/)).not.toBeInTheDocument();
  });

  it("shows a 'new entries' banner for timeline growth by default (live tracker behavior)", () => {
    const view = aFakeTrackerViewStateWith({ matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" })] });

    const { rerender } = render(
      <IndividualTrackerViewer
        renderModel={aModel(view)}
        connectionStatus="connected"
        expandedEntryKeys={new Set()}
        entryStates={new Map()}
        canManage={true}
        refreshPending={false}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    const newestMatchHeader = screen.getByRole("button", { name: /Match / });
    const newestEntry = newestMatchHeader.parentElement?.parentElement;
    if (newestEntry == null) {
      throw new Error("Expected the newest match entry to render");
    }

    const newestEntryBounds = vi
      .spyOn(newestEntry, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, -300, 100, 100));
    Object.defineProperty(window, "scrollY", { value: 300, configurable: true });
    window.dispatchEvent(new Event("scroll"));

    const grownView = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" }), aFakeTrackerMatchSummaryWith({ matchId: "m-2" })],
    });

    rerender(
      <IndividualTrackerViewer
        renderModel={aModel(grownView)}
        connectionStatus="connected"
        expandedEntryKeys={new Set()}
        entryStates={new Map()}
        canManage={true}
        refreshPending={false}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.getByText(/new\)/)).toBeInTheDocument();
    newestEntryBounds.mockRestore();
  });

  it("tracks the reachable latest position in unscaled scroll-root coordinates", () => {
    const scrollYDescriptor = Object.getOwnPropertyDescriptor(window, "scrollY");
    Object.defineProperty(window, "scrollY", { value: 300, configurable: true });
    const scrollRoot = document.createElement("div");
    Object.defineProperty(scrollRoot, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(scrollRoot, "scrollHeight", { configurable: true, value: 400 });
    const scrollRootRef = { current: scrollRoot };
    const view = aFakeTrackerViewStateWith({
      hasActiveSeries: false,
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "latest" })],
      series: [],
    });

    render(
      <IndividualTrackerViewer
        renderModel={aModel(view)}
        connectionStatus="connected"
        expandedEntryKeys={new Set()}
        entryStates={new Map()}
        canManage
        refreshPending={false}
        scrollRootRef={scrollRootRef}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();

    const latestMatchHeader = screen.getByRole("button", { name: /Match / });
    const latestEntry = latestMatchHeader.parentElement?.parentElement;
    if (latestEntry == null) {
      throw new Error("Expected the latest match entry to render");
    }
    const scrollRootBounds = vi
      .spyOn(scrollRoot, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 1920, 200));
    const latestEntryBounds = vi
      .spyOn(latestEntry, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 300, 100, 100));

    act(() => {
      scrollRoot.dispatchEvent(new Event("scroll"));
    });
    expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();

    latestEntryBounds.mockReturnValue(new DOMRect(0, 500, 100, 100));
    act(() => {
      scrollRoot.dispatchEvent(new Event("scroll"));
    });
    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();

    scrollRoot.scrollTop = 300;
    act(() => {
      scrollRoot.dispatchEvent(new Event("scroll"));
    });
    expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();
    scrollRootBounds.mockRestore();
    latestEntryBounds.mockRestore();

    if (scrollYDescriptor === undefined) {
      Reflect.deleteProperty(window, "scrollY");
    } else {
      Object.defineProperty(window, "scrollY", scrollYDescriptor);
    }
  });

  it("uses the newest timeline entry for jump and near-latest tracking", async () => {
    const user = userEvent.setup();
    const scrollYDescriptor = Object.getOwnPropertyDescriptor(window, "scrollY");
    const scrollHeightDescriptor = Object.getOwnPropertyDescriptor(document.documentElement, "scrollHeight");
    Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
    Object.defineProperty(document.documentElement, "scrollHeight", {
      value: window.innerHeight + 1000,
      configurable: true,
    });
    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    const scrolledElements: HTMLElement[] = [];
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: function (this: HTMLElement): void {
        scrolledElements.push(this);
      },
    });

    const olderOutcome = aFakeTrackerSeriesGroupWith({
      id: "older-empty",
      matchIds: [],
      sourceOutcome: "stopped",
      sourceStartedAt: "2024-01-01T10:15:04.5Z",
    });
    const newestMatch = aFakeTrackerMatchSummaryWith({
      matchId: "newest",
      mapName: "Newest",
      startTime: "2024-01-01T10:15:04.550Z",
    });
    const initialView = aFakeTrackerViewStateWith({
      matches: [newestMatch],
      series: [olderOutcome],
    });
    const { rerender } = render(
      <IndividualTrackerViewer
        renderModel={aModel(initialView)}
        connectionStatus="connected"
        expandedEntryKeys={new Set()}
        entryStates={new Map()}
        canManage={true}
        refreshPending={false}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    const newestMatchHeader = screen.getByRole("button", { name: /Match .*Newest/ });
    const newestEntry = newestMatchHeader.parentElement?.parentElement;
    if (newestEntry == null) {
      throw new Error("Expected the newest match entry to render");
    }

    const newestEntryBounds = vi
      .spyOn(newestEntry, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 300, 100, 100));
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });

    await user.click(screen.getByRole("button", { name: "Jump to latest" }));
    expect(scrolledElements).toEqual([newestEntry]);

    newestEntryBounds.mockReturnValue(new DOMRect(0, -300, 100, 100));
    Object.defineProperty(window, "scrollY", { value: 600, configurable: true });
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });

    const middleOutcome = aFakeTrackerSeriesGroupWith({
      id: "middle-empty",
      matchIds: [],
      sourceOutcome: "stopped",
      sourceStartedAt: "2024-01-01T10:15:04.525Z",
    });
    const grownView = aFakeTrackerViewStateWith({
      matches: [newestMatch],
      series: [olderOutcome, middleOutcome],
    });
    rerender(
      <IndividualTrackerViewer
        renderModel={aModel(grownView)}
        connectionStatus="connected"
        expandedEntryKeys={new Set()}
        entryStates={new Map()}
        canManage={true}
        refreshPending={false}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.getByRole("button", { name: "Jump to latest (1 new)" })).toBeInTheDocument();
    expect(scrolledElements).toEqual([newestEntry]);
    newestEntryBounds.mockRestore();

    if (scrollIntoViewDescriptor === undefined) {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    } else {
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollIntoViewDescriptor);
    }

    if (scrollYDescriptor === undefined) {
      Reflect.deleteProperty(window, "scrollY");
    } else {
      Object.defineProperty(window, "scrollY", scrollYDescriptor);
    }

    if (scrollHeightDescriptor === undefined) {
      Reflect.deleteProperty(document.documentElement, "scrollHeight");
    } else {
      Object.defineProperty(document.documentElement, "scrollHeight", scrollHeightDescriptor);
    }
  });

  it("hides the status/live badges when showStatusBadge is false", () => {
    const view = aFakeTrackerViewStateWith({ gamertag: "Spartan One", isLive: true });

    render(
      <IndividualTrackerViewer
        renderModel={aModel(view)}
        connectionStatus="connected"
        expandedEntryKeys={new Set()}
        entryStates={new Map()}
        canManage={false}
        refreshPending={false}
        showStatusBadge={false}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.queryByText("Active")).not.toBeInTheDocument();
    expect(screen.queryByText("Live")).not.toBeInTheDocument();
  });

  it("renders a Load more button when hasMore is true and calls onLoadMore on click", async () => {
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" })],
    });
    const onLoadMore = vi.fn<() => void>();
    const user = userEvent.setup();

    render(
      <IndividualTrackerViewer
        renderModel={aModel(view)}
        connectionStatus="connected"
        expandedEntryKeys={new Set()}
        entryStates={new Map()}
        canManage={false}
        refreshPending={false}
        hasMore={true}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
        onLoadMore={onLoadMore}
      />,
    );

    const loadMoreButton = screen.getByRole("button", { name: "Load more" });
    await user.click(loadMoreButton);

    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("does not render a Load more button when hasMore is not set", () => {
    const view = aFakeTrackerViewStateWith({ matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" })] });

    renderViewer(view);

    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("does not render a Load more button when hasMore is true but onLoadMore is not provided", () => {
    const view = aFakeTrackerViewStateWith({ matches: [aFakeTrackerMatchSummaryWith({ matchId: "m-1" })] });

    render(
      <IndividualTrackerViewer
        renderModel={aModel(view)}
        connectionStatus="connected"
        expandedEntryKeys={new Set()}
        entryStates={new Map()}
        canManage={false}
        refreshPending={false}
        hasMore={true}
        onToggleEntry={() => undefined}
        onBackToManage={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });
});

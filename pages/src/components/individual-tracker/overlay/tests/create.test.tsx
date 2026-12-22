import "@testing-library/jest-dom/vitest";

import type React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  aFakeMatchDetailWith,
  aFakeSeriesDetailResponseWith,
} from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import { aFakeMatchStatsWith } from "../../../../controllers/stats/fakes/data";
import { aFakeHaloClientWith } from "../../../../services/fakes/halo-client.fake";
import {
  aFakeTrackerMatchSummaryWith,
  aFakeTrackerSeriesGroupWith,
  aFakeTrackerViewStateWith,
  aFakeIndividualTrackerViewServiceWith,
} from "../../../../services/individual-tracker/fakes/view.fake";
import { aFakeMatchAnalyticsServiceWith } from "../../../../services/stats/fakes/match-analytics.fake";
import { aFakeSeriesMatchesServiceWith } from "../../../../services/series-matches/fakes/series-matches.fake";
import { createIndividualTrackerOverlayPage } from "../create";
import type { MatchDetailsState } from "../../viewer/types";

vi.mock("../individual-tracker-overlay", () => ({
  IndividualTrackerOverlay: (props: {
    viewModel: {
      tickerMatchGroups: readonly { label: string; rows: readonly { name: string | null }[] }[];
    };
    isPanelOpen: boolean;
    matchesLength: number;
    selectedMatchId: string | null;
    selectedSeriesId: string | null;
    matchStatsPanelState: MatchDetailsState | null;
    seriesStatsPanelState: { status: string } | null;
    onSelectMatch: (matchId: string) => void;
    onSelectSeries: (seriesId: string) => void;
    onDeselect: () => void;
  }): React.ReactElement => {
    return (
      <div>
        <div data-testid="has-view-model">yes</div>
        <div data-testid="panel-open">{props.isPanelOpen ? "yes" : "no"}</div>
        <div data-testid="matches-length">{props.matchesLength.toString()}</div>
        <div data-testid="selected-match">{props.selectedMatchId ?? "none"}</div>
        <div data-testid="selected-series">{props.selectedSeriesId ?? "none"}</div>
        <div data-testid="panel-state">{props.matchStatsPanelState?.status ?? "none"}</div>
        <div data-testid="panel-colors">
          {props.matchStatsPanelState?.status === "loaded"
            ? [props.matchStatsPanelState.teamColors?.[7]?.id, props.matchStatsPanelState.teamColors?.[19]?.id].join(
                ",",
              )
            : ""}
        </div>
        <div data-testid="ticker-players">
          {props.viewModel.tickerMatchGroups.flatMap((group) => group.rows.map((row) => row.name)).join(",")}
        </div>
        <div data-testid="ticker-data">{JSON.stringify(props.viewModel.tickerMatchGroups)}</div>
        <button
          type="button"
          onClick={(): void => {
            props.onSelectMatch("match-1");
          }}
        >
          select
        </button>
        <button type="button" onClick={props.onDeselect}>
          deselect
        </button>
      </div>
    );
  },
}));

describe("IndividualTrackerOverlayPage", () => {
  afterEach(() => {
    cleanup();
  });

  it("updates an open match panel when local series colors change", async () => {
    const matches = ["match-1", "match-2"].map((matchId) => aFakeMatchDetailWith({ matchId }));
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    vi.spyOn(seriesMatchesService, "getSeriesDetail").mockResolvedValue(
      aFakeSeriesDetailResponseWith({
        seriesId: "s1",
        matches: {
          matchIds: matches.map((match) => match.matchId),
          results: matches.map((detail) => ({ status: "resolved", matchId: detail.matchId, detail })),
        },
      }),
    );
    const teams = [
      {
        id: 8,
        name: "Alpha",
        color: "jade" as const,
        players: [{ xboxId: "9876543210", discordId: null, discordName: null, gamertag: null }],
      },
      {
        id: 9,
        name: "Beta",
        color: "cerise" as const,
        players: [{ xboxId: "1234567890", discordId: null, discordName: null, gamertag: null }],
      },
    ];
    const view = aFakeTrackerViewStateWith({
      trackerId: "tracker-1",
      matches: matches.map((match) => aFakeTrackerMatchSummaryWith({ matchId: match.matchId })),
      series: [{ ...aFakeTrackerSeriesGroupWith({ id: "s1", matchIds: ["match-1", "match-2"] }), teams }],
    });
    const Page = createIndividualTrackerOverlayPage({
      individualTrackerViewService: aFakeIndividualTrackerViewServiceWith(),
      matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
      seriesMatchesService,
      haloClient: aFakeHaloClientWith(),
    });
    const { rerender } = render(<Page trackerId="tracker-1" externalView={view} />);
    await screen.findByText("select");
    await userEvent.click(screen.getByText("select"));
    await waitFor(() => {
      expect(screen.getByTestId("panel-colors")).toHaveTextContent("cerise,jade");
    });
    rerender(
      <Page
        trackerId="tracker-1"
        externalView={{
          ...view,
          series: [{ ...view.series[0], teams: [{ ...teams[0], color: "mint" }, teams[1]] }],
        }}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("panel-colors")).toHaveTextContent("cerise,mint");
    });
  });

  it("loads match stats on select and reuses cached state", async () => {
    const individualTrackerViewService = aFakeIndividualTrackerViewServiceWith({
      view: {
        ...aFakeTrackerViewStateWith({
          trackerId: "tracker-1",
          gamertag: "Spartan One",
          status: "active",
          matches: [aFakeTrackerMatchSummaryWith({ matchId: "match-1" })],
        }),
        streamerSettings: { styleFlags: { matchmakingMyStatsOnly: true, medalRarityFilter: [0] } },
      },
    });

    const getMatchStats = vi.fn(async (): Promise<ReturnType<typeof aFakeMatchStatsWith>> =>
      Promise.resolve(aFakeMatchStatsWith({ MatchId: "match-1" })),
    );
    const getUsers = vi.fn(async (xuids: string[]) =>
      Promise.resolve(
        xuids.map((xuid) => ({
          xuid,
          gamertag: xuid,
          gamerpic: { small: "", medium: "", large: "", xlarge: "" },
        })),
      ),
    );
    const haloClient = aFakeHaloClientWith({ getMatchStats, getUsers });

    const matchAnalyticsService = aFakeMatchAnalyticsServiceWith();
    const getBatchMatchAnalytics = vi.spyOn(matchAnalyticsService, "getBatchMatchAnalytics");
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const getMatchDetails = vi.spyOn(seriesMatchesService, "getMatchDetails");
    const IndividualTrackerOverlayPage = createIndividualTrackerOverlayPage({
      individualTrackerViewService,
      matchAnalyticsService,
      seriesMatchesService,
      haloClient,
    });

    render(<IndividualTrackerOverlayPage trackerId="tracker-1" />);

    await waitFor(() => {
      expect(screen.getByText("select")).toBeInTheDocument();
      expect(screen.getByTestId("ticker-players")).toHaveTextContent("Spartan One");
      expect(screen.getByTestId("ticker-data")).toHaveTextContent("Kills");
      expect(screen.getByTestId("ticker-data")).toHaveTextContent("Double Kill");
      expect(screen.getByTestId("ticker-data")).not.toHaveTextContent('"type":"team"');
    });

    await userEvent.click(screen.getByText("select"));

    await waitFor(() => {
      expect(screen.getByTestId("has-view-model")).toHaveTextContent("yes");
      expect(screen.getByTestId("selected-match")).toHaveTextContent("match-1");
      expect(screen.getByTestId("panel-open")).toHaveTextContent("yes");
      expect(screen.getByTestId("panel-state")).toHaveTextContent("loaded");
    });

    await userEvent.click(screen.getByText("deselect"));
    await userEvent.click(screen.getByText("select"));

    await waitFor(() => {
      expect(screen.getByTestId("selected-match")).toHaveTextContent("match-1");
      expect(screen.getByTestId("panel-open")).toHaveTextContent("yes");
      expect(screen.getByTestId("panel-state")).toHaveTextContent("loaded");
    });

    expect(getMatchStats).not.toHaveBeenCalled();
    expect(getMatchDetails).toHaveBeenCalledTimes(1);
    expect(getMatchDetails).toHaveBeenCalledWith(["match-1"], "tracker-1");
    expect(getBatchMatchAnalytics).toHaveBeenCalledTimes(1);
  });

  it("maps failed match load to error states", async () => {
    const individualTrackerViewService = aFakeIndividualTrackerViewServiceWith({
      view: aFakeTrackerViewStateWith({
        trackerId: "tracker-1",
        status: "active",
        matches: [aFakeTrackerMatchSummaryWith({ matchId: "match-1" })],
      }),
    });

    const haloClient = aFakeHaloClientWith();
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    vi.spyOn(seriesMatchesService, "getMatchDetails").mockRejectedValue(new Error("boom"));
    const IndividualTrackerOverlayPage = createIndividualTrackerOverlayPage({
      individualTrackerViewService,
      matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
      seriesMatchesService,
      haloClient,
    });

    render(<IndividualTrackerOverlayPage trackerId="tracker-1" />);

    await waitFor(() => {
      expect(screen.getByText("select")).toBeInTheDocument();
    });

    await userEvent.click(screen.getByText("select"));

    await waitFor(() => {
      expect(screen.getByTestId("selected-match")).toHaveTextContent("match-1");
      expect(screen.getByTestId("panel-open")).toHaveTextContent("yes");
      expect(screen.getByTestId("panel-state")).toHaveTextContent("error");
    });
  });

  it("loads again after tracker id changes", async () => {
    const individualTrackerViewService = aFakeIndividualTrackerViewServiceWith({
      view: aFakeTrackerViewStateWith({
        trackerId: "tracker-1",
        status: "active",
        matches: [aFakeTrackerMatchSummaryWith({ matchId: "match-1" })],
      }),
    });

    const getMatchStats = vi.fn(async (): Promise<ReturnType<typeof aFakeMatchStatsWith>> =>
      Promise.resolve(aFakeMatchStatsWith({ MatchId: "match-1" })),
    );
    const haloClient = aFakeHaloClientWith({ getMatchStats });
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const getMatchDetails = vi.spyOn(seriesMatchesService, "getMatchDetails");
    const IndividualTrackerOverlayPage = createIndividualTrackerOverlayPage({
      individualTrackerViewService,
      matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
      seriesMatchesService,
      haloClient,
    });

    const { rerender } = render(<IndividualTrackerOverlayPage trackerId="tracker-1" />);

    await waitFor(() => {
      expect(screen.getByText("select")).toBeInTheDocument();
    });

    await userEvent.click(screen.getByText("select"));

    await waitFor(() => {
      expect(screen.getByTestId("panel-open")).toHaveTextContent("yes");
      expect(screen.getByTestId("panel-state")).toHaveTextContent("loaded");
    });

    rerender(
      <IndividualTrackerOverlayPage
        trackerId="tracker-2"
        externalView={aFakeTrackerViewStateWith({
          trackerId: "tracker-2",
          status: "active",
          matches: [aFakeTrackerMatchSummaryWith({ matchId: "match-1" })],
        })}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("select")).toBeInTheDocument();
    });

    await userEvent.click(screen.getByText("select"));

    await waitFor(() => {
      expect(screen.getByTestId("panel-open")).toHaveTextContent("yes");
      expect(screen.getByTestId("panel-state")).toHaveTextContent("loaded");
    });

    expect(getMatchStats).not.toHaveBeenCalled();
    expect(getMatchDetails).toHaveBeenCalledTimes(2);
    expect(getMatchDetails).toHaveBeenLastCalledWith(["match-1"], "tracker-2");
  });

  it("loads match stats after remounting the created component", async () => {
    const individualTrackerViewService = aFakeIndividualTrackerViewServiceWith({
      view: aFakeTrackerViewStateWith({
        trackerId: "tracker-1",
        status: "active",
        matches: [aFakeTrackerMatchSummaryWith({ matchId: "match-1" })],
      }),
    });
    const getMatchStats = vi.fn(async (): Promise<ReturnType<typeof aFakeMatchStatsWith>> =>
      Promise.resolve(aFakeMatchStatsWith({ MatchId: "match-1" })),
    );
    const haloClient = aFakeHaloClientWith({ getMatchStats });
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const getMatchDetails = vi.spyOn(seriesMatchesService, "getMatchDetails");
    const IndividualTrackerOverlayPage = createIndividualTrackerOverlayPage({
      individualTrackerViewService,
      matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
      seriesMatchesService,
      haloClient,
    });

    const { rerender } = render(<IndividualTrackerOverlayPage key="first" trackerId="tracker-1" />);

    await waitFor(() => {
      expect(screen.getByText("select")).toBeInTheDocument();
    });

    await userEvent.click(screen.getByText("select"));

    await waitFor(() => {
      expect(screen.getByTestId("panel-state")).toHaveTextContent("loaded");
    });

    rerender(<IndividualTrackerOverlayPage key="second" trackerId="tracker-1" />);

    await waitFor(() => {
      expect(screen.getByText("select")).toBeInTheDocument();
    });

    await userEvent.click(screen.getByText("select"));

    await waitFor(() => {
      expect(screen.getByTestId("panel-state")).toHaveTextContent("loaded");
    });

    expect(getMatchStats).not.toHaveBeenCalled();
    expect(getMatchDetails).toHaveBeenCalledTimes(2);
  });
});

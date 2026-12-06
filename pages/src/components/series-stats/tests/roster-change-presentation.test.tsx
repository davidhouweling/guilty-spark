import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import type { SeriesDetailResponse } from "@guilty-spark/shared/contracts/stats/detail";
import {
  aFakeMatchDetailWith,
  aFakeSeriesDetailResponseWith,
  aFakeSeriesPlayerWith,
  aFakeSeriesTeamWith,
} from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import { aFakePlayerWith, aFakeTeamWith } from "@guilty-spark/shared/contracts/stats/fakes/detail-primitives.fake";
import { StatsDetailController } from "../../../controllers/stats/stats-detail-controller";
import { DEFAULT_ALL_SETTINGS } from "../../live-tracker/settings/types";
import { ArchiveSeriesOverlayPresenter } from "../../discord-series-stats/archive-series-overlay-presenter";
import { createSeriesStatsContent } from "../create";
import { SeriesDetailStatsViewModelPresenter } from "../series-detail-stats-view-model-presenter";

afterEach(cleanup);

vi.mock("../../stats/score-progression/create", () => ({
  createScoreProgression: (): (() => ReactNode) => (): ReactNode => <div>Chart</div>,
}));
vi.mock("../../icons/team-icon", () => ({
  TeamIcon: ({ teamId }: { teamId: number }): ReactNode => <div>Team {teamId.toString()}</div>,
}));
vi.mock("../../icons/medal-icon", () => ({
  MedalIcon: ({ medalName }: { medalName: string }): ReactNode => <div>{medalName}</div>,
}));

function responseWithChanges(): SeriesDetailResponse {
  const first = aFakeMatchDetailWith({
    matchId: "first",
    players: [aFakePlayerWith({ xuid: undefined, playerId: "xuid(1)", gamertag: "Departed" })],
    teams: [aFakeTeamWith({ matchTeamId: 7, seriesTeamId: 42, name: "Alpha" })],
    teamCount: 1,
  });
  const second = aFakeMatchDetailWith({
    matchId: "second",
    players: [aFakePlayerWith({ xuid: "2", playerId: "xuid(2)", gamertag: "Arrived" })],
    teams: [aFakeTeamWith({ matchTeamId: 19, seriesTeamId: 42, name: "Alpha" })],
    teamCount: 1,
  });
  return aFakeSeriesDetailResponseWith({
    matches: {
      matchIds: ["second", "first"],
      results: [second, first].map((detail) => ({ status: "resolved", matchId: detail.matchId, detail })),
    },
    aggregation: {
      status: "resolved",
      gamesPlayed: 2,
      completedGameCount: 2,
      teams: [aFakeSeriesTeamWith({ seriesTeamId: 42, name: "Alpha" })],
      players: [aFakeSeriesPlayerWith({ xuid: "2", playerId: "xuid(2)", gamertag: "Aggregated name" })],
    },
    rosterChanges: {
      status: "available",
      intervals: [
        {
          status: "available",
          beforeMatchId: "first",
          afterMatchId: "second",
          afterEndTime: "2025-01-01T00:01:00Z",
          beforeStartTime: "2025-01-01T00:02:00Z",
          changes: [{ seriesTeamId: 42, removedXuids: ["1"], addedXuids: ["2"], confidence: "strong" }],
        },
      ],
    },
  });
}

function notices(response: SeriesDetailResponse): readonly string[] {
  const presenter = new SeriesDetailStatsViewModelPresenter(new StatsDetailController());
  return presenter.present(response).matchDetails.flatMap((detail) => detail.rosterNotices ?? []);
}

describe("series roster notices", () => {
  it("uses series identity across side swaps and names from aggregation and match details", () => {
    expect(notices(responseWithChanges())).toEqual([
      "Roster change between matches 2 and 1 (Alpha): Aggregated name subbed in for Departed",
    ]);
  });

  it("labels uncertain changes inferred and uses unknown fallbacks without aggregation", () => {
    const response = responseWithChanges();
    response.aggregation = { status: "unavailable", reason: "incomplete-matches" };
    response.rosterChanges = {
      status: "available",
      intervals: [
        {
          status: "available",
          beforeMatchId: "first",
          afterMatchId: "second",
          afterEndTime: "2025-01-01T00:01:00Z",
          beforeStartTime: "2025-01-01T00:02:00Z",
          changes: [{ seriesTeamId: 42, removedXuids: ["99"], addedXuids: ["2"], confidence: "inferred" }],
        },
      ],
    };
    expect(notices(response)).toEqual([
      "Inferred roster change between matches 2 and 1 (Unknown team): Left: Unknown player; Joined: Arrived",
    ]);
  });

  it("groups multiple changes and cross-team moves without claiming direct pairings", () => {
    const response = responseWithChanges();
    response.rosterChanges = {
      status: "available",
      intervals: [
        {
          status: "available",
          beforeMatchId: "first",
          afterMatchId: "second",
          afterEndTime: "2025-01-01T00:01:00Z",
          beforeStartTime: "2025-01-01T00:02:00Z",
          changes: [
            { seriesTeamId: 42, removedXuids: ["1", "3"], addedXuids: ["2", "4"], confidence: "inferred" },
            { seriesTeamId: 7, removedXuids: ["2"], addedXuids: ["1"], confidence: "inferred" },
          ],
        },
      ],
    };
    expect(notices(response)).toEqual([
      "Inferred roster change between matches 2 and 1 (Alpha): Left: Departed, Unknown player; Joined: Aggregated name, Unknown player",
      "Inferred roster change between matches 2 and 1 (Unknown team): Left: Aggregated name; Joined: Departed",
    ]);
  });

  it("retains old behavior for absent or unavailable evidence and ignores unavailable intervals", () => {
    const response = responseWithChanges();
    delete response.rosterChanges;
    expect(notices(response)).toEqual([]);
    response.rosterChanges = { status: "unavailable" };
    expect(notices(response)).toEqual([]);
    response.rosterChanges = {
      status: "available",
      intervals: [{ status: "unavailable", beforeMatchId: "first", afterMatchId: "second" }],
    };
    expect(notices(response)).toEqual([]);
  });

  it("shows each interval once for duplicate requested matches", () => {
    const response = responseWithChanges();
    response.matches.matchIds.push("second");
    const [result] = response.matches.results;
    response.matches.results.push(Preconditions.checkExists(result));
    expect(notices(response)).toHaveLength(1);
  });

  it("keeps notices on archive overlay series and selected match panels", () => {
    const response = responseWithChanges();
    const controller = new StatsDetailController();
    const series = new SeriesDetailStatsViewModelPresenter(controller).present(response);
    const overlay = new ArchiveSeriesOverlayPresenter(controller).present(
      response,
      series,
      DEFAULT_ALL_SETTINGS,
      [],
      true,
    );
    const match = overlay.tabs.find((tab) => tab.type === "match" && tab.matchId === "second");
    const panel = overlay.panelsByTabIndex.get(Preconditions.checkExists(match).index);
    expect(overlay.seriesPanel.matchDetails[0]?.rosterNotices).toHaveLength(1);
    expect(panel?.matchDetails[0]?.rosterNotices).toHaveLength(1);
  });

  it("renders notices at the later match and can retain live recorded framing without derived notices", () => {
    const Content = createSeriesStatsContent();
    const props = {
      data: responseWithChanges(),
      analyticsByMatchId: new Map(),
      showSeriesTitle: false,
      showSeriesOverview: false,
      noGutter: true,
      wide: true,
      onAnalyticsTabSelected: vi.fn(),
      beforeMatchContent: new Map([["second", <p key="recorded">Recorded substitution</p>]]),
    };
    const { rerender } = render(<Content {...props} showRosterNotices={false} />);
    expect(screen.getByText("Recorded substitution")).toBeInTheDocument();
    expect(screen.queryByText(/Roster change between matches/)).not.toBeInTheDocument();
    rerender(<Content {...props} beforeMatchContent={undefined} />);
    const notice = screen.getByText(/Roster change between matches/);
    const later = Preconditions.checkExists(document.getElementById("second"));
    expect(notice.compareDocumentPosition(later)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    rerender(<Content {...props} data={{ ...props.data, rosterChanges: undefined }} />);
    expect(screen.queryByText(/Roster change between matches/)).not.toBeInTheDocument();
  });
});

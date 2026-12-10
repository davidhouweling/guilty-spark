import "@testing-library/jest-dom/vitest";

import { describe, expect, it, vi, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, cleanup, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type {
  LiveTrackerMatchSummary,
  LiveTrackerMessage,
  LiveTrackerStateMessage,
} from "@guilty-spark/shared/live-tracker/types";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { aFakePlayerAssociationDataWith } from "@guilty-spark/shared/live-tracker/fakes/data";
import {
  aFakeMatchDetailWith,
  aFakeSeriesDetailResponseWith,
  aFakeSeriesTeamWith,
} from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import {
  aFakePlayerWith,
  aFakePlayerTeamStatsWith,
  aFakeTeamWith,
} from "@guilty-spark/shared/contracts/stats/fakes/detail-primitives.fake";
import { gameModeIconSrcForModeName } from "../../individual-tracker/game-mode-icon";
import type {
  LiveTrackerConnection,
  LiveTrackerStatusListener,
  SteppableLiveTrackerConnection,
} from "../../../services/live-tracker/types";
import { aFakeLiveTrackerScenarioWith } from "../../../services/live-tracker/fakes/scenario";
import { aFakeLiveTrackerServiceWith } from "../../../services/live-tracker/fakes/live-tracker.fake";
import {
  aFakeCtfMatchAnalyticsWith,
  aFakeMatchAnalyticsServiceWith,
} from "../../../services/stats/fakes/match-analytics.fake";
import { aFakeSeriesMatchesServiceWith } from "../../../services/series-matches/fakes/series-matches.fake";
import type { SeriesMatchesService } from "../../../services/series-matches/types";
import {
  aFakeLivePreSeriesResponseWith,
  aFakeLivePreSeriesServiceWith,
} from "../../../services/live-pre-series/fakes/live-pre-series.fake";
import type { LivePreSeriesService } from "../../../services/live-pre-series/types";
import { createLiveTracker } from "../create";
import pendingMatchStyles from "../live-match-details-pending.module.css";
import containerStyles from "../../container/container.module.css";

vi.mock("../../icons/team-icon", () => ({
  TeamIcon: (): React.ReactNode => <div data-testid="team-icon">Team</div>,
}));

vi.mock("../../scrolling-content/scrolling-content", () => ({
  ScrollingContent: ({
    children,
    onScrollComplete,
  }: {
    children: React.ReactNode;
    onScrollComplete?: (() => void) | undefined;
  }): React.ReactNode => (
    <div>
      {children}
      <button onClick={onScrollComplete}>Finish ticker row</button>
    </div>
  ),
}));

function isSteppableLiveTrackerConnection(
  connection: LiveTrackerConnection,
): connection is SteppableLiveTrackerConnection {
  return "step" in connection && typeof connection.step === "function";
}

function aMatchSummary(matchId: string): LiveTrackerMatchSummary {
  return {
    matchId,
    gameTypeAndMap: "Slayer: Aquarius",
    gameType: "Slayer",
    gameMap: "Aquarius",
    gameMapThumbnailUrl: "data:,",
    duration: "10m 0s",
    gameScore: "50:49",
    gameSubScore: null,
    startTime: "2024-12-31T23:50:00.000Z",
    endTime: "2025-01-01T00:00:00.000Z",
    playerXuidToGametag: {},
  };
}

function aStateMessage(matchIds: readonly string[], rawMatchIds: readonly string[] = []): LiveTrackerStateMessage {
  return {
    type: "state",
    timestamp: "2025-01-01T00:00:00.000Z",
    data: {
      type: "neatqueue",
      guildId: "1",
      guildIcon: null,
      guildName: "Guild 1",
      channelId: "2",
      queueNumber: 3,
      status: "active",
      lastUpdateTime: "2025-01-01T00:00:00.000Z",
      players: [
        { id: "team-1-player", discordUsername: "Team 1 player" },
        { id: "team-2-player", discordUsername: "Team 2 player" },
      ],
      teams: [
        { name: "Team 1", playerIds: ["team-1-player"] },
        { name: "Team 2", playerIds: ["team-2-player"] },
      ],
      substitutions: [],
      matchSummaries: matchIds.map(aMatchSummary),
      rawMatches: Object.fromEntries(
        rawMatchIds.map((id) => [id, { MatchId: id, Teams: [], Players: [], MatchInfo: {} }]),
      ),
      seriesScore: "0:0",
      configuredScores: null,
      playersAssociationData: {},
    },
  };
}

async function renderLiveTrackerWith(
  stateMessage: LiveTrackerStateMessage,
  analyticsService = aFakeMatchAnalyticsServiceWith(),
  search = "?server=1&queue=3",
  options: {
    readonly additionalMessages?: readonly LiveTrackerMessage[];
    readonly seriesMatchesService?: SeriesMatchesService;
    readonly livePreSeriesService?: LivePreSeriesService;
    readonly pathname?: string;
  } = {},
): Promise<SteppableLiveTrackerConnection> {
  window.history.pushState({}, "", `${options.pathname ?? "/tracker"}${search}`);

  const scenario = aFakeLiveTrackerScenarioWith({
    intervalMs: 10,
    frames: [stateMessage, ...(options.additionalMessages ?? [])],
  });
  const liveTrackerService = aFakeLiveTrackerServiceWith({ scenario, mode: "manual" });
  const connection = await liveTrackerService.connect({ type: "team" as const, guildId: "1", queueNumber: "3" });
  vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
  const LiveTracker = createLiveTracker({
    liveTrackerService,
    matchAnalyticsService: analyticsService,
    seriesMatchesService: options.seriesMatchesService ?? aFakeSeriesMatchesServiceWith(),
    livePreSeriesService: options.livePreSeriesService ?? aFakeLivePreSeriesServiceWith(),
    identity:
      options.pathname?.startsWith("/stats/") === true ? { type: "team", guildId: "1", queueNumber: "3" } : undefined,
  });

  render(<LiveTracker />);
  await waitFor(() => {
    expect(screen.getByText("Connecting...")).toBeInTheDocument();
  });

  if (!isSteppableLiveTrackerConnection(connection)) {
    throw new Error("Expected steppable fake connection in manual mode");
  }
  return connection;
}

function mockScrollIntoView(): { scroll: ReturnType<typeof vi.fn<Element["scrollIntoView"]>>; restore: () => void } {
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  const scroll = vi.fn<Element["scrollIntoView"]>();
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: scroll });
  return {
    scroll,
    restore: (): void => {
      if (descriptor == null) {
        Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      } else {
        Object.defineProperty(Element.prototype, "scrollIntoView", descriptor);
      }
    },
  };
}
describe("LiveTracker", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it.each(["/tracker", "/stats/discord/1/3"])(
    "restores an initial match anchor once after preceding details settle in %s",
    async (pathname) => {
      const { scroll, restore } = mockScrollIntoView();
      try {
        const service = aFakeSeriesMatchesServiceWith();
        vi.spyOn(service, "getMatchCore").mockImplementation(async () => new Promise(vi.fn()));
        const response = aFakeSeriesDetailResponseWith({
          matches: {
            matchIds: ["m1", "m2"],
            results: ["m1", "m2"].map((matchId) => ({
              status: "resolved",
              matchId,
              detail: aFakeMatchDetailWith({ matchId }),
            })),
          },
        });
        let releaseDetails: ((value: typeof response) => void) | undefined;
        vi.spyOn(service, "getSeriesDetail").mockImplementation(
          async () =>
            new Promise((resolve) => {
              releaseDetails = resolve;
            }),
        );
        const connection = await renderLiveTrackerWith(
          aStateMessage(["m1", "m2"]),
          undefined,
          pathname === "/tracker" ? "?server=1&queue=3&viewMode=wide#m2" : "?viewMode=wide#m2",
          { pathname, seriesMatchesService: service },
        );
        connection.step();
        await screen.findByRole("heading", { name: "Match 2: Slayer: Aquarius" });
        const anchor = Preconditions.checkExists(document.getElementById("m2"));
        expect(scroll).not.toHaveBeenCalled();
        expect(
          within(screen.getByRole("list", { name: "Series score tiles" })).getAllByRole("link")[1],
        ).toHaveAttribute("href", "#m2");
        act(() => {
          Preconditions.checkExists(releaseDetails)(response);
        });
        await screen.findByRole("heading", { name: "Series Totals" });
        await waitFor(() => {
          expect(within(anchor).getByRole("table", { name: "Player statistics" })).toBeInTheDocument();
        });
        expect(document.getElementById("m2")).toBe(anchor);
        expect(document.querySelectorAll('[id="m2"]')).toHaveLength(1);
        expect(scroll).toHaveBeenCalledOnce();
        expect(scroll.mock.instances[0]).toBe(anchor);
        expect(scroll).toHaveBeenCalledWith({ block: "start", behavior: "instant" });
      } finally {
        restore();
      }
    },
  );

  it("waits for a preceding core when full details are unavailable", async () => {
    const { scroll, restore } = mockScrollIntoView();
    try {
      const service = aFakeSeriesMatchesServiceWith();
      const core = await service.getMatchCore("m1");
      let releaseCore: ((value: typeof core) => void) | undefined;
      vi.spyOn(service, "getMatchCore").mockImplementation(
        async () =>
          new Promise((resolve) => {
            releaseCore = resolve;
          }),
      );
      vi.spyOn(service, "getSeriesDetail").mockResolvedValue(
        aFakeSeriesDetailResponseWith({
          aggregation: { status: "unavailable", reason: "incomplete-matches" },
          matches: {
            matchIds: ["m1", "m2"],
            results: [
              { status: "unavailable", matchId: "m1", reason: "fetch-failed" },
              { status: "resolved", matchId: "m2", detail: aFakeMatchDetailWith({ matchId: "m2" }) },
            ],
          },
        }),
      );
      const connection = await renderLiveTrackerWith(
        aStateMessage(["m1", "m2"]),
        undefined,
        "?server=1&queue=3&viewMode=wide#m2",
        { seriesMatchesService: service },
      );
      connection.step();
      await screen.findByText("Unable to load some match details");
      expect(scroll).not.toHaveBeenCalled();
      act(() => {
        Preconditions.checkExists(releaseCore)(core);
      });
      await waitFor(() => {
        expect(scroll).toHaveBeenCalledOnce();
      });
      expect(scroll.mock.instances[0]).toBe(document.getElementById("m2"));
    } finally {
      restore();
    }
  });

  it("treats failed preceding requests as settled", async () => {
    const { scroll, restore } = mockScrollIntoView();
    try {
      const service = aFakeSeriesMatchesServiceWith();
      vi.spyOn(service, "getSeriesDetail").mockRejectedValue(new Error("details failed"));
      vi.spyOn(service, "getMatchCore").mockRejectedValue(new Error("core failed"));
      const connection = await renderLiveTrackerWith(
        aStateMessage(["m1", "m2"]),
        undefined,
        "?server=1&queue=3&viewMode=wide#m2",
        { seriesMatchesService: service },
      );
      connection.step();
      await screen.findByText("details failed");
      await waitFor(() => {
        expect(scroll).toHaveBeenCalledOnce();
      });
      expect(scroll.mock.instances[0]).toBe(document.getElementById("m2"));
    } finally {
      restore();
    }
  });

  it.each([
    ["before", false],
    ["before", true],
    ["after", false],
    ["after", true],
  ])("handles a target arriving %s the deadline (user scrolled: %s)", async (arrival, interacted) => {
    const { scroll, restore } = mockScrollIntoView();
    const timers = vi.spyOn(window, "setTimeout");
    try {
      const service = aFakeSeriesMatchesServiceWith();
      vi.spyOn(service, "getMatchCore").mockImplementation(async () => new Promise(vi.fn()));
      const response = aFakeSeriesDetailResponseWith();
      let releaseDetails: ((value: typeof response) => void) | undefined;
      vi.spyOn(service, "getSeriesDetail").mockImplementation(
        async () =>
          new Promise((resolve) => {
            releaseDetails = resolve;
          }),
      );
      const connection = await renderLiveTrackerWith(
        aStateMessage(["m1", "m2"]),
        undefined,
        "?server=1&queue=3&viewMode=wide#m2",
        { seriesMatchesService: service },
      );
      if (arrival === "before") {
        connection.step();
        await screen.findByRole("heading", { name: "Match 2: Slayer: Aquarius" });
      }
      expect(scroll).not.toHaveBeenCalled();
      if (interacted && arrival === "before") {
        fireEvent.scroll(window);
      }
      const callback = timers.mock.calls.find(([, delay]) => delay === 10_000)?.[0];
      if (typeof callback !== "function") {
        throw new Error("Missing match anchor deadline");
      }
      act(() => {
        callback();
      });
      if (arrival === "after") {
        expect(scroll).not.toHaveBeenCalled();
        if (interacted) {
          fireEvent.wheel(window);
        }
        connection.step();
        await screen.findByRole("heading", { name: "Match 2: Slayer: Aquarius" });
      }
      expect(scroll).toHaveBeenCalledTimes(interacted ? 0 : 1);
      act(() => {
        Preconditions.checkExists(releaseDetails)(response);
      });
      await screen.findByRole("heading", { name: "Series Totals" });
      expect(scroll).toHaveBeenCalledTimes(interacted ? 0 : 1);
    } finally {
      timers.mockRestore();
      restore();
    }
  });

  it.each(["scroll", "wheel", "touchmove", "pointerdown", "keydown", "hashchange"])(
    "does not restore the initial anchor after %s before matches arrive",
    async (event) => {
      const { scroll, restore } = mockScrollIntoView();
      try {
        const connection = await renderLiveTrackerWith(
          aStateMessage(["m1"]),
          undefined,
          "?server=1&queue=3&viewMode=wide#m1",
        );
        if (event === "keydown") {
          fireEvent.keyDown(window, { key: "PageDown" });
        } else if (event === "hashchange") {
          window.history.replaceState({}, "", "?server=1&queue=3&viewMode=wide#m2");
          fireEvent(window, new Event(event));
        } else {
          fireEvent(window, new Event(event));
        }
        connection.step();
        await screen.findByRole("heading", { name: "Match 1: Slayer: Aquarius" });
        expect(scroll).not.toHaveBeenCalled();
      } finally {
        restore();
      }
    },
  );

  it("does not scroll for a fragment that is not a live match", async () => {
    const { scroll, restore } = mockScrollIntoView();
    try {
      const connection = await renderLiveTrackerWith(
        aStateMessage(["m1"]),
        undefined,
        "?server=1&queue=3&viewMode=wide#other",
      );
      connection.step();
      await screen.findByRole("heading", { name: "Match 1: Slayer: Aquarius" });
      expect(scroll).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("opens the normal settings cog with the keyboard and restores focus on close", async () => {
    const user = userEvent.setup();
    const connection = await renderLiveTrackerWith(aStateMessage([]), undefined, "?server=1&queue=3&viewMode=wide");
    connection.step();
    const trigger = await screen.findByRole("button", { name: "Open overlay settings" });
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    expect(trigger.querySelector("svg")).toBeInTheDocument();
    expect(trigger).not.toHaveTextContent("Settings");

    trigger.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "Overlay Settings" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Overlay Settings" })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("returns focus to the cog when a mouse click does not focus it", async () => {
    render(<button type="button">Previously focused</button>);
    const connection = await renderLiveTrackerWith(aStateMessage([]), undefined, "?server=1&queue=3&viewMode=wide");
    connection.step();
    const trigger = await screen.findByRole("button", { name: "Open overlay settings" });
    screen.getByRole("button", { name: "Previously focused" }).focus();
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Overlay Settings" })).toHaveFocus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(trigger).toHaveFocus();
  });

  it("keeps live URL overrides when editing settings and copying the OBS link", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      const connection = await renderLiveTrackerWith(
        aStateMessage([]),
        undefined,
        "?server=1&queue=3&viewMode=wide&showTitle=false&eagleColor=jade&title=Original",
      );
      connection.step();
      fireEvent.click(await screen.findByRole("button", { name: "Open overlay settings" }));
      expect(screen.getByRole("checkbox", { name: "Show Title / Server Name" })).not.toBeChecked();
      fireEvent.click(screen.getByRole("checkbox", { name: "Show Score" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Title" }), { target: { value: "Finals" } });
      fireEvent.click(screen.getByRole("button", { name: "Copy URL for OBS" }));
      await screen.findByRole("button", { name: "Copied!" });

      const copied = new URL(Preconditions.checkExists(writeText.mock.calls[0]?.[0]));
      expect(copied.searchParams.get("viewMode")).toBe("streamer");
      expect(copied.searchParams.get("showTitle")).toBe("false");
      expect(copied.searchParams.get("showScore")).toBe("false");
      expect(copied.searchParams.get("eagleColor")).toBe("jade");
      expect(copied.searchParams.get("title")).toBe("Finals");
      expect(copied.searchParams.get("server")).toBe("1");
      expect(copied.searchParams.get("queue")).toBe("3");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["wide", "Streamer Overlay", true],
    ["streamer", "Wide View", false],
  ])("restores focus to the replacement trigger when switching from %s", async (initialMode, nextMode, compact) => {
    const user = userEvent.setup();
    render(
      <button type="button" aria-haspopup="dialog">
        Other settings
      </button>,
    );
    const connection = await renderLiveTrackerWith(
      aStateMessage([]),
      undefined,
      `?server=1&queue=3&viewMode=${initialMode}`,
    );
    connection.step();
    const original = await screen.findByRole("button", { name: "Open overlay settings" });
    expect(original).toHaveAttribute("aria-haspopup", "dialog");
    if (initialMode === "streamer") {
      expect(original.querySelector("img")).toHaveAttribute("alt", "");
    }

    await user.click(original);
    await user.click(screen.getByRole("button", { name: new RegExp(nextMode, "i") }));
    expect(screen.getByRole("dialog", { name: "Overlay Settings" })).toHaveFocus();
    const replacement = screen.getByRole("button", { name: "Open overlay settings" });
    expect(replacement).not.toBe(original);
    expect(replacement).toHaveAttribute("aria-haspopup", "dialog");
    expect(replacement.querySelector(compact ? "img" : "svg")).toBeInTheDocument();
    expect(new URLSearchParams(window.location.search).get("viewMode")).toBe(compact ? "streamer" : "wide");
    expect(screen.getByRole("button", { name: "Copy URL for OBS" })).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(replacement).toHaveFocus();
  });

  it.each(["normal", "streamer"])(
    "uses configured scores and swapped colors on reversed first sides (%s)",
    async (viewMode) => {
      const detail = aFakeMatchDetailWith({
        matchId: "m1",
        teamCount: 2,
        teams: [
          aFakeTeamWith({ matchTeamId: 1, seriesTeamId: 0, name: "Team 1" }),
          aFakeTeamWith({ matchTeamId: 0, seriesTeamId: 1, name: "Team 2", outcome: "Loss", playerIds: [] }),
        ],
        players: [
          aFakePlayerWith({
            lastMatchTeamId: 1,
            teamStats: [aFakePlayerTeamStatsWith({ matchTeamId: 1, seriesTeamId: 0 })],
          }),
        ],
        score: {
          primary: {
            metric: "score",
            teams: [
              { matchTeamId: 0, seriesTeamId: 1, value: 40 },
              { matchTeamId: 1, seriesTeamId: 0, value: 50 },
            ],
          },
          secondary: null,
        },
      });
      const response = aFakeSeriesDetailResponseWith({
        matches: { matchIds: ["m1"], results: [{ status: "resolved", matchId: "m1", detail }] },
        aggregation: {
          status: "resolved",
          gamesPlayed: 1,
          completedGameCount: 1,
          players: [],
          teams: [
            aFakeSeriesTeamWith({ name: "Team 1", gamesWon: 1 }),
            aFakeSeriesTeamWith({ seriesTeamId: 1, name: "Team 2", gamesWon: 0, outcome: "Loss", playerIds: [] }),
          ],
        },
      });
      const seriesMatchesService = aFakeSeriesMatchesServiceWith();
      let releaseDetail: ((value: typeof response) => void) | undefined;
      vi.spyOn(seriesMatchesService, "getSeriesDetail").mockImplementation(
        async () =>
          new Promise((resolve) => {
            releaseDetail = resolve;
          }),
      );
      const message = aStateMessage(["m1"]);
      const connection = await renderLiveTrackerWith(
        {
          ...message,
          data: {
            ...message.data,
            seriesScore: "2:0",
            configuredScores: {
              seriesScore: [2, 0],
              matches: { m1: { gameScore: [40, 50], gameSubScore: null } },
            },
            matchSummaries: message.data.matchSummaries.map((match) => ({ ...match, gameScore: "40:50" })),
          },
        },
        aFakeMatchAnalyticsServiceWith(),
        `?server=1&queue=3&viewMode=${viewMode}&showTabs=true&showTicker=true&eagleColor=cerulean&cobraColor=salmon`,
        { seriesMatchesService },
      );
      connection.step();
      if (viewMode === "normal") {
        expect(await screen.findByRole("heading", { name: "Series scores" })).toHaveTextContent("2:0");
        expect(
          within(screen.getByRole("list", { name: "Series score tiles" })).getByRole("listitem"),
        ).toHaveTextContent("40:50");
      } else {
        expect(await screen.findByRole("button", { name: /Series score/ })).toHaveTextContent("2:0");
        expect(screen.getByRole("button", { name: /Aquarius/ })).toHaveTextContent("40:50");
      }
      await waitFor(() => {
        expect(document.title).toContain("(2:0)");
      });
      expect(document.title).not.toMatch(/[🦅🐍]/u);
      Preconditions.checkExists(releaseDetail)(response);
      if (viewMode === "normal") {
        await waitFor(() => {
          expect(screen.getByRole("heading", { name: "Series scores" })).toHaveTextContent("2:0");
        });
        const tile = within(screen.getByRole("list", { name: "Series score tiles" })).getByRole("listitem");
        expect(tile).toHaveTextContent("40:50");
        expect(tile).toHaveStyle({ "--team-color": "#3B9DFF" });
      } else {
        await waitFor(() => {
          expect(screen.getByRole("button", { name: /Series score/ })).toHaveTextContent("2:0");
        });
        const matchTab = screen.getByRole("button", { name: /Aquarius/ });
        expect(matchTab).toHaveTextContent("40:50");
        expect(matchTab).toHaveStyle({ "--tab-team-color": "#3B9DFF" });
        fireEvent.click(matchTab);
        const panel = Preconditions.checkExists(document.getElementById("m1"));
        const playerRow = within(panel)
          .getAllByText("Spartan One")
          .map((player) => player.closest("tr"))
          .find((row) => row != null);
        expect(playerRow).toHaveStyle({ "--row-color": "#3B9DFF" });
        const seriesTicker = screen.getByText("Team 1 (Accumulated)").closest('[style*="--row-color"]');
        if (!(seriesTicker instanceof HTMLElement)) {
          throw new Error("Expected the rendered ticker container");
        }
        fireEvent.click(within(seriesTicker).getByRole("button", { name: "Finish ticker row" }));
        fireEvent.click(within(seriesTicker).getByRole("button", { name: "Finish ticker row" }));
        await waitFor(() => {
          const ticker = screen.getByText("Team 1 (Accumulated)").closest('[style*="--row-color"]');
          expect(ticker).toHaveTextContent("Slayer: Aquarius");
          expect(ticker).toHaveStyle({ "--row-color": "#3B9DFF" });
        });
      }
      expect(document.title).toBe("Queue #3 (2:0) | Guild 1 Live Tracker - Guilty Spark");
    },
  );

  it("renders ordered condensed match headers with per-match pending status before details resolve", async () => {
    const message = aStateMessage(["m1", "m2"]);
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const firstDetail = aFakeMatchDetailWith({ matchId: "m1" });
    vi.spyOn(seriesMatchesService, "getMatchCore").mockImplementation(async () => new Promise(vi.fn()));
    const secondDetail = aFakeMatchDetailWith({ matchId: "m2" });
    const response = aFakeSeriesDetailResponseWith({
      seriesId: "guild:1/queue/3",
      aggregation: { status: "unavailable", reason: "aggregation-failed" },
      matches: {
        matchIds: ["m1", "m2"],
        results: [
          { status: "resolved", matchId: "m1", detail: firstDetail },
          { status: "resolved", matchId: "m2", detail: secondDetail },
        ],
      },
    });

    let resolveDetails: ((value: typeof response) => void) | undefined;
    vi.spyOn(seriesMatchesService, "getSeriesDetail").mockImplementation(
      async () =>
        new Promise((resolve) => {
          resolveDetails = resolve;
        }),
    );
    const connection = await renderLiveTrackerWith(
      {
        ...message,
        data: {
          ...message.data,
          seriesScore: "1:0",
          configuredScores: {
            seriesScore: [1, 0],
            matches: {
              m1: { gameScore: [10, 5], gameSubScore: [2, 1] },
              m2: { gameScore: [20, 10], gameSubScore: null },
            },
          },
          matchSummaries: [
            {
              ...aMatchSummary("m2"),
              gameType: "Custom Mode",
              gameTypeAndMap: "Custom Mode: Aquarius",
              gameMap: "Aquarius",
              gameScore: "20:10",
              endTime: "2025-01-01T00:02:00.000Z",
            },
            {
              ...aMatchSummary("m1"),
              gameType: "Oddball",
              gameTypeAndMap: "Oddball: Live Fire",
              gameMap: "Live Fire",
              gameScore: "10:5",
              gameSubScore: "2:1",
              endTime: "2025-01-01T00:01:00.000Z",
            },
          ],
        },
      },
      aFakeMatchAnalyticsServiceWith(),
      "?server=1&queue=3",
      { seriesMatchesService },
    );

    connection.step();

    const matchHeadings = await screen.findAllByRole("heading", { name: /^Match \d:/ });
    expect(matchHeadings.map((heading) => heading.textContent)).toEqual([
      "Match 1: Oddball: Live Fire",
      "Match 2: Custom Mode: Aquarius",
    ]);
    expect(screen.getByText("10:5 (2:1)")).toBeInTheDocument();
    expect(screen.getAllByText("Detailed stats are loading for this match.")).toHaveLength(2);
    expect(screen.getAllByText(new Date("2024-12-31T23:50:00.000Z").toLocaleString())).toHaveLength(2);
    expect(screen.getByText(new Date("2025-01-01T00:01:00.000Z").toLocaleString())).toBeInTheDocument();
    expect(screen.getByText(new Date("2025-01-01T00:02:00.000Z").toLocaleString())).toBeInTheDocument();
    const firstMatchAnchor = Preconditions.checkExists(document.getElementById("m1"));
    expect(within(firstMatchAnchor).getByRole("img", { name: "Oddball" })).toHaveAttribute(
      "src",
      Preconditions.checkExists(gameModeIconSrcForModeName("Oddball")),
    );
    expect(firstMatchAnchor).toHaveClass(pendingMatchStyles.matchAnchor);
    const secondMatchAnchor = Preconditions.checkExists(document.getElementById("m2"));
    expect(within(secondMatchAnchor).queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Series scores" })).toHaveTextContent("1:0");
    expect(screen.queryByRole("heading", { name: "Series Totals" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();

    Preconditions.checkExists(resolveDetails)(response);
    await waitFor(() => {
      expect(screen.queryByText("Detailed stats are loading for this match.")).not.toBeInTheDocument();
      expect(screen.getAllByRole("tab", { name: "Players" })).toHaveLength(2);
    });
  });

  it.each(["wide", "standard"])("progressively reconciles match tables by id in %s mode", async (viewMode) => {
    const service = aFakeSeriesMatchesServiceWith();
    const analytics = aFakeMatchAnalyticsServiceWith({ analytics: aFakeCtfMatchAnalyticsWith() });
    const analyticsSpy = vi.spyOn(analytics, "getBatchMatchAnalytics");
    const getCore = service.getMatchCore.bind(service);
    let releaseCore: (() => void) | undefined;
    const coreSpy = vi.spyOn(service, "getMatchCore").mockImplementation(async (id) => {
      if (id === "m1") {
        await new Promise<void>((resolve) => {
          releaseCore = resolve;
        });
        return getCore(id);
      }
      return { status: "unavailable", matchId: id, reason: "not-found" };
    });
    const detail1 = aFakeMatchDetailWith({ matchId: "m1" });
    const detail2 = aFakeMatchDetailWith({ matchId: "m2" });
    const response = aFakeSeriesDetailResponseWith({
      matches: {
        matchIds: ["m1", "m2"],
        results: [
          { status: "resolved", matchId: "m2", detail: detail2 },
          { status: "unavailable", matchId: "m1", reason: "fetch-failed" },
        ],
      },
      aggregation: { status: "unavailable", reason: "incomplete-matches" },
    });
    let releaseFull: ((value: typeof response) => void) | undefined;
    vi.spyOn(service, "getSeriesDetail")
      .mockImplementationOnce(
        async () =>
          new Promise((resolve) => {
            releaseFull = resolve;
          }),
      )
      .mockResolvedValueOnce(
        aFakeSeriesDetailResponseWith({
          matches: {
            matchIds: ["m1", "m2"],
            results: [
              { status: "resolved", matchId: "m1", detail: detail1 },
              { status: "unavailable", matchId: "m2", reason: "fetch-failed" },
            ],
          },
          aggregation: { status: "unavailable", reason: "incomplete-matches" },
        }),
      );
    const connection = await renderLiveTrackerWith(
      aStateMessage(["m1", "m2"]),
      analytics,
      `?server=1&queue=3&viewMode=${viewMode}`,
      { seriesMatchesService: service },
    );
    connection.step();
    await waitFor(() => {
      expect(releaseCore).toBeDefined();
    });
    expect(coreSpy).toHaveBeenCalledTimes(1);
    act(() => {
      Preconditions.checkExists(releaseCore)();
    });
    await screen.findAllByText("Loading player…");
    const first = Preconditions.checkExists(document.getElementById("m1"));
    expect(within(first).getAllByText(/Match team \d/).length).toBeGreaterThan(0);
    expect(within(first).queryByTestId("team-icon")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Series Totals" })).not.toBeInTheDocument();
    expect(analyticsSpy).not.toHaveBeenCalled();
    fireEvent.click(within(first).getByRole("tab", { name: "Kill Matrix" }));
    await waitFor(() => {
      expect(analyticsSpy).toHaveBeenCalledWith(["m1"], ["killMatrix"]);
    });
    await waitFor(() => {
      expect(within(first).getByRole("table", { name: "Match kill matrix" })).toBeInTheDocument();
    });
    expect(
      within(first).getByRole("button", { name: "Loading player… vs Loading player… head to head" }),
    ).toHaveTextContent("2");
    expect(within(first).queryByTestId("team-icon")).not.toBeInTheDocument();
    fireEvent.click(within(first).getByRole("tab", { name: "Timeline" }));
    await waitFor(() => {
      expect(analyticsSpy).toHaveBeenCalledWith(["m1"], ["scoreProgression"]);
      expect(within(first).getByRole("img", { name: "Match score progression timeline" })).toBeInTheDocument();
      expect(within(first).getByText("Above: Match team 1's flag, carried by Match team 0")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(coreSpy).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByText("Core stats are unavailable; detailed stats are loading.")).toBeInTheDocument();
    act(() => {
      Preconditions.checkExists(releaseFull)(response);
    });
    await waitFor(() => {
      expect(
        within(Preconditions.checkExists(document.getElementById("m2"))).getAllByText("Spartan One").length,
      ).toBeGreaterThan(0);
    });
    expect(screen.getByText("Detailed stats are unavailable for this match.")).toBeInTheDocument();
    expect(within(first).getByRole("img", { name: "Match score progression timeline" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => {
      expect(
        within(Preconditions.checkExists(document.getElementById("m1"))).getAllByTestId("team-icon").length,
      ).toBeGreaterThan(0);
      expect(
        within(Preconditions.checkExists(document.getElementById("m1"))).getByRole("tab", { name: "Timeline" }),
      ).toHaveAttribute("aria-selected", "true");
    });
    expect(analyticsSpy).toHaveBeenCalledTimes(2);
    fireEvent.click(
      within(Preconditions.checkExists(document.getElementById("m1"))).getByRole("tab", { name: "Players" }),
    );
    await waitFor(() => {
      expect(
        within(Preconditions.checkExists(document.getElementById("m1"))).getAllByText("Spartan One").length,
      ).toBeGreaterThan(0);
    });
    expect(
      within(Preconditions.checkExists(document.getElementById("m2"))).getAllByText("Spartan One").length,
    ).toBeGreaterThan(0);
    expect(screen.getByText("Unable to load some match details")).toBeInTheDocument();
    expect(
      screen.getByText("Latest match refresh was unavailable; showing previously loaded stats."),
    ).toBeInTheDocument();
  });

  it.each(["error", "unavailable"])("keeps core loading after full detail becomes %s", async (fullStatus) => {
    const service = aFakeSeriesMatchesServiceWith();
    const core = await service.getMatchCore("m1");
    let releaseCore: ((value: typeof core) => void) | undefined;
    vi.spyOn(service, "getMatchCore").mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          releaseCore = resolve;
        }),
    );
    vi.spyOn(service, "getSeriesDetail").mockImplementation(async () => {
      if (fullStatus === "error") {
        return Promise.reject(new Error("Full detail failed"));
      }
      return Promise.resolve(
        aFakeSeriesDetailResponseWith({
          matches: {
            matchIds: ["m1"],
            results: [{ status: "unavailable", matchId: "m1", reason: "fetch-failed" }],
          },
          aggregation: { status: "unavailable", reason: "incomplete-matches" },
        }),
      );
    });
    const connection = await renderLiveTrackerWith(aStateMessage(["m1"]), aFakeMatchAnalyticsServiceWith(), undefined, {
      seriesMatchesService: service,
    });
    connection.step();
    await screen.findByText("Core stats are loading for this match.");
    expect(screen.queryByText("Match stats failed to load.")).not.toBeInTheDocument();
    expect(screen.queryByText("Match stats are unavailable.")).not.toBeInTheDocument();
    act(() => {
      Preconditions.checkExists(releaseCore)(core);
    });
    await screen.findAllByText("Loading player…");
    expect(screen.queryByText("Core stats are loading for this match.")).not.toBeInTheDocument();
    expect(
      screen.getByText(
        fullStatus === "error" ? "Detailed stats failed to load." : "Detailed stats are unavailable for this match.",
      ),
    ).toBeInTheDocument();
  });

  it.each([
    ["team-1-player", "#8AFFBE"],
    ["team-2-player", "#DC5839"],
    ["departed-player", "#3B9DFF"],
  ])("composes player-relative colors with observer fallback for %s", async (selectedPlayerId, color) => {
    const service = aFakeSeriesMatchesServiceWith();
    const detail = aFakeMatchDetailWith({
      matchId: "m1",
      teams: [
        aFakeTeamWith({ name: "Team 1" }),
        aFakeTeamWith({ matchTeamId: 1, seriesTeamId: 1, name: "Team 2", playerIds: [], outcome: "Loss" }),
      ],
    });
    vi.spyOn(service, "getSeriesDetail").mockResolvedValue(
      aFakeSeriesDetailResponseWith({
        matches: { matchIds: ["m1"], results: [{ status: "resolved", matchId: "m1", detail }] },
      }),
    );
    const connection = await renderLiveTrackerWith(
      aStateMessage(["m1"]),
      aFakeMatchAnalyticsServiceWith(),
      `?server=1&queue=3&colorMode=player&selectedPlayerId=${selectedPlayerId}&playerTeamColor=jade&playerEnemyColor=carrot&eagleColor=cerulean&cobraColor=salmon`,
      { seriesMatchesService: service },
    );
    connection.step();
    await screen.findAllByText("Spartan One");
    const match = Preconditions.checkExists(document.getElementById("m1"));
    const row = within(match)
      .getAllByText("Spartan One")
      .map((player) => player.closest("tr"))
      .find((candidate) => candidate != null);
    expect(row).toHaveStyle({ "--row-color": color });
  });

  it("reports selected core analytics failures instead of indefinite pending", async () => {
    const service = aFakeSeriesMatchesServiceWith();
    vi.spyOn(service, "getSeriesDetail").mockImplementation(async () => new Promise(vi.fn()));
    const analytics = aFakeMatchAnalyticsServiceWith({ failMatchIds: ["m1"] });
    const connection = await renderLiveTrackerWith(aStateMessage(["m1"]), analytics, "?server=1&queue=3", {
      seriesMatchesService: service,
    });
    connection.step();
    await screen.findAllByText("Loading player…");
    const match = Preconditions.checkExists(document.getElementById("m1"));
    fireEvent.click(within(match).getByRole("tab", { name: "Kill Matrix" }));
    await waitFor(() => {
      expect(within(match).getByText("Failed to load kill matrix data for this match.")).toBeInTheDocument();
    });
    fireEvent.click(within(match).getByRole("tab", { name: "Timeline" }));
    await waitFor(() => {
      expect(within(match).getByText("Failed to load timeline data for this match.")).toBeInTheDocument();
    });
  });

  it("requests core tables only while a non-streamer view is active", async () => {
    const service = aFakeSeriesMatchesServiceWith();
    const first = await service.getMatchCore("m1");
    let releaseCore: ((value: typeof first) => void) | undefined;
    const coreSpy = vi.spyOn(service, "getMatchCore").mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          releaseCore = resolve;
        }),
    );
    vi.spyOn(service, "getSeriesDetail").mockImplementation(async () => new Promise(vi.fn()));
    const connection = await renderLiveTrackerWith(
      aStateMessage(["m1"]),
      aFakeMatchAnalyticsServiceWith(),
      "?server=1&queue=3&viewMode=streamer",
      { seriesMatchesService: service },
    );
    connection.step();
    await screen.findByRole("button", { name: /open overlay settings/i });
    expect(coreSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /open overlay settings/i }));
    fireEvent.click(screen.getByRole("button", { name: /wide view/i }));
    await waitFor(() => {
      expect(coreSpy).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(screen.getByRole("button", { name: /streamer overlay/i }));
    act(() => {
      Preconditions.checkExists(releaseCore)(first);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(coreSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /wide view/i }));
    await screen.findAllByText("Loading player…");
    expect(coreSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /streamer overlay/i }));
    fireEvent.click(screen.getByRole("button", { name: /wide view/i }));
    await screen.findAllByText("Loading player…");
    expect(coreSpy).toHaveBeenCalledTimes(1);
  });

  it("appends upcoming map tiles to the completed score list", async () => {
    const message = aStateMessage(["m1"]);
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    vi.spyOn(seriesMatchesService, "getSeriesDetail").mockResolvedValue(
      aFakeSeriesDetailResponseWith({
        matches: { matchIds: ["m1"], results: [{ status: "unavailable", matchId: "m1", reason: "not-found" }] },
        aggregation: { status: "unavailable", reason: "incomplete-matches" },
      }),
    );
    const match = message.data.matchSummaries.at(0);
    if (match == null) {
      throw new Error("Expected match summary");
    }
    const connection = await renderLiveTrackerWith(
      {
        ...message,
        data: {
          ...message.data,
          plannedMaps: [
            { mode: "Oddball", map: "Streets" },
            { mode: "Strongholds", map: "Recharge" },
          ],
          rawMatches: {
            m1: {
              MatchId: "m1",
              Teams: [],
              Players: [],
              MatchInfo: {
                StartTime: match.startTime,
                EndTime: match.endTime,
                MapVariant: { AssetId: "aquarius", VersionId: "v1" },
                GameVariantCategory: 1,
              },
            },
          },
        },
      },
      aFakeMatchAnalyticsServiceWith(),
      "?server=1&queue=3",
      { seriesMatchesService },
    );
    connection.step();

    const scores = await screen.findByRole("list", { name: "Series score tiles" });
    const [played, upcoming] = within(scores).getAllByRole("listitem");
    expect(played).toHaveTextContent("Unavailable");
    expect(played).toHaveTextContent("Aquarius");
    expect(played.querySelector("img")).toHaveAttribute("alt", "Slayer");
    expect(upcoming).toHaveTextContent("Strongholds: Recharge");
    expect(upcoming).not.toHaveTextContent("50:49");
    expect(upcoming.querySelector("img")).toHaveAttribute("alt", "");
    expect(upcoming).toHaveClass(/seriesScoreUpcoming/);
    expect(screen.queryByText("Map plan")).not.toBeInTheDocument();
  });

  it.each(["normal", "streamer"])("retries and retains captured player information in %s mode", async (viewMode) => {
    const source = aStateMessage([]);
    const broadcast = aFakePlayerAssociationDataWith({
      discordName: "Team 2 player",
      gamertag: "Broadcast gamertag",
      currentRank: 1900,
    });
    const message = {
      ...source,
      data: {
        ...source.data,
        seriesStartedAt: "2026-11-06T00:00:00.000Z",
        playersAssociationData: { "team-2-player": broadcast },
      },
    };
    const originalAssociations = structuredClone(message.data.playersAssociationData);
    const response = aFakeLivePreSeriesResponseWith({
      guildId: message.data.guildId,
      queueNumber: message.data.queueNumber,
      seriesStartedAt: message.data.seriesStartedAt,
      players: [
        {
          playerId: "team-1-player",
          teamIndex: 0,
          rosterJoinedAt: message.data.seriesStartedAt,
          captured: null,
        },
        {
          playerId: "team-2-player",
          teamIndex: 1,
          rosterJoinedAt: message.data.seriesStartedAt,
          captured: { ...broadcast, gamertag: "Captured gamertag", currentRank: 1200 },
        },
      ],
    });
    const service = aFakeLivePreSeriesServiceWith({ status: "not-found" });
    const retry = Promise.withResolvers<Awaited<ReturnType<LivePreSeriesService["getCapturedRoster"]>>>();
    const loadSpy = vi
      .spyOn(service, "getCapturedRoster")
      .mockResolvedValueOnce({ status: "not-found" })
      .mockReturnValueOnce(retry.promise);
    const heartbeat = {
      ...message,
      timestamp: "2026-11-06T00:01:00.000Z",
      data: { ...message.data, lastUpdateTime: "2026-11-06T00:01:00.000Z" },
    };
    const stopped = { ...message, data: { ...message.data, status: "stopped" as const } };
    const connection = await renderLiveTrackerWith(
      message,
      undefined,
      `?server=1&queue=3&viewMode=${viewMode}&showTabs=true`,
      { livePreSeriesService: service, additionalMessages: [heartbeat, stopped] },
    );
    connection.step();
    if (viewMode === "streamer") {
      await waitFor(() => {
        expect(loadSpy).toHaveBeenCalledOnce();
      });
      fireEvent.click(await screen.findByRole("button", { name: /Series score/ }));
    }
    expect(await screen.findByText("Captured player info is not available for this live series.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Loading captured player info...")).toBeInTheDocument();
    await act(async () => {
      retry.resolve(response);
      await retry.promise;
    });

    expect(await screen.findByRole("heading", { name: "Player Info" })).toBeInTheDocument();
    const table = screen.getByRole("table", { name: "Player information" });
    if (viewMode === "normal") {
      const playerContainer = table.closest(`.${containerStyles.container}`);
      const overviewContainer = screen
        .getByRole("heading", { name: "Series overview" })
        .closest(`.${containerStyles.container}`);
      expect(playerContainer?.className).toBe(overviewContainer?.className);
      expect(playerContainer?.parentElement).toBe(overviewContainer?.parentElement);
    }
    expect(
      within(within(table).getByRole("row", { name: /Team 1 player/ })).getByText("Not connected"),
    ).toBeInTheDocument();
    expect(
      within(within(table).getByRole("row", { name: /Team 2 player/ })).getByText("Captured gamertag"),
    ).toBeInTheDocument();
    expect(within(table).getByText("1,200")).toBeInTheDocument();
    expect(within(table).queryByText("Broadcast gamertag")).not.toBeInTheDocument();
    expect(within(table).queryByText("1,900")).not.toBeInTheDocument();
    expect(screen.queryByText("1500")).not.toBeInTheDocument();
    connection.step();
    connection.step();
    expect(screen.getByRole("heading", { name: "Player Info" })).toBeInTheDocument();
    expect(within(table).getByText("Captured gamertag")).toBeInTheDocument();
    expect(message.data.playersAssociationData).toEqual(originalAssociations);
    expect(loadSpy).toHaveBeenCalledTimes(2);
  });

  it("renders a wide default layout when no viewMode is provided and preserves standard compatibility", async () => {
    const renderTracker = async (search: string, expectedMode: "wide" | "standard"): Promise<void> => {
      window.history.pushState({}, "", `/tracker${search}`);

      const stateMessage: LiveTrackerStateMessage = {
        type: "state",
        timestamp: "2025-01-01T00:00:00.000Z",
        data: {
          type: "neatqueue",
          guildId: "1",
          guildIcon: null,
          guildName: "Guild 1",
          channelId: "2",
          queueNumber: 3,
          status: "active",
          lastUpdateTime: "2025-01-01T00:00:00.000Z",
          players: [
            { id: "team-1-player", discordUsername: "Team 1 player" },
            { id: "team-2-player", discordUsername: "Team 2 player" },
          ],
          teams: [
            { name: "Team 1", playerIds: ["team-1-player"] },
            { name: "Team 2", playerIds: ["team-2-player"] },
          ],
          substitutions: [],
          matchSummaries: [
            {
              matchId: "m1",
              gameTypeAndMap: "Slayer: Aquarius",
              gameType: "Slayer",
              gameMap: "Aquarius",
              gameMapThumbnailUrl: "data:,",
              duration: "10m 0s",
              gameScore: "50:49",
              gameSubScore: null,
              startTime: "2024-12-31T23:50:00.000Z",
              endTime: "2025-01-01T00:00:00.000Z",
              playerXuidToGametag: { "123": "GamerTag1" },
            },
          ],
          rawMatches: {},
          seriesScore: "0:0",
          configuredScores: null,
          playersAssociationData: {},
        },
      };

      const scenario = aFakeLiveTrackerScenarioWith({
        intervalMs: 10,
        frames: [stateMessage] satisfies readonly LiveTrackerMessage[],
      });

      const liveTrackerService = aFakeLiveTrackerServiceWith({ scenario, mode: "manual" });
      const connection = await liveTrackerService.connect({
        type: "team" as const,
        guildId: "1",
        queueNumber: "3",
      });
      vi.spyOn(liveTrackerService, "connect").mockImplementation(async () => Promise.resolve(connection));

      const LiveTracker = createLiveTracker({
        liveTrackerService,
        matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
        seriesMatchesService: aFakeSeriesMatchesServiceWith(),
        livePreSeriesService: aFakeLivePreSeriesServiceWith(),
      });

      render(<LiveTracker />);

      await waitFor(() => {
        expect(screen.getByText("Connecting...")).toBeInTheDocument();
      });

      if (!isSteppableLiveTrackerConnection(connection)) {
        throw new Error("Expected steppable fake connection in manual mode");
      }

      connection.step();
      await waitFor(() => {
        expect(screen.getByRole("heading", { name: "Queue #3 Live Tracker" })).toBeInTheDocument();
      });
      expect(document.body.dataset.viewMode).toBe(expectedMode);
      const matchesHeading = await screen.findByRole("heading", { name: "Matches" });
      const seriesContent = Preconditions.checkExists(matchesHeading.closest(`.${pendingMatchStyles.pendingMatches}`));
      const statsContainers = seriesContent.querySelectorAll(`.${containerStyles.container}`);
      expect(statsContainers.length).toBeGreaterThanOrEqual(2);
      for (const container of statsContainers) {
        expect(container.classList.contains(containerStyles.wide)).toBe(expectedMode === "wide");
      }
      cleanup();
    };

    await renderTracker("?server=1&queue=3", "wide");
    await renderTracker("?server=1&queue=3&viewMode=standard", "standard");
  });

  it("renders status and updates when messages arrive", async () => {
    window.history.pushState({}, "", "/tracker?server=1&queue=3");

    const stateMessage: LiveTrackerStateMessage = {
      type: "state",
      timestamp: "2025-01-01T00:00:00.000Z",
      data: {
        type: "neatqueue",
        guildId: "1",
        guildIcon: null,
        guildName: "Guild 1",
        channelId: "2",
        queueNumber: 3,
        status: "active",
        lastUpdateTime: "2025-01-01T00:00:00.000Z",
        players: [
          { id: "team-1-player", discordUsername: "Team 1 player" },
          { id: "team-2-player", discordUsername: "Team 2 player" },
        ],
        teams: [
          { name: "Team 1", playerIds: ["team-1-player"] },
          { name: "Team 2", playerIds: ["team-2-player"] },
        ],
        substitutions: [],
        matchSummaries: [
          {
            matchId: "m1",
            gameTypeAndMap: "Slayer: Aquarius",
            gameType: "Slayer",
            gameMap: "Aquarius",
            gameMapThumbnailUrl: "data:,",
            duration: "10m 0s",
            gameScore: "50:49",
            gameSubScore: null,
            startTime: "2024-12-31T23:50:00.000Z",
            endTime: "2025-01-01T00:00:00.000Z",
            playerXuidToGametag: { "123": "GamerTag1" },
          },
        ],
        rawMatches: {},
        seriesScore: "0:0",
        configuredScores: null,
        playersAssociationData: {},
      },
    };

    const scenario = aFakeLiveTrackerScenarioWith({
      intervalMs: 10,
      frames: [stateMessage] satisfies readonly LiveTrackerMessage[],
    });

    const liveTrackerService = aFakeLiveTrackerServiceWith({ scenario, mode: "manual" });

    const identity = {
      type: "team" as const,
      guildId: "1",
      queueNumber: "3",
    };

    const connection = await liveTrackerService.connect(identity);

    vi.spyOn(liveTrackerService, "connect").mockImplementation(async () => {
      return Promise.resolve(connection);
    });
    const LiveTracker = createLiveTracker({
      liveTrackerService,
      matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
      seriesMatchesService: aFakeSeriesMatchesServiceWith(),
      livePreSeriesService: aFakeLivePreSeriesServiceWith(),
    });

    render(<LiveTracker />);

    await waitFor(() => {
      expect(screen.getByText("Connecting...")).toBeInTheDocument();
    });

    if (!isSteppableLiveTrackerConnection(connection)) {
      throw new Error("Expected steppable fake connection in manual mode");
    }

    connection.step();

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Queue #3 Live Tracker" })).toBeInTheDocument();
    });

    expect(screen.getByText("Guild 1")).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText("Status")).toBeInTheDocument();
    });

    await waitFor(() => {
      expect(screen.getByText(/Series overview/i)).toBeInTheDocument();
    });

    expect(screen.getByText("Matches")).toBeInTheDocument();
  });

  describe("selected analytics", () => {
    it("preserves overlay matrix selection on append but resets to Players when switching matches", async () => {
      const analyticsService = aFakeMatchAnalyticsServiceWith();
      const analyticsSpy = vi.spyOn(analyticsService, "getBatchMatchAnalytics");
      const connection = await renderLiveTrackerWith(
        aStateMessage(["m1", "m2"]),
        analyticsService,
        "?server=1&queue=3&viewMode=streamer&showTabs=true",
        { additionalMessages: [aStateMessage(["m1", "m2", "m3"])] },
      );
      connection.step();
      const matchTabs = await screen.findAllByRole("button", { name: /Aquarius/ });
      fireEvent.click(Preconditions.checkExists(matchTabs[0]));
      const matrixTab = await screen.findByRole("tab", { name: "Kill Matrix" });
      fireEvent.click(matrixTab);
      await waitFor(() => {
        expect(analyticsSpy).toHaveBeenCalledWith(["m1"], ["killMatrix"]);
      });

      connection.step();
      await waitFor(() => {
        expect(screen.getAllByRole("button", { name: /Aquarius/ })).toHaveLength(3);
      });
      expect(matrixTab).toBeInTheDocument();
      expect(matrixTab).toHaveAttribute("aria-selected", "true");
      expect(analyticsSpy).toHaveBeenCalledTimes(1);
      fireEvent.click(Preconditions.checkExists(matchTabs[1]));
      expect(screen.getByRole("tab", { name: "Players" })).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("tab", { name: "Kill Matrix" })).toHaveAttribute("aria-selected", "false");
      expect(analyticsSpy).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("tab", { name: "Kill Matrix" }));
      await waitFor(() => {
        expect(analyticsSpy).toHaveBeenNthCalledWith(2, ["m2"], ["killMatrix"]);
      });
    });

    it("loads Timeline only after selecting its tab, without eager hidden-module requests", async () => {
      const analyticsService = aFakeMatchAnalyticsServiceWith();
      const spy = vi.spyOn(analyticsService, "getBatchMatchAnalytics");

      const connection = await renderLiveTrackerWith(aStateMessage(["m1"]), analyticsService);
      connection.step();

      expect(spy).not.toHaveBeenCalled();
      const timelineTabs = await screen.findAllByRole("tab", { name: "Timeline" });
      fireEvent.click(timelineTabs[0]);
      await waitFor(() => {
        expect(spy).toHaveBeenCalledWith(["m1"], ["scoreProgression"]);
      });
    });

    it("retains the selected series matrix while appending matches and loads only the new match", async () => {
      const firstMessage = aStateMessage(["m1"]);
      const appendedMessage = aStateMessage(["m1", "m2"]);
      const analyticsService = aFakeMatchAnalyticsServiceWith();
      const analyticsSpy = vi.spyOn(analyticsService, "getBatchMatchAnalytics");
      const seriesMatchesService = aFakeSeriesMatchesServiceWith();
      const getSeriesDetail = seriesMatchesService.getSeriesDetail.bind(seriesMatchesService);
      const detailSpy = vi.spyOn(seriesMatchesService, "getSeriesDetail").mockImplementation(async (...args) => {
        if (args[1].includes("m2")) {
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
        }
        return getSeriesDetail(...args);
      });

      const connection = await renderLiveTrackerWith(firstMessage, analyticsService, "?server=1&queue=3", {
        additionalMessages: [appendedMessage],
        seriesMatchesService,
      });
      connection.step();
      await screen.findAllByRole("tab", { name: "Kill Matrix" });
      const seriesMatrixTab = Preconditions.checkExists(
        screen.getAllByRole("tab", { name: "Kill Matrix" }).at(0),
        "Expected series matrix tab",
      );
      fireEvent.click(seriesMatrixTab);
      await waitFor(() => {
        expect(analyticsSpy).toHaveBeenCalledWith(["m1"], ["killMatrix"]);
      });

      connection.step();
      await waitFor(() => {
        expect(detailSpy).toHaveBeenCalledTimes(2);
      });
      expect(seriesMatrixTab).toHaveAttribute("aria-selected", "true");
      expect(analyticsSpy).toHaveBeenCalledTimes(1);

      await waitFor(() => {
        expect(analyticsSpy).toHaveBeenCalledTimes(2);
      });
      expect(analyticsSpy).toHaveBeenNthCalledWith(2, ["m2"], ["killMatrix"]);
      expect(seriesMatrixTab).toHaveAttribute("aria-selected", "true");
    });

    it("does not fetch analytics for appended matches while the accumulated tab remains selected", async () => {
      const firstMessage = aStateMessage(["m1"]);
      const analyticsService = aFakeMatchAnalyticsServiceWith();
      const analyticsSpy = vi.spyOn(analyticsService, "getBatchMatchAnalytics");
      const seriesMatchesService = aFakeSeriesMatchesServiceWith();
      const detailSpy = vi.spyOn(seriesMatchesService, "getSeriesDetail");
      const connection = await renderLiveTrackerWith(firstMessage, analyticsService, "?server=1&queue=3", {
        additionalMessages: [aStateMessage(["m1", "m2"])],
        seriesMatchesService,
      });

      connection.step();
      await waitFor(() => {
        expect(detailSpy).toHaveBeenCalledTimes(1);
      });
      connection.step();
      await waitFor(() => {
        expect(document.getElementById("m2")).not.toBeNull();
      });

      expect(analyticsSpy).not.toHaveBeenCalled();
    });

    it.each(["normal", "streamer"])(
      "keeps retained stats visible across append failure and retry (%s)",
      async (viewMode) => {
        const analyticsService = aFakeMatchAnalyticsServiceWith();
        const analyticsSpy = vi.spyOn(analyticsService, "getBatchMatchAnalytics");
        const seriesMatchesService = aFakeSeriesMatchesServiceWith();
        const getSeriesDetail = seriesMatchesService.getSeriesDetail.bind(seriesMatchesService);
        let failAppend = true;
        const detailSpy = vi.spyOn(seriesMatchesService, "getSeriesDetail").mockImplementation(async (...args) => {
          if (args[1].includes("m2") && failAppend) {
            failAppend = false;
            throw new Error("append details failed");
          }
          return getSeriesDetail(...args);
        });
        const connection = await renderLiveTrackerWith(
          aStateMessage(["m1"]),
          analyticsService,
          `?server=1&queue=3&viewMode=${viewMode}&showTabs=true`,
          {
            additionalMessages: [aStateMessage(["m1", "m2"])],
            seriesMatchesService,
          },
        );

        connection.step();
        if (viewMode === "streamer") {
          fireEvent.click(await screen.findByRole("button", { name: /Series score/ }));
        }
        const seriesMatrixTab = Preconditions.checkExists(
          (await screen.findAllByRole("tab", { name: "Kill Matrix" })).at(0),
          "Expected series matrix tab",
        );
        fireEvent.click(seriesMatrixTab);
        await waitFor(() => {
          expect(analyticsSpy).toHaveBeenCalledWith(["m1"], ["killMatrix"]);
        });
        connection.step();

        expect(await screen.findByText("append details failed")).toBeInTheDocument();
        expect(seriesMatrixTab).toBeInTheDocument();
        expect(seriesMatrixTab).toHaveAttribute("aria-selected", "true");
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));

        await waitFor(() => {
          expect(detailSpy).toHaveBeenCalledTimes(3);
        });
        await waitFor(() => {
          expect(analyticsSpy).toHaveBeenCalledTimes(2);
        });
        expect(analyticsSpy).toHaveBeenNthCalledWith(2, ["m2"], ["killMatrix"]);
        expect(seriesMatrixTab).toBeInTheDocument();
        expect(seriesMatrixTab).toHaveAttribute("aria-selected", "true");
      },
    );
  });

  it("keeps substitution notices visible while changed-context details load, fail and recover", async () => {
    const message = aStateMessage(["m1"]);
    const substitutedMessage: LiveTrackerStateMessage = {
      ...message,
      data: {
        ...message.data,
        players: [...message.data.players, { id: "replacement", discordUsername: "Replacement" }],
        teams: [{ name: "Team 1", playerIds: ["replacement"] }, Preconditions.checkExists(message.data.teams[1])],
        substitutions: [
          {
            playerOutId: "team-1-player",
            playerInId: "replacement",
            teamIndex: 0,
            teamName: "Team 1",
            timestamp: "2025-01-01T00:01:00.000Z",
          },
        ],
      },
    };
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const getSeriesDetail = seriesMatchesService.getSeriesDetail.bind(seriesMatchesService);
    let rejectRefresh: ((error: Error) => void) | undefined;
    const detailSpy = vi
      .spyOn(seriesMatchesService, "getSeriesDetail")
      .mockImplementationOnce(getSeriesDetail)
      .mockImplementationOnce(
        async () =>
          new Promise((_resolve, reject) => {
            rejectRefresh = reject;
          }),
      );
    const connection = await renderLiveTrackerWith(message, aFakeMatchAnalyticsServiceWith(), "?server=1&queue=3", {
      additionalMessages: [substitutedMessage],
      seriesMatchesService,
    });
    connection.step();
    await waitFor(() => {
      expect(document.getElementById("m1")).not.toBeNull();
    });
    connection.step();
    await screen.findByText("Detailed stats are loading for this match.");
    expect(screen.getByRole("heading", { name: "Match 1: Slayer: Aquarius" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Series Totals" })).not.toBeInTheDocument();
    expect(screen.getAllByText(/subbed in for/)).toHaveLength(1);
    Preconditions.checkExists(rejectRefresh)(new Error("context refresh failed"));
    await screen.findByText("context refresh failed");
    expect(screen.getAllByText(/subbed in for/)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(document.getElementById("m1")).not.toBeNull();
    });
    expect(detailSpy).toHaveBeenCalledTimes(3);
    expect(screen.getAllByText(/subbed in for/)).toHaveLength(1);
  });

  it("shows an error state when the tracker is not found", async () => {
    window.history.pushState({}, "", "/tracker?server=1&queue=3");

    const notFoundConnection: LiveTrackerConnection = {
      subscribe: () => ({ unsubscribe: () => undefined }),
      subscribeStatus: (listener: LiveTrackerStatusListener) => {
        queueMicrotask(() => {
          listener("not_found");
        });
        return { unsubscribe: () => undefined };
      },
      disconnect: () => undefined,
    };

    const liveTrackerService = aFakeLiveTrackerServiceWith();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(notFoundConnection);
    const LiveTracker = createLiveTracker({
      liveTrackerService,
      matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
      seriesMatchesService: aFakeSeriesMatchesServiceWith(),
      livePreSeriesService: aFakeLivePreSeriesServiceWith(),
    });

    render(<LiveTracker />);

    await waitFor(() => {
      expect(screen.getByText("Connection Failed")).toBeInTheDocument();
    });

    expect(screen.getByText("No active tracker found for this queue. Start a tracker first.")).toBeInTheDocument();
  });
});

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { GameVariantCategory } from "halo-infinite-api";
import { addMilliseconds, parseISO } from "date-fns";
import type { LiveTrackerMessage } from "@guilty-spark/shared/live-tracker/types";
import type { LiveTrackerConfiguredScores } from "@guilty-spark/shared/live-tracker/configured-scores";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import {
  aFakePlayerAssociationDataWith,
  sampleLiveTrackerStateMessage,
} from "@guilty-spark/shared/live-tracker/fakes/data";
import {
  aFakeMatchDetailWith,
  aFakeSeriesDetailResponseWith,
  aFakeSeriesTeamWith,
} from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import { aFakePlayerWith, aFakeTeamWith } from "@guilty-spark/shared/contracts/stats/fakes/detail-primitives.fake";
import { gameModeIconSrc } from "../../individual-tracker/game-mode-icon";
import type { MatchAnalyticsService } from "../../../services/stats/match-analytics-types";
import { LiveTrackerPresenter } from "../live-tracker-presenter";
import { SeriesAnalyticsController } from "../../../controllers/series-analytics/series-analytics-controller";
import type {
  LiveTrackerConnection,
  LiveTrackerListener,
  LiveTrackerService,
  LiveTrackerSubscription,
  LiveTrackerStatusListener,
} from "../../../services/live-tracker/types";
import { aFakeMatchAnalyticsServiceWith } from "../../../services/stats/fakes/match-analytics.fake";
import { aFakeSeriesMatchesServiceWith } from "../../../services/series-matches/fakes/series-matches.fake";
import type { SeriesMatchesService } from "../../../services/series-matches/types";
import { LivePreSeriesCache } from "../../../services/live-pre-series/cache";
import type { LivePreSeriesService } from "../../../services/live-pre-series/types";
import {
  aFakeLivePreSeriesResponseWith,
  aFakeLivePreSeriesServiceWith,
} from "../../../services/live-pre-series/fakes/live-pre-series.fake";
import * as reconnectPolicy from "../../../services/base/reconnect-policy";
import { ComponentLoaderStatus } from "../../component-loader/component-loader";
import type { LiveTrackerSnapshot } from "../live-tracker-store";
import type { LiveTrackerViewModel } from "../types";
import { SeriesDetailStatsViewModelPresenter } from "../../series-stats/series-detail-stats-view-model-presenter";
import { StatsDetailController } from "../../../controllers/stats/stats-detail-controller";

class MockLiveTrackerConnection implements LiveTrackerConnection {
  private readonly statusListeners = new Set<LiveTrackerStatusListener>();
  private readonly messageListeners = new Set<LiveTrackerListener>();

  public subscribe(listener: LiveTrackerListener): LiveTrackerSubscription {
    this.messageListeners.add(listener);
    return {
      unsubscribe: (): void => {
        this.messageListeners.delete(listener);
      },
    };
  }

  public subscribeStatus(listener: LiveTrackerStatusListener): LiveTrackerSubscription {
    this.statusListeners.add(listener);
    return {
      unsubscribe: (): void => {
        this.statusListeners.delete(listener);
      },
    };
  }

  public disconnect(): void {
    this.statusListeners.clear();
    this.messageListeners.clear();
  }

  public emitStatus(status: Parameters<LiveTrackerStatusListener>[0], detail?: string): void {
    for (const listener of this.statusListeners) {
      listener(status, detail);
    }
  }

  public emitMessage(message: LiveTrackerMessage): void {
    for (const listener of this.messageListeners) {
      listener(message);
    }
  }
}

class MockLiveTrackerService implements LiveTrackerService {
  public connectionCount = 0;

  public async connect(): Promise<LiveTrackerConnection> {
    this.connectionCount++;
    return Promise.resolve(new MockLiveTrackerConnection());
  }
}

class MockLiveTrackerStore {
  private snapshot: LiveTrackerSnapshot;
  public readonly subscribers = new Set<() => void>();

  public constructor() {
    this.snapshot = {
      params: {
        type: "team",
        server: "1",
        queue: "3",
      },
      connectionState: "idle",
      statusText: "",
      lastStateMessage: null,
      hasConnection: false,
      hasReceivedInitialData: false,
      seriesDetail: null,
      seriesDetailStatus: ComponentLoaderStatus.PENDING,
      seriesDetailError: null,
      matchCoreById: new Map(),
      fullMatchById: new Map(),
      seriesAnalyticsByMatchId: new Map(),
      livePreSeriesResponse: null,
      livePreSeriesStatus: ComponentLoaderStatus.PENDING,
      livePreSeriesError: null,
    };
  }

  public getSnapshot(): LiveTrackerSnapshot {
    return this.snapshot;
  }

  public setSnapshot(snapshot: LiveTrackerSnapshot): void {
    this.snapshot = snapshot;
    for (const subscriber of this.subscribers) {
      subscriber();
    }
  }

  public subscribe(listener: () => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }
}

interface PresenterFactoryOptions {
  readonly getUrl: () => URL;
  readonly liveTrackerService: LiveTrackerService;
  readonly store: MockLiveTrackerStore;
  readonly matchAnalyticsService?: MatchAnalyticsService;
  readonly seriesMatchesService?: SeriesMatchesService;
  readonly livePreSeriesService?: LivePreSeriesService;
  readonly enableMatchCore?: boolean;
}

function createPresenter({
  getUrl,
  liveTrackerService,
  store,
  matchAnalyticsService = aFakeMatchAnalyticsServiceWith(),
  seriesMatchesService = aFakeSeriesMatchesServiceWith(),
  livePreSeriesService = aFakeLivePreSeriesServiceWith(),
  enableMatchCore = false,
}: PresenterFactoryOptions): LiveTrackerPresenter {
  const target: { presenter?: LiveTrackerPresenter | undefined } = {};
  const analyticsController = new SeriesAnalyticsController({
    matchAnalyticsService,
    onChange: (analyticsByMatchId): void => {
      target.presenter?.setAnalytics(analyticsByMatchId);
    },
  });
  const presenter = new LiveTrackerPresenter({
    getUrl,
    liveTrackerService,
    store,
    seriesMatchesService,
    livePreSeriesCache: new LivePreSeriesCache(livePreSeriesService),
    analyticsController,
    enableMatchCore,
  });
  target.presenter = presenter;
  return presenter;
}

function presentSnapshot(snapshot: LiveTrackerSnapshot): LiveTrackerViewModel {
  const detailModel =
    snapshot.seriesDetail == null
      ? null
      : new SeriesDetailStatsViewModelPresenter(new StatsDetailController()).present(
          snapshot.seriesDetail,
          snapshot.seriesAnalyticsByMatchId,
        );
  return LiveTrackerPresenter.present(snapshot, detailModel);
}

describe("LiveTrackerPresenter pending match headers", () => {
  it("uses the game category icon when the display name is unrecognized", () => {
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        matchSummaries: [
          {
            ...summary,
            gameType: "Custom Mode",
            gameTypeAndMap: "Custom Mode: Aquarius",
            gameInfo: {
              mapAssetId: "map-a",
              mapVersionId: "v1",
              gameVariantCategory: GameVariantCategory.MultiplayerOddball,
            },
          },
        ],
      },
    };
    const snapshot = {
      ...new MockLiveTrackerStore().getSnapshot(),
      lastStateMessage: message,
    };

    const viewModel = presentSnapshot(snapshot);

    expect(viewModel.pendingMatchHeaders[0]?.gameModeIconUrl).toBe(
      gameModeIconSrc(GameVariantCategory.MultiplayerOddball),
    );
  });
});

describe("LiveTrackerPresenter substitution framing", () => {
  it("reconciles live notices only with current detail and retains fallback and final state", () => {
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const matches = ["first", "second"].map((matchId, index) => ({
      ...summary,
      matchId,
      startTime: `2025-01-01T00:${index === 0 ? "00" : "20"}:00.000Z`,
      endTime: `2025-01-01T00:${index === 0 ? "10" : "30"}:00.000Z`,
    }));
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        status: "stopped" as const,
        players: ["1", "2", "3", "4", "5"].map((id) => ({ id, discordUsername: `Player ${id}` })),
        teams: [
          { name: "Alpha", playerIds: ["2"] },
          { name: "Bravo", playerIds: ["5"] },
        ],
        playersAssociationData: Object.fromEntries(
          ["1", "2", "3", "4", "5"].map((id) => [id, aFakePlayerAssociationDataWith({ xboxId: id })]),
        ),
        substitutions: [
          { playerOutId: "1", playerInId: "2", teamIndex: 0, teamName: "Alpha", timestamp: "2025-01-01T00:50:00Z" },
          { playerOutId: "4", playerInId: "5", teamIndex: 1, teamName: "Bravo", timestamp: "2025-01-01T00:50:00Z" },
        ],
        matchSummaries: matches,
        rawMatches: {},
        plannedMaps: [],
      },
    };
    const detail = aFakeSeriesDetailResponseWith({
      matches: {
        matchIds: matches.map((match) => match.matchId),
        results: matches.map((match) => ({
          status: "resolved",
          matchId: match.matchId,
          detail: aFakeMatchDetailWith({
            matchId: match.matchId,
            startTime: match.startTime,
            endTime: match.endTime,
            players: [
              aFakePlayerWith({ xuid: "1", gamertag: "Original" }),
              aFakePlayerWith({ xuid: "3", gamertag: "Observed" }),
            ],
          }),
        })),
      },
      aggregation: {
        status: "resolved",
        gamesPlayed: 2,
        completedGameCount: 2,
        players: [],
        teams: [
          aFakeSeriesTeamWith({ seriesTeamId: 7, name: "Alpha" }),
          aFakeSeriesTeamWith({ seriesTeamId: 9, name: "Bravo" }),
        ],
      },
      rosterChanges: {
        status: "available",
        intervals: [
          {
            status: "available",
            beforeMatchId: "first",
            afterMatchId: "second",
            afterEndTime: matches[0].endTime,
            beforeStartTime: matches[1].startTime,
            changes: [{ seriesTeamId: 7, removedXuids: ["1"], addedXuids: ["3"], confidence: "strong" }],
          },
        ],
      },
    });
    const snapshot = { ...new MockLiveTrackerStore().getSnapshot(), lastStateMessage: message, seriesDetail: detail };
    const model = presentSnapshot(snapshot);
    expect(model.sortedSubstitutions.map((sub) => sub.playerOutId)).toEqual(["4"]);
    expect(model.matchSubstitutions.trailing.map((sub) => sub.playerOutId)).toEqual(["4"]);
    expect(model.detailViewModel?.matchDetails[1]?.rosterNotices?.[0]).toContain("Observed subbed in for Original");
    expect(presentSnapshot({ ...snapshot, seriesDetail: null }).sortedSubstitutions).toHaveLength(2);
    const newMatch = { ...summary, matchId: "third", endTime: "2025-01-01T01:00:00Z" };
    const appended = { ...message, data: { ...message.data, matchSummaries: [...matches, newMatch] } };
    Object.assign(snapshot, { lastStateMessage: appended, seriesDetailStatus: ComponentLoaderStatus.ERROR });
    const failedAppend = presentSnapshot(snapshot);
    expect(failedAppend.sortedSubstitutions).toHaveLength(2);
    expect(failedAppend.seriesDetail).toMatchObject({ rosterChanges: undefined });
    expect(failedAppend.detailViewModel?.matchDetails[1]?.rosterNotices).toEqual([]);
  });

  it.each([true, false])("groups chronological notices around completed matches (matches: %s)", (hasMatches) => {
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const timestamps = [
      "2025-01-01T00:25:00.000Z",
      "2025-01-01T00:05:00.000Z",
      "2025-01-01T00:10:00.000Z",
      "2025-01-01T00:15:00.000Z",
    ];
    const model = presentSnapshot({
      ...new MockLiveTrackerStore().getSnapshot(),
      seriesDetail: hasMatches
        ? aFakeSeriesDetailResponseWith({
            matches: {
              matchIds: ["first", "second"],
              results: ["first", "second"].map((matchId) => ({ status: "unavailable", matchId, reason: "not-found" })),
            },
          })
        : null,
      lastStateMessage: {
        ...sampleLiveTrackerStateMessage,
        data: {
          ...sampleLiveTrackerStateMessage.data,
          players: [
            { id: "out", discordUsername: "Original" },
            { id: "in", discordUsername: "Replacement" },
          ],
          teams: [{ name: "Team", playerIds: ["in"] }],
          substitutions: timestamps.map((timestamp) => ({
            playerOutId: "out",
            playerInId: "in",
            teamIndex: 0,
            teamName: "Team",
            timestamp,
          })),
          matchSummaries: hasMatches
            ? [
                { ...summary, matchId: "second", endTime: "2025-01-01T00:20:00.000Z" },
                { ...summary, matchId: "first", endTime: "2025-01-01T00:10:00.000Z" },
              ]
            : [],
          rawMatches: {},
          plannedMaps: [],
        },
      },
    });
    expect(model.matchSubstitutions.byMatchId.get("first")?.map((notice) => notice.timestamp)).toEqual(
      hasMatches ? timestamps.slice(1, 3) : undefined,
    );
    expect(model.matchSubstitutions.byMatchId.get("second")?.map((notice) => notice.timestamp)).toEqual(
      hasMatches ? timestamps.slice(3) : undefined,
    );
    expect(model.matchSubstitutions.trailing.map((notice) => notice.timestamp)).toEqual(
      hasMatches ? timestamps.slice(0, 1) : [...timestamps].sort(),
    );
  });
});

describe("LiveTrackerPresenter captured pre-series data", () => {
  beforeEach((): void => {
    vi.useFakeTimers();
  });

  it("does not request cores by default", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const service = aFakeSeriesMatchesServiceWith();
    const core = vi.spyOn(service, "getMatchCore");
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService: service,
    });
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage(sampleLiveTrackerStateMessage);
    await vi.runAllTimersAsync();
    presenter.retrySeriesDetails();
    await vi.runAllTimersAsync();
    expect(store.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.LOADED);
    expect(store.getSnapshot().matchCoreById.size).toBe(0);
    expect(store.getSnapshot().fullMatchById.size).toBe(0);
    expect(core).not.toHaveBeenCalled();
    presenter.dispose();
  });

  it("passes an empty Xbox identity to series stats as unresolved", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const getSeriesDetail = vi.spyOn(seriesMatchesService, "getSeriesDetail");
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService,
    });
    const { data } = sampleLiveTrackerStateMessage;
    const playerId = Preconditions.checkExists(Object.keys(data.playersAssociationData ?? {})[0]);
    const player = Preconditions.checkExists(data.playersAssociationData?.[playerId]);

    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage({
      ...sampleLiveTrackerStateMessage,
      data: {
        ...data,
        playersAssociationData: {
          ...data.playersAssociationData,
          [playerId]: { ...player, xboxId: "" },
        },
      },
    });
    await vi.runAllTimersAsync();

    expect(getSeriesDetail).toHaveBeenCalledWith(
      `guild:${data.guildId}/queue/${data.queueNumber.toString()}`,
      expect.any(Array),
      undefined,
      undefined,
      expect.objectContaining({
        playersAssociationData: expect.objectContaining({ [playerId]: { xboxId: null } }),
      }),
    );
    expect(store.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.LOADED);
    presenter.dispose();
  });

  afterEach((): void => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("does not reuse a returning player's earlier capture during loading, failure or stop", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const { data } = sampleLiveTrackerStateMessage;
    const team = Preconditions.checkExists(data.teams[0]);
    const playerId = Preconditions.checkExists(team.playerIds[0]);
    const captured = aFakePlayerAssociationDataWith({ gamertag: "Captured player", currentRank: 1300 });
    const first = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...data,
        seriesStartedAt: "2026-11-06T00:00:00.000Z",
        substitutions: [],
        matchSummaries: [],
        players: [...data.players, { id: "replacement", discordUsername: "Replacement" }],
        playersAssociationData: { [playerId]: { ...captured, gamertag: "Broadcast player", currentRank: 1900 } },
      },
    };
    const response = aFakeLivePreSeriesResponseWith({
      guildId: data.guildId,
      queueNumber: data.queueNumber,
      seriesStartedAt: first.data.seriesStartedAt,
      players: [{ playerId, teamIndex: 0, rosterJoinedAt: first.data.seriesStartedAt, captured }],
    });
    const service = aFakeLivePreSeriesServiceWith(response);
    let rejectRefresh: ((error: Error) => void) | undefined;
    vi.spyOn(service, "getCapturedRoster")
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(response)
      .mockImplementationOnce(
        async () =>
          new Promise((_resolve, reject) => {
            rejectRefresh = reject;
          }),
      );
    const presenter = createPresenter({
      getUrl: (): URL => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      livePreSeriesService: service,
    });
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage(first);
    await vi.runAllTimersAsync();
    expect(presentSnapshot(store.getSnapshot()).livePreSeriesPlayersAssociationData?.[playerId]).toBe(captured);
    const wrongTeamModel = presentSnapshot({
      ...store.getSnapshot(),
      livePreSeriesResponse: {
        ...response,
        players: response.players.map((player) => ({ ...player, teamIndex: 1 })),
      },
    });
    expect(wrongTeamModel.livePreSeriesPlayersAssociationData?.[playerId]?.gamertag).toBeNull();
    const substitution = {
      playerOutId: playerId,
      playerInId: "replacement",
      teamIndex: 0,
      teamName: team.name,
      timestamp: "2026-11-06T00:01:00.000Z",
    };
    connection.emitMessage({
      ...first,
      data: {
        ...first.data,
        players: [...data.players, { id: "replacement", discordUsername: "Replacement" }],
        teams: data.teams.map((entry) => ({
          ...entry,
          playerIds: entry.playerIds.map((id) => (id === playerId ? "replacement" : id)),
        })),
        substitutions: [substitution],
      },
    });
    await vi.runAllTimersAsync();
    const rejoined = {
      ...first,
      data: {
        ...first.data,
        substitutions: [
          substitution,
          { ...substitution, playerOutId: "replacement", playerInId: playerId, timestamp: "2026-11-06T00:02:00.000Z" },
        ],
      },
    };
    connection.emitMessage(rejoined);
    await vi.runAllTimersAsync();
    expect(store.getSnapshot().livePreSeriesStatus).toBe(ComponentLoaderStatus.LOADING);
    expect(presentSnapshot(store.getSnapshot()).livePreSeriesPlayersAssociationData?.[playerId]?.gamertag).toBeNull();
    Preconditions.checkExists(rejectRefresh)(new Error("capture refresh failed"));
    await vi.runAllTimersAsync();
    expect(store.getSnapshot().livePreSeriesStatus).toBe(ComponentLoaderStatus.ERROR);
    expect(
      presentSnapshot(store.getSnapshot()).livePreSeriesPlayersAssociationData?.[playerId]?.currentRank,
    ).toBeNull();
    connection.emitMessage({ ...rejoined, data: { ...rejoined.data, status: "stopped" } });
    const model = presentSnapshot(store.getSnapshot());
    expect(model.livePreSeriesPlayersAssociationData?.[playerId]?.gamertag).toBeNull();
    expect(model.state?.playersAssociationData).toBe(first.data.playersAssociationData);
    expect(model.state?.playersAssociationData?.[playerId]?.currentRank).toBe(1900);
    presenter.dispose();
  });

  it("reloads captured data when substitutions and series scope change", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const service = aFakeLivePreSeriesServiceWith();
    const loadSpy = vi.spyOn(service, "getCapturedRoster");
    const first = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        seriesStartedAt: "2026-11-06T00:00:00.000Z",
        matchSummaries: [],
      },
    };
    const playerOut = Preconditions.checkExists(first.data.players[0]);
    const playerIn = Preconditions.checkExists(first.data.players[1]);
    const changed = {
      ...first,
      data: {
        ...first.data,
        seriesStartedAt: "2026-11-07T00:00:00.000Z",
        substitutions: [
          {
            playerOutId: playerOut.id,
            playerInId: playerIn.id,
            teamIndex: 0,
            teamName: Preconditions.checkExists(first.data.teams[0]).name,
            timestamp: "2026-11-07T00:01:00.000Z",
          },
        ],
      },
    };
    const presenter = createPresenter({
      getUrl: (): URL => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      livePreSeriesService: service,
    });
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage(first);
    await vi.runAllTimersAsync();
    connection.emitMessage(changed);
    await vi.runAllTimersAsync();

    expect(loadSpy).toHaveBeenCalledTimes(2);
    presenter.dispose();
  });
});

describe("LiveTrackerPresenter live detail integration", () => {
  beforeEach((): void => {
    vi.useFakeTimers();
  });

  it.each([
    [true, false],
    [false, false],
    [true, true],
    [false, true],
  ])(
    "retains in-flight outcomes when resume-before-completion is %s and failure is %s",
    async (resumeBeforeCompletion, fails) => {
      const store = new MockLiveTrackerStore();
      const connection = new MockLiveTrackerConnection();
      const liveTrackerService = new MockLiveTrackerService();
      vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
      const service = aFakeSeriesMatchesServiceWith();
      const first = await service.getMatchCore("first");
      let releaseFirst: ((value: typeof first) => void) | undefined;
      let rejectFirst: ((error: Error) => void) | undefined;
      const core = vi.spyOn(service, "getMatchCore").mockImplementationOnce(
        async () =>
          new Promise((resolve, reject) => {
            releaseFirst = resolve;
            rejectFirst = reject;
          }),
      );
      vi.spyOn(service, "getSeriesDetail").mockImplementation(async () => new Promise(() => undefined));
      const presenter = createPresenter({
        getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
        liveTrackerService,
        store,
        seriesMatchesService: service,
        enableMatchCore: true,
      });
      presenter.setCoreRequestsEnabled(false);
      presenter.start();
      await vi.runAllTimersAsync();
      const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
      connection.emitMessage({
        ...sampleLiveTrackerStateMessage,
        data: {
          ...sampleLiveTrackerStateMessage.data,
          matchSummaries: [
            { ...summary, matchId: "first" },
            { ...summary, matchId: "second" },
          ],
        },
      });
      await vi.runAllTimersAsync();
      expect(core).not.toHaveBeenCalled();
      presenter.setCoreRequestsEnabled(true);
      await vi.runAllTimersAsync();
      expect(core.mock.calls).toEqual([["first"]]);
      presenter.setCoreRequestsEnabled(false);
      if (resumeBeforeCompletion) {
        presenter.setCoreRequestsEnabled(true);
        await vi.runAllTimersAsync();
        expect(core.mock.calls).toEqual([["first"]]);
      }
      if (fails) {
        Preconditions.checkExists(rejectFirst)(new Error("core failed"));
      } else {
        Preconditions.checkExists(releaseFirst)(first);
      }
      await vi.runAllTimersAsync();
      expect(store.getSnapshot().matchCoreById.get("first")).toEqual(
        fails ? { status: "error", message: "core failed" } : first,
      );
      if (!resumeBeforeCompletion) {
        expect(core.mock.calls).toEqual([["first"]]);
        presenter.setCoreRequestsEnabled(true);
      }
      await vi.runAllTimersAsync();
      expect(core.mock.calls).toEqual([["first"], ["second"]]);
      presenter.setCoreRequestsEnabled(false);
      presenter.setCoreRequestsEnabled(true);
      await vi.runAllTimersAsync();
      expect(core).toHaveBeenCalledTimes(2);
      presenter.dispose();
    },
  );

  it("invalidates a paused in-flight core when tracker identity changes", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const service = aFakeSeriesMatchesServiceWith();
    const first = await service.getMatchCore("first");
    let releaseFirst: ((value: typeof first) => void) | undefined;
    const core = vi.spyOn(service, "getMatchCore").mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          releaseFirst = resolve;
        }),
    );
    vi.spyOn(service, "getSeriesDetail").mockImplementation(async () => new Promise(() => undefined));
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService: service,
      enableMatchCore: true,
    });
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: { ...sampleLiveTrackerStateMessage.data, matchSummaries: [{ ...summary, matchId: "first" }] },
    };
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage(message);
    presenter.setCoreRequestsEnabled(false);
    connection.emitMessage({ ...message, data: { ...message.data, guildId: "other-guild" } });
    Preconditions.checkExists(releaseFirst)(first);
    await vi.runAllTimersAsync();
    expect(store.getSnapshot().matchCoreById.get("first")?.status).toBe("pending");
    expect(core).toHaveBeenCalledTimes(1);
    presenter.setCoreRequestsEnabled(true);
    await vi.runAllTimersAsync();
    expect(core.mock.calls).toEqual([["first"], ["first"]]);
    expect(store.getSnapshot().matchCoreById.get("first")?.status).toBe("resolved");
    presenter.dispose();
  });

  it("stops queued unique cores when full detail resolves first", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const service = aFakeSeriesMatchesServiceWith();
    const coreResult = await service.getMatchCore("first");
    let resolveFirst: ((value: typeof coreResult) => void) | undefined;
    const core = vi.spyOn(service, "getMatchCore").mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService: service,
      enableMatchCore: true,
    });
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage({
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        matchSummaries: [
          { ...summary, matchId: "first" },
          { ...summary, matchId: "first" },
          { ...summary, matchId: "second" },
        ],
      },
    });
    await vi.runAllTimersAsync();
    expect(core.mock.calls).toEqual([["first"]]);
    expect(store.getSnapshot().matchCoreById.size).toBe(2);
    expect(store.getSnapshot().matchCoreById.get("second")).toEqual({ status: "covered" });
    const full = store.getSnapshot().seriesDetail;
    expect(full).not.toBeNull();
    expect(store.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.LOADED);
    Preconditions.checkExists(resolveFirst)(coreResult);
    await vi.runAllTimersAsync();
    expect(core.mock.calls).toEqual([["first"]]);
    expect(store.getSnapshot().matchCoreById.get("first")).toEqual(coreResult);
    expect(presentSnapshot(store.getSnapshot()).matchCoreById.get("second")?.status).toBe("covered");
    expect(store.getSnapshot().seriesDetail).toBe(full);
    expect(presentSnapshot(store.getSnapshot()).reconciledMatches.map(({ status }) => status)).toEqual([
      "full",
      "full",
    ]);
    presenter.dispose();
  });

  it("reconciles partial full results with cores and retains full matches through failed refreshes", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const service = aFakeSeriesMatchesServiceWith();
    const getFull = service.getSeriesDetail.bind(service);
    const getCore = service.getMatchCore.bind(service);
    const ids = ["first", "second", "third", "fourth"];
    const response = await getFull("series", ids);
    let resolveFull: ((value: typeof response) => void) | undefined;
    let rejectRefresh: ((error: Error) => void) | undefined;
    vi.spyOn(service, "getSeriesDetail")
      .mockImplementationOnce(
        async () =>
          new Promise((resolve) => {
            resolveFull = resolve;
          }),
      )
      .mockImplementationOnce(
        async () =>
          new Promise((_resolve, reject) => {
            rejectRefresh = reject;
          }),
      )
      .mockResolvedValueOnce({
        ...response,
        matches: {
          ...response.matches,
          results: response.matches.results.map((result) => {
            if (result.matchId === "first") {
              return { status: "unavailable", matchId: "first", reason: "fetch-failed" };
            }
            if (result.matchId === "third" && result.status === "resolved") {
              return { ...result, detail: { ...result.detail, map: { ...result.detail.map, name: "Updated" } } };
            }
            return result;
          }),
        },
        aggregation: { status: "unavailable", reason: "incomplete-matches" },
      });
    vi.spyOn(service, "getMatchCore")
      .mockImplementationOnce(getCore)
      .mockImplementationOnce(getCore)
      .mockRejectedValueOnce(new Error("core transport failed"))
      .mockResolvedValueOnce({ status: "unavailable", matchId: "fourth", reason: "forbidden" });
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService: service,
      enableMatchCore: true,
    });
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage({
      ...sampleLiveTrackerStateMessage,
      data: { ...sampleLiveTrackerStateMessage.data, matchSummaries: ids.map((matchId) => ({ ...summary, matchId })) },
    });
    await vi.runAllTimersAsync();
    expect(presentSnapshot(store.getSnapshot()).reconciledMatches).toMatchObject([
      { matchId: "first", status: "core", fullRequest: { status: "pending" } },
      { matchId: "second", status: "core", fullRequest: { status: "pending" } },
      { matchId: "third", status: "error", message: "core transport failed" },
      { matchId: "fourth", status: "unavailable", reason: "forbidden" },
    ]);
    Preconditions.checkExists(resolveFull)({
      ...response,
      matches: {
        ...response.matches,
        results: response.matches.results.map((result) =>
          result.matchId === "second" ? { status: "unavailable", matchId: "second", reason: "fetch-failed" } : result,
        ),
      },
      aggregation: { status: "unavailable", reason: "incomplete-matches" },
    });
    await vi.runAllTimersAsync();
    expect(presentSnapshot(store.getSnapshot()).reconciledMatches).toMatchObject([
      { matchId: "first", status: "full", fullRequest: { status: "resolved" } },
      { matchId: "second", status: "core", fullRequest: { status: "unavailable", reason: "fetch-failed" } },
      { matchId: "third", status: "full" },
      { matchId: "fourth", status: "full" },
    ]);
    presenter.retrySeriesDetails();
    expect(presentSnapshot(store.getSnapshot()).reconciledMatches).toMatchObject([
      { status: "full", fullRequest: { status: "pending" } },
      { status: "core", fullRequest: { status: "pending" } },
      { status: "full", fullRequest: { status: "pending" } },
      { status: "full", fullRequest: { status: "pending" } },
    ]);
    Preconditions.checkExists(rejectRefresh)(new Error("full refresh failed"));
    await vi.runAllTimersAsync();
    expect(presentSnapshot(store.getSnapshot()).reconciledMatches[0]).toMatchObject({
      status: "full",
      fullRequest: { status: "error", message: "full refresh failed" },
    });
    expect(presentSnapshot(store.getSnapshot()).reconciledMatches[1]).toMatchObject({
      status: "core",
      fullRequest: { status: "error", message: "full refresh failed" },
    });
    presenter.retrySeriesDetails();
    await vi.runAllTimersAsync();
    expect(presentSnapshot(store.getSnapshot()).reconciledMatches).toMatchObject([
      { matchId: "first", status: "full", fullRequest: { status: "unavailable", reason: "fetch-failed" } },
      { matchId: "second", status: "full", fullRequest: { status: "resolved" } },
      { matchId: "third", status: "full" },
      { matchId: "fourth", status: "full" },
    ]);
    expect(presentSnapshot(store.getSnapshot()).reconciledMatches[2]).toMatchObject({
      status: "full",
      detail: { map: { name: "Updated" } },
    });
    expect(store.getSnapshot().seriesDetail?.aggregation.status).toBe("unavailable");
    presenter.dispose();
  });

  it("scopes retained match details to compatible context and tracker identity", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const service = aFakeSeriesMatchesServiceWith();
    const full = await service.getSeriesDetail("series", ["first", "second"]);
    let resolveAppend: ((value: typeof full) => void) | undefined;
    vi.spyOn(service, "getSeriesDetail")
      .mockResolvedValueOnce({ ...full, matches: { matchIds: ["first"], results: full.matches.results.slice(0, 1) } })
      .mockImplementationOnce(
        async () =>
          new Promise((resolve) => {
            resolveAppend = resolve;
          }),
      )
      .mockImplementation(async () => new Promise(() => undefined));
    vi.spyOn(service, "getMatchCore").mockImplementation(async () => new Promise(() => undefined));
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService: service,
      enableMatchCore: true,
    });
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: { ...sampleLiveTrackerStateMessage.data, matchSummaries: [{ ...summary, matchId: "first" }] },
    };
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage(message);
    await vi.runAllTimersAsync();
    connection.emitMessage({
      ...message,
      data: { ...message.data, matchSummaries: [...message.data.matchSummaries, { ...summary, matchId: "second" }] },
    });
    expect(presentSnapshot(store.getSnapshot()).reconciledMatches).toMatchObject([
      { matchId: "first", status: "full", fullRequest: { status: "pending" } },
      { matchId: "second", status: "pending" },
    ]);
    connection.emitMessage({
      ...message,
      data: { ...message.data, teams: message.data.teams.map((team) => ({ ...team, name: `${team.name}!` })) },
    });
    expect(presentSnapshot(store.getSnapshot()).reconciledMatches).toMatchObject([
      { matchId: "first", status: "pending", fullRequest: { status: "pending" } },
    ]);
    connection.emitMessage({
      ...message,
      data: { ...message.data, guildId: "new-guild", matchSummaries: [{ ...summary, matchId: "first" }] },
    });
    expect(presentSnapshot(store.getSnapshot()).reconciledMatches).toMatchObject([
      { matchId: "first", status: "pending", fullRequest: { status: "pending" } },
    ]);
    Preconditions.checkExists(resolveAppend)(full);
    await vi.runAllTimersAsync();
    expect(presentSnapshot(store.getSnapshot()).reconciledMatches).toMatchObject([
      { matchId: "first", status: "pending", fullRequest: { status: "pending" } },
    ]);
    presenter.dispose();
  });

  it("uses newly resolved matches from partial refreshes to skip queued cores", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const service = aFakeSeriesMatchesServiceWith();
    const previous = await service.getSeriesDetail("series", ["first"]);
    const update = await service.getSeriesDetail("series", ["first", "second", "third"]);
    const firstCore = await service.getMatchCore("first");
    let resolveCore: ((value: typeof firstCore) => void) | undefined;
    vi.spyOn(service, "getSeriesDetail")
      .mockResolvedValueOnce(previous)
      .mockResolvedValueOnce({
        ...update,
        matches: {
          ...update.matches,
          results: update.matches.results.map((result) =>
            result.matchId === "second" ? { status: "unavailable", matchId: "second", reason: "fetch-failed" } : result,
          ),
        },
        aggregation: { status: "unavailable", reason: "incomplete-matches" },
      });
    const coreSpy = vi.spyOn(service, "getMatchCore").mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          resolveCore = resolve;
        }),
    );
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService: service,
      enableMatchCore: true,
    });
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: { ...sampleLiveTrackerStateMessage.data, matchSummaries: [{ ...summary, matchId: "first" }] },
    };
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage(message);
    await vi.runAllTimersAsync();
    connection.emitMessage({
      ...message,
      data: {
        ...message.data,
        matchSummaries: ["first", "second", "third"].map((matchId) => ({ ...summary, matchId })),
      },
    });
    await vi.runAllTimersAsync();
    expect(store.getSnapshot().seriesDetail).toEqual(previous);
    expect(presentSnapshot(store.getSnapshot()).reconciledMatches).toMatchObject([
      { matchId: "first", status: "full" },
      { matchId: "second", status: "pending", fullRequest: { status: "unavailable", reason: "fetch-failed" } },
      { matchId: "third", status: "full" },
    ]);
    Preconditions.checkExists(resolveCore)(firstCore);
    await vi.runAllTimersAsync();
    expect(coreSpy.mock.calls).toEqual([["first"], ["second"]]);
    expect(presentSnapshot(store.getSnapshot()).reconciledMatches[1]).toMatchObject({ status: "core" });
    presenter.dispose();
  });

  it("distinguishes unavailable, failed and successful core results and continues after failures", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const service = aFakeSeriesMatchesServiceWith();
    vi.spyOn(service, "getSeriesDetail").mockImplementation(async () => new Promise(() => undefined));
    const emptyResult = await service.getMatchCore("third");
    if (emptyResult.status !== "resolved") {
      throw new Error("Expected resolved core fixture");
    }
    const core = vi
      .spyOn(service, "getMatchCore")
      .mockResolvedValueOnce({ status: "unavailable", matchId: "first", reason: "not-found" })
      .mockRejectedValueOnce(new Error("network error"))
      .mockResolvedValueOnce({ ...emptyResult, detail: { ...emptyResult.detail, players: [] } });
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService: service,
      enableMatchCore: true,
    });
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage({
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        matchSummaries: ["first", "second", "third"].map((matchId) => ({ ...summary, matchId })),
      },
    });
    await vi.runAllTimersAsync();
    expect(core.mock.calls).toEqual([["first"], ["second"], ["third"]]);
    expect(store.getSnapshot().matchCoreById.get("first")).toEqual({
      status: "unavailable",
      matchId: "first",
      reason: "not-found",
    });
    expect(store.getSnapshot().matchCoreById.get("second")).toEqual({ status: "error", message: "network error" });
    expect(store.getSnapshot().matchCoreById.get("third")).toMatchObject({
      status: "resolved",
      detail: { players: [] },
    });
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        teams: sampleLiveTrackerStateMessage.data.teams.map((team) => ({ ...team, name: `${team.name}!` })),
        matchSummaries: ["first", "second", "third"].map((matchId) => ({ ...summary, matchId })),
      },
    };
    connection.emitMessage(message);
    await vi.runAllTimersAsync();
    expect(core).toHaveBeenCalledTimes(3);
    connection.emitMessage({
      ...message,
      data: { ...message.data, matchSummaries: [...message.data.matchSummaries, { ...summary, matchId: "fourth" }] },
    });
    await vi.runAllTimersAsync();
    expect(core.mock.calls).toEqual([["first"], ["second"], ["third"], ["fourth"]]);
    expect(store.getSnapshot().matchCoreById.get("third")).toMatchObject({
      status: "resolved",
      detail: { players: [] },
    });
    connection.emitMessage({ ...message, data: { ...message.data, guildId: "another-guild" } });
    await vi.runAllTimersAsync();
    expect(core.mock.calls.slice(-3)).toEqual([["first"], ["second"], ["third"]]);
    expect(store.getSnapshot().matchCoreById.get("first")?.status).toBe("resolved");
    presenter.dispose();
  });

  it.each(["not-found", "forbidden", "fetch-failed"] as const)(
    "skips full-resolved matches but continues fallback for %s matches",
    async (reason) => {
      const store = new MockLiveTrackerStore();
      const connection = new MockLiveTrackerConnection();
      const liveTrackerService = new MockLiveTrackerService();
      vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
      const service = aFakeSeriesMatchesServiceWith();
      const first = await service.getMatchCore("first");
      const full = await service.getSeriesDetail("series", ["first", "second", "third"]);
      let resolveCore: ((value: typeof first) => void) | undefined;
      let resolveFull: ((value: typeof full) => void) | undefined;
      const core = vi.spyOn(service, "getMatchCore").mockImplementationOnce(
        async () =>
          new Promise((resolve) => {
            resolveCore = resolve;
          }),
      );
      vi.spyOn(service, "getSeriesDetail").mockImplementationOnce(
        async () =>
          new Promise((resolve) => {
            resolveFull = resolve;
          }),
      );
      const presenter = createPresenter({
        getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
        liveTrackerService,
        store,
        seriesMatchesService: service,
        enableMatchCore: true,
      });
      const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
      presenter.start();
      await vi.runAllTimersAsync();
      connection.emitMessage({
        ...sampleLiveTrackerStateMessage,
        data: {
          ...sampleLiveTrackerStateMessage.data,
          matchSummaries: ["first", "second", "third"].map((matchId) => ({ ...summary, matchId })),
        },
      });
      Preconditions.checkExists(resolveFull)({
        ...full,
        matches: {
          ...full.matches,
          results: full.matches.results.map((result) =>
            result.matchId === "third" ? { status: "unavailable", matchId: "third", reason } : result,
          ),
        },
      });
      await vi.runAllTimersAsync();
      expect(store.getSnapshot().matchCoreById.get("second")).toEqual({ status: "covered" });
      expect(store.getSnapshot().matchCoreById.get("third")).toEqual({ status: "pending" });
      Preconditions.checkExists(resolveCore)(first);
      await vi.runAllTimersAsync();
      expect(core.mock.calls).toEqual([["first"], ["third"]]);
      expect(store.getSnapshot().matchCoreById.get("third")?.status).toBe("resolved");
      expect(store.getSnapshot().seriesDetailStatus).toBe(
        reason === "fetch-failed" ? ComponentLoaderStatus.ERROR : ComponentLoaderStatus.LOADED,
      );
      presenter.dispose();
    },
  );

  it("keeps unchanged in-flight cores across appends and ignores disposed completions", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const service = aFakeSeriesMatchesServiceWith();
    vi.spyOn(service, "getSeriesDetail").mockImplementation(async () => new Promise(() => undefined));
    const oldResult = await service.getMatchCore("old");
    let resolveOld: ((value: typeof oldResult) => void) | undefined;
    let resolveNew: ((value: typeof oldResult) => void) | undefined;
    const core = vi
      .spyOn(service, "getMatchCore")
      .mockImplementationOnce(
        async () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockImplementationOnce(
        async () =>
          new Promise((resolve) => {
            resolveNew = resolve;
          }),
      );
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService: service,
      enableMatchCore: true,
    });
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const message = (matchId: string): LiveTrackerMessage => ({
      ...sampleLiveTrackerStateMessage,
      data: { ...sampleLiveTrackerStateMessage.data, matchSummaries: [{ ...summary, matchId }] },
    });
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage(message("old"));
    await vi.runAllTimersAsync();
    connection.emitMessage({
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        matchSummaries: [
          { ...summary, matchId: "old" },
          { ...summary, matchId: "new" },
        ],
      },
    });
    expect(core.mock.calls).toEqual([["old"]]);
    Preconditions.checkExists(resolveOld)(oldResult);
    await vi.runAllTimersAsync();
    expect(core.mock.calls).toEqual([["old"], ["new"]]);
    expect(store.getSnapshot().matchCoreById.get("old")).toEqual(oldResult);
    connection.emitMessage(message("new"));
    expect([...store.getSnapshot().matchCoreById.keys()]).toEqual(["new"]);
    expect(store.getSnapshot().matchCoreById.get("new")).toEqual({ status: "pending" });
    presenter.retrySeriesDetails();
    presenter.setCoreRequestsEnabled(false);
    presenter.dispose();
    const disposedSnapshot = store.getSnapshot();
    Preconditions.checkExists(resolveNew)(await aFakeSeriesMatchesServiceWith().getMatchCore("new"));
    await vi.runAllTimersAsync();
    expect(store.getSnapshot()).toBe(disposedSnapshot);
  });

  it("keeps core independent of full-detail retry and ignores a stale rejection", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const service = aFakeSeriesMatchesServiceWith();
    let rejectOld: ((error: Error) => void) | undefined;
    const core = vi.spyOn(service, "getMatchCore").mockImplementationOnce(
      async () =>
        new Promise((_resolve, reject) => {
          rejectOld = reject;
        }),
    );
    let resolveFull: ((value: Awaited<ReturnType<SeriesMatchesService["getSeriesDetail"]>>) => void) | undefined;
    vi.spyOn(service, "getSeriesDetail").mockImplementation(
      async () =>
        new Promise((resolve) => {
          resolveFull = resolve;
        }),
    );
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService: service,
      enableMatchCore: true,
    });
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const message = (matchId: string): LiveTrackerMessage => ({
      ...sampleLiveTrackerStateMessage,
      data: { ...sampleLiveTrackerStateMessage.data, matchSummaries: [{ ...summary, matchId }] },
    });
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage(message("old"));
    presenter.setCoreRequestsEnabled(false);
    connection.emitMessage(message("new"));
    presenter.setCoreRequestsEnabled(true);
    Preconditions.checkExists(rejectOld)(new Error("stale failure"));
    await vi.runAllTimersAsync();
    expect(core.mock.calls).toEqual([["old"], ["new"]]);
    expect(store.getSnapshot().matchCoreById.get("new")?.status).toBe("resolved");
    expect(store.getSnapshot().matchCoreById.has("old")).toBe(false);
    expect(store.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.LOADING);
    presenter.retrySeriesDetails();
    expect(core).toHaveBeenCalledTimes(2);
    const full = await aFakeSeriesMatchesServiceWith().getSeriesDetail("series", ["new"]);
    Preconditions.checkExists(resolveFull)(full);
    await vi.runAllTimersAsync();
    expect(store.getSnapshot().seriesDetail).toEqual(full);
    expect(store.getSnapshot().matchCoreById.get("new")?.status).toBe("resolved");
    presenter.dispose();
  });

  it("updates projected scores on connection messages without refetching unchanged details", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const detailSpy = vi.spyOn(seriesMatchesService, "getSeriesDetail");
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const first = {
      ...sampleLiveTrackerStateMessage,
      data: { ...sampleLiveTrackerStateMessage.data, matchSummaries: [summary], configuredScores: null },
    };
    const scores: LiveTrackerConfiguredScores = {
      seriesScore: [2, 0],
      matches: { [summary.matchId]: { gameScore: [40, 50], gameSubScore: null } },
    };
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService,
    });
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage(first);
    await vi.runAllTimersAsync();
    expect(presentSnapshot(store.getSnapshot()).state?.seriesScore).toBe("Unavailable");

    connection.emitMessage({ ...first, data: { ...first.data, configuredScores: scores } });
    expect(presentSnapshot(store.getSnapshot()).state?.seriesScore).toBe("2:0");
    expect(presentSnapshot(store.getSnapshot()).state?.matches[0]?.gameScore).toBe("40:50");

    const changedSeries: LiveTrackerConfiguredScores = { ...scores, seriesScore: [1, 1] };
    connection.emitMessage({ ...first, data: { ...first.data, configuredScores: changedSeries } });
    expect(presentSnapshot(store.getSnapshot()).state?.seriesScore).toBe("1:1");

    const changedGame: LiveTrackerConfiguredScores = {
      ...changedSeries,
      matches: { [summary.matchId]: { gameScore: [50, 40], gameSubScore: null } },
    };
    connection.emitMessage({ ...first, data: { ...first.data, configuredScores: changedGame } });
    expect(presentSnapshot(store.getSnapshot()).state?.matches[0]?.gameScore).toBe("50:40");

    const changedSubScore: LiveTrackerConfiguredScores = {
      ...changedGame,
      matches: { [summary.matchId]: { gameScore: [50, 40], gameSubScore: [2, 1] } },
    };
    connection.emitMessage({ ...first, data: { ...first.data, configuredScores: changedSubScore } });
    expect(presentSnapshot(store.getSnapshot()).state?.matches[0]?.gameSubScore).toBe("2:1");

    const updatedSubScore: LiveTrackerConfiguredScores = {
      ...changedGame,
      matches: { [summary.matchId]: { gameScore: [50, 40], gameSubScore: [1, 2] } },
    };
    connection.emitMessage({ ...first, data: { ...first.data, configuredScores: updatedSubScore } });
    expect(presentSnapshot(store.getSnapshot()).state?.matches[0]?.gameSubScore).toBe("1:2");

    const snapshot = store.getSnapshot();
    connection.emitMessage({
      ...first,
      data: {
        ...first.data,
        configuredScores: {
          seriesScore: [1, 1],
          matches: { [summary.matchId]: { gameScore: [50, 40], gameSubScore: [1, 2] } },
        },
      },
    });
    expect(store.getSnapshot()).toBe(snapshot);

    connection.emitMessage({ ...first, data: { ...first.data, configuredScores: changedGame } });
    expect(presentSnapshot(store.getSnapshot()).state?.matches[0]?.gameSubScore).toBeNull();

    const extraMatch: LiveTrackerConfiguredScores = {
      ...changedGame,
      matches: { ...changedGame.matches, another: { gameScore: [30, 20], gameSubScore: null } },
    };
    connection.emitMessage({ ...first, data: { ...first.data, configuredScores: extraMatch } });
    expect(presentSnapshot(store.getSnapshot()).state?.seriesScore).toBe("Unavailable");

    const differentMatch: LiveTrackerConfiguredScores = {
      ...changedGame,
      matches: { another: { gameScore: [50, 40], gameSubScore: null } },
    };
    connection.emitMessage({ ...first, data: { ...first.data, configuredScores: changedGame } });
    expect(presentSnapshot(store.getSnapshot()).state?.seriesScore).toBe("1:1");
    connection.emitMessage({ ...first, data: { ...first.data, configuredScores: differentMatch } });
    expect(presentSnapshot(store.getSnapshot()).state?.seriesScore).toBe("Unavailable");

    connection.emitMessage({ ...first, data: { ...first.data, configuredScores: updatedSubScore } });
    expect(presentSnapshot(store.getSnapshot()).state?.seriesScore).toBe("1:1");

    connection.emitMessage(first);
    const unavailable = presentSnapshot(store.getSnapshot()).state;
    expect(unavailable?.seriesScore).toBe("Unavailable");
    expect(unavailable?.matches[0]?.gameScore).toBe("Unavailable");
    expect(unavailable?.matches[0]?.gameSubScore).toBeNull();
    expect(detailSpy).toHaveBeenCalledTimes(1);
    presenter.dispose();
  });

  afterEach((): void => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([null, "🦅 2:0 🐍", "-", "2:0"])("does not trust unprojected snapshot scores (%s)", (seriesScore) => {
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const model = presentSnapshot({
      ...new MockLiveTrackerStore().getSnapshot(),
      lastStateMessage: {
        ...sampleLiveTrackerStateMessage,
        data: {
          ...sampleLiveTrackerStateMessage.data,
          seriesScore,
          matchSummaries: [{ ...summary, gameScore: "40:50" }],
        },
      },
      seriesDetailStatus: ComponentLoaderStatus.LOADING,
    });
    expect(model.state?.seriesScore).toBe("Unavailable");
    expect(model.state?.matches[0]?.gameScore).toBe("Unavailable");
  });

  it.each([
    ComponentLoaderStatus.PENDING,
    ComponentLoaderStatus.LOADING,
    ComponentLoaderStatus.ERROR,
    ComponentLoaderStatus.LOADED,
  ])("uses configured projection instead of detail scores (%s)", (seriesDetailStatus) => {
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const response = aFakeSeriesDetailResponseWith({
      matches: {
        matchIds: [summary.matchId],
        results: [{ status: "resolved", matchId: summary.matchId, detail: aFakeMatchDetailWith() }],
      },
    });
    const model = presentSnapshot({
      ...new MockLiveTrackerStore().getSnapshot(),
      lastStateMessage: {
        ...sampleLiveTrackerStateMessage,
        data: {
          ...sampleLiveTrackerStateMessage.data,
          seriesScore: "2:0",
          configuredScores: {
            seriesScore: [2, 0],
            matches: { [summary.matchId]: { gameScore: [40, 50], gameSubScore: [2, 1] } },
          },
          matchSummaries: [{ ...summary, gameScore: "40:50", gameSubScore: "2:1" }],
        },
      },
      seriesDetail: response,
      seriesDetailStatus,
    });
    expect(model.state?.seriesScore).toBe("2:0");
    expect(model.state?.matches[0]?.gameScore).toBe("40:50");
    expect(model.state?.matches[0]?.gameSubScore).toBe("2:1");
  });

  it("rejects a configured projection for a different match list", () => {
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const model = presentSnapshot({
      ...new MockLiveTrackerStore().getSnapshot(),
      lastStateMessage: {
        ...sampleLiveTrackerStateMessage,
        data: {
          ...sampleLiveTrackerStateMessage.data,
          matchSummaries: [summary],
          configuredScores: { seriesScore: [2, 0], matches: { stale: { gameScore: [40, 50], gameSubScore: null } } },
        },
      },
    });
    expect(model.state?.seriesScore).toBe("Unavailable");
    expect(model.state?.matches[0]?.gameScore).toBe("Unavailable");
  });

  it("keeps a known failed mapping unavailable when details are loaded", () => {
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const response = aFakeSeriesDetailResponseWith({
      matches: {
        matchIds: [summary.matchId],
        results: [{ status: "resolved", matchId: summary.matchId, detail: aFakeMatchDetailWith() }],
      },
      aggregation: { status: "unavailable", reason: "incomplete-matches" },
    });
    const model = presentSnapshot({
      ...new MockLiveTrackerStore().getSnapshot(),
      lastStateMessage: {
        ...sampleLiveTrackerStateMessage,
        data: {
          ...sampleLiveTrackerStateMessage.data,
          seriesScore: "2:0",
          configuredScores: null,
          matchSummaries: [summary],
        },
      },
      seriesDetail: response,
      seriesDetailStatus: ComponentLoaderStatus.LOADED,
    });
    expect(model.state?.seriesScore).toBe("Unavailable");
    expect(model.state?.matches[0]?.gameScore).toBe("Unavailable");
  });

  it("loads condensed detail with the configured live display context and no credential hint", async (): Promise<void> => {
    const mockStore = new MockLiveTrackerStore();
    const createdConnections: MockLiveTrackerConnection[] = [];
    const mockService = new MockLiveTrackerService();
    vi.spyOn(mockService, "connect").mockImplementation(async (): Promise<LiveTrackerConnection> => {
      const conn = new MockLiveTrackerConnection();
      createdConnections.push(conn);
      return Promise.resolve(conn);
    });
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const detailSpy = vi.spyOn(seriesMatchesService, "getSeriesDetail");
    const livePreSeriesService = aFakeLivePreSeriesServiceWith();
    const preSeriesSpy = vi.spyOn(livePreSeriesService, "getCapturedRoster");
    const presenter = createPresenter({
      getUrl: (): URL => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService: mockService,
      store: mockStore,
      seriesMatchesService,
      livePreSeriesService,
    });

    presenter.start();
    await vi.runAllTimersAsync();

    const connection = Preconditions.checkExists(createdConnections[0]);
    connection.emitStatus("connected");
    connection.emitMessage(sampleLiveTrackerStateMessage);
    await vi.runAllTimersAsync();

    const { data } = sampleLiveTrackerStateMessage;
    expect(detailSpy).toHaveBeenCalledTimes(1);
    expect(detailSpy).toHaveBeenCalledWith(
      `guild:${data.guildId}/queue/${data.queueNumber.toString()}`,
      data.matchSummaries.map((match) => match.matchId),
      undefined,
      undefined,
      {
        teams: data.teams.map(({ name, playerIds }) => ({ name, playerIds })),
        playersAssociationData: Object.fromEntries(
          Object.entries(data.playersAssociationData ?? {}).map(([id, value]) => [id, { xboxId: value.xboxId }]),
        ),
        substitutions: data.substitutions.map(({ playerOutId, playerInId, teamIndex, timestamp }) => ({
          playerOutId,
          playerInId,
          teamIndex,
          timestamp,
        })),
      },
    );
    expect(mockStore.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.LOADED);
    expect(preSeriesSpy).not.toHaveBeenCalled();
    expect(presentSnapshot(mockStore.getSnapshot()).state?.playersAssociationData).toBe(data.playersAssociationData);

    presenter.dispose();
  });

  it("does not refetch for heartbeat changes but refetches when match IDs or configured context changes", async (): Promise<void> => {
    const mockStore = new MockLiveTrackerStore();
    const createdConnections: MockLiveTrackerConnection[] = [];
    const mockService = new MockLiveTrackerService();
    vi.spyOn(mockService, "connect").mockImplementation(async (): Promise<LiveTrackerConnection> => {
      const conn = new MockLiveTrackerConnection();
      createdConnections.push(conn);
      return Promise.resolve(conn);
    });
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const detailSpy = vi.spyOn(seriesMatchesService, "getSeriesDetail");
    const presenter = createPresenter({
      getUrl: (): URL => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService: mockService,
      store: mockStore,
      seriesMatchesService,
    });

    presenter.start();
    await vi.runAllTimersAsync();

    const connection = Preconditions.checkExists(createdConnections[0]);
    connection.emitStatus("connected");
    connection.emitMessage(sampleLiveTrackerStateMessage);
    await vi.runAllTimersAsync();

    connection.emitMessage({
      ...sampleLiveTrackerStateMessage,
      timestamp: "2025-01-01T00:01:00.000Z",
      data: {
        ...sampleLiveTrackerStateMessage.data,
        lastUpdateTime: "2025-01-01T00:01:00.000Z",
        seriesStartedAt: "2025-01-01T00:00:00.000Z",
      },
    });
    await vi.runAllTimersAsync();
    expect(detailSpy).toHaveBeenCalledTimes(1);

    const { data } = sampleLiveTrackerStateMessage;
    connection.emitMessage({
      ...sampleLiveTrackerStateMessage,
      data: { ...data, matchSummaries: data.matchSummaries.slice(0, -1) },
    });
    await vi.runAllTimersAsync();
    expect(detailSpy).toHaveBeenCalledTimes(2);

    const latestData = {
      ...data,
      matchSummaries: data.matchSummaries.slice(0, -1),
      teams: data.teams.map((team, index) => (index === 0 ? { ...team, name: "Updated" } : team)),
    };
    connection.emitMessage({ ...sampleLiveTrackerStateMessage, data: latestData });
    await vi.runAllTimersAsync();
    expect(detailSpy).toHaveBeenCalledTimes(3);

    presenter.dispose();
  });

  it("retries failed detail requests and ignores responses from replaced sources", async (): Promise<void> => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const detailSpy = vi.spyOn(seriesMatchesService, "getSeriesDetail");
    let resolveOld: ((value: Awaited<ReturnType<SeriesMatchesService["getSeriesDetail"]>>) => void) | undefined;
    detailSpy.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    );
    detailSpy.mockRejectedValueOnce(new Error("detail unavailable"));
    const presenter = createPresenter({
      getUrl: (): URL => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService,
    });

    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage(sampleLiveTrackerStateMessage);
    const changedMessage = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        teams: sampleLiveTrackerStateMessage.data.teams.map((team, index) =>
          index === 0 ? { ...team, name: "Changed team" } : team,
        ),
      },
    };
    connection.emitMessage(changedMessage);
    await vi.runAllTimersAsync();
    expect(store.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.ERROR);

    presenter.retrySeriesDetails();
    await vi.runAllTimersAsync();
    resolveOld?.(
      await aFakeSeriesMatchesServiceWith().getSeriesDetail("old", ["old"], undefined, undefined, {
        teams: [
          { name: "one", playerIds: ["one"] },
          { name: "two", playerIds: ["two"] },
        ],
        playersAssociationData: {},
        substitutions: [],
      }),
    );
    await vi.runAllTimersAsync();
    expect(store.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.LOADED);
    expect(store.getSnapshot().seriesDetail?.seriesId).toBe(
      `guild:${sampleLiveTrackerStateMessage.data.guildId}/queue/${sampleLiveTrackerStateMessage.data.queueNumber.toString()}`,
    );
    presenter.dispose();
  });

  it("clears retained detail during an earlier insertion and after its refresh fails", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    let rejectRefresh: ((error: Error) => void) | undefined;
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService,
    });
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage({
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        matchSummaries: sampleLiveTrackerStateMessage.data.matchSummaries.slice(1),
      },
    });
    await vi.runAllTimersAsync();
    expect(store.getSnapshot().seriesDetail).not.toBeNull();
    vi.spyOn(seriesMatchesService, "getSeriesDetail").mockImplementationOnce(
      async () =>
        new Promise((_resolve, reject) => {
          rejectRefresh = reject;
        }),
    );
    connection.emitMessage(sampleLiveTrackerStateMessage);
    expect(store.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.LOADING);
    expect(store.getSnapshot().seriesDetail).toBeNull();
    Preconditions.checkExists(rejectRefresh)(new Error("insertion refresh failed"));
    await vi.runAllTimersAsync();
    expect(store.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.ERROR);
    expect(store.getSnapshot().seriesDetail).toBeNull();
    presenter.dispose();
  });

  it("uses snapshot scores while append detail loads and rejects stale detail after failure", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const laterSummary = {
      ...summary,
      matchId: "later-match",
      endTime: addMilliseconds(parseISO(summary.endTime), 1).toISOString(),
    };
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        substitutions: [
          {
            playerOutId: Preconditions.checkExists(sampleLiveTrackerStateMessage.data.players[0]).id,
            playerInId: Preconditions.checkExists(sampleLiveTrackerStateMessage.data.players[1]).id,
            teamIndex: 0,
            teamName: "Team 1",
            timestamp: addMilliseconds(parseISO(summary.endTime), 1).toISOString(),
          },
        ],
      },
    };
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const retainedDetail = aFakeSeriesDetailResponseWith({
      matches: {
        matchIds: [summary.matchId],
        results: [
          {
            status: "resolved",
            matchId: summary.matchId,
            detail: aFakeMatchDetailWith({
              matchId: summary.matchId,
              teams: [
                aFakeTeamWith({ seriesTeamId: 0, name: null }),
                aFakeTeamWith({ matchTeamId: 19, seriesTeamId: 1, name: null }),
              ],
            }),
          },
        ],
      },
      aggregation: {
        status: "resolved",
        gamesPlayed: 1,
        completedGameCount: 1,
        players: [],
        teams: [
          aFakeSeriesTeamWith({ gamesWon: 1, name: null }),
          aFakeSeriesTeamWith({ seriesTeamId: 1, gamesWon: 0, name: null }),
        ],
      },
    });
    let rejectRefresh: ((error: Error) => void) | undefined;
    vi.spyOn(seriesMatchesService, "getSeriesDetail")
      .mockResolvedValueOnce(retainedDetail)
      .mockImplementationOnce(
        async () =>
          new Promise((_resolve, reject) => {
            rejectRefresh = reject;
          }),
      );
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService,
    });
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage({
      ...message,
      data: { ...message.data, matchSummaries: [summary] },
    });
    await vi.runAllTimersAsync();
    expect(presentSnapshot(store.getSnapshot()).state?.seriesScore).toBe("Unavailable");
    connection.emitMessage({
      ...message,
      data: {
        ...message.data,
        seriesScore: "2:0",
        configuredScores: {
          seriesScore: [2, 0],
          matches: {
            [summary.matchId]: { gameScore: [40, 50], gameSubScore: null },
            [laterSummary.matchId]: { gameScore: [40, 50], gameSubScore: null },
          },
        },
        matchSummaries: [
          { ...summary, gameScore: "40:50" },
          { ...laterSummary, gameScore: "40:50" },
        ],
      },
    });
    expect(store.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.LOADING);
    expect(store.getSnapshot().seriesDetail).toEqual(retainedDetail);
    const pendingModel = presentSnapshot(store.getSnapshot());
    expect(pendingModel.seriesDetail).toEqual(retainedDetail);
    expect(pendingModel.detailViewModel).not.toBeNull();
    expect(pendingModel.state?.seriesScore).toBe("2:0");
    expect(pendingModel.state?.matches.map((match) => match.gameScore)).toEqual(["40:50", "40:50"]);
    expect(presentSnapshot(store.getSnapshot()).matchSubstitutions.trailing).toHaveLength(1);
    Preconditions.checkExists(rejectRefresh)(new Error("append refresh failed"));
    await vi.runAllTimersAsync();
    expect(store.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.ERROR);
    expect(store.getSnapshot().seriesDetail).toEqual(retainedDetail);
    expect(presentSnapshot(store.getSnapshot()).state?.seriesScore).toBe("2:0");
    expect(presentSnapshot(store.getSnapshot()).state?.matches.map((match) => match.gameScore)).toEqual([
      "40:50",
      "40:50",
    ]);
    expect(presentSnapshot(store.getSnapshot()).matchSubstitutions.trailing).toHaveLength(1);
    presenter.dispose();
  });

  it("retains final-match detail that resolves after the stopped connection closes", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    const connectSpy = vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const detailSpy = vi.spyOn(seriesMatchesService, "getSeriesDetail");
    const presenter = createPresenter({
      getUrl: (): URL => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService,
    });
    presenter.start();
    await vi.runAllTimersAsync();
    const { data } = sampleLiveTrackerStateMessage;
    connection.emitMessage({
      ...sampleLiveTrackerStateMessage,
      data: { ...data, rawMatches: {}, matchSummaries: data.matchSummaries.slice(0, 1) },
    });
    await vi.runAllTimersAsync();
    const initialDetail = store.getSnapshot().seriesDetail;
    let resolveFinal: ((value: Awaited<ReturnType<SeriesMatchesService["getSeriesDetail"]>>) => void) | undefined;
    detailSpy.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          resolveFinal = resolve;
        }),
    );
    connection.emitMessage({
      ...sampleLiveTrackerStateMessage,
      data: { ...data, status: "stopped", rawMatches: {} },
    });
    connection.emitStatus("stopped");
    connection.disconnect();
    expect(store.getSnapshot().seriesDetail).toBe(initialDetail);
    expect(store.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.LOADING);

    const matchIds = data.matchSummaries.map((match) => match.matchId);
    const finalDetail = await aFakeSeriesMatchesServiceWith().getSeriesDetail(
      `guild:${data.guildId}/queue/${data.queueNumber.toString()}`,
      matchIds,
    );
    Preconditions.checkExists(resolveFinal)(finalDetail);
    await vi.runAllTimersAsync();
    expect(store.getSnapshot().connectionState).toBe("stopped");
    expect(store.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.LOADED);
    expect(store.getSnapshot().seriesDetail?.matches.matchIds).toEqual(matchIds);
    expect(detailSpy).toHaveBeenCalledTimes(2);
    expect(connectSpy).toHaveBeenCalledOnce();
    presenter.dispose();
  });

  it("updates planned games when only persisted game metadata changes", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const presenter = createPresenter({
      getUrl: (): URL => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
    });
    const first = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries.at(0));
    const second = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries.at(1));
    const gameInfo = { mapAssetId: "map-a", mapVersionId: "v1", gameVariantCategory: 1 };
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        rawMatches: {},
        matchSummaries: [
          { ...first, gameInfo },
          { ...second, gameInfo: { ...gameInfo, mapVersionId: "v2" } },
        ],
        plannedMaps: [
          { mode: "Slayer", map: "Played Map" },
          { mode: "Oddball", map: "Next Map" },
        ],
      },
    };
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage(message);
    expect(presentSnapshot(store.getSnapshot()).state?.plannedGames).toEqual([]);

    connection.emitMessage({
      ...message,
      data: {
        ...message.data,
        matchSummaries: [
          { ...first, gameInfo },
          { ...second, gameInfo },
        ],
      },
    });
    expect(presentSnapshot(store.getSnapshot()).state?.plannedGames).toEqual([
      expect.objectContaining({ gameNumber: 2, map: "Next Map" }),
    ]);
    presenter.dispose();
  });

  it("updates legacy icons and planned slots when only raw metadata arrives without refetching detail", async () => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const detailSpy = vi.spyOn(seriesMatchesService, "getSeriesDetail");
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService,
    });
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const message = {
      ...sampleLiveTrackerStateMessage,
      data: {
        ...sampleLiveTrackerStateMessage.data,
        rawMatches: {},
        matchSummaries: [{ ...summary, gameInfo: undefined }],
        plannedMaps: [{ mode: "Oddball", map: "Played" }],
      },
    };
    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitMessage(message);
    await vi.runAllTimersAsync();
    expect(presentSnapshot(store.getSnapshot()).state?.plannedGames).toHaveLength(1);
    connection.emitMessage({
      ...message,
      data: {
        ...message.data,
        rawMatches: {
          [summary.matchId]: {
            MatchId: summary.matchId,
            Teams: [],
            Players: [],
            MatchInfo: {
              StartTime: summary.startTime,
              EndTime: summary.endTime,
              MapVariant: { AssetId: "map", VersionId: "v1" },
              GameVariantCategory: GameVariantCategory.MultiplayerOddball,
            },
          },
        },
      },
    });
    const { state } = presentSnapshot(store.getSnapshot());
    expect(state?.matches[0]?.gameInfo?.gameVariantCategory).toBe(GameVariantCategory.MultiplayerOddball);
    expect(state?.plannedGames).toEqual([]);
    expect(detailSpy).toHaveBeenCalledTimes(1);
    presenter.dispose();
  });

  it.each([false, true])("retains details after failure (prior: %s)", async (hasPrior) => {
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const liveTrackerService = new MockLiveTrackerService();
    vi.spyOn(liveTrackerService, "connect").mockResolvedValue(connection);
    const seriesMatchesService = aFakeSeriesMatchesServiceWith();
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService,
      store,
      seriesMatchesService,
    });
    presenter.start();
    await vi.runAllTimersAsync();
    const summaries = sampleLiveTrackerStateMessage.data.matchSummaries;
    if (hasPrior) {
      connection.emitMessage({
        ...sampleLiveTrackerStateMessage,
        data: { ...sampleLiveTrackerStateMessage.data, matchSummaries: summaries.slice(0, 1) },
      });
      await vi.runAllTimersAsync();
    }
    const prior = store.getSnapshot().seriesDetail;
    const partial = aFakeSeriesDetailResponseWith({
      matches: {
        matchIds: summaries.map((match) => match.matchId),
        results: summaries.map(({ matchId }, index) =>
          index === summaries.length - 1
            ? { status: "unavailable", matchId, reason: "fetch-failed" }
            : { status: "resolved", matchId, detail: aFakeMatchDetailWith({ matchId }) },
        ),
      },
      aggregation: { status: "unavailable", reason: "incomplete-matches" },
    });
    const detailSpy = vi.spyOn(seriesMatchesService, "getSeriesDetail").mockResolvedValueOnce(partial);
    connection.emitMessage(sampleLiveTrackerStateMessage);
    await vi.runAllTimersAsync();
    expect(store.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.ERROR);
    expect(store.getSnapshot().seriesDetailError).toBeTruthy();
    expect(store.getSnapshot().seriesDetail).toEqual(prior ?? partial);
    const failedModel = presentSnapshot(store.getSnapshot());
    expect(failedModel.allMatchStats.some((match) => match.data != null)).toBe(true);
    expect(failedModel.state?.seriesScore).toBe("Unavailable");
    expect(failedModel.state?.matches.every((match) => match.gameScore === "Unavailable")).toBe(true);
    presenter.retrySeriesDetails();
    await vi.runAllTimersAsync();
    expect(detailSpy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().seriesDetailStatus).toBe(ComponentLoaderStatus.LOADED);
    expect(store.getSnapshot().seriesDetailError).toBeNull();
    expect(store.getSnapshot().seriesDetail?.matches.matchIds).toEqual(partial.matches.matchIds);
    presenter.dispose();
  });
});

describe("LiveTrackerPresenter - Retry Behavior", () => {
  beforeEach((): void => {
    vi.useFakeTimers();
  });

  afterEach((): void => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("stops retrying after maxReconnectionAttempts (10) is reached", async (): Promise<void> => {
    const mockService = new MockLiveTrackerService();
    const mockStore = new MockLiveTrackerStore();

    // Track connections as they're created
    const createdConnections: MockLiveTrackerConnection[] = [];
    vi.spyOn(mockService, "connect").mockImplementation(async (): Promise<LiveTrackerConnection> => {
      const conn = new MockLiveTrackerConnection();
      createdConnections.push(conn);
      return Promise.resolve(conn);
    });

    const presenter = createPresenter({
      getUrl: (): URL => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService: mockService,
      store: mockStore,
    });

    // Start the connection
    presenter.start();
    await vi.runAllTimersAsync();

    // Initial connection succeeds and receives data
    const [initialConnection] = createdConnections;
    expect(initialConnection).toBeDefined();

    // Simulate initial connection success and data
    initialConnection.emitStatus("connected");
    await vi.runAllTimersAsync();
    initialConnection.emitMessage(sampleLiveTrackerStateMessage);
    await vi.runAllTimersAsync();

    // Lose the connection
    initialConnection.emitStatus("error", "Connection lost");
    await vi.runAllTimersAsync();

    // Verify retry behavior starts
    let foundRetryAttempt = false;

    // Simulate many retry attempts - each new connection fails
    for (let i = 0; i < 25; i++) {
      await vi.advanceTimersByTimeAsync(2000);
      await vi.runAllTimersAsync();

      // Fail the latest connection attempt
      const [latestConnection] = createdConnections.slice(-1);
      expect(latestConnection).toBeDefined();
      latestConnection.emitStatus("error", "Still failing");
      await vi.runAllTimersAsync();

      const snapshot = mockStore.getSnapshot();

      // Check if we see retry attempts in the status text
      if (snapshot.statusText.includes("Attempt")) {
        foundRetryAttempt = true;
      }

      // Once we hit max retries or time limit, should stop
      if (snapshot.statusText.includes("Max retries") || snapshot.statusText.includes("Gave up")) {
        break;
      }
    }

    // Verify that retries were attempted (we saw "Attempt N/10" in status)
    expect(foundRetryAttempt).toBe(true);

    // Verify multiple connection attempts were made (initial + retries)
    expect(createdConnections.length).toBeGreaterThan(1);

    presenter.dispose();
  });

  it("does not retry when tracker is not found (404) on initial connection", async (): Promise<void> => {
    const mockService = new MockLiveTrackerService();
    const mockStore = new MockLiveTrackerStore();

    const createdConnections: MockLiveTrackerConnection[] = [];
    const connectSpy = vi.spyOn(mockService, "connect").mockImplementation(async (): Promise<LiveTrackerConnection> => {
      const conn = new MockLiveTrackerConnection();
      createdConnections.push(conn);
      return Promise.resolve(conn);
    });

    const presenter = createPresenter({
      getUrl: (): URL => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService: mockService,
      store: mockStore,
    });

    // Start the connection
    presenter.start();
    await vi.runAllTimersAsync();

    // Simulate 404 not found status on initial connection
    const connection = Preconditions.checkExists(createdConnections[0]);
    connection.emitStatus("not_found");
    await vi.runAllTimersAsync();

    const snapshot1 = mockStore.getSnapshot();
    expect(snapshot1.connectionState).toBe("not_found");
    expect(snapshot1.statusText).toContain("No active tracker found");

    const connectCallCount = connectSpy.mock.calls.length;

    // Advance time significantly
    await vi.advanceTimersByTimeAsync(300000); // 5 minutes

    // Should not have made any more connection attempts
    const finalCallCount = connectSpy.mock.calls.length;
    expect(finalCallCount).toBe(connectCallCount);

    // Should not have changed state (no retries)
    const snapshot2 = mockStore.getSnapshot();
    expect(snapshot2.connectionState).toBe("not_found");
    expect(snapshot2.statusText).toContain("No active tracker found");

    presenter.dispose();
  });

  it("reports preflight and initial socket failures as errors rather than absence", async () => {
    const service = new MockLiveTrackerService();
    const store = new MockLiveTrackerStore();
    const connection = new MockLiveTrackerConnection();
    const error = new Error("forbidden");
    const logError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(service, "connect").mockRejectedValueOnce(error).mockResolvedValueOnce(connection);
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService: service,
      store,
    });

    presenter.start();
    await vi.runAllTimersAsync();
    expect(logError).toHaveBeenCalledWith("Failed to connect to live tracker:", error);
    expect(store.getSnapshot().connectionState).toBe("error");
    expect(store.getSnapshot().statusText).toBe("Unable to connect to tracker");

    presenter.start();
    await vi.runAllTimersAsync();
    connection.emitStatus("error", "Socket failed");
    expect(store.getSnapshot().connectionState).toBe("error");
    expect(store.getSnapshot().statusText).toBe("Socket failed");
    presenter.dispose();
  });

  it("retries a rejected reconnect and recovers without discarding live state", async () => {
    vi.spyOn(reconnectPolicy, "getReconnectDelayMs").mockReturnValue(1_000);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const service = new MockLiveTrackerService();
    const store = new MockLiveTrackerStore();
    const initial = new MockLiveTrackerConnection();
    const recovered = new MockLiveTrackerConnection();
    const connect = vi
      .spyOn(service, "connect")
      .mockResolvedValueOnce(initial)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(recovered);
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService: service,
      store,
    });

    presenter.start();
    await vi.advanceTimersByTimeAsync(0);
    initial.emitStatus("connected");
    initial.emitMessage(sampleLiveTrackerStateMessage);
    initial.emitStatus("error");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.getSnapshot().connectionState).toBe("connecting");
    expect(store.getSnapshot().lastStateMessage).toEqual(sampleLiveTrackerStateMessage);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connect).toHaveBeenCalledTimes(3);
    recovered.emitStatus("connected");
    expect(store.getSnapshot().connectionState).toBe("connected");
    expect(store.getSnapshot().lastStateMessage).toEqual(sampleLiveTrackerStateMessage);
    presenter.dispose();
  });

  it("stops retrying repeated reconnect preflight failures at the existing limit", async () => {
    vi.spyOn(reconnectPolicy, "getReconnectDelayMs").mockReturnValue(1_000);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const service = new MockLiveTrackerService();
    const store = new MockLiveTrackerStore();
    const initial = new MockLiveTrackerConnection();
    const connect = vi.spyOn(service, "connect").mockResolvedValueOnce(initial).mockRejectedValue(new Error("offline"));
    const presenter = createPresenter({
      getUrl: () => new URL("http://localhost/tracker?server=1&queue=3"),
      liveTrackerService: service,
      store,
    });

    presenter.start();
    await vi.advanceTimersByTimeAsync(0);
    initial.emitMessage(sampleLiveTrackerStateMessage);
    initial.emitStatus("error");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(connect).toHaveBeenCalledTimes(11);
    expect(store.getSnapshot().connectionState).toBe("error");
    expect(store.getSnapshot().statusText).toContain("Max retries reached");
    presenter.dispose();
  });

  it("uses shared reconnect delay and ignores duplicate error events while a retry is pending", async (): Promise<void> => {
    const reconnectDelaySpy = vi.spyOn(reconnectPolicy, "getReconnectDelayMs").mockReturnValue(1_000);

    try {
      const mockService = new MockLiveTrackerService();
      const mockStore = new MockLiveTrackerStore();

      const createdConnections: MockLiveTrackerConnection[] = [];
      const connectSpy = vi
        .spyOn(mockService, "connect")
        .mockImplementation(async (): Promise<LiveTrackerConnection> => {
          const conn = new MockLiveTrackerConnection();
          createdConnections.push(conn);
          return Promise.resolve(conn);
        });

      const presenter = createPresenter({
        getUrl: (): URL => new URL("http://localhost/tracker?server=1&queue=3"),
        liveTrackerService: mockService,
        store: mockStore,
      });

      presenter.start();
      await vi.runAllTimersAsync();

      const initialConnection = Preconditions.checkExists(createdConnections[0]);
      initialConnection.emitStatus("connected");
      await vi.runAllTimersAsync();
      initialConnection.emitMessage(sampleLiveTrackerStateMessage);
      await vi.runAllTimersAsync();

      initialConnection.emitStatus("error", "Connection lost");
      initialConnection.emitStatus("error", "Connection lost again");

      expect(reconnectDelaySpy).toHaveBeenCalledTimes(1);
      expect(connectSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.runAllTimersAsync();

      expect(connectSpy).toHaveBeenCalledTimes(2);

      presenter.dispose();
    } finally {
      reconnectDelaySpy.mockRestore();
    }
  });

  it("respects time limit (3 minutes) in addition to attempt limit", async (): Promise<void> => {
    const reconnectDelaySpy = vi.spyOn(reconnectPolicy, "getReconnectDelayMs").mockReturnValue(35_000);

    try {
      const mockService = new MockLiveTrackerService();
      const mockStore = new MockLiveTrackerStore();

      const createdConnections: MockLiveTrackerConnection[] = [];
      vi.spyOn(mockService, "connect").mockImplementation(async (): Promise<LiveTrackerConnection> => {
        const conn = new MockLiveTrackerConnection();
        createdConnections.push(conn);
        return Promise.resolve(conn);
      });

      const presenter = createPresenter({
        getUrl: (): URL => new URL("http://localhost/tracker?server=1&queue=3"),
        liveTrackerService: mockService,
        store: mockStore,
      });

      presenter.start();
      await vi.runAllTimersAsync();

      const [initialConnection] = createdConnections;
      expect(initialConnection).toBeDefined();
      initialConnection.emitStatus("connected");
      await vi.runAllTimersAsync();
      initialConnection.emitMessage(sampleLiveTrackerStateMessage);
      await vi.runAllTimersAsync();
      initialConnection.emitStatus("error", "Connection lost");
      await vi.runAllTimersAsync();

      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(35_000);
        await vi.runAllTimersAsync();

        const [latestConnection] = createdConnections.slice(-1);
        expect(latestConnection).toBeDefined();
        latestConnection.emitStatus("error", "Still failing");
        await vi.runAllTimersAsync();

        const snapshot = mockStore.getSnapshot();
        if (snapshot.statusText.includes("Gave up")) {
          break;
        }
      }

      const finalSnapshot = mockStore.getSnapshot();

      expect(finalSnapshot.statusText.includes("Gave up")).toBe(true);
      expect(finalSnapshot.connectionState).toBe("error");

      presenter.dispose();
    } finally {
      reconnectDelaySpy.mockRestore();
    }
  });

  it("gives up when the time limit is exceeded before a pending retry fires", async (): Promise<void> => {
    const reconnectDelaySpy = vi.spyOn(reconnectPolicy, "getReconnectDelayMs").mockReturnValue(60_000);

    try {
      vi.setSystemTime(0);

      const mockService = new MockLiveTrackerService();
      const mockStore = new MockLiveTrackerStore();

      const createdConnections: MockLiveTrackerConnection[] = [];
      vi.spyOn(mockService, "connect").mockImplementation(async (): Promise<LiveTrackerConnection> => {
        const conn = new MockLiveTrackerConnection();
        createdConnections.push(conn);
        return Promise.resolve(conn);
      });

      const presenter = createPresenter({
        getUrl: (): URL => new URL("http://localhost/tracker?server=1&queue=3"),
        liveTrackerService: mockService,
        store: mockStore,
      });

      presenter.start();
      await vi.runAllTimersAsync();

      const firstConnection = Preconditions.checkExists(createdConnections[0]);
      firstConnection.emitStatus("connected");
      await vi.runAllTimersAsync();
      firstConnection.emitMessage(sampleLiveTrackerStateMessage);
      await vi.runAllTimersAsync();

      firstConnection.emitStatus("error", "Connection lost");
      await vi.runAllTimersAsync();

      const secondConnection = Preconditions.checkExists(createdConnections[1]);
      secondConnection.emitStatus("error", "Still failing");
      await vi.runAllTimersAsync();

      const thirdConnection = Preconditions.checkExists(createdConnections[2]);
      await vi.advanceTimersByTimeAsync(1);
      thirdConnection.emitStatus("error", "Still failing");

      await vi.advanceTimersByTimeAsync(60_001);
      await vi.runAllTimersAsync();

      expect(createdConnections).toHaveLength(3);
      expect(mockStore.getSnapshot().statusText).toContain("Gave up after 3m");

      presenter.dispose();
    } finally {
      reconnectDelaySpy.mockRestore();
    }
  });
});

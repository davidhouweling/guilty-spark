import { describe, beforeEach, it, expect, vi, afterEach } from "vitest";
import type { MockInstance } from "vitest";
import type { APIEmbedField, APIGroupDMChannel, APIChannel, APIGuildMember } from "discord-api-types/v10";
import { ChannelType, Locale } from "discord-api-types/v10";
import type { MatchStats } from "halo-infinite-api";
import { GameVariantCategory, MatchOutcome } from "halo-infinite-api";
import { subMinutes } from "date-fns";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { tryParseLiveTrackerMessage } from "@guilty-spark/shared/live-tracker/parse";
import { aFakePlayerAssociationDataWith } from "@guilty-spark/shared/live-tracker/fakes/data";
import * as haloDuration from "@guilty-spark/shared/halo/duration";
import type { LiveTrackerStartRequest } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/lifecycle";
import {
  liveTrackerMapsContract,
  liveTrackerMapsUpdateContract,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/management";
import type { LiveTrackerMap } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/maps";
import { liveTrackerTerminalObserverSnapshotSchema } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-snapshot";
import { LiveTrackerDO } from "../live-tracker-do";
import { installFakeServicesWith } from "../../../services/fakes/services";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import type { Services } from "../../../services/install";
import { DiscordError } from "../../../services/discord/discord-error";
import { aGuildMemberWith, apiMessage, guild } from "../../../services/discord/fakes/data";
import { aFakeDiscordAssociationsRow, aFakeGuildConfigRow } from "../../../services/database/fakes/database.fake";
import { MapsPostType } from "../../../services/database/types/guild_config";
import { getMatchStats } from "../../../services/halo/fakes/data";
import { noMatchError, noMatchesInDateRangeError } from "../../../services/halo/types";
import {
  aFakeConfiguredTeamContextWith,
  aFakeSeriesDetailMatchWith,
} from "../../../services/halo/fakes/series-detail.fake";
import type { LiveTrackerState } from "../types";
import { aFakeDurableObjectId, aFakeWebSocket } from "../../../base/fakes/do.fake";
import { aFakeWebSocketHibernationAdapter } from "../../../base/fakes/websocket-hibernation-adapter.fake";
import type { FakeWebSocketHibernationAdapter } from "../../../base/fakes/websocket-hibernation-adapter.fake";

// Create a mock SQL storage that satisfies the interface without using runtime types
const createMockSqlStorage = (): SqlStorage => {
  return {
    exec: vi.fn(),
    databaseSize: 0,
    Cursor: vi.fn() as never, // Mock constructor
    Statement: vi.fn() as never, // Mock constructor
  } satisfies SqlStorage;
};

// Helper to create mock with proper types and access to mock functions
const createMockDurableObjectState = (): {
  durableObjectState: DurableObjectState;
  mocks: { storage: DurableObjectStorage };
} => {
  const mockStorage: DurableObjectStorage = {
    get: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    deleteAll: vi.fn(),
    setAlarm: vi.fn(),
    getAlarm: vi.fn(),
    deleteAlarm: vi.fn(),
    getBookmarkForTime: vi.fn(),
    getCurrentBookmark: vi.fn(),
    list: vi.fn(),
    onNextSessionRestoreBookmark: vi.fn(),
    sql: createMockSqlStorage(),
    sync: vi.fn(),
    transaction: async <T>(callback: (txn: DurableObjectTransaction) => Promise<T>): Promise<T> => {
      return await callback({ ...mockStorage, rollback: vi.fn() });
    },
    transactionSync: vi.fn(),
    kv: {} as unknown as DurableObjectStorage["kv"],
  };

  const mockDurableObjectState: DurableObjectState = {
    storage: mockStorage,
    props: {},
    exports: {} as Cloudflare.Exports,
    abort: () => void 0,
    acceptWebSocket: () => void 0,
    blockConcurrencyWhile: async (cb) => cb(),
    getHibernatableWebSocketEventTimeout: () => 0,
    getTags: () => [],
    getWebSocketAutoResponse: () => null,
    getWebSocketAutoResponseTimestamp: () => null,
    getWebSockets: () => [],
    id: aFakeDurableObjectId(),
    setHibernatableWebSocketEventTimeout: () => void 0,
    setWebSocketAutoResponse: () => void 0,
    waitUntil: () => void 0,
    facets: {
      get: vi.fn(),
      abort: () => void 0,
      delete: () => void 0,
      clone: () => void 0,
    },
  };

  // Return both the properly typed object and mock accessor functions
  return {
    durableObjectState: mockDurableObjectState,
    mocks: {
      storage: mockStorage,
    },
  };
};

// Helper function to create a player with minimal boilerplate
const createTestPlayer = (
  id: string,
  username: string,
  discriminator: string,
  globalName?: string | null,
): APIGuildMember =>
  aGuildMemberWith({
    user: {
      id,
      username,
      discriminator,
      avatar: null,
      global_name: globalName ?? null,
    },
    nick: null,
  });

// Helper function to create 8-player setup for tests that need it
const createEightPlayerSetup = (): {
  players: Record<string, APIGuildMember>;
  teams: { name: string; playerIds: string[] }[];
} => ({
  players: {
    user1: createTestPlayer("user1", "player1", "0001", "Player One"),
    user2: createTestPlayer("user2", "player2", "0002"),
    user3: createTestPlayer("user3", "player3", "0003"),
    user4: createTestPlayer("user4", "player4", "0004"),
    user5: createTestPlayer("user5", "player5", "0005"),
    user6: createTestPlayer("user6", "player6", "0006"),
    user7: createTestPlayer("user7", "player7", "0007"),
    user8: createTestPlayer("user8", "player8", "0008"),
  },
  teams: [
    { name: "Team 1", playerIds: ["user1", "user2", "user3", "user4"] },
    { name: "Team 2", playerIds: ["user5", "user6", "user7", "user8"] },
  ],
});

const createBaseTestData = (): Omit<LiveTrackerStartRequest, "interactionToken"> => ({
  userId: "test-user-id",
  guildId: "test-guild-id",
  channelId: "test-channel-id",
  queueNumber: 42,
  liveMessageId: "test-message-id",
  queueStartTime: new Date().toISOString(),
  players: {
    player1: createTestPlayer("player1", "Player1", "0001"),
    player2: createTestPlayer("player2", "Player2", "0002"),
  },
  teams: [
    {
      name: "Eagle",
      playerIds: ["player1"],
    },
    {
      name: "Cobra",
      playerIds: ["player2"],
    },
  ],
  playersAssociationData: {},
});

const createMockStartData = (): LiveTrackerStartRequest => ({
  ...createBaseTestData(),
  interactionToken: "test-token",
});

const createMockTrackerState = (): LiveTrackerState => {
  const baseData = createBaseTestData();
  return {
    userId: baseData.userId,
    guildId: baseData.guildId,
    channelId: baseData.channelId,
    queueNumber: baseData.queueNumber,
    liveMessageId: "test-message-id",
    players: baseData.players as unknown as Record<string, APIGuildMember>,
    teams: baseData.teams,
    playersAssociationData: {},
    isPaused: false,
    status: "active",
    startTime: new Date().toISOString(),
    lastUpdateTime: new Date().toISOString(),
    searchStartTime: new Date().toISOString(),
    checkCount: 1,
    substitutions: [],
    discoveredMatches: {},
    matchIds: [],
    seriesScore: "🦅 0:0 🐍",
    errorState: {
      consecutiveErrors: 0,
      backoffMinutes: 3,
      lastSuccessTime: new Date().toISOString(),
    },
    lastMessageState: {
      matchCount: 0,
      substitutionCount: 0,
    },
  };
};

const aMatchSummaryWith = (
  overrides: Partial<LiveTrackerState["discoveredMatches"][string]> = {},
): LiveTrackerState["discoveredMatches"][string] => ({
  matchId: "match-id",
  gameTypeAndMap: "Slayer: Recharge",
  gameType: "Slayer",
  gameMap: "Recharge",
  gameMapThumbnailUrl: "data:,",
  duration: "7m 30s",
  gameScore: "50:47",
  gameSubScore: null,
  startTime: new Date("2023-12-31T23:52:30.000Z").toISOString(),
  endTime: new Date("2024-01-01T00:00:00.000Z").toISOString(),
  playerXuidToGametag: {},
  ...overrides,
});

const createAlarmTestTrackerState = (overrides: Partial<LiveTrackerState> = {}): LiveTrackerState => ({
  guildId: "guild-123",
  channelId: "channel-456",
  userId: "user-789",
  queueNumber: 123,
  status: "active",
  isPaused: false,
  checkCount: 0,
  startTime: new Date().toISOString(),
  lastUpdateTime: new Date().toISOString(),
  searchStartTime: new Date(Date.now() - 60000).toISOString(),
  liveMessageId: "message-123",
  players: {
    user1: createTestPlayer("user1", "player1", "0001", "Player One"),
  },
  teams: [
    {
      name: "Team 1",
      playerIds: ["user1"],
    },
  ],
  substitutions: [],
  discoveredMatches: {},
  matchIds: [],
  seriesScore: "🦅 0:0 🐍",
  errorState: {
    consecutiveErrors: 0,
    lastErrorMessage: undefined,
    backoffMinutes: 0,
    lastSuccessTime: new Date().toISOString(),
  },
  lastMessageState: {
    matchCount: 0,
    substitutionCount: 0,
  },
  playersAssociationData: {},
  ...overrides,
});

const aFakeStateWith = (overrides: Partial<LiveTrackerState> = {}): LiveTrackerState => ({
  guildId: "test-guild-id",
  channelId: "test-channel-id",
  userId: "test-user-id",
  queueNumber: 123,
  status: "active",
  isPaused: false,
  checkCount: 0,
  startTime: new Date().toISOString(),
  lastUpdateTime: new Date().toISOString(),
  searchStartTime: new Date(Date.now() - 60000).toISOString(),
  liveMessageId: "test-message-id",
  players: {
    user1: createTestPlayer("user1", "player1", "0001", "Player One"),
  },
  teams: [
    {
      name: "Team 1",
      playerIds: ["user1"],
    },
  ],
  substitutions: [],
  discoveredMatches: {},
  matchIds: [],
  seriesScore: "🦅 0:0 🐍",
  errorState: {
    consecutiveErrors: 0,
    lastErrorMessage: undefined,
    backoffMinutes: 0,
    lastSuccessTime: new Date().toISOString(),
  },
  lastMessageState: {
    matchCount: 0,
    substitutionCount: 0,
  },
  playersAssociationData: {},
  ...overrides,
});

const createMockTrackerStateWithMatches = (): LiveTrackerState => {
  const baseState = createMockTrackerState();
  return {
    ...baseState,
    discoveredMatches: {
      match1: aMatchSummaryWith({
        matchId: "match1",
        gameTypeAndMap: "Slayer: Recharge",
        gameType: "Slayer",
        gameMap: "Recharge",
        duration: "7m 30s",
        gameScore: "50:47",
        endTime: new Date("2024-01-01T00:00:00.000Z").toISOString(),
      }),
      match2: aMatchSummaryWith({
        matchId: "match2",
        gameTypeAndMap: "Slayer: Streets",
        gameType: "Slayer",
        gameMap: "Streets",
        duration: "8m 15s",
        gameScore: "50:42",
        endTime: new Date("2024-01-01T00:10:00.000Z").toISOString(),
      }),
    },
    matchIds: ["match1", "match2"],
  };
};

describe("LiveTrackerDO", () => {
  let liveTrackerDO: LiveTrackerDO;
  let mockState: DurableObjectState;
  let mockStorage: DurableObjectStorage;
  let services: Services;
  let env: Env;
  let fakeWebSocketAdapter: FakeWebSocketHibernationAdapter;
  let storageGetSpy: MockInstance<
    (
      key: string,
    ) => Promise<
      | LiveTrackerState
      | { maps: LiveTrackerMap[]; token: string }
      | { startedAt: string; followerIds: string[] }
      | boolean
      | null
    >
  >;
  let storagePutSpy: MockInstance<(key: string, value: LiveTrackerState) => Promise<void>>;
  let storageSetAlarmSpy: MockInstance<typeof mockStorage.setAlarm>;
  let trackerDeleteSpy: MockInstance<typeof mockStorage.delete>;
  let storageDeleteAlarmSpy: MockInstance<typeof mockStorage.deleteAlarm>;

  const configureWebSocketRecipients = (sockets: WebSocket[], condensedSockets: WebSocket[]): void => {
    const condensedTags = new Map(condensedSockets.map((socket) => [socket, ["live-tracker:format:condensed"]]));
    vi.spyOn(mockState, "getWebSockets").mockImplementation((tag) =>
      tag == null ? sockets : sockets.filter((socket) => condensedTags.get(socket)?.includes(tag) === true),
    );
  };

  const messageBroadcastTo = (recipient: WebSocket): string =>
    Preconditions.checkExists(
      fakeWebSocketAdapter.broadcasts[
        fakeWebSocketAdapter.broadcastRecipients.findIndex((recipients) => recipients.includes(recipient))
      ],
    );

  beforeEach(() => {
    vi.useFakeTimers({
      now: new Date("2024-11-26T12:00:00.000Z"),
    });

    const mockSetup = createMockDurableObjectState();
    mockState = mockSetup.durableObjectState;
    mockStorage = mockSetup.mocks.storage;
    services = installFakeServicesWith();
    env = aFakeEnvWith();
    fakeWebSocketAdapter = aFakeWebSocketHibernationAdapter();

    storageGetSpy = vi.spyOn(mockStorage, "get");
    storagePutSpy = vi.spyOn(mockStorage, "put");
    storageSetAlarmSpy = vi.spyOn(mockStorage, "setAlarm");
    trackerDeleteSpy = vi.spyOn(mockStorage, "delete");
    storageDeleteAlarmSpy = vi.spyOn(mockStorage, "deleteAlarm");

    liveTrackerDO = new LiveTrackerDO(mockState, env, () => services, fakeWebSocketAdapter);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("constructor", () => {
    it("initializes services correctly", () => {
      expect(liveTrackerDO).toBeInstanceOf(LiveTrackerDO);
    });
  });

  describe("handleDeferCompletion()", () => {
    it("schedules retries for the expected active source session", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);
      configureWebSocketRecipients([aFakeWebSocket()], []);
      const getGuildSpy = vi
        .spyOn(services.discordService, "getGuild")
        .mockRejectedValue(new Error("WebSocket state formatting failed"));
      const completion = { matchIds: ["timeline-match"], knownResultsIncomplete: true };
      const endDateTime = "2024-11-26T10:48:00.000Z";

      const response = await liveTrackerDO.fetch(
        new Request("http://do/defer-completion", {
          method: "POST",
          body: JSON.stringify({ expectedStartTime: trackerState.startTime, endDateTime, completion }),
        }),
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ success: true, deferred: true });
      expect(trackerState).toMatchObject({
        status: "active",
        pendingCompletion: { attempts: 1, endDateTime, completion },
      });
      expect(storageSetAlarmSpy).toHaveBeenCalledWith(Date.now() + 60_000);
      expect(getGuildSpy).not.toHaveBeenCalled();

      const repeatedResponse = await liveTrackerDO.fetch(
        new Request("http://do/defer-completion", {
          method: "POST",
          body: JSON.stringify({
            expectedStartTime: trackerState.startTime,
            endDateTime: "2024-11-26T10:49:00.000Z",
            completion,
          }),
        }),
      );

      expect(repeatedResponse.status).toBe(200);
      expect(trackerState.pendingCompletion?.endDateTime).toBe(endDateTime);
    });

    it("prevents stopping the tracker while deferred completion is being persisted", async () => {
      const trackerState = createMockTrackerState();
      const stateRead = Promise.withResolvers<boolean>();
      const releaseStateRead = Promise.withResolvers<boolean>();
      storageGetSpy.mockImplementation(async (key) => {
        if (key === "trackerState") {
          stateRead.resolve(true);
          await releaseStateRead.promise;
          return trackerState;
        }
        return null;
      });
      const deferredCompletion = liveTrackerDO.fetch(
        new Request("http://do/defer-completion", {
          method: "POST",
          body: JSON.stringify({
            expectedStartTime: trackerState.startTime,
            endDateTime: "2024-11-26T10:48:00.000Z",
            completion: { matchIds: [], knownResultsIncomplete: true },
          }),
        }),
      );
      await stateRead.promise;

      const stopResponse = await liveTrackerDO.fetch(
        new Request("http://do/stop", {
          method: "POST",
          body: JSON.stringify({ expectedStartTime: trackerState.startTime }),
        }),
      );
      releaseStateRead.resolve(true);

      expect(stopResponse.status).toBe(409);
      expect((await deferredCompletion).status).toBe(200);
      expect(trackerState.status).toBe("active");
      expect(trackerState.pendingCompletion).toBeDefined();
    });

    it("prevents a stop that started first from racing deferred completion", async () => {
      const trackerState = createMockTrackerState();
      const lookupStarted = Promise.withResolvers<boolean>();
      const releaseLookup = Promise.withResolvers<boolean>();
      const stopStateRead = Promise.withResolvers<boolean>();
      const releaseStopStateRead = Promise.withResolvers<boolean>();
      let holdStopStateRead = false;
      storageGetSpy.mockImplementation(async (key) => {
        if (key === "trackerState" && holdStopStateRead) {
          holdStopStateRead = false;
          stopStateRead.resolve(true);
          await releaseStopStateRead.promise;
        }
        return key === "trackerState" ? trackerState : null;
      });
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockImplementation(async () => {
        lookupStarted.resolve(true);
        await releaseLookup.promise;
        return [];
      });
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      const refresh = liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));
      await lookupStarted.promise;

      const stopBodyRead = Promise.withResolvers<boolean>();
      const releaseStopBody = Promise.withResolvers<boolean>();
      const stopRequest = new Request("http://do/stop", {
        method: "POST",
        body: JSON.stringify({ expectedStartTime: trackerState.startTime }),
      });
      vi.spyOn(stopRequest, "json").mockImplementation(async () => {
        stopBodyRead.resolve(true);
        await releaseStopBody.promise;
        return { expectedStartTime: trackerState.startTime };
      });
      const stopping = liveTrackerDO.fetch(stopRequest);
      await stopBodyRead.promise;
      holdStopStateRead = true;
      releaseStopBody.resolve(true);
      await stopStateRead.promise;

      const deferredBodyRead = Promise.withResolvers<boolean>();
      const releaseDeferredBody = Promise.withResolvers<boolean>();
      const deferredRequest = new Request("http://do/defer-completion", {
        method: "POST",
        body: JSON.stringify({
          expectedStartTime: trackerState.startTime,
          endDateTime: "2024-11-26T10:48:00.000Z",
          completion: { matchIds: [], knownResultsIncomplete: true },
        }),
      });
      vi.spyOn(deferredRequest, "json").mockImplementation(async () => {
        deferredBodyRead.resolve(true);
        await releaseDeferredBody.promise;
        return {
          expectedStartTime: trackerState.startTime,
          endDateTime: "2024-11-26T10:48:00.000Z",
          completion: { matchIds: [], knownResultsIncomplete: true },
        };
      });
      const deferred = liveTrackerDO.fetch(deferredRequest);
      await deferredBodyRead.promise;
      releaseDeferredBody.resolve(true);
      await Promise.resolve();
      await Promise.resolve();
      releaseStopStateRead.resolve(true);

      expect((await stopping).status).toBe(409);
      releaseLookup.resolve(true);
      expect((await refresh).status).toBe(200);
      expect((await deferred).status).toBe(200);
      expect(trackerState.status).toBe("active");
      expect(trackerState.pendingCompletion).toBeDefined();
    });
  });

  describe("fetch()", () => {
    it("routes to handleStart for /start endpoint", async () => {
      storageGetSpy.mockResolvedValue(null);
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);

      const startData = createMockStartData();
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(startData),
      });

      const response = await liveTrackerDO.fetch(request);

      expect(response.status).toBe(200);
    });

    it("stores player association data from request in state", async () => {
      storageGetSpy.mockResolvedValue(null);
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("🦅 0:0 🐍");

      const playerData = {
        player1: {
          discordId: "player1",
          discordName: "Player1",
          xboxId: "xuid_player1",
          gamertag: "TestGamer1",
          currentRank: 1500,
          currentRankTier: "Platinum",
          currentRankSubTier: 3,
          allTimePeakRank: 1600,
          allTimePeakRankTier: "Diamond",
          allTimePeakRankSubTier: 1,
          esra: 1234,
        },
      };

      const startData = {
        ...createMockStartData(),
        playersAssociationData: playerData,
      };

      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(startData),
      });

      await liveTrackerDO.fetch(request);

      // Verify state was stored with player association data
      const storedState = storagePutSpy.mock.calls[0]?.[1];
      expect(storedState).toBeDefined();
      expect(storedState?.playersAssociationData).toEqual(playerData);
    });

    it("routes to handlePause for /pause endpoint", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));

      expect(response.status).toBe(200);
    });

    it("routes to handleResume for /resume endpoint", async () => {
      const trackerState = createMockTrackerState();
      trackerState.status = "paused";
      trackerState.isPaused = true;
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(new Request("http://do/resume", { method: "POST" }));

      expect(response.status).toBe(200);
    });

    it("routes to handleStop for /stop endpoint", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));

      expect(response.status).toBe(200);
    });

    it("routes to handleRefresh for /refresh endpoint", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockImplementation((_matches, _locale, includeEmoji) =>
        includeEmoji === true ? "🦅 0:0 🐍" : "0:0",
      );

      const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(response.status).toBe(200);
    });

    it("routes to handleStatus for /status endpoint", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(new Request("http://do/status", { method: "GET" }));

      expect(response.status).toBe(200);
    });

    it("stores confirmed maps independently and keeps them across tracker start", async () => {
      const plannedMaps = [
        { mode: "Strongholds", map: "Recharge" },
        { mode: "Slayer", map: "Live Fire" },
      ];
      storageGetSpy.mockResolvedValue(null);
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

      const saveResponse = await liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ maps: plannedMaps, token: "00000000-0000-4000-8000-000000000001" }),
        }),
      );
      await liveTrackerDO.fetch(
        new Request("http://do/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(createMockStartData()),
        }),
      );

      expect(saveResponse.status).toBe(200);
      expect(storagePutSpy).toHaveBeenCalledWith("plannedMaps", {
        maps: plannedMaps,
        token: "00000000-0000-4000-8000-000000000001",
      });
      expect(storagePutSpy).toHaveBeenCalledWith("trackerState", expect.any(Object));
      expect(trackerDeleteSpy).not.toHaveBeenCalledWith([
        "trackerState",
        "plannedMaps",
        "mapsCleared",
        "observerFollowers",
      ]);
      await expect(liveTrackerMapsUpdateContract.fromResponse(saveResponse)).resolves.toEqual({
        success: true,
        wasClearedByUser: false,
      });
    });

    it("reports and clears the prior explicit-clear marker when storing maps", async () => {
      storageGetSpy.mockImplementation(async (key) => Promise.resolve(key === "mapsCleared" ? true : null));
      const storageDeleteSpy = vi.spyOn(mockStorage, "delete");
      const transactionSpy = vi.spyOn(mockStorage, "transaction");

      const response = await liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            maps: [{ mode: "Slayer", map: "Live Fire" }],
            token: "00000000-0000-4000-8000-000000000001",
          }),
        }),
      );

      await expect(liveTrackerMapsUpdateContract.fromResponse(response)).resolves.toEqual({
        success: true,
        wasClearedByUser: true,
      });
      expect(transactionSpy).toHaveBeenCalledOnce();
      expect(storageGetSpy).toHaveBeenCalledWith("mapsCleared");
      expect(storagePutSpy).toHaveBeenCalledWith("plannedMaps", expect.any(Object));
      expect(storageDeleteSpy).toHaveBeenCalledWith("mapsCleared");
    });

    it("keeps either the saved plan or clear marker when a map save races an explicit clear", async () => {
      const token = "00000000-0000-4000-8000-000000000001";
      const maps: LiveTrackerMap[] = [{ mode: "Slayer", map: "Live Fire" }];
      let storageState: "empty" | "planned" | "cleared" = "empty";
      let transactionQueue = Promise.resolve();
      storageGetSpy.mockImplementation(async (key) => {
        if (typeof key === "string" && key === "plannedMaps") {
          return Promise.resolve(storageState === "planned" ? { maps, token } : null);
        }
        if (typeof key === "string" && key === "mapsCleared") {
          return Promise.resolve(storageState === "cleared" ? true : null);
        }
        return Promise.resolve(null);
      });
      storagePutSpy.mockImplementation(async (key) => {
        if (typeof key === "string" && key === "plannedMaps") {
          storageState = "planned";
        } else if (typeof key === "string" && key === "mapsCleared") {
          storageState = "cleared";
        }
        return Promise.resolve();
      });
      vi.spyOn(mockStorage, "delete").mockImplementation(async (key) => {
        if (typeof key === "string" && key === "plannedMaps") {
          storageState = "empty";
        } else if (typeof key === "string" && key === "mapsCleared") {
          if (storageState === "cleared") {
            storageState = "empty";
          }
        }
        return Promise.resolve(1);
      });
      vi.spyOn(mockStorage, "transaction").mockImplementation(async (callback) => {
        const previousTransaction = transactionQueue;
        let releaseTransaction: (() => void) | undefined;
        transactionQueue = new Promise<void>((resolve) => {
          releaseTransaction = resolve;
        });
        await previousTransaction;
        try {
          return await callback({ ...mockStorage, rollback: vi.fn() });
        } finally {
          releaseTransaction?.();
        }
      });

      const savePromise = liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "POST",
          body: JSON.stringify({ maps, token }),
        }),
      );
      const clearPromise = liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "DELETE",
          body: JSON.stringify({ token, markClearedByUser: true }),
        }),
      );
      await Promise.all([savePromise, clearPromise]);

      expect(storageState).not.toBe("empty");
    });

    it("returns an empty planned maps list when none is stored", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await liveTrackerDO.fetch(new Request("http://do/maps", { method: "GET" }));

      expect(response.status).toBe(200);
      await expect(liveTrackerMapsContract.fromResponse(response)).resolves.toEqual({ maps: [] });
    });

    it("broadcasts a newly confirmed plan to connected live viewers", async () => {
      const trackerState = createMockTrackerState();
      const maps: LiveTrackerMap[] = [{ mode: "FFA Slayer", map: "Live Fire" }];
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(
          key === "trackerState" ? trackerState : key === "plannedMaps" ? { maps, token: "token" } : null,
        ),
      );
      vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "POST",
          body: JSON.stringify({ maps, token: "00000000-0000-4000-8000-000000000001" }),
        }),
      );

      expect(response.status).toBe(200);
      const message = fakeWebSocketAdapter.broadcasts.at(-1);
      const parsed = JSON.parse(message ?? "") as { data: { plannedMaps: LiveTrackerMap[] } };
      expect(parsed.data.plannedMaps).toEqual(maps);
    });

    it("broadcasts a cleared plan to connected live viewers", async () => {
      const trackerState = createMockTrackerState();
      const token = "00000000-0000-4000-8000-000000000001";
      let saved = true;
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(
          key === "trackerState"
            ? trackerState
            : key === "plannedMaps" && saved
              ? { maps: [{ mode: "Slayer", map: "Live Fire" }], token }
              : null,
        ),
      );
      vi.spyOn(mockStorage, "delete").mockImplementation(async (key) => {
        if (typeof key === "string" && key === "plannedMaps") {
          saved = false;
        }
        return Promise.resolve(1);
      });
      vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "DELETE",
          body: JSON.stringify({ token, markClearedByUser: true }),
        }),
      );

      expect(response.status).toBe(200);
      const message = fakeWebSocketAdapter.broadcasts.at(-1);
      const parsed = JSON.parse(message ?? "") as { data: { plannedMaps: LiveTrackerMap[] } };
      expect(parsed.data.plannedMaps).toEqual([]);
    });

    it("keeps map confirmation successful if live viewer broadcast fails", async () => {
      storageGetSpy.mockResolvedValue(createMockTrackerState());
      vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
      vi.spyOn(services.discordService, "getGuild").mockRejectedValue(new Error("Discord unavailable"));

      const response = await liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "POST",
          body: JSON.stringify({
            maps: [{ mode: "Slayer", map: "Live Fire" }],
            token: "00000000-0000-4000-8000-000000000001",
          }),
        }),
      );

      expect(response.status).toBe(200);
      expect(storagePutSpy).toHaveBeenCalledWith("plannedMaps", expect.any(Object));
    });

    it("returns the maps without exposing the stored plan token", async () => {
      const maps: LiveTrackerMap[] = [{ mode: "Slayer", map: "Live Fire" }];
      storageGetSpy.mockResolvedValue({ maps, token: "00000000-0000-4000-8000-000000000001" });

      const response = await liveTrackerDO.fetch(new Request("http://do/maps", { method: "GET" }));

      await expect(response.json()).resolves.toEqual({ maps });
    });

    it("rejects invalid planned maps without writing storage", async () => {
      const response = await liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            maps: [{ mode: " ", map: "Recharge" }],
            token: "00000000-0000-4000-8000-000000000001",
          }),
        }),
      );

      expect(response.status).toBe(400);
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("stores planned maps with modes from other playlists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            maps: [{ mode: "FFA Slayer", map: "Live Fire" }],
            token: "00000000-0000-4000-8000-000000000001",
          }),
        }),
      );

      expect(response.status).toBe(200);
      expect(storagePutSpy).toHaveBeenCalledWith("plannedMaps", {
        maps: [{ mode: "FFA Slayer", map: "Live Fire" }],
        token: "00000000-0000-4000-8000-000000000001",
      });
    });

    it("clears only the plan matching its confirmation token", async () => {
      const storageDeleteSpy = vi.spyOn(mockStorage, "delete");
      storageGetSpy.mockResolvedValue({
        maps: [{ mode: "Slayer", map: "Live Fire" }],
        token: "00000000-0000-4000-8000-000000000002",
      });

      const staleResponse = await liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "DELETE",
          body: JSON.stringify({ token: "00000000-0000-4000-8000-000000000001" }),
        }),
      );
      expect(staleResponse.status).toBe(200);
      await expect(staleResponse.json()).resolves.toEqual({ success: true, cleared: false });
      expect(storageDeleteSpy).not.toHaveBeenCalled();

      const response = await liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "DELETE",
          body: JSON.stringify({ token: "00000000-0000-4000-8000-000000000002" }),
        }),
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ success: true, cleared: true });
      expect(storageDeleteSpy).toHaveBeenCalledWith("plannedMaps");
    });

    it("treats an absent plan as already cleared without deleting another key", async () => {
      storageGetSpy.mockResolvedValue(null);
      const storageDeleteSpy = vi.spyOn(mockStorage, "delete");

      const response = await liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "DELETE",
          body: JSON.stringify({ token: "00000000-0000-4000-8000-000000000001" }),
        }),
      );

      await expect(response.json()).resolves.toEqual({ success: true, cleared: true });
      expect(storageDeleteSpy).not.toHaveBeenCalled();
    });

    it("does not mark automatic rollback as an explicit clear", async () => {
      storageGetSpy.mockResolvedValue({
        maps: [{ mode: "Slayer", map: "Live Fire" }],
        token: "00000000-0000-4000-8000-000000000001",
      });
      await liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "DELETE",
          body: JSON.stringify({ token: "00000000-0000-4000-8000-000000000001" }),
        }),
      );

      expect(storagePutSpy).not.toHaveBeenCalledWith("mapsCleared", true);
    });

    it("marks user-confirmed clears including absent plans", async () => {
      storageGetSpy.mockResolvedValue(null);
      const response = await liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "DELETE",
          body: JSON.stringify({
            token: "00000000-0000-4000-8000-000000000001",
            markClearedByUser: true,
          }),
        }),
      );

      await expect(response.json()).resolves.toEqual({ success: true, cleared: true });
      expect(storagePutSpy).toHaveBeenCalledWith("mapsCleared", true);
    });

    it("preserves a replacement plan queued while a matching clear is in progress", async () => {
      const originalToken = "00000000-0000-4000-8000-000000000001";
      const replacementToken = "00000000-0000-4000-8000-000000000002";
      const maps: LiveTrackerMap[] = [{ mode: "Slayer", map: "Live Fire" }];
      let saved: { maps: LiveTrackerMap[]; token: string } | null = { maps, token: originalToken };
      let releaseRead: (() => void) | undefined;
      const readIsBlocked = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      let notifyRead: (() => void) | undefined;
      const readStarted = new Promise<void>((resolve) => {
        notifyRead = resolve;
      });
      let notifyWrite: (() => void) | undefined;
      const writeStarted = new Promise<void>((resolve) => {
        notifyWrite = resolve;
      });
      let releaseTransaction: (() => void) | undefined;
      const transactionFinished = new Promise<void>((resolve) => {
        releaseTransaction = resolve;
      });
      storageGetSpy.mockImplementation(async (key) => {
        if (typeof key === "string" && key === "plannedMaps") {
          notifyRead?.();
          await readIsBlocked;
          return saved;
        }
        return null;
      });
      vi.spyOn(mockStorage, "delete").mockImplementation(async (key) => {
        if (typeof key === "string" && key === "plannedMaps") {
          saved = null;
        }
        return Promise.resolve(1);
      });
      vi.spyOn(mockStorage, "transaction").mockImplementation(async (callback) => {
        try {
          return await callback({
            ...mockStorage,
            put: async (key) => {
              if (typeof key === "string" && key === "plannedMaps") {
                notifyWrite?.();
                await transactionFinished;
                saved = { maps, token: replacementToken };
              }
            },
            rollback: vi.fn(),
          });
        } finally {
          releaseTransaction?.();
        }
      });

      const clearPromise = liveTrackerDO.fetch(
        new Request("http://do/maps", { method: "DELETE", body: JSON.stringify({ token: originalToken }) }),
      );
      await readStarted;
      const replacementPromise = liveTrackerDO.fetch(
        new Request("http://do/maps", {
          method: "POST",
          body: JSON.stringify({ maps, token: replacementToken }),
        }),
      );
      await writeStarted;
      releaseRead?.();
      const [clearResponse, replacementResponse] = await Promise.all([clearPromise, replacementPromise]);

      expect(clearResponse.status).toBe(200);
      await expect(clearResponse.json()).resolves.toEqual({ success: true, cleared: true });
      expect(replacementResponse.status).toBe(200);
      expect(saved).toEqual({ maps, token: replacementToken });
    });

    it("rejects a plan clear without a matching token request", async () => {
      const storageDeleteSpy = vi.spyOn(mockStorage, "delete");

      const response = await liveTrackerDO.fetch(
        new Request("http://do/maps", { method: "DELETE", body: JSON.stringify({}) }),
      );

      expect(response.status).toBe(400);
      expect(storageDeleteSpy).not.toHaveBeenCalled();
    });

    it("routes to handleRepost for /repost endpoint", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/repost", {
          method: "POST",
          body: JSON.stringify({ newMessageId: "new-message-id" }),
        }),
      );

      expect(response.status).toBe(200);
    });

    it("routes to handleSubstitution for /substitution endpoint", async () => {
      const trackerState = createAlarmTestTrackerState({
        players: {
          player1: createTestPlayer("player1", "player1", "0001", "Player One"),
        },
        teams: [
          {
            name: "Team Alpha",
            playerIds: ["player1"],
          },
        ],
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const newPlayer = createTestPlayer("newplayer", "newplayer", "0003", "New Player");
      vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(newPlayer);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/substitution", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ playerOutId: "player1", playerInId: "newplayer", playerAssociationData: {} }),
        }),
      );

      expect(response.status).toBe(200);
    });

    it("returns 404 for unknown endpoints", async () => {
      const request = new Request("http://do/unknown", { method: "GET" });

      const response = await liveTrackerDO.fetch(request);

      expect(response.status).toBe(404);
      const text = await response.text();
      expect(text).toBe("Not Found");
    });

    it("handles errors gracefully", async () => {
      storageGetSpy.mockRejectedValue(new Error("Storage error"));
      const request = new Request("http://do/status", { method: "GET" });

      const response = await liveTrackerDO.fetch(request);

      expect(response.status).toBe(500);
      const text = await response.text();
      expect(text).toBe("Internal Server Error");
    });
  });

  describe("handleStart()", () => {
    it("delivers the replaced session to its followers without carrying them into the new session", async () => {
      const previous = createMockTrackerState();
      previous.startTime = "2024-11-26T11:00:00.000Z";
      previous.matchIds = ["known-match"];
      previous.pendingCompletion = {
        attempts: 1,
        endDateTime: "2024-11-26T10:48:00.000Z",
        completion: { matchIds: ["timeline-match"], knownResultsIncomplete: true },
      };
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(
          key === "trackerState"
            ? previous
            : key === "observerFollowers"
              ? { startedAt: previous.startTime, followerIds: ["observer-1"] }
              : null,
        ),
      );
      const follower = env.INDIVIDUAL_TRACKER_DO.get(env.INDIVIDUAL_TRACKER_DO.idFromString("observer-1"));
      const delivery = vi.spyOn(follower, "fetch").mockResolvedValue(Response.json({ success: true, applied: true }));
      vi.spyOn(services.discordService, "updateDeferredReply").mockResolvedValue(apiMessage);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(createMockStartData()) }),
      );

      expect(response.status).toBe(200);
      expect(trackerDeleteSpy).toHaveBeenCalledWith("observerFollowers");
      const body = delivery.mock.calls[0]?.[1]?.body;
      expect(typeof body).toBe("string");
      if (typeof body !== "string") {
        throw new Error("Expected terminal snapshot");
      }
      expect(JSON.parse(body)).toMatchObject({
        startedAt: previous.startTime,
        status: "completed",
        guildId: previous.guildId,
        queueNumber: previous.queueNumber,
        matchIds: ["known-match", "timeline-match"],
        knownResultsIncomplete: true,
      });
    });

    it.each([
      ["loading message", "replacement"],
      ["loading message", "stop and restart"],
      ["initial edit", "replacement"],
      ["initial edit", "stop and restart"],
    ])("does not finish an old %s after %s", async (stage, scenario) => {
      let persisted: LiveTrackerState | null = null;
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(key === "trackerState" ? structuredClone(persisted) : null),
      );
      storagePutSpy.mockImplementation(async (key, value) => {
        if (key === "trackerState") {
          persisted = structuredClone(value);
        }
        await Promise.resolve();
      });
      trackerDeleteSpy.mockImplementation(async () => {
        persisted = null;
        return await Promise.resolve(3);
      });
      const started = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<boolean>();
      const loadingSpy = vi.spyOn(services.discordService, "updateDeferredReply").mockResolvedValue(apiMessage);
      const editMessageSpy = vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      const blockMessage = async (): Promise<typeof apiMessage> => {
        started.resolve(true);
        await release.promise;
        return apiMessage;
      };
      if (stage === "loading message") {
        loadingSpy.mockImplementationOnce(blockMessage);
      } else {
        editMessageSpy.mockImplementationOnce(blockMessage);
      }
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

      const firstStart = liveTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(createMockStartData()) }),
      );
      await Promise.race([started.promise, firstStart]);
      if (scenario === "stop and restart") {
        expect((await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }))).status).toBe(200);
      }
      vi.advanceTimersByTime(1);
      const secondStart = await liveTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(createMockStartData()) }),
      );
      expect(secondStart.status).toBe(200);
      const replacement = structuredClone(persisted);
      const editCalls = editMessageSpy.mock.calls.length;
      const alarmCalls = storageSetAlarmSpy.mock.calls.length;
      release.resolve(true);

      expect((await firstStart).status).toBe(409);
      expect(persisted).toEqual(replacement);
      expect(editMessageSpy).toHaveBeenCalledTimes(editCalls);
      expect(storageSetAlarmSpy).toHaveBeenCalledTimes(alarmCalls);
    });

    it.each(["success", "404"])(
      "does not let an old alarm overwrite an active replacement after a late Discord %s",
      async (result) => {
        let persisted: LiveTrackerState | null = createAlarmTestTrackerState();
        storageGetSpy.mockImplementation(async (key) =>
          Promise.resolve(key === "trackerState" ? structuredClone(persisted) : null),
        );
        storagePutSpy.mockImplementation(async (key, value) => {
          if (key === "trackerState") {
            persisted = structuredClone(value);
          }
          await Promise.resolve();
        });
        vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ NeatQueueInformerLiveTrackingChannelName: "N" }),
        );
        vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
        vi.spyOn(services.discordService, "updateDeferredReply").mockResolvedValue(apiMessage);
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
        vi.spyOn(services.haloService, "getMatchScores").mockReturnValue([]);
        const started = Promise.withResolvers<boolean>();
        const release = Promise.withResolvers<boolean>();
        const editMessageSpy = vi
          .spyOn(services.discordService, "editMessage")
          .mockImplementationOnce(async () => {
            started.resolve(true);
            await release.promise;
            if (result === "404") {
              throw new DiscordError(404, { message: "Unknown channel", code: 10003 });
            }
            return apiMessage;
          })
          .mockResolvedValue(apiMessage);

        const alarm = liveTrackerDO.alarm();
        await Promise.race([started.promise, alarm]);
        expect(editMessageSpy).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(1);
        const response = await liveTrackerDO.fetch(
          new Request("http://do/start", { method: "POST", body: JSON.stringify(createMockStartData()) }),
        );
        expect(response.status).toBe(200);
        const replacement = structuredClone(persisted);
        const alarmCalls = storageSetAlarmSpy.mock.calls.length;
        release.resolve(true);
        await alarm;

        expect(persisted).toEqual(replacement);
        expect(storageSetAlarmSpy).toHaveBeenCalledTimes(alarmCalls);
      },
    );

    it("includes a confirmed pre-start plan in the initial live message", async () => {
      const plannedMaps: LiveTrackerMap[] = [{ mode: "Slayer", map: "Live Fire" }];
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(key === "plannedMaps" ? { maps: plannedMaps, token: "plan-token" } : null),
      );
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "updateDeferredReply").mockResolvedValue(apiMessage);
      const editMessageSpy = vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

      await liveTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(createMockStartData()) }),
      );

      expect(editMessageSpy.mock.calls[0]?.[2]?.embeds).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            title: "Upcoming maps",
            fields: expect.arrayContaining([
              expect.objectContaining({ name: "#", value: "1" }) as APIEmbedField,
              expect.objectContaining({ name: "Mode", value: "Slayer" }) as APIEmbedField,
              expect.objectContaining({
                name: "Map",
                value: expect.stringContaining("https://gamecoach.gg/esports/haloinfinite/livefire") as string,
              }) as APIEmbedField,
            ]) as APIEmbedField[],
          }),
        ]),
      );
    });

    it("creates new tracker state and sets alarm", async () => {
      const startData = createMockStartData();
      startData.teams = [
        { name: " \t ", playerIds: ["player1"] },
        { name: "Configured Cobra", playerIds: ["player2"] },
      ];
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(startData),
      });

      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockImplementation((_matches, _locale, includeEmoji) =>
        includeEmoji === true ? "🦅 0:0 🐍" : "0:0",
      );

      const response = await liveTrackerDO.fetch(request);

      expect(response.status).toBe(200);
      const data: { success: boolean; state: LiveTrackerState } = await response.json();
      expect(data.success).toBe(true);
      expect(data.state.teams.map((team) => team.name)).toEqual(["Eagle", "Configured Cobra"]);
      expect(storagePutSpy).toHaveBeenCalled();
      expect(storagePutSpy.mock.calls.at(-1)?.[1]?.teams.map((team) => team.name)).toEqual([
        "Eagle",
        "Configured Cobra",
      ]);
      expect(storageSetAlarmSpy).toHaveBeenCalled();
    });

    it("handles Discord API errors", async () => {
      const startData = createMockStartData();
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(startData),
      });

      vi.spyOn(services.discordService, "createMessage").mockRejectedValue(
        new DiscordError(404, { message: "Test error", code: 0 }),
      );

      const response = await liveTrackerDO.fetch(request);

      expect(response.status).toBe(200);
      const data: { success: boolean } = await response.json();
      expect(data.success).toBe(true);
    });

    it("passes emoji-wrapped initial series score to channel name updates", async () => {
      const startData = createMockStartData();
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(startData),
      });

      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "updateDeferredReply").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      const updateChannelNameSpy = vi
        .spyOn(
          liveTrackerDO as unknown as {
            updateChannelName: (state: LiveTrackerState, seriesScore: string, force: boolean) => Promise<void>;
          },
          "updateChannelName",
        )
        .mockResolvedValue(undefined);

      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockImplementation((_matches, _locale, includeEmoji) =>
        includeEmoji === true ? "🦅 0:0 🐍" : "0:0",
      );

      const response = await liveTrackerDO.fetch(request);

      expect(response.status).toBe(200);
      const [initialChannelNameCall] = updateChannelNameSpy.mock.calls;
      expect(initialChannelNameCall).toBeDefined();
      if (initialChannelNameCall == null) {
        return;
      }
      const [, scoreArg, forceArg] = initialChannelNameCall;
      expect(scoreArg).toBe("🦅 0:0 🐍");
      expect(forceArg).toBe(true);
    });

    it("persists the resolved guild locale in trackerState during handleStart", async () => {
      const startData = createMockStartData();
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(startData),
      });

      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "updateDeferredReply").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockImplementation((_matches, _locale, includeEmoji) =>
        includeEmoji === true ? "🦅 0:0 🐍" : "0:0",
      );
      const getGuildSpy = vi
        .spyOn(services.discordService, "getGuild")
        .mockResolvedValue({ ...guild, preferred_locale: Locale.German });

      const response = await liveTrackerDO.fetch(request);

      expect(response.status).toBe(200);
      const data: { success: boolean; state: LiveTrackerState } = await response.json();
      expect(data.state.localeCache).toBe(Locale.German);
      expect(getGuildSpy).toHaveBeenCalled();

      const persistedTrackerState = storagePutSpy.mock.calls.at(-1)?.[1];
      expect(persistedTrackerState?.localeCache).toBe(Locale.German);
    });
  });

  describe("handlePause()", () => {
    it("pauses active tracker", async () => {
      const trackerState = createMockTrackerState();
      trackerState.status = "active";
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));

      expect(response.status).toBe(200);
      const data: { success: boolean; state: unknown } = await response.json();
      expect(data.success).toBe(true);
      expect(data.state).toBeDefined();
      expect(storagePutSpy).toHaveBeenCalled();
    });

    it("returns error if no tracker exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));

      expect(response.status).toBe(404);
      const text = await response.text();
      expect(text).toBe("Not Found");
    });

    it("returns error if tracker already paused", async () => {
      const trackerState = createMockTrackerState();
      trackerState.status = "paused";
      trackerState.isPaused = true;
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));

      expect(response.status).toBe(200);
      const data: { success: boolean; state: unknown } = await response.json();
      expect(data.success).toBe(true);
    });

    it("returns enriched embed data when tracker has discovered matches", async () => {
      const trackerState = createMockTrackerStateWithMatches();
      trackerState.status = "active";
      storageGetSpy.mockResolvedValue(trackerState);
      const match = Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"));
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation(async (key: string) =>
        Promise.resolve({ ...match, MatchId: key.replace("live-tracker-match:", "") }),
      );

      // Mock the service dependencies - return empty array since matches are already discovered
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:1");

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));

      expect(response.status).toBe(200);
      const data: { success: boolean; state: unknown; embedData?: unknown } = await response.json();
      expect(data.success).toBe(true);
      expect(data.state).toBeDefined();
      expect(data.embedData).toBeDefined();
      const embedData = data.embedData as Record<string, unknown>;
      expect(embedData).toMatchObject({
        status: "paused",
        isPaused: true,
        seriesScore: "2:1",
      });
      expect(Array.isArray(embedData["enrichedMatches"])).toBe(true);
    });

    it("clears the channel score when pausing after match history expires", async () => {
      const trackerState = createMockTrackerStateWithMatches();
      trackerState.seriesScore = "2:1";
      trackerState.channelManagePermissionCache = true;
      storageGetSpy.mockImplementation(async (key) => Promise.resolve(key === "trackerState" ? trackerState : null));
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockResolvedValue(null);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ NeatQueueInformerLiveTrackingChannelName: "Y" }),
      );
      const channel: APIChannel = {
        id: trackerState.channelId,
        name: "queue┊🦅2﹕1🐍",
        position: 0,
        type: ChannelType.GuildText,
      };
      vi.spyOn(services.discordService, "getChannel").mockResolvedValue(channel);
      const updateChannelSpy = vi.spyOn(services.discordService, "updateChannel").mockResolvedValue(channel);

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));
      const data: { state: LiveTrackerState; embedData?: { seriesScore?: string | null } } = await response.json();

      expect(response.status).toBe(200);
      expect(data.state.seriesScore).toBeNull();
      expect(data.embedData?.seriesScore).toBeNull();
      expect(updateChannelSpy).toHaveBeenCalledWith(trackerState.channelId, expect.objectContaining({ name: "queue" }));
    });

    it("returns basic pause data when match KV lookup fails", async () => {
      const trackerState = createMockTrackerStateWithMatches();
      trackerState.status = "active";
      storageGetSpy.mockResolvedValue(trackerState);
      vi.spyOn(env.APP_DATA, "get").mockRejectedValue(new Error("KV unavailable"));
      const warnSpy = vi.spyOn(services.logService, "warn");

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));
      const data: { embedData?: Record<string, unknown> } = await response.json();

      expect(response.status).toBe(200);
      expect(data.embedData).toMatchObject({ status: "paused", isPaused: true });
      expect(data.embedData?.["plannedMaps"]).toBeUndefined();
      expect(data.embedData?.["completedGameCount"]).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        "LiveTracker: Failed to load completed game count for basic embed",
        expect.any(Map),
      );
    });

    it("counts resumed matches as one completed game for upcoming maps", async () => {
      const trackerState = createMockTrackerStateWithMatches();
      const firstMatch = Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"));
      const resumedMatch: MatchStats = {
        ...firstMatch,
        MatchId: "match2",
        MatchInfo: { ...firstMatch.MatchInfo, StartTime: "2024-11-26T11:10:00.000Z" },
      };
      storageGetSpy.mockImplementation(async (key) => Promise.resolve(key === "trackerState" ? trackerState : null));
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation(async (key: string) =>
        Promise.resolve(
          key === "live-tracker-match:match1" ? firstMatch : key === "live-tracker-match:match2" ? resumedMatch : null,
        ),
      );
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:1");

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));
      const data: { embedData?: { completedGameCount?: number; enrichedMatches?: unknown[] } } = await response.json();

      expect(data.embedData?.enrichedMatches).toHaveLength(2);
      expect(data.embedData?.completedGameCount).toBe(1);
    });

    it("shows Generate maps for BUTTON queues without a saved plan", async () => {
      const trackerState = createMockTrackerStateWithMatches();
      storageGetSpy.mockImplementation(async (key) => Promise.resolve(key === "trackerState" ? trackerState : null));
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ NeatQueueInformerMapsPost: MapsPostType.BUTTON }),
      );
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:1");

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));
      const data: { embedData?: Record<string, unknown> } = await response.json();

      expect(data.embedData?.["showGenerateMapsButton"]).toBe(true);
    });

    it("shows Generate maps for AUTO queues after an explicit clear", async () => {
      const trackerState = createMockTrackerStateWithMatches();
      storageGetSpy.mockImplementation(async (key) => {
        if (key === "trackerState") {
          return Promise.resolve(trackerState);
        }
        return Promise.resolve(key === "mapsCleared" ? true : null);
      });
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ NeatQueueInformerMapsPost: MapsPostType.AUTO }),
      );
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:1");

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));
      const data: { embedData?: Record<string, unknown> } = await response.json();

      expect(data.embedData?.["showGenerateMapsButton"]).toBe(true);
    });

    it("hides Generate maps while a plan is saved", async () => {
      const trackerState = createMockTrackerStateWithMatches();
      storageGetSpy.mockImplementation(async (key) => {
        if (key === "trackerState") {
          return Promise.resolve(trackerState);
        }
        return Promise.resolve(key === "plannedMaps" ? { maps: [], token: "plan-token" } : null);
      });
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ NeatQueueInformerMapsPost: MapsPostType.BUTTON }),
      );
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:1");

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));
      const data: { embedData?: Record<string, unknown> } = await response.json();

      expect(data.embedData?.["showGenerateMapsButton"]).toBe(false);
    });

    it("returns basic embed data with Generate Maps state when tracker has no discovered matches", async () => {
      const trackerState = createMockTrackerState();
      trackerState.status = "active";
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(key === "trackerState" ? trackerState : key === "mapsCleared" ? true : null),
      );
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ NeatQueueInformerMapsPost: MapsPostType.AUTO }),
      );

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));

      expect(response.status).toBe(200);
      const data: { success: boolean; state: unknown; embedData?: unknown } = await response.json();
      expect(data.success).toBe(true);
      expect(data.state).toBeDefined();
      expect(data.embedData).toMatchObject({
        status: "paused",
        isPaused: true,
        showGenerateMapsButton: true,
      });
    });

    it("returns planned maps in basic embed data before any matches", async () => {
      const trackerState = createMockTrackerState();
      const plannedMaps: LiveTrackerMap[] = [{ mode: "Slayer", map: "Live Fire" }];
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(
          key === "trackerState"
            ? trackerState
            : key === "plannedMaps"
              ? { maps: plannedMaps, token: "plan-token" }
              : null,
        ),
      );

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));
      const data: { embedData?: { plannedMaps?: LiveTrackerMap[] } } = await response.json();

      expect(data.embedData?.plannedMaps).toEqual(plannedMaps);
    });
  });

  describe("handleResume()", () => {
    it.each([
      ["replacement", "legacy"],
      ["replacement", "condensed"],
      ["stop and restart", "legacy"],
      ["stop and restart", "condensed"],
    ])("does not broadcast or reschedule a late resume after %s (%s)", async (scenario, format) => {
      let persisted: LiveTrackerState | null = createAlarmTestTrackerState({ status: "paused", isPaused: true });
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(key === "trackerState" ? structuredClone(persisted) : null),
      );
      storagePutSpy.mockImplementation(async (key, value) => {
        if (key === "trackerState") {
          persisted = structuredClone(value);
        }
        await Promise.resolve();
      });
      trackerDeleteSpy.mockImplementation(async () => {
        persisted = null;
        return await Promise.resolve(3);
      });
      const socket = aFakeWebSocket();
      configureWebSocketRecipients([socket], format === "condensed" ? [socket] : []);
      const started = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<boolean>();
      vi.spyOn(services.discordService, "getGuild")
        .mockImplementationOnce(async () => {
          started.resolve(true);
          await release.promise;
          return guild;
        })
        .mockResolvedValue(guild);
      vi.spyOn(services.discordService, "updateDeferredReply").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

      const resume = liveTrackerDO.fetch(new Request("http://do/resume", { method: "POST" }));
      await Promise.race([started.promise, resume]);
      if (scenario === "stop and restart") {
        expect((await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }))).status).toBe(200);
      }
      vi.advanceTimersByTime(1);
      const replacement = await liveTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(createMockStartData()) }),
      );
      expect(replacement.status).toBe(200);
      const broadcasts = fakeWebSocketAdapter.broadcasts.length;
      const alarmCalls = storageSetAlarmSpy.mock.calls.length;
      release.resolve(true);

      expect((await resume).status).toBe(409);
      expect(fakeWebSocketAdapter.broadcasts).toHaveLength(broadcasts);
      expect(storageSetAlarmSpy).toHaveBeenCalledTimes(alarmCalls);
    });

    it("resumes paused tracker", async () => {
      const trackerState = createMockTrackerState();
      trackerState.status = "paused";
      trackerState.isPaused = true;
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(new Request("http://do/resume", { method: "POST" }));

      expect(response.status).toBe(200);
      const data: { success: boolean; state: unknown } = await response.json();
      expect(data.success).toBe(true);
      expect(data.state).toBeDefined();
      expect(storagePutSpy).toHaveBeenCalled();
      expect(storageSetAlarmSpy).toHaveBeenCalled();
    });

    it("returns error if no tracker exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await liveTrackerDO.fetch(new Request("http://do/resume", { method: "POST" }));

      expect(response.status).toBe(404);
      const text = await response.text();
      expect(text).toBe("Not Found");
    });

    it("returns error if tracker is not paused", async () => {
      const trackerState = createMockTrackerState();
      trackerState.status = "active";
      trackerState.isPaused = false;
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(new Request("http://do/resume", { method: "POST" }));

      expect(response.status).toBe(200);
      const data: { success: boolean; state: unknown } = await response.json();
      expect(data.success).toBe(true);
    });

    it("returns enriched embed data when tracker has discovered matches", async () => {
      const trackerState = createMockTrackerStateWithMatches();
      trackerState.status = "paused";
      trackerState.isPaused = true;
      storageGetSpy.mockResolvedValue(trackerState);
      const match = Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"));
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation(async (key: string) =>
        Promise.resolve({ ...match, MatchId: key.replace("live-tracker-match:", "") }),
      );

      // Mock the service dependencies - return empty array since matches are already discovered
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:1");

      const response = await liveTrackerDO.fetch(new Request("http://do/resume", { method: "POST" }));

      expect(response.status).toBe(200);
      const data: { success: boolean; state: unknown; embedData?: unknown } = await response.json();
      expect(data.success).toBe(true);
      expect(data.state).toBeDefined();
      expect(data.embedData).toBeDefined();
      const embedData = data.embedData as Record<string, unknown>;
      expect(embedData).toMatchObject({
        status: "active",
        isPaused: false,
        seriesScore: "2:1",
      });
      expect(Array.isArray(embedData["enrichedMatches"])).toBe(true);
      expect(embedData["nextCheck"]).toBeDefined();
    });

    it("returns Generate Maps visibility for basic resume embed data", async () => {
      const trackerState = createMockTrackerState();
      trackerState.status = "paused";
      trackerState.isPaused = true;
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(key === "trackerState" ? trackerState : key === "mapsCleared" ? true : null),
      );
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ NeatQueueInformerMapsPost: MapsPostType.AUTO }),
      );

      const response = await liveTrackerDO.fetch(new Request("http://do/resume", { method: "POST" }));
      const data: { embedData?: Record<string, unknown> } = await response.json();

      expect(data.embedData).toMatchObject({
        status: "active",
        isPaused: false,
        showGenerateMapsButton: true,
      });
    });
  });

  describe("state refresh after pause and resume", () => {
    const scenarios = [
      {
        action: "pause",
        startingStatus: "active",
        startingPaused: false,
        expectedStatus: "paused",
        expectedPaused: true,
      },
      {
        action: "resume",
        startingStatus: "paused",
        startingPaused: true,
        expectedStatus: "active",
        expectedPaused: false,
      },
    ] satisfies {
      action: "pause" | "resume";
      startingStatus: LiveTrackerState["status"];
      startingPaused: boolean;
      expectedStatus: LiveTrackerState["status"];
      expectedPaused: boolean;
    }[];

    it.each(scenarios)("persists and broadcasts refreshed scores when using $action", async (scenario) => {
      const trackerState = createMockTrackerStateWithMatches();
      trackerState.status = scenario.startingStatus;
      trackerState.isPaused = scenario.startingPaused;
      let persistedState = structuredClone(trackerState);
      storageGetSpy.mockImplementation(async (key) => {
        return await Promise.resolve(key === "trackerState" ? structuredClone(persistedState) : null);
      });
      storagePutSpy.mockImplementation(async (key, state) => {
        if (key === "trackerState") {
          persistedState = structuredClone(state);
        }
        await Promise.resolve();
      });
      const match = Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"));
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation(async (key: string) =>
        Promise.resolve({ ...match, MatchId: key.replace("live-tracker-match:", "") }),
      );
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:1");
      vi.spyOn(services.haloService, "getMatchScores").mockReturnValue([
        { gameScore: "44:50", gameSubScore: null },
        { gameScore: "45:50", gameSubScore: null },
      ]);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      configureWebSocketRecipients([aFakeWebSocket()], []);
      const logErrorSpy = vi.spyOn(services.logService, "error");

      const response = await liveTrackerDO.fetch(new Request(`http://do/${scenario.action}`, { method: "POST" }));

      expect(logErrorSpy.mock.calls).toEqual([]);
      expect(response.status).toBe(200);
      const persistedStates = storagePutSpy.mock.calls
        .filter(([key]) => key === "trackerState")
        .map(([, state]) => state);
      expect(persistedStates.at(-1)).toMatchObject({
        status: scenario.expectedStatus,
        isPaused: scenario.expectedPaused,
        seriesScore: "2:1",
        discoveredMatches: {
          match1: { gameScore: "44:50" },
          match2: { gameScore: "45:50" },
        },
      });

      const message = tryParseLiveTrackerMessage(Preconditions.checkExists(fakeWebSocketAdapter.broadcasts.at(-1)));
      if (message?.type !== "state") {
        throw new Error("Expected a broadcast state message");
      }
      expect(message.data.status).toBe(scenario.expectedStatus);
      expect(message.data.seriesScore).toBe("2:1");
      expect(message.data.matchSummaries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ matchId: "match1", gameScore: "44:50" }),
          expect.objectContaining({ matchId: "match2", gameScore: "45:50" }),
        ]),
      );
    });

    it("does not overwrite a resumed tracker when pause enrichment completes late", async () => {
      const trackerState = createMockTrackerStateWithMatches();
      trackerState.status = "active";
      trackerState.isPaused = false;
      let persistedState = structuredClone(trackerState);
      storageGetSpy.mockImplementation(async (key) => {
        return await Promise.resolve(key === "trackerState" ? structuredClone(persistedState) : null);
      });
      storagePutSpy.mockImplementation(async (key, state) => {
        if (key === "trackerState") {
          persistedState = structuredClone(state);
        }
        await Promise.resolve();
      });

      const match = Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"));
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation(async (key: string) =>
        Promise.resolve({ ...match, MatchId: key.replace("live-tracker-match:", "") }),
      );
      const getSeriesFromDiscordQueueSpy = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue");
      let resolvePauseSeries: (matches: MatchStats[]) => void = () => {
        throw new Error("Pause enrichment has not started");
      };
      let markPauseSeriesStarted: () => void = () => {
        throw new Error("Pause enrichment has not started");
      };
      const pauseSeriesStarted = new Promise<void>((resolve) => {
        markPauseSeriesStarted = resolve;
      });
      const pauseSeries = new Promise<MatchStats[]>((resolve) => {
        resolvePauseSeries = resolve;
      });
      getSeriesFromDiscordQueueSpy
        .mockImplementationOnce(async () => {
          markPauseSeriesStarted();
          return await pauseSeries;
        })
        .mockResolvedValueOnce([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:1");
      vi.spyOn(services.haloService, "getMatchScores").mockReturnValue([
        { gameScore: "44:50", gameSubScore: null },
        { gameScore: "45:50", gameSubScore: null },
      ]);

      const pauseResponsePromise = liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));
      await pauseSeriesStarted;

      const resumeResponse = await liveTrackerDO.fetch(new Request("http://do/resume", { method: "POST" }));
      expect(resumeResponse.status).toBe(200);

      resolvePauseSeries([]);
      const pauseResponse = await pauseResponsePromise;

      expect(pauseResponse.status).toBe(200);
      expect(persistedState).toMatchObject({ status: "active", isPaused: false });
    });
  });

  describe("handleStop()", () => {
    it.each([
      { matchIds: ["known", "final"], knownResultsIncomplete: false, expectedIncomplete: false },
      { matchIds: ["final"], knownResultsIncomplete: false, expectedIncomplete: true },
      { matchIds: ["known"], knownResultsIncomplete: true, expectedIncomplete: true },
    ])("delivers completed outcomes and preserves known matches: $expectedIncomplete", async (completion) => {
      const state = createMockTrackerState();
      state.matchIds = ["known"];
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(
          key === "trackerState"
            ? state
            : key === "observerFollowers"
              ? { startedAt: state.startTime, followerIds: ["observer-1"] }
              : null,
        ),
      );
      const follower = env.INDIVIDUAL_TRACKER_DO.get(env.INDIVIDUAL_TRACKER_DO.idFromString("observer-1"));
      const delivery = vi.spyOn(follower, "fetch").mockResolvedValue(Response.json({ success: true, applied: true }));

      const response = await liveTrackerDO.fetch(
        new Request("http://do/stop", {
          method: "POST",
          body: JSON.stringify({ expectedStartTime: state.startTime, completion }),
        }),
      );

      expect(response.status).toBe(200);
      const body = delivery.mock.calls[0]?.[1]?.body;
      if (typeof body !== "string") {
        throw new Error("Expected terminal snapshot");
      }
      expect(JSON.parse(body)).toMatchObject({
        status: "completed",
        matchIds: [...new Set(["known", ...completion.matchIds])],
        knownResultsIncomplete: completion.expectedIncomplete,
      });
    });

    it("recalculates the final score when completion adds match IDs", async () => {
      const trackedMatch = {
        ...Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
        MatchId: "tracked-match",
      };
      const timelineMatch = {
        ...Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        MatchId: "timeline-match",
      };
      const state = createMockTrackerState();
      state.matchIds = [trackedMatch.MatchId];
      state.seriesScore = "0:1";
      storageGetSpy.mockResolvedValue(state);
      const appDataGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      appDataGetSpy.mockImplementation(async (key: string) => {
        const matchId = key.replace("live-tracker-match:", "");
        return await Promise.resolve(matchId === trackedMatch.MatchId ? trackedMatch : timelineMatch);
      });
      vi.spyOn(services.haloService, "getMatchScores").mockReturnValue([
        { gameScore: "50:47", gameSubScore: null },
        { gameScore: "45:50", gameSubScore: null },
      ]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:0");
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      configureWebSocketRecipients([aFakeWebSocket()], []);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/stop", {
          method: "POST",
          body: JSON.stringify({
            expectedStartTime: state.startTime,
            completion: { matchIds: [trackedMatch.MatchId, timelineMatch.MatchId], knownResultsIncomplete: false },
          }),
        }),
      );

      expect(response.status).toBe(200);
      const finalMessage = tryParseLiveTrackerMessage(
        Preconditions.checkExists(fakeWebSocketAdapter.broadcasts.at(-1)),
      );
      expect(finalMessage?.data.seriesScore).toBe("2:0");
    });

    it("persists and broadcasts the final state before best-effort delivery and deletion", async () => {
      const state = createMockTrackerState();
      state.matchIds = ["final-match"];
      state.playersAssociationData = {
        player1: aFakePlayerAssociationDataWith({
          discordId: "private-discord-id",
          xboxId: "123",
          gamertag: "Player1",
        }),
      };
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(
          key === "trackerState"
            ? state
            : key === "observerFollowers"
              ? { startedAt: state.startTime, followerIds: ["observer-1", "observer-2"] }
              : null,
        ),
      );
      configureWebSocketRecipients([aFakeWebSocket()], []);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      const broadcast = vi.spyOn(fakeWebSocketAdapter, "broadcast");
      const follower = env.INDIVIDUAL_TRACKER_DO.get(env.INDIVIDUAL_TRACKER_DO.idFromString("observer-1"));
      const delivery = vi
        .spyOn(follower, "fetch")
        .mockRejectedValueOnce(new Error("unavailable"))
        .mockResolvedValueOnce(Response.json({ success: true, applied: true }));
      const warning = vi.spyOn(services.logService, "warn");

      const response = await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));

      expect(response.status).toBe(200);
      expect(delivery).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledWith(
        "LiveTracker: Failed to deliver terminal observer snapshot",
        expect.any(Map),
      );
      expect(Preconditions.checkExists(storagePutSpy.mock.invocationCallOrder[0])).toBeLessThan(
        Preconditions.checkExists(broadcast.mock.invocationCallOrder[0]),
      );
      expect(Preconditions.checkExists(broadcast.mock.invocationCallOrder[0])).toBeLessThan(
        Preconditions.checkExists(delivery.mock.invocationCallOrder[0]),
      );
      expect(trackerDeleteSpy).toHaveBeenNthCalledWith(1, "observerFollowers");
      expect(Preconditions.checkExists(trackerDeleteSpy.mock.invocationCallOrder[0])).toBeLessThan(
        Preconditions.checkExists(delivery.mock.invocationCallOrder[0]),
      );
      expect(Preconditions.checkExists(delivery.mock.invocationCallOrder[1])).toBeLessThan(
        Preconditions.checkExists(trackerDeleteSpy.mock.invocationCallOrder[1]),
      );
      const body = delivery.mock.calls[1]?.[1]?.body;
      expect(typeof body).toBe("string");
      if (typeof body !== "string") {
        throw new Error("Expected terminal snapshot");
      }
      expect(JSON.parse(body)).toMatchObject({
        status: "stopped",
        matchIds: ["final-match"],
        teams: [{ players: [{ xboxId: "123", gamertag: "Player1" }] }, { players: [{ xboxId: null, gamertag: null }] }],
      });
      expect(body).not.toContain("private-discord-id");
    });

    it("does not redeliver snapshots when final storage cleanup fails", async () => {
      const state = createMockTrackerState();
      let persistedState: LiveTrackerState | null = structuredClone(state);
      let followers: { startedAt: string; followerIds: string[] } | null = {
        startedAt: state.startTime,
        followerIds: ["observer-1"],
      };
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(
          key === "trackerState"
            ? persistedState == null
              ? null
              : structuredClone(persistedState)
            : key === "observerFollowers" && followers != null
              ? structuredClone(followers)
              : null,
        ),
      );
      storagePutSpy.mockImplementation(async (key, value) => {
        if (key === "trackerState") {
          persistedState = structuredClone(value);
        }
        return Promise.resolve();
      });
      trackerDeleteSpy.mockImplementation(async (key) => {
        if (Array.isArray(key)) {
          if (key.includes("trackerState")) {
            return Promise.reject(new Error("Tracker cleanup failed"));
          }
          return Promise.resolve(0);
        }
        if (key === "observerFollowers") {
          followers = null;
        }
        return Promise.resolve(1);
      });
      const follower = env.INDIVIDUAL_TRACKER_DO.get(env.INDIVIDUAL_TRACKER_DO.idFromString("observer-1"));
      const delivery = vi.spyOn(follower, "fetch").mockResolvedValue(Response.json({ success: true, applied: true }));

      expect((await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }))).status).toBe(500);
      expect(persistedState.status).toBe("stopped");
      expect(followers).toBeNull();

      expect((await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }))).status).toBe(500);
      expect(delivery).toHaveBeenCalledOnce();
    });

    it("does not stop a different source session", async () => {
      const state = createMockTrackerState();
      storageGetSpy.mockResolvedValue(state);
      const response = await liveTrackerDO.fetch(
        new Request("http://do/stop", {
          method: "POST",
          body: JSON.stringify({ expectedStartTime: "different-session" }),
        }),
      );

      expect(response.status).toBe(409);
      expect(trackerDeleteSpy).not.toHaveBeenCalled();
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("allows a new session to persist after a tracker stops in the same object", async () => {
      let persisted: LiveTrackerState | null = createMockTrackerState();
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(key === "trackerState" ? structuredClone(persisted) : null),
      );
      storagePutSpy.mockImplementation(async (key, value) => {
        if (key === "trackerState") {
          persisted = structuredClone(value);
        }
        return Promise.resolve();
      });
      trackerDeleteSpy.mockImplementation(async () => {
        persisted = null;
        return Promise.resolve(3);
      });
      vi.spyOn(services.discordService, "updateDeferredReply").mockResolvedValue(apiMessage);

      expect((await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }))).status).toBe(200);
      expect(
        (
          await liveTrackerDO.fetch(
            new Request("http://do/start", { method: "POST", body: JSON.stringify(createMockStartData()) }),
          )
        ).status,
      ).toBe(409);
      vi.advanceTimersByTime(1);
      const response = await liveTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(createMockStartData()) }),
      );
      const status = await liveTrackerDO.fetch(new Request("http://do/status"));

      expect(response.status).toBe(200);
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject({ state: { status: "active", startTime: new Date().toISOString() } });
    });

    it("does not start a new session while the previous session is being disposed", async () => {
      storageGetSpy.mockResolvedValue(createMockTrackerState());
      let releaseDisposal: (() => void) | undefined;
      let signalDisposal: (() => void) | undefined;
      const disposalStarted = new Promise<void>((resolve) => {
        signalDisposal = resolve;
      });
      const disposalBlocked = new Promise<void>((resolve) => {
        releaseDisposal = resolve;
      });
      vi.spyOn(services.databaseService, "getGuildConfig").mockImplementation(async () => {
        Preconditions.checkExists(signalDisposal)();
        await disposalBlocked;
        return aFakeGuildConfigRow();
      });

      const stop = liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));
      await disposalStarted;
      const start = await liveTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(createMockStartData()) }),
      );
      Preconditions.checkExists(releaseDisposal)();
      expect((await stop).status).toBe(200);
      expect(start.status).toBe(409);
    });

    it.each(["success", "failure"])(
      "does not let an old in-flight alarm overwrite or reschedule a restarted tracker on %s",
      async (result) => {
        let persisted: LiveTrackerState | null = createAlarmTestTrackerState();
        storageGetSpy.mockImplementation(async (key) =>
          Promise.resolve(key === "trackerState" ? structuredClone(persisted) : null),
        );
        storagePutSpy.mockImplementation(async (key, value) => {
          if (key === "trackerState") {
            persisted = structuredClone(value);
          }
          return Promise.resolve();
        });
        trackerDeleteSpy.mockImplementation(async () => {
          persisted = null;
          return Promise.resolve(3);
        });
        vi.spyOn(services.discordService, "updateDeferredReply").mockResolvedValue(apiMessage);
        const editMessageSpy = vi.spyOn(services.discordService, "editMessage");
        let releaseMatches: ((matches: MatchStats[]) => void) | undefined;
        let rejectMatches: ((error: Error) => void) | undefined;
        let signalSearch: (() => void) | undefined;
        const searchStarted = new Promise<void>((resolve) => {
          signalSearch = resolve;
        });
        const searchSpy = vi
          .spyOn(services.haloService, "getSeriesFromDiscordQueue")
          .mockImplementationOnce(async () => {
            Preconditions.checkExists(signalSearch)();
            return await new Promise<MatchStats[]>((resolve, reject) => {
              releaseMatches = resolve;
              rejectMatches = reject;
            });
          })
          .mockResolvedValue([]);

        const alarm = liveTrackerDO.alarm();
        await Promise.race([searchStarted, alarm]);
        expect(searchSpy).toHaveBeenCalledOnce();
        expect((await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }))).status).toBe(200);
        vi.advanceTimersByTime(1);
        expect(
          (
            await liveTrackerDO.fetch(
              new Request("http://do/start", { method: "POST", body: JSON.stringify(createMockStartData()) }),
            )
          ).status,
        ).toBe(200);
        const restarted = structuredClone(persisted);
        const scheduledCalls = storageSetAlarmSpy.mock.calls.length;
        const editCalls = editMessageSpy.mock.calls.length;
        if (result === "success") {
          Preconditions.checkExists(releaseMatches)([]);
        } else {
          Preconditions.checkExists(rejectMatches)(new Error("source unavailable"));
        }
        await alarm;

        expect(persisted).toEqual(restarted);
        expect(storageSetAlarmSpy).toHaveBeenCalledTimes(scheduledCalls);
        expect(editMessageSpy).toHaveBeenCalledTimes(editCalls);
      },
    );

    it.each(["score", "channel"])(
      "does not start Discord writes when disposal occurs during %s preparation",
      async (stage) => {
        const trackerState = createAlarmTestTrackerState({ seriesScore: null, channelManagePermissionCache: true });
        storageGetSpy.mockImplementation(async (key) =>
          Promise.resolve(key === "trackerState" ? structuredClone(trackerState) : null),
        );
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
        vi.spyOn(services.haloService, "getMatchScores").mockReturnValue([]);
        const getGuildConfigSpy = vi
          .spyOn(services.databaseService, "getGuildConfig")
          .mockResolvedValue(aFakeGuildConfigRow({ NeatQueueInformerLiveTrackingChannelName: "Y" }));
        const channel: APIChannel = {
          id: trackerState.channelId,
          name: "test-queue",
          type: ChannelType.GuildText,
          position: 0,
        };
        const getGuildSpy = vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
        const getChannelSpy = vi.spyOn(services.discordService, "getChannel").mockResolvedValue(channel);
        const updateChannelSpy = vi.spyOn(services.discordService, "updateChannel");
        const createMessageSpy = vi.spyOn(services.discordService, "createMessage");
        const editMessageSpy = vi.spyOn(services.discordService, "editMessage");
        const started = Promise.withResolvers<boolean>();
        const release = Promise.withResolvers<boolean>();
        if (stage === "score") {
          getGuildSpy.mockImplementationOnce(async () => {
            started.resolve(true);
            await release.promise;
            return guild;
          });
        } else {
          getChannelSpy.mockImplementationOnce(async () => {
            started.resolve(true);
            await release.promise;
            return channel;
          });
        }

        const alarm = liveTrackerDO.alarm();
        await Promise.race([started.promise, alarm]);
        expect(stage === "score" ? getGuildSpy : getChannelSpy).toHaveBeenCalled();
        expect((await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }))).status).toBe(200);
        const configCalls = getGuildConfigSpy.mock.calls.length;
        release.resolve(true);
        await alarm;

        if (stage === "score") {
          expect(getGuildConfigSpy).toHaveBeenCalledTimes(configCalls);
        }
        expect(updateChannelSpy).not.toHaveBeenCalled();
        expect(createMessageSpy).not.toHaveBeenCalled();
        expect(editMessageSpy).not.toHaveBeenCalled();
      },
    );

    it("does not delete an old message after an in-flight replacement finishes during disposal", async () => {
      const trackerState = createAlarmTestTrackerState({
        substitutions: [
          {
            playerOutId: "user1",
            playerInId: "user2",
            teamIndex: 0,
            teamName: "Team 1",
            timestamp: new Date().toISOString(),
          },
        ],
      });
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(key === "trackerState" ? structuredClone(trackerState) : null),
      );
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
      vi.spyOn(services.haloService, "getMatchScores").mockReturnValue([]);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ NeatQueueInformerLiveTrackingChannelName: "N" }),
      );
      const started = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<boolean>();
      const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockImplementation(async () => {
        started.resolve(true);
        await release.promise;
        return apiMessage;
      });
      const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage");

      const alarm = liveTrackerDO.alarm();
      await Promise.race([started.promise, alarm]);
      expect(createMessageSpy).toHaveBeenCalledOnce();
      expect((await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }))).status).toBe(200);
      release.resolve(true);
      await alarm;

      expect(deleteMessageSpy).not.toHaveBeenCalled();
    });

    it("stops active tracker", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));

      expect(response.status).toBe(200);
      const data: { success: boolean; state: unknown } = await response.json();
      expect(data.success).toBe(true);
      expect(data.state).toBeDefined();
      expect(trackerDeleteSpy).toHaveBeenCalledWith([
        "trackerState",
        "plannedMaps",
        "mapsCleared",
        "observerFollowers",
      ]);
      expect(storageDeleteAlarmSpy).toHaveBeenCalled();
    });

    it("returns error if no tracker exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));

      expect(response.status).toBe(404);
      const text = await response.text();
      expect(text).toBe("Not Found");
    });

    it("stops a tracker with discovered matches without fetching Halo series data", async () => {
      const trackerState = createMockTrackerStateWithMatches();
      trackerState.status = "active";
      storageGetSpy.mockResolvedValue(trackerState);
      const getSeriesFromDiscordQueueSpy = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue");

      const response = await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));

      expect(response.status).toBe(200);
      const data: { success: boolean; state: unknown; embedData?: unknown } = await response.json();
      expect(data.success).toBe(true);
      expect(data.state).toBeDefined();
      expect(data.embedData).toBeUndefined();
      expect(getSeriesFromDiscordQueueSpy).not.toHaveBeenCalled();
      expect(trackerDeleteSpy).toHaveBeenCalledWith([
        "trackerState",
        "plannedMaps",
        "mapsCleared",
        "observerFollowers",
      ]);
      expect(storageDeleteAlarmSpy).toHaveBeenCalled();
    });
  });

  describe("handleRefresh()", () => {
    it.each([
      '{"matchCompleted":true,"expectedStartTime":""}',
      '{"matchCompleted":"true","expectedStartTime":"session"}',
      '{"matchCompleted":',
    ])("rejects invalid refresh payloads without side effects: %s", async (body) => {
      storageGetSpy.mockResolvedValue(createMockTrackerState());
      const seriesSpy = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue");
      const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST", body }));

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid refresh request" });
      expect(storageGetSpy).not.toHaveBeenCalled();
      expect(storagePutSpy).not.toHaveBeenCalled();
      expect(seriesSpy).not.toHaveBeenCalled();
    });

    it.each([undefined, "", "  "])("accepts an empty manual refresh body: %s", async (body) => {
      storageGetSpy.mockResolvedValue(createMockTrackerState());
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      const seriesSpy = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/refresh", { method: "POST", ...(body === undefined ? {} : { body }) }),
      );

      expect(response.status).toBe(200);
      expect(seriesSpy).toHaveBeenCalledOnce();
    });

    it("does not run a completion lookup for a different source session", async () => {
      const state = createMockTrackerState();
      storageGetSpy.mockResolvedValue(state);
      const seriesSpy = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue");

      const response = await liveTrackerDO.fetch(
        new Request("http://do/refresh", {
          method: "POST",
          body: JSON.stringify({ matchCompleted: true, expectedStartTime: "different-session" }),
        }),
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ success: false, error: "session_changed" });
      expect(seriesSpy).not.toHaveBeenCalled();
    });

    it.each([false, true])("uses fresh history only for completion: %s", async (matchCompleted) => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      const getSeriesSpy = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/refresh", { method: "POST", body: JSON.stringify({ matchCompleted }) }),
      );

      expect(response.status).toBe(200);
      expect(getSeriesSpy).toHaveBeenCalledWith(expect.anything(), true, { bypassHistoryCache: matchCompleted });
    });

    it("reports a failed completion lookup instead of returning stale results as success", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockRejectedValue(new Error("Network error"));

      const response = await liveTrackerDO.fetch(
        new Request("http://do/refresh", { method: "POST", body: JSON.stringify({ matchCompleted: true }) }),
      );

      expect(response.status).toBe(500);
    });

    it("keeps completion refresh successful when score calculation fails", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);
      const seriesLookup = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockImplementation(() => {
        throw new Error("Score calculation failed");
      });

      const response = await liveTrackerDO.fetch(
        new Request("http://do/refresh", {
          method: "POST",
          body: JSON.stringify({ matchCompleted: true, endDateTime: "2024-11-26T10:48:00.000Z" }),
        }),
      );

      expect(response.status).toBe(200);
      expect(seriesLookup).toHaveBeenCalledOnce();
      await expect(response.json()).resolves.toMatchObject({ success: true, state: { seriesScore: null } });
    });

    it("keeps completion refresh successful when WebSocket formatting fails", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);
      configureWebSocketRecipients([aFakeWebSocket()], []);
      vi.spyOn(services.discordService, "getGuild").mockRejectedValue(new Error("WebSocket state formatting failed"));
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

      const response = await liveTrackerDO.fetch(
        new Request("http://do/refresh", {
          method: "POST",
          body: JSON.stringify({ matchCompleted: true, endDateTime: "2024-11-26T10:48:00.000Z" }),
        }),
      );

      expect(response.status).toBe(200);
    });

    it("reports warning failures as incomplete during a completion lookup", async () => {
      const trackerState = createMockTrackerState();
      trackerState.matchIds = ["known-match"];
      trackerState.discoveredMatches = { "known-match": aMatchSummaryWith({ matchId: "known-match" }) };
      storageGetSpy.mockResolvedValue(trackerState);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockRejectedValue(noMatchError);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/refresh", { method: "POST", body: JSON.stringify({ matchCompleted: true }) }),
      );

      expect(response.status).toBe(500);
    });

    it("keeps completion refresh successful when history has no matches in the queue window", async () => {
      const trackerState = createMockTrackerState();
      trackerState.matchIds = ["known-match"];
      trackerState.discoveredMatches = { "known-match": aMatchSummaryWith({ matchId: "known-match" }) };
      trackerState.errorState.consecutiveErrors = 2;
      trackerState.errorState.backoffMinutes = 5;
      storageGetSpy.mockResolvedValue(trackerState);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockRejectedValue(noMatchesInDateRangeError);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/refresh", { method: "POST", body: JSON.stringify({ matchCompleted: true }) }),
      );

      expect(response.status).toBe(200);
      expect(trackerState.status).toBe("active");
      expect(trackerState.errorState.consecutiveErrors).toBe(0);
    });

    it("uses the persisted completion cutoff for manual refreshes while completion is pending", async () => {
      const endDateTime = "2024-11-26T10:48:00.000Z";
      const trackerState = createMockTrackerState();
      trackerState.pendingCompletion = {
        attempts: 1,
        endDateTime,
        completion: { matchIds: [], knownResultsIncomplete: true },
      };
      storageGetSpy.mockResolvedValue(trackerState);
      const seriesLookup = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(response.status).toBe(200);
      expect(seriesLookup.mock.calls[0]?.[0].endDateTime).toEqual(new Date(endDateTime));
    });

    it("keeps later refreshes within the initial completion cutoff before handoff", async () => {
      const endDateTime = "2024-11-26T10:48:00.000Z";
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);
      const seriesLookup = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      const completionRefresh = await liveTrackerDO.fetch(
        new Request("http://do/refresh", {
          method: "POST",
          body: JSON.stringify({ matchCompleted: true, endDateTime }),
        }),
      );
      expect(completionRefresh.status).toBe(200);

      trackerState.refreshInProgress = false;
      trackerState.refreshStartedAt = undefined;
      trackerState.lastRefreshAttempt = new Date(0).toISOString();
      const subsequentRefresh = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(subsequentRefresh.status).toBe(200);
      expect(seriesLookup.mock.calls.map(([seriesData]) => seriesData.endDateTime)).toEqual([
        new Date(endDateTime),
        new Date(endDateTime),
      ]);
    });

    it("keeps Generate Maps on the live embed during refreshes", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockImplementation(async (key) => Promise.resolve(key === "trackerState" ? trackerState : null));
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ NeatQueueInformerMapsPost: MapsPostType.BUTTON }),
      );
      const editMessageSpy = vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

      await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      const [, , messageData] = editMessageSpy.mock.calls[0] ?? [];
      expect(JSON.stringify(messageData?.components)).toContain("btn_maps_initiate");
    });

    it("forces immediate update of active tracker", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);

      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

      const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(response.status).toBe(200);
      const data: { success: boolean; state: unknown } = await response.json();
      expect(data.success).toBe(true);
      expect(data.state).toBeDefined();
      expect(storagePutSpy).toHaveBeenCalledTimes(2);
    });

    it("refreshes cached game scores when an earlier match establishes swapped sides", async () => {
      const trackerState = createMockTrackerState();
      const cachedSummary = aMatchSummaryWith({
        matchId: "series-swap-game-2",
        gameScore: "3:0",
        gameTypeAndMap: "Saved metadata",
      });
      trackerState.discoveredMatches = { "series-swap-game-2": cachedSummary };
      trackerState.matchIds = ["series-swap-game-2"];
      storageGetSpy.mockResolvedValue(trackerState);

      const baseMatch = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      const basePlayer = Preconditions.checkExists(baseMatch.Players[0]);

      function aMatchWithRosters(overrides: {
        matchId: string;
        startTime: string;
        mapAssetId: string;
        team0PlayerIds: string[];
        team1PlayerIds: string[];
        team0Outcome: MatchOutcome;
        team1Outcome: MatchOutcome;
      }): MatchStats {
        const makePlayer = (playerId: string, teamId: number): MatchStats["Players"][0] => ({
          ...basePlayer,
          PlayerId: playerId,
          LastTeamId: teamId,
          PlayerTeamStats: [{ TeamId: teamId, Stats: Preconditions.checkExists(basePlayer.PlayerTeamStats[0]).Stats }],
        });

        return {
          ...baseMatch,
          MatchId: overrides.matchId,
          MatchInfo: {
            ...baseMatch.MatchInfo,
            StartTime: overrides.startTime,
            MapVariant: { ...baseMatch.MatchInfo.MapVariant, AssetId: overrides.mapAssetId },
          },
          Players: [
            ...overrides.team0PlayerIds.map((playerId) => makePlayer(playerId, 0)),
            ...overrides.team1PlayerIds.map((playerId) => makePlayer(playerId, 1)),
          ],
          Teams: [
            { ...Preconditions.checkExists(baseMatch.Teams[0]), TeamId: 0, Outcome: overrides.team0Outcome },
            { ...Preconditions.checkExists(baseMatch.Teams[1]), TeamId: 1, Outcome: overrides.team1Outcome },
          ],
        };
      }

      const rosterAWinsAsTeam0 = aMatchWithRosters({
        matchId: "series-swap-game-1",
        startTime: "2024-11-26T10:00:00.000Z",
        mapAssetId: "map-a",
        team0PlayerIds: ["xuid(1)"],
        team1PlayerIds: ["xuid(2)"],
        team0Outcome: MatchOutcome.Win,
        team1Outcome: MatchOutcome.Loss,
      });
      // Same two rosters, but roster A (xuid 1) is now on TeamId 1 and loses
      const rosterALosesAsTeam1 = aMatchWithRosters({
        matchId: "series-swap-game-2",
        startTime: "2024-11-26T11:00:00.000Z",
        mapAssetId: "map-b",
        team0PlayerIds: ["xuid(2)"],
        team1PlayerIds: ["xuid(1)"],
        team0Outcome: MatchOutcome.Win,
        team1Outcome: MatchOutcome.Loss,
      });

      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([rosterAWinsAsTeam0]);
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
        ...apiMessage,
        id: "new-refresh-message-id",
      });
      vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);
      vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Capture the Flag: Empyrean");
      vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("10:58");
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation(async (key: string) => {
        if (key === "live-tracker-match:series-swap-game-1") {
          return Promise.resolve(rosterAWinsAsTeam0);
        }
        if (key === "live-tracker-match:series-swap-game-2") {
          return Promise.resolve(rosterALosesAsTeam1);
        }
        return Promise.resolve(null);
      });
      const getSeriesScoreSpy = vi.spyOn(services.haloService, "getSeriesScore");

      const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(response.status).toBe(200);
      const data: { success: boolean; state: LiveTrackerState } = await response.json();
      expect(data.success).toBe(true);
      // Each roster won exactly one game; a raw TeamId-indexed count would incorrectly report "2:0"
      expect(data.state.seriesScore).toBe("1:1");
      expect(getSeriesScoreSpy).toHaveBeenCalledWith([rosterAWinsAsTeam0, rosterALosesAsTeam1], "en-US");
      expect(data.state.discoveredMatches["series-swap-game-2"]).toEqual({
        ...cachedSummary,
        gameScore: "0:3",
        gameSubScore: null,
      });
    });

    it("returns error if no tracker exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(response.status).toBe(404);
      const text = await response.text();
      expect(text).toBe("Not Found");
    });

    it("creates new message during refresh when new matches are detected", async () => {
      const trackerState = createMockTrackerState();
      trackerState.lastMessageState = {
        matchCount: 0,
        substitutionCount: 0,
      };
      trackerState.discoveredMatches = {};
      // Update teams and players to match the mock data (2 teams, 8 players)
      const eightPlayerSetup = createEightPlayerSetup();
      trackerState.teams = eightPlayerSetup.teams;
      trackerState.players = eightPlayerSetup.players;
      storageGetSpy.mockResolvedValue(trackerState);

      const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
      vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
      vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
      vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });

      const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
        ...apiMessage,
        id: "new-refresh-message-id",
      });
      const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);
      const editMessageSpy = vi.spyOn(services.discordService, "editMessage");

      const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(response.status).toBe(200);
      expect(createMessageSpy).toHaveBeenCalled();
      expect(deleteMessageSpy).toHaveBeenCalled();
      expect(editMessageSpy).not.toHaveBeenCalled();
      expect(storagePutSpy).toHaveBeenCalledTimes(2);
    });

    it("persists Discord associations when a new match is discovered during refresh", async () => {
      const trackerState = createMockTrackerState();
      trackerState.lastMessageState = {
        matchCount: 0,
        substitutionCount: 0,
      };
      trackerState.discoveredMatches = {};
      const eightPlayerSetup = createEightPlayerSetup();
      trackerState.teams = eightPlayerSetup.teams;
      trackerState.players = eightPlayerSetup.players;
      storageGetSpy.mockResolvedValue(trackerState);

      const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
      vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
      vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
      vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
        ...apiMessage,
        id: "new-refresh-message-id",
      });
      vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);
      const updateDiscordAssociationsSpy = vi
        .spyOn(services.haloService, "updateDiscordAssociations")
        .mockResolvedValue();
      vi.spyOn(services.databaseService, "getDiscordAssociations")
        .mockResolvedValueOnce([])
        .mockResolvedValue([aFakeDiscordAssociationsRow({ DiscordId: "user1", XboxId: "111" })]);

      const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(response.status).toBe(200);
      expect(updateDiscordAssociationsSpy).toHaveBeenCalledOnce();
      expect(storagePutSpy.mock.lastCall?.[1]).toMatchObject({
        playersAssociationData: { user1: { xboxId: "111", currentRank: null, esra: null } },
      });
    });

    it("does not persist Discord associations when no new match is discovered during refresh", async () => {
      const trackerState = createMockTrackerState();
      trackerState.lastMessageState = {
        matchCount: 0,
        substitutionCount: 0,
      };
      trackerState.discoveredMatches = {};
      storageGetSpy.mockResolvedValue(trackerState);

      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      const updateDiscordAssociationsSpy = vi
        .spyOn(services.haloService, "updateDiscordAssociations")
        .mockResolvedValue();

      const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(response.status).toBe(200);
      expect(updateDiscordAssociationsSpy).not.toHaveBeenCalled();
    });

    it("does not fail the refresh when persisting Discord associations errors", async () => {
      const trackerState = createMockTrackerState();
      trackerState.lastMessageState = {
        matchCount: 0,
        substitutionCount: 0,
      };
      trackerState.discoveredMatches = {};
      const eightPlayerSetup = createEightPlayerSetup();
      trackerState.teams = eightPlayerSetup.teams;
      trackerState.players = eightPlayerSetup.players;
      storageGetSpy.mockResolvedValue(trackerState);

      const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
      vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
      vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
      vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
        ...apiMessage,
        id: "new-refresh-message-id",
      });
      vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);
      vi.spyOn(services.haloService, "updateDiscordAssociations").mockRejectedValue(new Error("D1 unavailable"));

      const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(response.status).toBe(200);
    });

    it("edits existing message during refresh when no new content is detected", async () => {
      const trackerState = createMockTrackerState();
      trackerState.lastMessageState = {
        matchCount: 0,
        substitutionCount: 0,
      };
      trackerState.discoveredMatches = {};
      storageGetSpy.mockResolvedValue(trackerState);

      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

      const createMessageSpy = vi.spyOn(services.discordService, "createMessage");
      const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage");
      const editMessageSpy = vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(response.status).toBe(200);
      expect(editMessageSpy).toHaveBeenCalled();
      expect(createMessageSpy).not.toHaveBeenCalled();
      expect(deleteMessageSpy).not.toHaveBeenCalled();
      expect(storagePutSpy).toHaveBeenCalledTimes(2);
    });

    describe("refresh cooldown", () => {
      it("blocks refresh when within 30 second cooldown", async () => {
        const trackerState = createMockTrackerState();
        // Set lastRefreshAttempt to 10 seconds ago (within 30 second cooldown)
        trackerState.lastRefreshAttempt = new Date(Date.now() - 10000).toISOString();
        storageGetSpy.mockResolvedValue(trackerState);

        const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

        expect(response.status).toBe(429);
        const data = await response.json();
        expect(data).toEqual({
          success: false,
          error: "cooldown",
          message: expect.stringMatching(/^Refresh cooldown active, next refresh available <t:\d+:R>$/) as string,
        });
      });

      it("allows refresh when cooldown has expired", async () => {
        const trackerState = createMockTrackerState();
        // Set lastRefreshAttempt to 40 seconds ago (beyond 30 second cooldown)
        trackerState.lastRefreshAttempt = new Date(Date.now() - 40000).toISOString();
        storageGetSpy.mockResolvedValue(trackerState);

        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

        const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

        expect(response.status).toBe(200);
        const data: { success: boolean } = await response.json();
        expect(data.success).toBe(true);
      });

      it("allows refresh when no previous refresh attempt exists", async () => {
        const trackerState = createMockTrackerState();
        delete trackerState.lastRefreshAttempt;
        storageGetSpy.mockResolvedValue(trackerState);

        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

        const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

        expect(response.status).toBe(200);
        const data: { success: boolean } = await response.json();
        expect(data.success).toBe(true);
      });

      it("sets lastRefreshAttempt timestamp when refresh succeeds", async () => {
        const testTrackerState = createMockTrackerState();
        delete testTrackerState.lastRefreshAttempt;
        storageGetSpy.mockResolvedValue(testTrackerState);

        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

        const beforeTime = Date.now();
        const response = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));
        const afterTime = Date.now();

        expect(response.status).toBe(200);
        expect(storagePutSpy).toHaveBeenCalledWith(
          "trackerState",
          expect.objectContaining({
            lastRefreshAttempt: expect.any(String) as string,
          }),
        );

        // Verify the timestamp is within the expected time range by checking it's a valid date string
        const putCalls = storagePutSpy.mock.calls;
        expect(putCalls).toHaveLength(2);
        const [callArg] = putCalls;
        expect(callArg).toBeDefined();
        if (callArg) {
          expect(callArg[1]).toBeDefined();

          // Check that lastRefreshAttempt was set to a valid timestamp string
          const stateArg = callArg[1] satisfies { lastRefreshAttempt?: string };
          expect(stateArg.lastRefreshAttempt).toBeDefined();
          expect(typeof stateArg.lastRefreshAttempt).toBe("string");

          const savedTimestamp = new Date(stateArg.lastRefreshAttempt ?? "").getTime();
          expect(savedTimestamp).toBeGreaterThanOrEqual(beforeTime);
          expect(savedTimestamp).toBeLessThanOrEqual(afterTime);
        }
      });

      it("bypasses cooldown when matchCompleted is true", async () => {
        const trackerState = createMockTrackerState();
        // Set lastRefreshAttempt to 5 seconds ago (within 30 second cooldown)
        trackerState.lastRefreshAttempt = new Date(Date.now() - 5000).toISOString();
        storageGetSpy.mockResolvedValue(trackerState);

        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

        const response = await liveTrackerDO.fetch(
          new Request("http://do/refresh", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ matchCompleted: true }),
          }),
        );

        expect(response.status).toBe(200);
        const data: { success: boolean } = await response.json();
        expect(data.success).toBe(true);
      });

      it("skips Discord updates when matchCompleted is true", async () => {
        const trackerState = createMockTrackerStateWithMatches();
        trackerState.lastRefreshAttempt = new Date(Date.now() - 5000).toISOString();
        storageGetSpy.mockResolvedValue(trackerState);

        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:1");

        const editMessageSpy = vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
        const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);

        const response = await liveTrackerDO.fetch(
          new Request("http://do/refresh", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ matchCompleted: true }),
          }),
        );

        expect(response.status).toBe(200);
        expect(editMessageSpy).not.toHaveBeenCalled();
        expect(createMessageSpy).not.toHaveBeenCalled();
        expect(deleteMessageSpy).not.toHaveBeenCalled();
      });

      it("still updates state when matchCompleted is true", async () => {
        const trackerState = createMockTrackerState();
        trackerState.lastRefreshAttempt = new Date(Date.now() - 5000).toISOString();
        trackerState.checkCount = 5;
        storageGetSpy.mockResolvedValue(trackerState);

        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

        const response = await liveTrackerDO.fetch(
          new Request("http://do/refresh", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ matchCompleted: true }),
          }),
        );

        expect(response.status).toBe(200);
        expect(storagePutSpy).toHaveBeenCalledWith(
          "trackerState",
          expect.objectContaining({
            checkCount: 6,
            lastRefreshAttempt: expect.any(String) as string,
          }),
        );
      });
    });
  });

  describe("handleStatus()", () => {
    it("returns current tracker state", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(new Request("http://do/status", { method: "GET" }));

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data).toEqual({ state: trackerState });
    });

    describe("observer follower registry", () => {
      it("registers once and removes a follower within the source session", async () => {
        const state = createMockTrackerState();
        let followers: { startedAt: string; followerIds: string[] } | null = null;
        storageGetSpy.mockImplementation(async (key) =>
          Promise.resolve(key === "trackerState" ? state : key === "observerFollowers" ? followers : null),
        );
        const payload = JSON.stringify({ startedAt: state.startTime, followerId: "observer-1" });
        const register = async (): Promise<Response> =>
          liveTrackerDO.fetch(new Request("http://do/observer-followers", { method: "POST", body: payload }));

        expect((await register()).status).toBe(200);
        expect(storagePutSpy).toHaveBeenLastCalledWith("observerFollowers", {
          startedAt: state.startTime,
          followerIds: ["observer-1"],
        });
        followers = { startedAt: state.startTime, followerIds: ["observer-1"] };
        expect((await register()).status).toBe(200);
        expect(storagePutSpy).toHaveBeenLastCalledWith("observerFollowers", followers);
        expect(
          (await liveTrackerDO.fetch(new Request("http://do/observer-followers", { method: "DELETE", body: payload })))
            .status,
        ).toBe(200);
        expect(storagePutSpy).toHaveBeenLastCalledWith("observerFollowers", {
          startedAt: state.startTime,
          followerIds: [],
        });
      });

      it("rejects a registration for a replaced session without altering the registry", async () => {
        const state = createMockTrackerState();
        storageGetSpy.mockResolvedValue(state);
        const response = await liveTrackerDO.fetch(
          new Request("http://do/observer-followers", {
            method: "POST",
            body: JSON.stringify({ startedAt: "old-session", followerId: "observer-1" }),
          }),
        );

        expect(response.status).toBe(409);
        expect(storagePutSpy).not.toHaveBeenCalled();
      });

      it.each(["missing", "stopped"])("rejects registration when the source is %s", async (source) => {
        const state = createMockTrackerState();
        state.status = "stopped";
        storageGetSpy.mockResolvedValue(source === "missing" ? null : state);

        const response = await liveTrackerDO.fetch(
          new Request("http://do/observer-followers", {
            method: "POST",
            body: JSON.stringify({ startedAt: state.startTime, followerId: "observer-1" }),
          }),
        );

        expect(response.status).toBe(409);
        expect(storagePutSpy).not.toHaveBeenCalled();
      });

      it("does not copy a previous session's followers into the new session", async () => {
        const state = createMockTrackerState();
        storageGetSpy.mockImplementation(async (key) =>
          Promise.resolve(
            key === "trackerState"
              ? state
              : key === "observerFollowers"
                ? { startedAt: "old-session", followerIds: ["old-observer"] }
                : null,
          ),
        );
        const response = await liveTrackerDO.fetch(
          new Request("http://do/observer-followers", {
            method: "POST",
            body: JSON.stringify({ startedAt: state.startTime, followerId: "new-observer" }),
          }),
        );

        expect(response.status).toBe(200);
        expect(storagePutSpy).toHaveBeenCalledWith("observerFollowers", {
          startedAt: state.startTime,
          followerIds: ["new-observer"],
        });
      });
    });

    describe("observer snapshot", () => {
      it("returns current roster, match IDs and maps without Discord identities", async () => {
        const state = createMockTrackerState();
        state.teams = [
          { name: "", playerIds: ["incoming", "unresolved"] },
          { name: "Configured Cobra", playerIds: [] },
        ];
        state.playersAssociationData = {
          incoming: aFakePlayerAssociationDataWith({
            discordId: "private-id",
            discordName: "private-name",
            xboxId: "123",
            gamertag: "Observer visible",
          }),
        };
        state.matchIds = ["first-match", "second-match"];
        state.status = "paused";
        state.isPaused = true;
        storageGetSpy.mockImplementation(async (key) =>
          Promise.resolve(
            key === "trackerState" ? state : { maps: [{ mode: "Slayer", map: "Recharge" }], token: "private-token" },
          ),
        );

        const response = await liveTrackerDO.fetch(new Request("http://do/observer-snapshot"));
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(await response.json()).toEqual({
          guildId: state.guildId,
          queueNumber: state.queueNumber,
          status: "paused",
          startedAt: state.startTime,
          lastUpdateTime: state.lastUpdateTime,
          teams: [
            {
              id: 0,
              name: "Eagle",
              players: [
                { gamertag: "Observer visible", xboxId: "123" },
                { gamertag: null, xboxId: null },
              ],
            },
            { id: 1, name: "Configured Cobra", players: [] },
          ],
          matchIds: ["first-match", "second-match"],
          plannedMaps: [{ mode: "Slayer", map: "Recharge" }],
        });

        state.teams[0] = { name: "", playerIds: ["unresolved"] };
        state.matchIds = [];
        state.status = "active";
        state.isPaused = false;
        const updated = await liveTrackerDO.fetch(new Request("http://do/observer-snapshot"));
        const snapshot = await updated.json<{ status: string; teams: { players: { xboxId: string | null }[] }[] }>();
        expect(snapshot.status).toBe("active");
        expect(snapshot.teams[0]?.players).toEqual([{ gamertag: null, xboxId: null }]);
      });

      it.each(["missing", "stopped"])("reports a %s source as unavailable, not completed", async (status) => {
        storageGetSpy.mockResolvedValue(status === "stopped" ? { ...createMockTrackerState(), status } : null);
        const response = await liveTrackerDO.fetch(new Request("http://do/observer-snapshot"));
        expect(response.status).toBe(404);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
      });

      it("surfaces storage failures instead of reporting empty maps", async () => {
        storageGetSpy.mockImplementation(async (key) => {
          if (key === "trackerState") {
            return Promise.resolve(createMockTrackerState());
          }
          return Promise.reject(new Error("storage unavailable"));
        });
        const response = await liveTrackerDO.fetch(new Request("http://do/observer-snapshot"));
        expect(response.status).toBe(500);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
      });
    });

    it("returns 404 if no tracker exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await liveTrackerDO.fetch(new Request("http://do/status", { method: "GET" }));

      expect(response.status).toBe(404);
      const text = await response.text();
      expect(text).toBe("Not Found");
    });
  });

  describe("handleRepost()", () => {
    it("updates live message ID with new message ID", async () => {
      const trackerState = aFakeStateWith({
        liveMessageId: "old-message-id",
        status: "active",
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/repost", {
          method: "POST",
          body: JSON.stringify({ newMessageId: "new-message-id" }),
        }),
      );

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data).toEqual({
        success: true,
        oldMessageId: "old-message-id",
        newMessageId: "new-message-id",
      });

      expect(storagePutSpy).toHaveBeenCalledWith("trackerState", {
        ...trackerState,
        liveMessageId: "new-message-id",
        lastUpdateTime: expect.any(String) as string,
      });
    });

    it("handles case when old message ID is undefined", async () => {
      const trackerState = aFakeStateWith({
        liveMessageId: undefined,
        status: "active",
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/repost", {
          method: "POST",
          body: JSON.stringify({ newMessageId: "new-message-id" }),
        }),
      );

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data).toEqual({
        success: true,
        oldMessageId: "none",
        newMessageId: "new-message-id",
      });
    });

    it("returns 404 if no tracker exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/repost", {
          method: "POST",
          body: JSON.stringify({ newMessageId: "new-message-id" }),
        }),
      );

      expect(response.status).toBe(404);
      const text = await response.text();
      expect(text).toBe("Not Found");
    });

    it("returns 400 for stopped tracker", async () => {
      const trackerState = aFakeStateWith({
        status: "stopped",
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/repost", {
          method: "POST",
          body: JSON.stringify({ newMessageId: "new-message-id" }),
        }),
      );

      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).toBe("Cannot repost for stopped tracker");
    });

    it("returns 400 for empty message ID", async () => {
      const trackerState = aFakeStateWith({
        status: "active",
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/repost", {
          method: "POST",
          body: JSON.stringify({ newMessageId: "" }),
        }),
      );

      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).toBe("New message ID is required");
    });

    it("returns 400 for whitespace-only message ID", async () => {
      const trackerState = aFakeStateWith({
        status: "active",
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/repost", {
          method: "POST",
          body: JSON.stringify({ newMessageId: "   " }),
        }),
      );

      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).toBe("New message ID is required");
    });

    it("works with paused tracker", async () => {
      const trackerState = aFakeStateWith({
        status: "paused",
        liveMessageId: "old-message-id",
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/repost", {
          method: "POST",
          body: JSON.stringify({ newMessageId: "new-message-id" }),
        }),
      );

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data).toEqual({
        success: true,
        oldMessageId: "old-message-id",
        newMessageId: "new-message-id",
      });
    });
  });

  describe("alarm()", () => {
    it("retries deferred completion twice before delivering an incomplete terminal result", async () => {
      const state = createAlarmTestTrackerState({
        matchIds: ["known-match"],
        pendingCompletion: {
          attempts: 1,
          endDateTime: "2024-11-26T10:48:00.000Z",
          completion: { matchIds: ["timeline-match"], knownResultsIncomplete: true },
        },
      });
      let persistedState = state;
      storageGetSpy.mockImplementation(async (key) => {
        if (key === "trackerState") {
          return Promise.resolve(structuredClone(persistedState));
        }
        if (key === "observerFollowers") {
          return Promise.resolve({ startedAt: state.startTime, followerIds: ["observer-1"] });
        }
        return Promise.resolve(null);
      });
      storagePutSpy.mockImplementation(async (key, value) => {
        if (key === "trackerState") {
          persistedState = structuredClone(value);
        }
        return Promise.resolve();
      });
      const follower = env.INDIVIDUAL_TRACKER_DO.get(env.INDIVIDUAL_TRACKER_DO.idFromString("observer-1"));
      const terminalDelivery = vi
        .spyOn(follower, "fetch")
        .mockResolvedValue(Response.json({ success: true, applied: true }));
      const seriesLookup = vi
        .spyOn(services.haloService, "getSeriesFromDiscordQueue")
        .mockRejectedValue(new Error("History unavailable"));

      await liveTrackerDO.alarm();

      expect(persistedState.status).toBe("active");
      expect(persistedState.pendingCompletion?.attempts).toBe(2);
      expect(terminalDelivery).not.toHaveBeenCalled();
      expect(storageSetAlarmSpy).toHaveBeenCalledWith(Date.now() + 60_000);
      expect(seriesLookup.mock.calls[0]?.[0].endDateTime).toEqual(new Date("2024-11-26T10:48:00.000Z"));

      await liveTrackerDO.alarm();

      expect(seriesLookup).toHaveBeenCalledTimes(2);
      expect(terminalDelivery).toHaveBeenCalledOnce();
      const requestBody = terminalDelivery.mock.calls[0]?.[1]?.body;
      if (typeof requestBody !== "string") {
        throw new Error("Expected terminal completion payload");
      }
      const terminalPayload: unknown = JSON.parse(requestBody);
      const parsedTerminalPayload = liveTrackerTerminalObserverSnapshotSchema.parse(terminalPayload);
      expect(parsedTerminalPayload.status).toBe("completed");
      expect(parsedTerminalPayload.matchIds).toContain("known-match");
      expect(parsedTerminalPayload.matchIds).toContain("timeline-match");
      expect(parsedTerminalPayload.knownResultsIncomplete).toBe(true);
    });

    it.each([
      {
        scenario: "scores are available",
        scoreThrows: false,
        matchScoreThrows: false,
        stateFormattingThrows: false,
        expectedScore: "1:0",
        expectedMatchScore: "50:47",
      },
      {
        scenario: "the series score is unavailable",
        scoreThrows: true,
        matchScoreThrows: false,
        stateFormattingThrows: false,
        expectedScore: null,
        expectedMatchScore: "50:47",
      },
      {
        scenario: "a per-game score cannot be formatted",
        scoreThrows: false,
        matchScoreThrows: true,
        stateFormattingThrows: false,
        expectedScore: null,
        expectedMatchScore: "*Unknown Score*",
      },
      {
        scenario: "state formatting fails while the retry lock is set",
        scoreThrows: false,
        matchScoreThrows: false,
        stateFormattingThrows: true,
        expectedScore: "1:0",
        expectedMatchScore: "50:47",
      },
    ])(
      "completes deferred discovery when $scenario",
      async ({ scoreThrows, matchScoreThrows, stateFormattingThrows, expectedScore, expectedMatchScore }) => {
        const match = Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"));
        const state = createAlarmTestTrackerState({
          ...createEightPlayerSetup(),
          matchIds: [match.MatchId],
          discoveredMatches: matchScoreThrows
            ? {}
            : { [match.MatchId]: aMatchSummaryWith({ matchId: match.MatchId, gameScore: "0:1" }) },
          seriesScore: "0:1",
          pendingCompletion: {
            attempts: 2,
            endDateTime: "2024-11-26T10:48:00.000Z",
            completion: { matchIds: [], knownResultsIncomplete: true },
          },
        });
        let persistedState = state;
        storageGetSpy.mockImplementation(async (key) => {
          if (key === "trackerState") {
            return Promise.resolve(structuredClone(persistedState));
          }
          if (key === "observerFollowers") {
            return Promise.resolve({ startedAt: state.startTime, followerIds: ["observer-1"] });
          }
          return Promise.resolve(null);
        });
        storagePutSpy.mockImplementation(async (key, value) => {
          if (key === "trackerState") {
            persistedState = structuredClone(value);
          }
          return Promise.resolve();
        });
        const follower = env.INDIVIDUAL_TRACKER_DO.get(env.INDIVIDUAL_TRACKER_DO.idFromString("observer-1"));
        const terminalDelivery = vi
          .spyOn(follower, "fetch")
          .mockResolvedValue(Response.json({ success: true, applied: true }));
        const seriesLookup = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([match]);
        const appDataGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
        appDataGetSpy.mockImplementation(async () => await Promise.resolve(match));
        const getSeriesScoreSpy = vi.spyOn(services.haloService, "getSeriesScore");
        if (scoreThrows) {
          getSeriesScoreSpy.mockImplementation(() => {
            throw new Error("Score calculation failed");
          });
        } else {
          getSeriesScoreSpy.mockReturnValue("1:0");
        }
        const getMatchScoresSpy = vi.spyOn(services.haloService, "getMatchScores");
        if (matchScoreThrows) {
          getMatchScoresSpy.mockImplementation(() => {
            throw new Error("Per-match score formatting failed");
          });
        } else {
          getMatchScoresSpy.mockReturnValue([{ gameScore: "50:47", gameSubScore: null }]);
        }
        vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
        const getMatchScoreSpy = vi.spyOn(services.haloService, "getMatchScore");
        if (matchScoreThrows) {
          getMatchScoreSpy.mockImplementation(() => {
            throw new Error("Per-game score formatting failed");
          });
        } else {
          getMatchScoreSpy.mockReturnValue({ gameScore: "50:47", gameSubScore: null });
        }
        vi.spyOn(services.haloService, "getMapThumbnailUrl").mockResolvedValue(null);
        const getGuildSpy = vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
        if (stateFormattingThrows) {
          getGuildSpy.mockRejectedValueOnce(new Error("State formatting failed"));
        }
        configureWebSocketRecipients([aFakeWebSocket()], []);

        await liveTrackerDO.alarm();

        expect(seriesLookup).toHaveBeenCalledOnce();
        expect(seriesLookup.mock.calls.map(([seriesData]) => seriesData.endDateTime)).toEqual([
          new Date("2024-11-26T10:48:00.000Z"),
        ]);
        expect(terminalDelivery).toHaveBeenCalledOnce();
        const requestBody = terminalDelivery.mock.calls[0]?.[1]?.body;
        if (typeof requestBody !== "string") {
          throw new Error("Expected terminal completion payload");
        }
        const terminalPayload: unknown = JSON.parse(requestBody);
        const parsedTerminalPayload = liveTrackerTerminalObserverSnapshotSchema.parse(terminalPayload);
        expect(parsedTerminalPayload.status).toBe("completed");
        expect(parsedTerminalPayload.matchIds).toContain(match.MatchId);
        expect(parsedTerminalPayload.knownResultsIncomplete).toBe(false);
        const finalMessage = tryParseLiveTrackerMessage(
          Preconditions.checkExists(fakeWebSocketAdapter.broadcasts.at(-1)),
        );
        expect(finalMessage?.data.seriesScore).toBe(expectedScore);
        expect(finalMessage?.data.matchSummaries).toEqual(
          expect.arrayContaining([expect.objectContaining({ matchId: match.MatchId, gameScore: expectedMatchScore })]),
        );
      },
    );

    it("preserves matches discovered before a later retry failure", async () => {
      const state = createAlarmTestTrackerState({
        ...createEightPlayerSetup(),
        seriesScore: "0:1",
        pendingCompletion: {
          attempts: 1,
          endDateTime: "2024-11-26T10:48:00.000Z",
          completion: { matchIds: [], knownResultsIncomplete: true },
        },
      });
      let persistedState = state;
      storageGetSpy.mockImplementation(async (key) => {
        if (key === "trackerState") {
          return Promise.resolve(structuredClone(persistedState));
        }
        if (key === "observerFollowers") {
          return Promise.resolve({ startedAt: state.startTime, followerIds: ["observer-1"] });
        }
        return Promise.resolve(null);
      });
      storagePutSpy.mockImplementation(async (key, value) => {
        if (key === "trackerState") {
          persistedState = structuredClone(value);
        }
        return Promise.resolve();
      });
      const firstMatch = {
        ...Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
        MatchId: "partial-first-match",
      };
      const secondMatch = {
        ...Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        MatchId: "partial-second-match",
      };
      const appDataGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      appDataGetSpy.mockImplementation(async (key: string) => {
        const matchId = key.replace("live-tracker-match:", "");
        return await Promise.resolve(
          matchId === firstMatch.MatchId ? firstMatch : matchId === secondMatch.MatchId ? secondMatch : null,
        );
      });
      const terminalDelivery = vi
        .spyOn(env.INDIVIDUAL_TRACKER_DO.get(env.INDIVIDUAL_TRACKER_DO.idFromString("observer-1")), "fetch")
        .mockResolvedValue(Response.json({ success: true, applied: true }));
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue")
        .mockResolvedValueOnce([firstMatch, secondMatch])
        .mockRejectedValueOnce(new Error("History unavailable"));
      vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
      vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:47", gameSubScore: null });
      vi.spyOn(services.haloService, "getSeriesScore").mockImplementation(() => {
        throw new Error("Series score unavailable");
      });
      vi.spyOn(services.haloService, "getMatchScores").mockReturnValue([
        { gameScore: "50:47", gameSubScore: null },
        { gameScore: "45:50", gameSubScore: null },
      ]);
      vi.spyOn(services.haloService, "getMapThumbnailUrl")
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error("Map metadata unavailable"));
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      configureWebSocketRecipients([aFakeWebSocket()], []);

      await liveTrackerDO.alarm();

      expect(persistedState.pendingCompletion?.attempts).toBe(2);
      expect(persistedState.discoveredMatches[firstMatch.MatchId]).toBeDefined();

      await liveTrackerDO.alarm();

      const requestBody = terminalDelivery.mock.calls[0]?.[1]?.body;
      if (typeof requestBody !== "string") {
        throw new Error("Expected terminal completion payload");
      }
      const terminalPayload: unknown = JSON.parse(requestBody);
      const parsedTerminalPayload = liveTrackerTerminalObserverSnapshotSchema.parse(terminalPayload);
      expect(parsedTerminalPayload.status).toBe("completed");
      expect(parsedTerminalPayload.matchIds).toContain(firstMatch.MatchId);
      expect(parsedTerminalPayload.knownResultsIncomplete).toBe(true);
      const finalMessage = tryParseLiveTrackerMessage(
        Preconditions.checkExists(fakeWebSocketAdapter.broadcasts.at(-1)),
      );
      expect(finalMessage?.data.seriesScore).toBeNull();
    });

    it("handles alarm when tracker is inactive", async () => {
      const state = aFakeStateWith({
        status: "stopped",
        isPaused: false,
      });
      storageGetSpy.mockResolvedValue(state);

      await liveTrackerDO.alarm();

      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
      expect(storagePutSpy).toHaveBeenCalledWith("trackerState", expect.objectContaining({ status: "stopped" }));
    });

    it("handles alarm when tracker is paused", async () => {
      const state = aFakeStateWith({
        status: "active",
        isPaused: true,
      });
      storageGetSpy.mockResolvedValue(state);

      await liveTrackerDO.alarm();

      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("handles alarm when no tracker state exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      await liveTrackerDO.alarm();

      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("processes active tracker alarm successfully", async () => {
      const eightPlayerSetup = createEightPlayerSetup();
      const trackerState: LiveTrackerState = {
        guildId: "guild-123",
        channelId: "channel-456",
        userId: "user-789",
        queueNumber: 123,
        status: "active",
        isPaused: false,
        checkCount: 0,
        startTime: new Date().toISOString(),
        lastUpdateTime: new Date().toISOString(),
        searchStartTime: new Date(Date.now() - 60000).toISOString(),
        liveMessageId: "message-123",
        ...eightPlayerSetup,
        substitutions: [],
        discoveredMatches: {},
        matchIds: [],
        seriesScore: "🦅 0:0 🐍",
        errorState: {
          consecutiveErrors: 0,
          lastErrorMessage: undefined,
          backoffMinutes: 0,
          lastSuccessTime: new Date().toISOString(),
        },
        lastMessageState: {
          matchCount: 0,
          substitutionCount: 0,
        },
        playersAssociationData: {},
      };
      storageGetSpy.mockResolvedValue(trackerState);

      const guildConfig = aFakeGuildConfigRow({
        NeatQueueInformerLiveTrackingChannelName: "N",
      });
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(guildConfig);

      const mockMatches = [
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
      ];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:1");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      const mockChannel: APIChannel = {
        id: "channel-456",
        name: "test-queue",
        type: ChannelType.GuildText,
        position: 0,
      };
      vi.spyOn(services.discordService, "getChannel").mockResolvedValue(mockChannel);
      vi.spyOn(services.discordService, "updateChannel").mockResolvedValue(mockChannel);

      // Mock permission check components
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(aGuildMemberWith({}));
      vi.spyOn(services.discordService, "hasPermissions").mockReturnValue({
        hasAll: true,
        missing: [],
      });

      await liveTrackerDO.alarm();

      expect(storageGetSpy).toHaveBeenCalledWith("trackerState");
      expect(storagePutSpy).toHaveBeenCalledTimes(2);
      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          checkCount: 1,
          discoveredMatches: expect.objectContaining({
            "9535b946-f30c-4a43-b852-000000slayer": expect.objectContaining({
              matchId: "9535b946-f30c-4a43-b852-000000slayer",
              gameTypeAndMap: expect.any(String) as string,
              duration: expect.any(String) as string,
              gameScore: expect.any(String) as string,
              startTime: expect.any(String) as string,
              endTime: expect.any(String) as string,
            }) as LiveTrackerState["discoveredMatches"][string],
            "d81554d7-ddfe-44da-a6cb-000000000ctf": expect.objectContaining({
              matchId: "d81554d7-ddfe-44da-a6cb-000000000ctf",
              gameTypeAndMap: expect.any(String) as string,
              duration: expect.any(String) as string,
              gameScore: expect.any(String) as string,
              startTime: expect.any(String) as string,
              endTime: expect.any(String) as string,
            }) as LiveTrackerState["discoveredMatches"][string],
          }) as LiveTrackerState["discoveredMatches"],
          matchIds: expect.arrayContaining([
            "9535b946-f30c-4a43-b852-000000slayer",
            "d81554d7-ddfe-44da-a6cb-000000000ctf",
          ]) as string[],
          lastMessageState: expect.objectContaining({
            matchCount: 0,
            substitutionCount: 0,
          }) as LiveTrackerState["lastMessageState"],
          errorState: expect.objectContaining({
            consecutiveErrors: 1,
            lastErrorMessage: expect.stringContaining("Discord update failed") as string,
          }) as LiveTrackerState["errorState"],
        }),
      );
      expect(storageSetAlarmSpy).toHaveBeenCalledWith(expect.any(Number));
    });

    it("includes a confirmed plan in ordinary live-message updates", async () => {
      const trackerState = createAlarmTestTrackerState();
      const plannedMaps: LiveTrackerMap[] = [{ mode: "Slayer", map: "Live Fire" }];
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(
          key === "trackerState"
            ? trackerState
            : key === "plannedMaps"
              ? { maps: plannedMaps, token: "plan-token" }
              : null,
        ),
      );
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
      const editMessageSpy = vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      await liveTrackerDO.alarm();

      expect(editMessageSpy.mock.calls[0]?.[2]?.embeds).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            title: "Upcoming maps",
            fields: expect.arrayContaining([
              expect.objectContaining({ name: "#", value: "1" }) as APIEmbedField,
              expect.objectContaining({ name: "Mode", value: "Slayer" }) as APIEmbedField,
              expect.objectContaining({
                name: "Map",
                value: expect.stringContaining("https://gamecoach.gg/esports/haloinfinite/livefire") as string,
              }) as APIEmbedField,
            ]) as APIEmbedField[],
          }),
        ]),
      );
    });

    it("handles fetch error and continues if not persistent", async () => {
      const trackerState = createAlarmTestTrackerState({
        checkCount: 0,
        errorState: {
          consecutiveErrors: 0,
          lastErrorMessage: undefined,
          backoffMinutes: 0,
          lastSuccessTime: new Date().toISOString(),
        },
      });
      storageGetSpy.mockResolvedValue(trackerState);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockRejectedValue(new Error("Network error"));
      vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
      vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
      vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      await liveTrackerDO.alarm();

      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          checkCount: 1,
          errorState: expect.objectContaining({
            consecutiveErrors: 1,
            lastErrorMessage: "Error: Network error",
          }) as LiveTrackerState["errorState"],
        }),
      );
      expect(storageSetAlarmSpy).toHaveBeenCalled();
      expect(trackerDeleteSpy).not.toHaveBeenCalled();
    });

    it("stops tracker when persistent errors exceed threshold", async () => {
      const trackerState = createAlarmTestTrackerState({
        errorState: {
          consecutiveErrors: 9,
          lastErrorMessage: "Previous error",
          backoffMinutes: 8,
          lastSuccessTime: new Date().toISOString(),
        },
      });
      storageGetSpy.mockResolvedValue(trackerState);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockRejectedValue(new Error("Persistent error"));

      await liveTrackerDO.alarm();

      expect(storageDeleteAlarmSpy).toHaveBeenCalled();
      expect(trackerDeleteSpy).toHaveBeenCalledWith([
        "trackerState",
        "plannedMaps",
        "mapsCleared",
        "observerFollowers",
      ]);
      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
    });

    it("handles Discord channel not found error and stops tracker", async () => {
      const trackerState = createAlarmTestTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);

      const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
      vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
      vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
      vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });

      const discordError = new DiscordError(404, { code: 10003, message: "Unknown channel" });
      vi.spyOn(services.discordService, "editMessage").mockRejectedValue(discordError);
      vi.spyOn(services.discordService, "createMessage").mockRejectedValue(discordError);

      await liveTrackerDO.alarm();

      expect(storageDeleteAlarmSpy).toHaveBeenCalled();
      expect(trackerDeleteSpy).toHaveBeenCalledWith([
        "trackerState",
        "plannedMaps",
        "mapsCleared",
        "observerFollowers",
      ]);
      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
    });

    it("preserves matches discovered by a terminating alarm with cloned storage reads", async () => {
      const trackerState = createAlarmTestTrackerState(createEightPlayerSetup());
      trackerState.playersAssociationData = {
        user1: aFakePlayerAssociationDataWith({ discordId: "user1", xboxId: null }),
        user2: aFakePlayerAssociationDataWith({ discordId: "user2", xboxId: "222" }),
      };
      let persistedState: LiveTrackerState | null = structuredClone(trackerState);
      let injectConcurrentCapture = true;
      const followers = { startedAt: trackerState.startTime, followerIds: ["observer-1"] };
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(
          key === "trackerState"
            ? persistedState == null
              ? null
              : structuredClone(persistedState)
            : key === "observerFollowers"
              ? structuredClone(followers)
              : null,
        ),
      );
      storagePutSpy.mockImplementation(async (key, value) => {
        if (key === "trackerState") {
          persistedState = structuredClone(value);
          if (injectConcurrentCapture) {
            injectConcurrentCapture = false;
            persistedState.playersAssociationData["user2"] = aFakePlayerAssociationDataWith({
              discordId: "user2",
              xboxId: "333",
            });
          }
        }
        return Promise.resolve();
      });

      const matchId = "9535b946-f30c-4a43-b852-000000slayer";
      const match = Preconditions.checkExists(getMatchStats(matchId));
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([match]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
      vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
      vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
      vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });
      vi.spyOn(services.databaseService, "getDiscordAssociations")
        .mockResolvedValueOnce([])
        .mockResolvedValue([aFakeDiscordAssociationsRow({ DiscordId: "user1", XboxId: "111" })]);
      const appDataGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      appDataGetSpy.mockResolvedValue(match);
      vi.spyOn(services.discordService, "editMessage").mockRejectedValue(
        new DiscordError(404, { code: 10003, message: "Unknown channel" }),
      );
      vi.spyOn(services.discordService, "createMessage").mockRejectedValue(
        new DiscordError(404, { code: 10003, message: "Unknown channel" }),
      );
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);

      const socket = aFakeWebSocket();
      configureWebSocketRecipients([socket], []);
      const follower = env.INDIVIDUAL_TRACKER_DO.get(env.INDIVIDUAL_TRACKER_DO.idFromString("observer-1"));
      const delivery = vi.spyOn(follower, "fetch").mockResolvedValue(Response.json({ success: true, applied: true }));

      await liveTrackerDO.alarm();

      const payload = delivery.mock.calls[0]?.[1]?.body;
      expect(typeof payload).toBe("string");
      if (typeof payload !== "string") {
        throw new Error("Expected terminal snapshot");
      }
      const parsedPayload: unknown = JSON.parse(payload);
      const snapshot = liveTrackerTerminalObserverSnapshotSchema.parse(parsedPayload);
      expect(snapshot).toMatchObject({ status: "stopped", matchIds: [matchId] });
      expect(snapshot.teams[0]?.players).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ xboxId: "111" }),
          expect.objectContaining({ xboxId: "333" }),
        ]),
      );
      const finalMessage = tryParseLiveTrackerMessage(
        Preconditions.checkExists(fakeWebSocketAdapter.broadcasts.at(-1)),
      );
      expect(finalMessage?.data.matchSummaries).toEqual(expect.arrayContaining([expect.objectContaining({ matchId })]));
      expect(finalMessage?.data.seriesScore).toBe("1:0");
    });

    it("handles Discord update error and continues", async () => {
      const trackerState = createAlarmTestTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);

      const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");

      const discordError = new DiscordError(500, { code: 0, message: "Internal server error" });
      vi.spyOn(services.discordService, "editMessage").mockRejectedValue(discordError);

      await liveTrackerDO.alarm();

      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          errorState: expect.objectContaining({
            consecutiveErrors: 1,
            lastErrorMessage: expect.stringContaining("Discord update failed") as string,
          }) as LiveTrackerState["errorState"],
        }),
      );
      expect(storageSetAlarmSpy).toHaveBeenCalled();
      expect(trackerDeleteSpy).not.toHaveBeenCalled();
    });

    it("creates new message when no live message exists", async () => {
      const trackerState = createAlarmTestTrackerState({
        liveMessageId: undefined,
      });
      storageGetSpy.mockResolvedValue(trackerState);

      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
      const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);

      const guildConfig = aFakeGuildConfigRow({
        NeatQueueInformerLiveTrackingChannelName: "N",
      });
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(guildConfig);

      await liveTrackerDO.alarm();

      expect(createMessageSpy).toHaveBeenCalledWith(
        trackerState.channelId,
        expect.objectContaining({
          embeds: expect.arrayContaining([
            expect.objectContaining({
              title: expect.stringContaining("Live Tracker") as string,
            }),
          ]) as unknown[],
        }),
      );
      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          checkCount: 1,
          liveMessageId: apiMessage.id,
          discoveredMatches: {},
          matchIds: [],
          lastMessageState: expect.objectContaining({
            matchCount: 0,
            substitutionCount: 0,
          }) as LiveTrackerState["lastMessageState"],
        }),
      );
      expect(storageSetAlarmSpy).toHaveBeenCalled();
    });

    it("persists discovered matches when handling substitutions", async () => {
      const eightPlayerSetup = createEightPlayerSetup();
      const existingState = createAlarmTestTrackerState({
        // Update to match the mock data (2 teams, 8 players)
        ...eightPlayerSetup,
        discoveredMatches: {
          "existing-match-id": aMatchSummaryWith({
            matchId: "existing-match-id",
            gameTypeAndMap: "Slayer: Aquarius",
            gameType: "Slayer",
            gameMap: "Aquarius",
            duration: "7m 30s",
            gameScore: "50:47",
            endTime: new Date("2024-01-01T10:00:00.000Z").toISOString(),
          }),
        },
        matchIds: ["existing-match-id"],
      });

      storageGetSpy.mockResolvedValue(existingState);

      const newMatch = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")), newMatch];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:1");

      await liveTrackerDO.alarm();

      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          discoveredMatches: expect.objectContaining({
            "existing-match-id": expect.any(Object) as LiveTrackerState["discoveredMatches"][string],
            [newMatch.MatchId]: expect.objectContaining({
              gameInfo: {
                mapAssetId: newMatch.MatchInfo.MapVariant.AssetId,
                mapVersionId: newMatch.MatchInfo.MapVariant.VersionId,
                gameVariantCategory: newMatch.MatchInfo.GameVariantCategory,
              },
            }) as LiveTrackerState["discoveredMatches"][string],
          }) as LiveTrackerState["discoveredMatches"],
          matchIds: expect.arrayContaining(["existing-match-id", newMatch.MatchId]) as string[],
        }),
      );
    });

    it("handles substitutions without losing match data", async () => {
      const existingState = createAlarmTestTrackerState({
        substitutions: [
          {
            playerOutId: "user1",
            playerInId: "user2",
            teamIndex: 0,
            teamName: "Team Alpha",
            timestamp: new Date("2024-01-01T10:00:00Z").toISOString(),
          },
        ],
        discoveredMatches: {
          "pre-sub-match": aMatchSummaryWith({
            matchId: "pre-sub-match",
            gameTypeAndMap: "CTF: Catalyst",
            gameType: "CTF",
            gameMap: "Catalyst",
            duration: "8m 45s",
            gameScore: "3:2",
            endTime: new Date("2024-01-01T10:00:00.000Z").toISOString(),
          }),
        },
        matchIds: ["pre-sub-match"],
      });

      storageGetSpy.mockResolvedValue(existingState);

      const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");

      await liveTrackerDO.alarm();

      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          substitutions: expect.arrayContaining([
            expect.objectContaining({
              playerOutId: "user1",
              playerInId: "user2",
              teamIndex: 0,
              teamName: "Team Alpha",
            }) as LiveTrackerState["substitutions"][number],
          ]) as LiveTrackerState["substitutions"],
          discoveredMatches: expect.objectContaining({
            "pre-sub-match": expect.any(Object) as LiveTrackerState["discoveredMatches"][string],
          }) as LiveTrackerState["discoveredMatches"],
          matchIds: expect.arrayContaining(["pre-sub-match"]) as string[],
        }),
      );
    });

    it("handles general alarm error gracefully", async () => {
      storageGetSpy.mockRejectedValue(new Error("Storage error"));

      await expect(liveTrackerDO.alarm()).rejects.toThrow("Storage error");
    });

    it("creates new message when new matches are detected", async () => {
      const eightPlayerSetup = createEightPlayerSetup();
      const trackerState = createAlarmTestTrackerState({
        // Update to match the mock data (2 teams, 8 players)
        ...eightPlayerSetup,
        lastMessageState: {
          matchCount: 0,
          substitutionCount: 0,
        },
        discoveredMatches: {},
        matchIds: [],
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
      vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
      vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
      vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });

      const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
        ...apiMessage,
        id: "new-message-id",
      });
      const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);
      const editMessageSpy = vi.spyOn(services.discordService, "editMessage");

      await liveTrackerDO.alarm();

      expect(createMessageSpy).toHaveBeenCalledWith(
        trackerState.channelId,
        expect.objectContaining({
          embeds: expect.arrayContaining([expect.objectContaining({})]) as Record<string, unknown>[],
        }),
      );
      expect(deleteMessageSpy).toHaveBeenCalledWith(
        trackerState.channelId,
        "message-123",
        "Replaced with updated live tracker message",
      );
      expect(editMessageSpy).not.toHaveBeenCalled();

      expect(storagePutSpy).toHaveBeenCalledTimes(2);
      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          liveMessageId: "new-message-id",
          lastMessageState: {
            matchCount: 1,
            substitutionCount: 0,
          },
        }),
      );
    });

    it("creates new message when new substitutions are detected", async () => {
      const trackerState = createAlarmTestTrackerState({
        lastMessageState: {
          matchCount: 0,
          substitutionCount: 0,
        },
        substitutions: [
          {
            playerOutId: "old-player",
            playerInId: "new-player",
            teamIndex: 0,
            teamName: "Team 1",
            timestamp: new Date().toISOString(),
          },
        ],
        discoveredMatches: {},
        matchIds: [],
      });
      storageGetSpy.mockResolvedValue(trackerState);

      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

      const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
        ...apiMessage,
        id: "new-message-id",
      });
      const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);
      const editMessageSpy = vi.spyOn(services.discordService, "editMessage");

      await liveTrackerDO.alarm();

      expect(createMessageSpy).toHaveBeenCalledWith(
        trackerState.channelId,
        expect.objectContaining({
          embeds: expect.arrayContaining([expect.objectContaining({})]) as Record<string, unknown>[],
        }),
      );
      expect(deleteMessageSpy).toHaveBeenCalledWith(
        trackerState.channelId,
        "message-123",
        "Replaced with updated live tracker message",
      );
      expect(editMessageSpy).not.toHaveBeenCalled();

      expect(storagePutSpy).toHaveBeenCalledTimes(2);
      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          liveMessageId: "new-message-id",
          lastMessageState: {
            matchCount: 0,
            substitutionCount: 1,
          },
        }),
      );
    });

    it("edits existing message when no new matches or substitutions detected", async () => {
      const trackerState = createAlarmTestTrackerState({
        lastMessageState: {
          matchCount: 1,
          substitutionCount: 0,
        },
        discoveredMatches: {
          "9535b946-f30c-4a43-b852-000000slayer": aMatchSummaryWith({
            matchId: "9535b946-f30c-4a43-b852-000000slayer",
            gameTypeAndMap: "Slayer: Aquarius",
            gameType: "Slayer",
            gameMap: "Aquarius",
            duration: "5m 00s",
            gameScore: "50:49",
            endTime: new Date("2024-01-01T10:00:00.000Z").toISOString(),
          }),
        },
        matchIds: ["9535b946-f30c-4a43-b852-000000slayer"],
      });
      storageGetSpy.mockResolvedValue(trackerState);

      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
      ]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");

      const createMessageSpy = vi.spyOn(services.discordService, "createMessage");
      const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage");
      const editMessageSpy = vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      await liveTrackerDO.alarm();

      expect(editMessageSpy).toHaveBeenCalledWith(
        trackerState.channelId,
        trackerState.liveMessageId,
        expect.objectContaining({
          embeds: expect.arrayContaining([expect.objectContaining({})]) as Record<string, unknown>[],
        }),
      );
      expect(createMessageSpy).not.toHaveBeenCalled();
      expect(deleteMessageSpy).not.toHaveBeenCalled();

      expect(storagePutSpy).toHaveBeenCalledTimes(2);
      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          lastMessageState: {
            matchCount: 1,
            substitutionCount: 0,
          },
        }),
      );
    });

    it("handles delete message failure gracefully when creating new message", async () => {
      const eightPlayerSetup = createEightPlayerSetup();
      const trackerState = createAlarmTestTrackerState({
        // Update to match the mock data (2 teams, 8 players)
        ...eightPlayerSetup,
        lastMessageState: {
          matchCount: 0,
          substitutionCount: 0,
        },
        discoveredMatches: {},
        matchIds: [],
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
      vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
      vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
      vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });
      const warnSpy = vi.spyOn(services.logService, "warn").mockImplementation(() => undefined);

      const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
        ...apiMessage,
        id: "new-message-id",
      });
      const deleteMessageSpy = vi
        .spyOn(services.discordService, "deleteMessage")
        .mockRejectedValue(new Error("Cannot delete message"));

      await liveTrackerDO.alarm();

      expect(createMessageSpy).toHaveBeenCalled();
      expect(deleteMessageSpy).toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith("Failed to delete old live tracker message", expect.any(Map));
      expect(storagePutSpy).toHaveBeenCalledTimes(2);
      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          liveMessageId: "new-message-id",
        }),
      );
    });

    it("updates lastMessageState correctly when both matches and substitutions are added", async () => {
      const eightPlayerSetup = createEightPlayerSetup();
      const trackerState = createAlarmTestTrackerState({
        // Update to match the mock data (2 teams, 8 players)
        ...eightPlayerSetup,
        lastMessageState: {
          matchCount: 1,
          substitutionCount: 1,
        },
        substitutions: [
          {
            playerOutId: "old-player-1",
            playerInId: "new-player-1",
            teamIndex: 0,
            teamName: "Team 1",
            timestamp: new Date().toISOString(),
          },
          {
            playerOutId: "old-player-2",
            playerInId: "new-player-2",
            teamIndex: 1,
            teamName: "Team 2",
            timestamp: new Date().toISOString(),
          },
        ],
        discoveredMatches: {
          "9535b946-f30c-4a43-b852-000000slayer": aMatchSummaryWith({
            matchId: "9535b946-f30c-4a43-b852-000000slayer",
            gameTypeAndMap: "Slayer: Aquarius",
            gameType: "Slayer",
            gameMap: "Aquarius",
            duration: "5m 00s",
            gameScore: "50:49",
            endTime: new Date("2024-01-01T10:00:00.000Z").toISOString(),
          }),
        },
        matchIds: ["9535b946-f30c-4a43-b852-000000slayer"],
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const guildConfig = aFakeGuildConfigRow({
        NeatQueueInformerLiveTrackingChannelName: "Y",
      });
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(guildConfig);

      const mockMatches = [
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
      ];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:0");
      vi.spyOn(services.haloService, "getGameTypeAndMap")
        .mockResolvedValueOnce("Slayer on Aquarius")
        .mockResolvedValueOnce("CTF on Bazaar");
      vi.spyOn(haloDuration, "getReadableDuration").mockReturnValueOnce("5:00").mockReturnValueOnce("7:30");
      vi.spyOn(services.haloService, "getMatchScore")
        .mockReturnValueOnce({ gameScore: "50:49", gameSubScore: null })
        .mockReturnValueOnce({ gameScore: "3:2", gameSubScore: null });

      const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
        ...apiMessage,
        id: "new-message-id",
      });
      vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);

      const mockChannel: APIChannel = {
        id: "channel-456",
        name: "test-queue",
        type: ChannelType.GuildText,
        position: 0,
      };
      vi.spyOn(services.discordService, "getChannel").mockResolvedValue(mockChannel);
      vi.spyOn(services.discordService, "updateChannel").mockResolvedValue(mockChannel);

      // Mock permission check components
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(aGuildMemberWith({}));
      vi.spyOn(services.discordService, "hasPermissions").mockReturnValue({
        hasAll: true,
        missing: [],
      });

      await liveTrackerDO.alarm();

      expect(createMessageSpy).toHaveBeenCalled();
      expect(storagePutSpy).toHaveBeenCalledTimes(2);
      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          lastMessageState: {
            matchCount: 2,
            substitutionCount: 2,
          },
        }),
      );
    });
  });

  describe("Channel name updates", (): void => {
    beforeEach((): void => {
      const guildConfig = aFakeGuildConfigRow({
        NeatQueueInformerLiveTrackingChannelName: "Y",
      });
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(guildConfig);
    });

    describe("during alarm processing", (): void => {
      it.each([
        {
          ageMinutes: 1,
          expectedStatus: "active",
          channelName: "queue┊🦅2﹕1🐍",
          expectedChannelName: "queue",
          shouldUpdateChannel: true,
        },
        {
          ageMinutes: 1,
          expectedStatus: "active",
          channelName: "queue (2:1)",
          expectedChannelName: "queue",
          shouldUpdateChannel: true,
        },
        {
          ageMinutes: 1,
          expectedStatus: "active",
          channelName: "queue (EU) (2:1)┊🦅2﹕1🐍",
          expectedChannelName: "queue (EU)",
          shouldUpdateChannel: true,
        },
        {
          ageMinutes: 1,
          expectedStatus: "active",
          channelName: "queue (EU)",
          expectedChannelName: "queue (EU)",
          shouldUpdateChannel: false,
        },
        {
          ageMinutes: 1500,
          expectedStatus: "stopped",
          channelName: "queue┊🦅2﹕1🐍",
          expectedChannelName: "queue",
          shouldUpdateChannel: true,
        },
        {
          ageMinutes: 1500,
          expectedStatus: "stopped",
          channelName: "queue (2:1)",
          expectedChannelName: "queue",
          shouldUpdateChannel: true,
        },
      ])(
        "removes an expired-history score suffix without changing labels for an $expectedStatus tracker",
        async ({ ageMinutes, expectedStatus, channelName, expectedChannelName, shouldUpdateChannel }) => {
          const trackerState = aFakeStateWith({
            searchStartTime: subMinutes(new Date(), ageMinutes).toISOString(),
            matchIds: ["expired"],
            discoveredMatches: { expired: aMatchSummaryWith({ matchId: "expired" }) },
            lastMessageState: { matchCount: 1, substitutionCount: 0 },
            channelManagePermissionCache: true,
          });
          storageGetSpy.mockResolvedValue(trackerState);
          const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
          kvGetSpy.mockResolvedValue(null);
          vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
          vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
          const channel: APIChannel = {
            id: trackerState.channelId,
            name: channelName,
            position: 0,
            type: ChannelType.GuildText,
          };
          vi.spyOn(services.discordService, "getChannel").mockResolvedValue(channel);
          const updateChannelSpy = vi.spyOn(services.discordService, "updateChannel").mockResolvedValue(channel);

          await liveTrackerDO.alarm();

          expect(trackerState.status).toBe(expectedStatus);
          if (shouldUpdateChannel) {
            expect(updateChannelSpy).toHaveBeenCalledWith(
              trackerState.channelId,
              expect.objectContaining({ name: expectedChannelName }),
            );
          } else {
            expect(updateChannelSpy).not.toHaveBeenCalled();
          }
        },
      );

      it("restores the channel score when retained history resolves without new matches", async () => {
        const trackerState = aFakeStateWith({
          searchStartTime: subMinutes(new Date(), 1).toISOString(),
          matchIds: ["restored"],
          discoveredMatches: { restored: aMatchSummaryWith({ matchId: "restored" }) },
          lastMessageState: { matchCount: 1, substitutionCount: 0 },
          seriesScore: null,
          channelManagePermissionCache: true,
        });
        storageGetSpy.mockResolvedValue(trackerState);
        const sourceMatch = Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"));
        const match: MatchStats = {
          ...sourceMatch,
          MatchId: "restored",
          MatchInfo: {
            ...sourceMatch.MatchInfo,
            StartTime: new Date().toISOString(),
            EndTime: new Date().toISOString(),
          },
        };
        let historyAvailable = false;
        const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
        kvGetSpy.mockImplementation(async (key: string) =>
          Promise.resolve(historyAvailable ? { ...match, MatchId: key.replace("live-tracker-match:", "") } : null),
        );
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:1");
        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        const channel: APIChannel = {
          id: trackerState.channelId,
          name: "queue┊🦅2﹕1🐍",
          position: 0,
          type: ChannelType.GuildText,
        };
        let channelName = channel.name;
        vi.spyOn(services.discordService, "getChannel").mockImplementation(async () =>
          Promise.resolve({ ...channel, name: channelName }),
        );
        const updateChannelSpy = vi
          .spyOn(services.discordService, "updateChannel")
          .mockImplementation(async (_channelId, data) => {
            channelName = data.name ?? channelName;
            return Promise.resolve({ ...channel, name: channelName });
          });

        await liveTrackerDO.alarm();
        expect(channelName).toBe("queue");
        expect(trackerState.seriesScore).toBeNull();
        trackerState.refreshInProgress = false;
        trackerState.refreshStartedAt = undefined;

        historyAvailable = true;
        await liveTrackerDO.alarm();

        expect(trackerState.seriesScore).toBe("2:1");
        expect(updateChannelSpy).toHaveBeenCalledTimes(2);
        expect(channelName).toBe("queue┊2﹕1");
        expect(updateChannelSpy).toHaveBeenNthCalledWith(
          2,
          trackerState.channelId,
          expect.objectContaining({ name: "queue┊2﹕1" }),
        );
      });

      it("updates channel name with emoji series score when enabled", async (): Promise<void> => {
        const trackerState = aFakeStateWith({
          guildId: "test-guild-id",
          channelId: "test-channel-id",
          status: "active",
          isPaused: false,
          discoveredMatches: {
            "9535b946-f30c-4a43-b852-000000slayer": aMatchSummaryWith({
              matchId: "9535b946-f30c-4a43-b852-000000slayer",
              gameTypeAndMap: "Slayer: Aquarius",
              gameType: "Slayer",
              gameMap: "Aquarius",
              duration: "5m 00s",
              gameScore: "50:49",
              endTime: new Date("2024-01-01T10:00:00.000Z").toISOString(),
            }),
          },
          matchIds: ["9535b946-f30c-4a43-b852-000000slayer"],
        });
        storageGetSpy.mockResolvedValue(trackerState);

        const mockChannel: APIChannel = {
          id: "test-channel-id",
          name: "my-queue-channel",
          position: 0,
          type: ChannelType.GuildText,
        };
        const getChannelSpy = vi.spyOn(services.discordService, "getChannel").mockResolvedValue(mockChannel);
        const updateChannelSpy = vi.spyOn(services.discordService, "updateChannel").mockResolvedValue(mockChannel);

        // Mock permission check components
        vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
        vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(aGuildMemberWith({}));
        vi.spyOn(services.discordService, "hasPermissions").mockReturnValue({
          hasAll: true,
          missing: [],
        });

        const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
        const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
        kvGetSpy.mockResolvedValue(mockMatches[0]);
        const getSeriesScoreSpy = vi
          .spyOn(services.haloService, "getSeriesScore")
          .mockImplementation((_matches, _locale, includeEmoji) => (includeEmoji === true ? "🦅 1:0 🐍" : "1:0"));
        vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
        vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
        vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });
        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
          ...apiMessage,
          id: "new-message-id",
        });
        vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);

        await liveTrackerDO.alarm();

        expect(getSeriesScoreSpy).toHaveBeenNthCalledWith(
          1,
          expect.arrayContaining([expect.objectContaining({ MatchId: "9535b946-f30c-4a43-b852-000000slayer" })]),
          "en-US",
        );
        expect(getSeriesScoreSpy).toHaveBeenNthCalledWith(
          2,
          expect.arrayContaining([expect.objectContaining({ MatchId: "9535b946-f30c-4a43-b852-000000slayer" })]),
          "en-US",
          true,
        );
        expect(getChannelSpy).toHaveBeenCalledWith("test-channel-id");
        expect(updateChannelSpy).toHaveBeenCalledWith("test-channel-id", {
          name: "my-queue-channel┊🦅1﹕0🐍",
          reason: "Live Tracker: Updated series score to 🦅 1:0 🐍",
        });
      });

      it("uses the guild's preferred locale, resolving it only once for series score formatting", async (): Promise<void> => {
        const trackerState = aFakeStateWith({
          guildId: "test-guild-id",
          channelId: "test-channel-id",
          status: "active",
          isPaused: false,
          discoveredMatches: {
            "9535b946-f30c-4a43-b852-000000slayer": aMatchSummaryWith({
              matchId: "9535b946-f30c-4a43-b852-000000slayer",
              gameTypeAndMap: "Slayer: Aquarius",
              gameType: "Slayer",
              gameMap: "Aquarius",
              duration: "5m 00s",
              gameScore: "50:49",
              endTime: new Date("2024-01-01T10:00:00.000Z").toISOString(),
            }),
          },
          matchIds: ["9535b946-f30c-4a43-b852-000000slayer"],
        });
        storageGetSpy.mockResolvedValue(trackerState);

        const mockChannel: APIChannel = {
          id: "test-channel-id",
          name: "my-queue-channel",
          position: 0,
          type: ChannelType.GuildText,
        };
        vi.spyOn(services.discordService, "getChannel").mockResolvedValue(mockChannel);
        vi.spyOn(services.discordService, "updateChannel").mockResolvedValue(mockChannel);

        const getGuildSpy = vi
          .spyOn(services.discordService, "getGuild")
          .mockResolvedValue({ ...guild, preferred_locale: Locale.German });
        vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(aGuildMemberWith({}));
        vi.spyOn(services.discordService, "hasPermissions").mockReturnValue({
          hasAll: true,
          missing: [],
        });

        const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
        const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
        kvGetSpy.mockResolvedValue(mockMatches[0]);
        const getSeriesScoreSpy = vi
          .spyOn(services.haloService, "getSeriesScore")
          .mockImplementation((_matches, _locale, includeEmoji) => (includeEmoji === true ? "🦅 1:0 🐍" : "1:0"));
        vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
        vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
        vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });
        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
          ...apiMessage,
          id: "new-message-id",
        });
        vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);

        await liveTrackerDO.alarm();

        expect(getSeriesScoreSpy).toHaveBeenNthCalledWith(
          1,
          expect.arrayContaining([expect.objectContaining({ MatchId: "9535b946-f30c-4a43-b852-000000slayer" })]),
          Locale.German,
        );
        expect(getSeriesScoreSpy).toHaveBeenNthCalledWith(
          2,
          expect.arrayContaining([expect.objectContaining({ MatchId: "9535b946-f30c-4a43-b852-000000slayer" })]),
          Locale.German,
          true,
        );
        expect(getGuildSpy).toHaveBeenCalledWith("test-guild-id");
        // Called twice: once to resolve the locale (cached on trackerState for the rest of this
        // tick), once independently by the channel-rename permission check.
        expect(getGuildSpy).toHaveBeenCalledTimes(2);
      });

      it("does not permanently cache the locale fallback after a transient Discord failure", async (): Promise<void> => {
        const trackerState = aFakeStateWith({
          guildId: "test-guild-id",
          channelId: "test-channel-id",
          status: "active",
          isPaused: false,
          discoveredMatches: {
            "9535b946-f30c-4a43-b852-000000slayer": aMatchSummaryWith({
              matchId: "9535b946-f30c-4a43-b852-000000slayer",
              gameTypeAndMap: "Slayer: Aquarius",
              gameType: "Slayer",
              gameMap: "Aquarius",
              duration: "5m 00s",
              gameScore: "50:49",
              endTime: new Date("2024-01-01T10:00:00.000Z").toISOString(),
            }),
          },
          matchIds: ["9535b946-f30c-4a43-b852-000000slayer"],
        });
        storageGetSpy.mockResolvedValue(trackerState);

        const mockChannel: APIChannel = {
          id: "test-channel-id",
          name: "my-queue-channel",
          position: 0,
          type: ChannelType.GuildText,
        };
        vi.spyOn(services.discordService, "getChannel").mockResolvedValue(mockChannel);
        vi.spyOn(services.discordService, "updateChannel").mockResolvedValue(mockChannel);
        const discordUnavailableError = new Error("Discord unavailable");
        vi.spyOn(services.discordService, "getGuild").mockRejectedValue(discordUnavailableError);
        vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(aGuildMemberWith({}));
        vi.spyOn(services.discordService, "hasPermissions").mockReturnValue({
          hasAll: true,
          missing: [],
        });
        const warnSpy = vi.spyOn(services.logService, "warn").mockImplementation(() => undefined);

        const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
        const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
        kvGetSpy.mockResolvedValue(mockMatches[0]);
        vi.spyOn(services.haloService, "getSeriesScore").mockImplementation((_matches, _locale, includeEmoji) =>
          includeEmoji === true ? "🦅 1:0 🐍" : "1:0",
        );
        vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
        vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
        vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });
        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
          ...apiMessage,
          id: "new-message-id",
        });
        vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);

        await liveTrackerDO.alarm();

        const persistedTrackerState = storagePutSpy.mock.calls.at(-1)?.[1];
        expect(persistedTrackerState?.localeCache).toBeUndefined();
        expect(warnSpy).toHaveBeenCalledWith(
          "LiveTracker: Failed to resolve guild locale, falling back to English",
          new Map([
            ["guildId", "test-guild-id"],
            ["error", String(discordUnavailableError)],
          ]),
        );
      });

      it("removes existing series score before adding new one", async (): Promise<void> => {
        const trackerState = aFakeStateWith({
          guildId: "test-guild-id",
          channelId: "test-channel-id",
          status: "active",
          isPaused: false,
          discoveredMatches: {
            "9535b946-f30c-4a43-b852-000000slayer": aMatchSummaryWith({
              matchId: "9535b946-f30c-4a43-b852-000000slayer",
              gameTypeAndMap: "Slayer: Aquarius",
              gameType: "Slayer",
              gameMap: "Aquarius",
              duration: "5m 00s",
              gameScore: "50:49",
              endTime: new Date("2024-01-01T10:00:00.000Z").toISOString(),
            }),
          },
          matchIds: ["9535b946-f30c-4a43-b852-000000slayer"],
        });
        storageGetSpy.mockResolvedValue(trackerState);

        const mockChannel: APIChannel = {
          id: "test-channel-id",
          name: "my-queue-channel┊0﹕1",
          position: 0,
          type: ChannelType.GuildText,
        };
        const getChannelSpy = vi.spyOn(services.discordService, "getChannel").mockResolvedValue(mockChannel);
        const updateChannelSpy = vi.spyOn(services.discordService, "updateChannel").mockResolvedValue(mockChannel);

        // Mock permission check components
        vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
        vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(aGuildMemberWith({}));
        vi.spyOn(services.discordService, "hasPermissions").mockReturnValue({
          hasAll: true,
          missing: [],
        });

        const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
        const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
        kvGetSpy.mockResolvedValue(mockMatches[0]);
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
        vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
        vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
        vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });
        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
          ...apiMessage,
          id: "new-message-id",
        });
        vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);

        await liveTrackerDO.alarm();

        expect(getChannelSpy).toHaveBeenCalledWith("test-channel-id");
        expect(updateChannelSpy).toHaveBeenCalledWith("test-channel-id", {
          name: "my-queue-channel┊1﹕0",
          reason: "Live Tracker: Updated series score to 1:0",
        });
      });

      it("skips channel name update when disabled in guild config", async (): Promise<void> => {
        const guildConfig = aFakeGuildConfigRow({
          NeatQueueInformerLiveTrackingChannelName: "N",
        });
        vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(guildConfig);

        const trackerState = aFakeStateWith({
          guildId: "test-guild-id",
          channelId: "test-channel-id",
          status: "active",
          isPaused: false,
          discoveredMatches: {
            "9535b946-f30c-4a43-b852-000000slayer": aMatchSummaryWith({
              matchId: "9535b946-f30c-4a43-b852-000000slayer",
              gameTypeAndMap: "Slayer: Aquarius",
              gameType: "Slayer",
              gameMap: "Aquarius",
              duration: "5m 00s",
              gameScore: "50:49",
              endTime: new Date("2024-01-01T10:00:00.000Z").toISOString(),
            }),
          },
          matchIds: ["9535b946-f30c-4a43-b852-000000slayer"],
        });
        storageGetSpy.mockResolvedValue(trackerState);

        const getChannelSpy = vi.spyOn(services.discordService, "getChannel");
        const updateChannelSpy = vi.spyOn(services.discordService, "updateChannel");

        const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
        vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
        vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
        vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });

        await liveTrackerDO.alarm();

        expect(getChannelSpy).not.toHaveBeenCalled();
        expect(updateChannelSpy).not.toHaveBeenCalled();
      });

      it("logs error when channel update fails", async (): Promise<void> => {
        const trackerState = aFakeStateWith({
          guildId: "test-guild-id",
          channelId: "test-channel-id",
          status: "active",
          isPaused: false,
          discoveredMatches: {
            "9535b946-f30c-4a43-b852-000000slayer": aMatchSummaryWith({
              matchId: "9535b946-f30c-4a43-b852-000000slayer",
              gameTypeAndMap: "Slayer: Aquarius",
              gameType: "Slayer",
              gameMap: "Aquarius",
              duration: "5m 00s",
              gameScore: "50:49",
              endTime: new Date("2024-01-01T10:00:00.000Z").toISOString(),
            }),
          },
          matchIds: ["9535b946-f30c-4a43-b852-000000slayer"],
        });
        storageGetSpy.mockResolvedValue(trackerState);

        const mockChannel: APIChannel = {
          id: "test-channel-id",
          name: "my-queue-channel",
          position: 0,
          type: ChannelType.GuildText,
        };
        vi.spyOn(services.discordService, "getChannel").mockResolvedValue(mockChannel);
        vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
        vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(aGuildMemberWith());
        vi.spyOn(services.discordService, "hasPermissions").mockReturnValue({ hasAll: true, missing: [] });
        vi.spyOn(services.discordService, "updateChannel").mockRejectedValue(new Error("Discord API error"));
        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
          ...apiMessage,
          id: "new-message-id",
        });
        vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);

        const errorSpy = vi.spyOn(services.logService, "error").mockImplementation(() => undefined);

        const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
        const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
        kvGetSpy.mockResolvedValue(mockMatches[0]);
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
        vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
        vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
        vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });

        await liveTrackerDO.alarm();

        expect(errorSpy).toHaveBeenCalledWith(
          "LiveTracker: Failed to update channel name",
          new Map([
            ["channelId", "test-channel-id"],
            ["error", "Error: Discord API error"],
          ]),
        );
      });

      it("skips update when channel name hasn't changed", async (): Promise<void> => {
        const trackerState = aFakeStateWith({
          guildId: "test-guild-id",
          channelId: "test-channel-id",
          status: "active",
          isPaused: false,
          discoveredMatches: {
            "9535b946-f30c-4a43-b852-000000slayer": aMatchSummaryWith({
              matchId: "9535b946-f30c-4a43-b852-000000slayer",
              gameTypeAndMap: "Slayer: Aquarius",
              gameType: "Slayer",
              gameMap: "Aquarius",
              duration: "5m 00s",
              gameScore: "50:49",
              endTime: new Date("2024-01-01T10:00:00.000Z").toISOString(),
            }),
          },
          matchIds: ["9535b946-f30c-4a43-b852-000000slayer"],
        });
        storageGetSpy.mockResolvedValue(trackerState);

        const mockChannel: APIChannel = {
          id: "test-channel-id",
          name: "my-queue-channel (1:0)",
          position: 0,
          type: ChannelType.GuildText,
        };
        const getChannelSpy = vi.spyOn(services.discordService, "getChannel").mockResolvedValue(mockChannel);
        const updateChannelSpy = vi.spyOn(services.discordService, "updateChannel");
        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
          ...apiMessage,
          id: "new-message-id",
        });
        vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);

        const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
        vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
        vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
        vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });

        await liveTrackerDO.alarm();

        expect(getChannelSpy).toHaveBeenCalledWith("test-channel-id");
        expect(updateChannelSpy).not.toHaveBeenCalled();
      });

      it("handles DM channel name gracefully", async (): Promise<void> => {
        const trackerState = aFakeStateWith({
          guildId: "test-guild-id",
          channelId: "test-channel-id",
          status: "active",
          isPaused: false,
          discoveredMatches: {
            "9535b946-f30c-4a43-b852-000000slayer": aMatchSummaryWith({
              matchId: "9535b946-f30c-4a43-b852-000000slayer",
              gameTypeAndMap: "Slayer: Aquarius",
              gameType: "Slayer",
              gameMap: "Aquarius",
              duration: "5m 00s",
              gameScore: "50:49",
              endTime: new Date("2024-01-01T10:00:00.000Z").toISOString(),
            }),
          },
          matchIds: ["9535b946-f30c-4a43-b852-000000slayer"],
        });
        storageGetSpy.mockResolvedValue(trackerState);

        const mockChannel: APIGroupDMChannel = {
          id: "test-channel-id",
          name: null,
          type: ChannelType.GroupDM,
        };
        const getChannelSpy = vi.spyOn(services.discordService, "getChannel").mockResolvedValue(mockChannel);
        const updateChannelSpy = vi.spyOn(services.discordService, "updateChannel").mockResolvedValue(mockChannel);
        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
          ...apiMessage,
          id: "new-message-id",
        });
        vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);

        const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
        vi.spyOn(services.haloService, "getGameTypeAndMap").mockResolvedValue("Slayer on Aquarius");
        vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("5:00");
        vi.spyOn(services.haloService, "getMatchScore").mockReturnValue({ gameScore: "50:49", gameSubScore: null });

        await liveTrackerDO.alarm();

        expect(getChannelSpy).toHaveBeenCalledWith("test-channel-id");
        expect(updateChannelSpy).not.toHaveBeenCalled();
      });
    });

    describe("when live tracker stops", (): void => {
      it("resets channel name by removing series score", async (): Promise<void> => {
        const trackerState = aFakeStateWith({
          guildId: "test-guild-id",
          channelId: "test-channel-id",
          status: "active",
        });
        storageGetSpy.mockResolvedValue(trackerState);

        const mockChannel: APIChannel = {
          id: "test-channel-id",
          name: "my-queue-channel (EU) (2:1)┊🦅2﹕1🐍",
          position: 0,
          type: ChannelType.GuildText,
        };
        const getChannelSpy = vi.spyOn(services.discordService, "getChannel").mockResolvedValue(mockChannel);
        const updateChannelSpy = vi.spyOn(services.discordService, "updateChannel").mockResolvedValue(mockChannel);

        const response = await liveTrackerDO.fetch(new Request("https://example.com/stop"));

        expect(response.status).toBe(200);
        expect(getChannelSpy).toHaveBeenCalledWith("test-channel-id");
        expect(updateChannelSpy).toHaveBeenCalledWith("test-channel-id", {
          name: "my-queue-channel (EU)",
          reason: "Live Tracker: Stopped - removed series score",
        });
      });

      it("skips reset when channel name has no series score", async (): Promise<void> => {
        const trackerState = aFakeStateWith({
          guildId: "test-guild-id",
          channelId: "test-channel-id",
          status: "active",
        });
        storageGetSpy.mockResolvedValue(trackerState);

        const mockChannel: APIChannel = {
          id: "test-channel-id",
          name: "my-queue-channel (EU)",
          position: 0,
          type: ChannelType.GuildText,
        };
        const getChannelSpy = vi.spyOn(services.discordService, "getChannel").mockResolvedValue(mockChannel);
        const updateChannelSpy = vi.spyOn(services.discordService, "updateChannel");

        const response = await liveTrackerDO.fetch(new Request("https://example.com/stop"));

        expect(response.status).toBe(200);
        expect(getChannelSpy).toHaveBeenCalledWith("test-channel-id");
        expect(updateChannelSpy).not.toHaveBeenCalled();
      });

      it("skips reset when channel name updates are disabled", async (): Promise<void> => {
        const guildConfig = aFakeGuildConfigRow({
          NeatQueueInformerLiveTrackingChannelName: "N",
        });
        vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(guildConfig);

        const trackerState = aFakeStateWith({
          guildId: "test-guild-id",
          channelId: "test-channel-id",
          status: "active",
        });
        storageGetSpy.mockResolvedValue(trackerState);

        const getChannelSpy = vi.spyOn(services.discordService, "getChannel");
        const updateChannelSpy = vi.spyOn(services.discordService, "updateChannel");

        const response = await liveTrackerDO.fetch(new Request("https://example.com/stop"));

        expect(response.status).toBe(200);
        expect(getChannelSpy).not.toHaveBeenCalled();
        expect(updateChannelSpy).not.toHaveBeenCalled();
      });
    });
  });

  describe("handleSubstitution()", () => {
    const createSubstitutionRequest = (playerOutId: string, playerInId: string): Request => {
      return new Request("http://do/substitution", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ playerOutId, playerInId, playerAssociationData: {} }),
      });
    };

    const createTrackerStateWithPlayer = (playerId: string): LiveTrackerState => {
      return createAlarmTestTrackerState({
        players: {
          [playerId]: createTestPlayer(playerId, "existingplayer", "0001", "Existing Player"),
          player2: createTestPlayer("player2", "player2", "0002", "Player Two"),
        },
        teams: [
          {
            name: "Team Alpha",
            playerIds: [playerId],
          },
          {
            name: "Team Beta",
            playerIds: ["player2"],
          },
        ],
      });
    };

    it("processes valid substitution request", async () => {
      const trackerState = createTrackerStateWithPlayer("player1");
      const originalSearchStartTime = trackerState.searchStartTime;
      storageGetSpy.mockResolvedValue(trackerState);

      const newPlayer = createTestPlayer("newplayer", "newplayer", "0003", "New Player");
      vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(newPlayer);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      const response = await liveTrackerDO.fetch(createSubstitutionRequest("player1", "newplayer"));

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data).toEqual({
        success: true,
        substitution: {
          playerOutId: "player1",
          playerInId: "newplayer",
          teamIndex: 0,
        },
      });

      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          teams: [
            {
              name: "Team Alpha",
              playerIds: ["newplayer"],
            },
            {
              name: "Team Beta",
              playerIds: ["player2"],
            },
          ],
          players: expect.objectContaining({
            newplayer: newPlayer,
          }) as Record<string, unknown>,
          substitutions: [
            {
              playerOutId: "player1",
              playerInId: "newplayer",
              teamIndex: 0,
              teamName: "Team Alpha",
              timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/) as string,
            },
          ],
          searchStartTime: expect.not.stringMatching(originalSearchStartTime) as string,
        }),
      );
    });

    it("clears the channel score when a paused tracker loses history during substitution", async () => {
      const trackerState = createTrackerStateWithPlayer("player1");
      trackerState.status = "paused";
      trackerState.isPaused = true;
      trackerState.matchIds = ["expired-match"];
      trackerState.seriesScore = "2:1";
      trackerState.channelManagePermissionCache = true;
      storageGetSpy.mockResolvedValue(trackerState);

      const newPlayer = createTestPlayer("newplayer", "newplayer", "0003", "New Player");
      vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(newPlayer);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockResolvedValue(null);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ NeatQueueInformerLiveTrackingChannelName: "Y" }),
      );
      const channel: APIChannel = {
        id: trackerState.channelId,
        name: "queue (2:1)┊🦅2﹕1🐍",
        position: 0,
        type: ChannelType.GuildText,
      };
      vi.spyOn(services.discordService, "getChannel").mockResolvedValue(channel);
      const updateChannelSpy = vi.spyOn(services.discordService, "updateChannel").mockResolvedValue(channel);

      const response = await liveTrackerDO.fetch(createSubstitutionRequest("player1", "newplayer"));

      expect(response.status).toBe(200);
      expect(trackerState.seriesScore).toBeNull();
      expect(updateChannelSpy).toHaveBeenCalledWith(trackerState.channelId, expect.objectContaining({ name: "queue" }));
    });

    it("swaps teams when the subbed in player is already on another team", async () => {
      const trackerState = createTrackerStateWithPlayer("player1");
      storageGetSpy.mockResolvedValue(trackerState);

      const getGuildMemberSpy = vi.spyOn(services.discordService, "getGuildMember");
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      const response = await liveTrackerDO.fetch(createSubstitutionRequest("player1", "player2"));

      expect(response.status).toBe(200);
      expect(getGuildMemberSpy).not.toHaveBeenCalled();
      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          teams: [
            {
              name: "Team Alpha",
              playerIds: ["player2"],
            },
            {
              name: "Team Beta",
              playerIds: ["player1"],
            },
          ],
        }),
      );
    });

    it("resets searchStartTime to current time on substitution", async () => {
      const trackerState = createTrackerStateWithPlayer("player1");
      const pastTime = new Date(Date.now() - 300000).toISOString(); // 5 minutes ago
      trackerState.searchStartTime = pastTime;
      storageGetSpy.mockResolvedValue(trackerState);

      const newPlayer = createTestPlayer("newplayer", "newplayer", "0003", "New Player");
      vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(newPlayer);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      const beforeSubstitution = Date.now();
      await liveTrackerDO.fetch(createSubstitutionRequest("player1", "newplayer"));
      const afterSubstitution = Date.now();

      expect(storagePutSpy).toHaveBeenCalledWith("trackerState", expect.any(Object));
      expect(storagePutSpy).toHaveBeenCalledTimes(1);

      // Verify searchStartTime was reset to a recent time
      const callArg = storagePutSpy.mock.lastCall;
      expect(callArg).toBeDefined();
      if (callArg) {
        const [, state] = callArg;
        const savedSearchStartTime = new Date(state.searchStartTime).getTime();
        expect(savedSearchStartTime).toBeGreaterThanOrEqual(beforeSubstitution);
        expect(savedSearchStartTime).toBeLessThanOrEqual(afterSubstitution);
        expect(state.searchStartTime).not.toBe(pastTime);
      }
    });

    it("correctly updates team playerIds array during substitution", async () => {
      const trackerState = createTrackerStateWithPlayer("player1");
      storageGetSpy.mockResolvedValue(trackerState);

      const newPlayer = createTestPlayer("newplayer", "newplayer", "0003", "New Player");
      vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(newPlayer);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      await liveTrackerDO.fetch(createSubstitutionRequest("player1", "newplayer"));

      const savedState = Preconditions.checkExists(storagePutSpy.mock.calls[0]?.[1]);
      expect(savedState.teams[0]?.playerIds).toEqual(["newplayer"]);
      expect(savedState.teams[1]?.playerIds).toEqual(["player2"]);
    });

    it("adds new player to players Record during substitution", async () => {
      const trackerState = createTrackerStateWithPlayer("player1");
      storageGetSpy.mockResolvedValue(trackerState);

      const newPlayer = createTestPlayer("newplayer", "newplayer", "0003", "New Player");
      vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(newPlayer);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      await liveTrackerDO.fetch(createSubstitutionRequest("player1", "newplayer"));

      const savedState = Preconditions.checkExists(storagePutSpy.mock.calls[0]?.[1]);
      expect(savedState.players).toHaveProperty("newplayer", newPlayer);
      expect(savedState.players).toHaveProperty("player2");
      expect(savedState.players).toHaveProperty("player1"); // Old player data is preserved
    });

    it("records substitution with correct metadata", async () => {
      const trackerState = createTrackerStateWithPlayer("player1");
      storageGetSpy.mockResolvedValue(trackerState);

      const newPlayer = createTestPlayer("newplayer", "newplayer", "0003", "New Player");
      vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(newPlayer);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      const beforeSubstitution = Date.now();
      await liveTrackerDO.fetch(createSubstitutionRequest("player1", "newplayer"));
      const afterSubstitution = Date.now();

      const savedState = Preconditions.checkExists(storagePutSpy.mock.calls[0]?.[1]);
      expect(savedState.substitutions).toHaveLength(1);
      expect(savedState.substitutions[0]).toEqual({
        playerOutId: "player1",
        playerInId: "newplayer",
        teamIndex: 0,
        teamName: "Team Alpha",
        timestamp: expect.any(String) as string,
      });

      const substitutionTime = new Date(savedState.substitutions[0]?.timestamp ?? "").getTime();
      expect(substitutionTime).toBeGreaterThanOrEqual(beforeSubstitution);
      expect(substitutionTime).toBeLessThanOrEqual(afterSubstitution);
    });

    it("syncs match data before processing substitution", async () => {
      const trackerState = createTrackerStateWithPlayer("player1");
      storageGetSpy.mockResolvedValue(trackerState);

      const newPlayer = createTestPlayer("newplayer", "newplayer", "0003", "New Player");
      vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(newPlayer);
      const getSeriesSpy = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      await liveTrackerDO.fetch(createSubstitutionRequest("player1", "newplayer"));

      expect(getSeriesSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          startDateTime: expect.any(Date) as Date,
          endDateTime: expect.any(Date) as Date,
          teams: expect.any(Array) as { name: string; playerIds: string[] }[],
        }),
        true,
        { bypassHistoryCache: false },
      );
    });

    it("rejects substitution when tracker is stopped", async () => {
      const trackerState = createTrackerStateWithPlayer("player1");
      trackerState.status = "stopped";
      storageGetSpy.mockResolvedValue(trackerState);

      const response = await liveTrackerDO.fetch(createSubstitutionRequest("player1", "newplayer"));

      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).toBe("Cannot process substitution for stopped tracker");
    });

    it("returns 404 when no tracker exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await liveTrackerDO.fetch(createSubstitutionRequest("player1", "newplayer"));

      expect(response.status).toBe(404);
      const text = await response.text();
      expect(text).toBe("Not Found");
    });

    it("returns 400 when player not found in teams", async () => {
      const trackerState = createTrackerStateWithPlayer("player1");
      storageGetSpy.mockResolvedValue(trackerState);

      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      const response = await liveTrackerDO.fetch(createSubstitutionRequest("nonexistent", "newplayer"));

      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).toBe("Player not found in teams");
    });

    it("returns 500 when new player not found in Discord", async () => {
      const trackerState = createTrackerStateWithPlayer("player1");
      storageGetSpy.mockResolvedValue(trackerState);

      vi.spyOn(services.discordService, "getGuildMember").mockRejectedValue(new Error("Not Found"));
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      const response = await liveTrackerDO.fetch(createSubstitutionRequest("player1", "newplayer"));

      expect(response.status).toBe(500);
      const text = await response.text();
      expect(text).toBe("Internal Server Error");
    });

    it("handles Discord API errors during player lookup gracefully", async () => {
      const trackerState = createTrackerStateWithPlayer("player1");
      storageGetSpy.mockResolvedValue(trackerState);

      vi.spyOn(services.discordService, "getGuildMember").mockRejectedValue(new Error("Discord API error"));
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      const response = await liveTrackerDO.fetch(createSubstitutionRequest("player1", "newplayer"));

      expect(response.status).toBe(500);
      const text = await response.text();
      expect(text).toBe("Internal Server Error");
    });

    it("handles multiple substitutions for same team", async () => {
      const trackerState = createTrackerStateWithPlayer("player1");
      storageGetSpy.mockResolvedValue(trackerState);

      const newPlayer1 = createTestPlayer("newplayer1", "newplayer1", "0003", "New Player 1");
      vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(newPlayer1);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      await liveTrackerDO.fetch(createSubstitutionRequest("player1", "newplayer1"));

      const updatedState = Preconditions.checkExists(storagePutSpy.mock.calls[0]?.[1]);
      storageGetSpy.mockResolvedValue(updatedState);

      const newPlayer2 = createTestPlayer("newplayer2", "newplayer2", "0004", "New Player 2");
      vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(newPlayer2);

      await liveTrackerDO.fetch(createSubstitutionRequest("newplayer1", "newplayer2"));

      const finalState = Preconditions.checkExists(storagePutSpy.mock.calls[1]?.[1]);
      expect(finalState.teams[0]?.playerIds).toEqual(["newplayer2"]);
      expect(finalState.substitutions).toHaveLength(2);
      expect(finalState.substitutions[0]?.playerOutId).toBe("player1");
      expect(finalState.substitutions[0]?.playerInId).toBe("newplayer1");
      expect(finalState.substitutions[1]?.playerOutId).toBe("newplayer1");
      expect(finalState.substitutions[1]?.playerInId).toBe("newplayer2");
    });

    it("maintains team structure integrity after substitution", async () => {
      const trackerState = createTrackerStateWithPlayer("player1");
      storageGetSpy.mockResolvedValue(trackerState);

      const newPlayer = createTestPlayer("newplayer", "newplayer", "0003", "New Player");
      vi.spyOn(services.discordService, "getGuildMember").mockResolvedValue(newPlayer);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      await liveTrackerDO.fetch(createSubstitutionRequest("player1", "newplayer"));

      const savedState = Preconditions.checkExists(storagePutSpy.mock.calls[0]?.[1]);
      expect(savedState.teams).toHaveLength(2);
      expect(savedState.teams[0]?.name).toBe("Team Alpha");
      expect(savedState.teams[0]?.playerIds).toHaveLength(1);
      expect(savedState.teams[1]?.name).toBe("Team Beta");
      expect(savedState.teams[1]?.playerIds).toHaveLength(1);
    });
  });

  describe("substitution + alarm integration", () => {
    it("processes matches correctly after substitution occurs", async () => {
      const eightPlayerSetup = createEightPlayerSetup();
      const trackerState = createAlarmTestTrackerState({
        // Update to match the mock data (2 teams, 8 players)
        ...eightPlayerSetup,
        substitutions: [
          {
            playerOutId: "oldplayer",
            playerInId: "user1",
            teamIndex: 0,
            teamName: "Team 1",
            timestamp: new Date(Date.now() - 60000).toISOString(),
          },
        ],
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");

      await liveTrackerDO.alarm();

      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          substitutions: expect.arrayContaining([
            expect.objectContaining({
              playerOutId: "oldplayer",
              playerInId: "user1",
            }) as LiveTrackerState["substitutions"][number],
          ]) as LiveTrackerState["substitutions"],
          discoveredMatches: expect.objectContaining({
            "9535b946-f30c-4a43-b852-000000slayer": expect.any(Object) as LiveTrackerState["discoveredMatches"][string],
          }) as LiveTrackerState["discoveredMatches"],
        }),
      );
    });

    it("maintains match history when substitution happens between alarms", async () => {
      const existingMatches = {
        "pre-sub-match": aMatchSummaryWith({
          matchId: "pre-sub-match",
          gameTypeAndMap: "CTF: Catalyst",
          gameType: "CTF",
          gameMap: "Catalyst",
          duration: "8m 45s",
          gameScore: "3:2",
          endTime: new Date("2024-01-01T10:00:00.000Z").toISOString(),
        }),
      };

      const eightPlayerSetup = createEightPlayerSetup();
      const trackerState = createAlarmTestTrackerState({
        // Update to match the mock data (2 teams, 8 players)
        ...eightPlayerSetup,
        discoveredMatches: existingMatches,
        matchIds: ["pre-sub-match"],
        substitutions: [
          {
            playerOutId: "oldplayer",
            playerInId: "newplayer",
            teamIndex: 0,
            teamName: "Team 1",
            timestamp: new Date().toISOString(),
          },
        ],
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const newMatches = [Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"))];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(newMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:1");

      await liveTrackerDO.alarm();

      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          discoveredMatches: expect.objectContaining({
            "pre-sub-match": expect.any(Object) as LiveTrackerState["discoveredMatches"][string],
            "d81554d7-ddfe-44da-a6cb-000000000ctf": expect.any(Object) as LiveTrackerState["discoveredMatches"][string],
          }) as LiveTrackerState["discoveredMatches"],
          substitutions: expect.arrayContaining([
            expect.objectContaining({
              playerOutId: "oldplayer",
              playerInId: "newplayer",
            }) as LiveTrackerState["substitutions"][number],
          ]) as LiveTrackerState["substitutions"],
        }),
      );
    });

    it("updates message when substitution count changes", async () => {
      const trackerState = createAlarmTestTrackerState({
        lastMessageState: {
          matchCount: 0,
          substitutionCount: 0,
        },
        substitutions: [
          {
            playerOutId: "oldplayer",
            playerInId: "newplayer",
            teamIndex: 0,
            teamName: "Team Alpha",
            timestamp: new Date().toISOString(),
          },
        ],
      });
      storageGetSpy.mockResolvedValue(trackerState);

      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

      const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue({
        ...apiMessage,
        id: "new-message-id",
      });
      const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue(undefined);

      await liveTrackerDO.alarm();

      expect(createMessageSpy).toHaveBeenCalled();
      expect(deleteMessageSpy).toHaveBeenCalled();
      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          lastMessageState: {
            matchCount: 0,
            substitutionCount: 1,
          } satisfies LiveTrackerState["lastMessageState"],
        }),
      );
    });

    it("uses current team playerIds for filtering after substitution", async () => {
      const trackerState = createAlarmTestTrackerState({
        players: {
          originalPlayer: createTestPlayer("originalPlayer", "original", "0001", "Original Player"),
          newPlayer: createTestPlayer("newPlayer", "new", "0002", "New Player"),
          unchangedPlayer: createTestPlayer("unchangedPlayer", "unchanged", "0003", "Unchanged Player"),
        },
        teams: [
          {
            name: "Team Alpha",
            playerIds: ["newPlayer"],
          },
          {
            name: "Team Beta",
            playerIds: ["unchangedPlayer"],
          },
        ],
        substitutions: [
          {
            playerOutId: "originalPlayer",
            playerInId: "newPlayer",
            teamIndex: 0,
            teamName: "Team Alpha",
            timestamp: new Date().toISOString(),
          },
        ],
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const getSeriesFromDiscordQueueSpy = vi
        .spyOn(services.haloService, "getSeriesFromDiscordQueue")
        .mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      await liveTrackerDO.alarm();

      expect(getSeriesFromDiscordQueueSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          teams: [
            [
              expect.objectContaining({
                id: "newPlayer",
                username: "new",
                globalName: "New Player",
                guildNickname: null,
              }),
            ],
            [
              expect.objectContaining({
                id: "unchangedPlayer",
                username: "unchanged",
                globalName: "Unchanged Player",
                guildNickname: null,
              }),
            ],
          ],
        }),
        true,
        { bypassHistoryCache: false },
      );
    });
  });

  describe("Refresh Lock Mechanism", () => {
    it.each(["success", "failure"])(
      "reschedules alarms during a long completion and resumes polling after %s",
      async (outcome) => {
        let storedState = createAlarmTestTrackerState();
        storageGetSpy.mockImplementation(async (key) =>
          Promise.resolve(key === "trackerState" ? structuredClone(storedState) : null),
        );
        storagePutSpy.mockImplementation(async (key, value) => {
          if (key === "trackerState") {
            storedState = structuredClone(value);
          }
          await Promise.resolve();
        });
        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        const started = Promise.withResolvers<boolean>();
        const release = Promise.withResolvers<boolean>();
        const seriesSpy = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue");
        seriesSpy.mockImplementationOnce(async () => {
          started.resolve(true);
          await release.promise;
          if (outcome === "failure") {
            throw new Error("Completion lookup failed");
          }
          return [];
        });
        seriesSpy.mockResolvedValue([]);

        const completion = liveTrackerDO.fetch(
          new Request("http://do/refresh", { method: "POST", body: JSON.stringify({ matchCompleted: true }) }),
        );
        await started.promise;
        vi.advanceTimersByTime(61000);
        await liveTrackerDO.alarm();

        expect(seriesSpy).toHaveBeenCalledTimes(1);
        expect(storageSetAlarmSpy).toHaveBeenCalledOnce();
        expect(storageSetAlarmSpy).toHaveBeenCalledWith(expect.any(Number));
        expect(Number(storageSetAlarmSpy.mock.calls[0]?.[0])).toBeGreaterThan(Date.now());

        release.resolve(true);
        expect((await completion).status).toBe(outcome === "success" ? 200 : 500);
        await liveTrackerDO.alarm();

        expect(seriesSpy).toHaveBeenCalledTimes(2);
        expect(seriesSpy).toHaveBeenLastCalledWith(expect.anything(), true, { bypassHistoryCache: false });
      },
    );

    it.each(["alarm", "manual"])("waits for an in-flight %s before performing the completion lookup", async (kind) => {
      let storedState = createAlarmTestTrackerState();
      const completionRead = Promise.withResolvers<boolean>();
      let expectingCompletion = false;
      storageGetSpy.mockImplementation(async (key) => {
        if (key === "trackerState" && expectingCompletion) {
          completionRead.resolve(true);
        }
        return Promise.resolve(key === "trackerState" ? structuredClone(storedState) : null);
      });
      storagePutSpy.mockImplementation(async (key, value) => {
        if (key === "trackerState") {
          storedState = structuredClone(value);
        }
        await Promise.resolve();
      });
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      const started = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<boolean>();
      const seriesSpy = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue");
      seriesSpy.mockImplementationOnce(async () => {
        started.resolve(true);
        await release.promise;
        return [];
      });
      seriesSpy.mockResolvedValue([]);

      const earlier =
        kind === "alarm"
          ? liveTrackerDO.alarm()
          : liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));
      await started.promise;
      expectingCompletion = true;
      const completion = liveTrackerDO.fetch(
        new Request("http://do/refresh", { method: "POST", body: JSON.stringify({ matchCompleted: true }) }),
      );
      await completionRead.promise;
      expect(seriesSpy).toHaveBeenCalledTimes(1);
      const competing = await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));
      expect(competing.status).toBe(409);
      release.resolve(true);
      await earlier;
      const response = await completion;

      expect(response.status).toBe(200);
      expect(seriesSpy).toHaveBeenCalledTimes(2);
      expect(seriesSpy).toHaveBeenLastCalledWith(expect.anything(), true, { bypassHistoryCache: true });
    });

    it("does not refresh a replacement session while completion waits for an old alarm", async () => {
      let persisted: LiveTrackerState | null = createAlarmTestTrackerState();
      const completionRead = Promise.withResolvers<boolean>();
      let expectingCompletion = false;
      storageGetSpy.mockImplementation(async (key) => {
        if (key === "trackerState" && expectingCompletion) {
          completionRead.resolve(true);
        }
        return Promise.resolve(key === "trackerState" ? structuredClone(persisted) : null);
      });
      storagePutSpy.mockImplementation(async (key, value) => {
        if (key === "trackerState") {
          persisted = structuredClone(value);
        }
        await Promise.resolve();
      });
      vi.spyOn(services.discordService, "updateDeferredReply").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      const started = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<boolean>();
      const seriesSpy = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue");
      seriesSpy.mockImplementationOnce(async () => {
        started.resolve(true);
        await release.promise;
        return [];
      });
      seriesSpy.mockResolvedValue([]);

      const alarm = liveTrackerDO.alarm();
      await started.promise;
      expectingCompletion = true;
      const completion = liveTrackerDO.fetch(
        new Request("http://do/refresh", { method: "POST", body: JSON.stringify({ matchCompleted: true }) }),
      );
      await completionRead.promise;
      vi.advanceTimersByTime(1);
      const replacement = await liveTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(createMockStartData()) }),
      );
      expect(replacement.status).toBe(200);
      const replacementState = structuredClone(persisted);
      release.resolve(true);
      await alarm;

      expect((await completion).status).toBe(409);
      expect(persisted).toEqual(replacementState);
      expect(seriesSpy.mock.calls.some(([, , options]) => options?.bypassHistoryCache === true)).toBe(false);
    });

    it("clears an orphaned refresh lock before completion", async () => {
      const state = createMockTrackerState();
      state.refreshInProgress = true;
      state.refreshStartedAt = new Date().toISOString();
      storageGetSpy.mockResolvedValue(state);
      const seriesSpy = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/refresh", { method: "POST", body: JSON.stringify({ matchCompleted: true }) }),
      );

      expect(response.status).toBe(200);
      expect(seriesSpy).toHaveBeenCalledWith(expect.anything(), true, { bypassHistoryCache: true });
    });

    it("does not report success when the session is replaced during the completion lookup", async () => {
      let persisted: LiveTrackerState | null = createAlarmTestTrackerState();
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(key === "trackerState" ? structuredClone(persisted) : null),
      );
      storagePutSpy.mockImplementation(async (key, value) => {
        if (key === "trackerState") {
          persisted = structuredClone(value);
        }
        await Promise.resolve();
      });
      vi.spyOn(services.discordService, "updateDeferredReply").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      const started = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<boolean>();
      const seriesSpy = vi.spyOn(services.haloService, "getSeriesFromDiscordQueue");
      seriesSpy.mockImplementationOnce(async () => {
        started.resolve(true);
        await release.promise;
        return [];
      });
      seriesSpy.mockResolvedValue([]);

      const completion = liveTrackerDO.fetch(
        new Request("http://do/refresh", { method: "POST", body: JSON.stringify({ matchCompleted: true }) }),
      );
      await started.promise;
      vi.advanceTimersByTime(1);
      const replacement = await liveTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(createMockStartData()) }),
      );
      expect(replacement.status).toBe(200);
      const replacementState = structuredClone(persisted);
      release.resolve(true);

      expect((await completion).status).toBe(500);
      expect(persisted).toEqual(replacementState);
    });

    describe("handleRefresh() lock behavior", () => {
      it("prevents concurrent refresh requests", async () => {
        // Create state with lock already set
        const trackerState = createMockTrackerState();
        trackerState.refreshInProgress = true;
        trackerState.refreshStartedAt = new Date().toISOString();
        storageGetSpy.mockResolvedValue(trackerState);

        const response = await liveTrackerDO.fetch(
          new Request("http://do/refresh", {
            method: "POST",
            body: JSON.stringify({ matchCompleted: false }),
          }),
        );

        // Should return 409 conflict
        expect(response.status).toBe(409);
        const body = await response.json<{ error: string; success: boolean; message: string }>();
        expect(body.error).toBe("in_progress");
        expect(body.success).toBe(false);
      });

      it("clears stale refresh lock after timeout", async () => {
        // Create state with stale lock (started 2 minutes ago, timeout is 1 minute)
        const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000);
        const trackerState = createMockTrackerState();
        trackerState.refreshInProgress = true;
        trackerState.refreshStartedAt = twoMinutesAgo.toISOString();
        storageGetSpy.mockResolvedValue(trackerState);

        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

        const response = await liveTrackerDO.fetch(
          new Request("http://do/refresh", {
            method: "POST",
            body: JSON.stringify({ matchCompleted: false }),
          }),
        );

        // Should clear stale lock and proceed with refresh
        expect(response.status).toBe(200);
      });

      it("bypasses cooldown when match completes", async () => {
        const trackerState = createMockTrackerState();
        trackerState.lastRefreshAttempt = new Date().toISOString(); // Recent refresh
        storageGetSpy.mockResolvedValue(trackerState);

        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

        const response = await liveTrackerDO.fetch(
          new Request("http://do/refresh", {
            method: "POST",
            body: JSON.stringify({ matchCompleted: true }),
          }),
        );

        expect(response.status).toBe(200);
      });

      it("clears lock in finally block even on error", async () => {
        const trackerState = createMockTrackerState();
        storageGetSpy.mockResolvedValue(trackerState);

        // Force an error during execution
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockRejectedValue(new Error("API Error"));

        const response = await liveTrackerDO.fetch(
          new Request("http://do/refresh", {
            method: "POST",
            body: JSON.stringify({ matchCompleted: false }),
          }),
        );

        // Should handle error gracefully
        expect(response.status).toBe(500);

        // Verify that setState was called to clear the lock (in finally block)
        const setStateCalls = storagePutSpy.mock.calls;
        const [lastCall] = setStateCalls.slice(-1);
        if (lastCall != null) {
          const [, savedState] = lastCall;
          expect(savedState.refreshInProgress).toBe(false);
          expect(savedState.refreshStartedAt).toBeUndefined();
        }
      });
    });

    describe("alarm() lock behavior", () => {
      it("skips execution when refresh is in progress", async () => {
        // State with active refresh lock
        const trackerState = createMockTrackerState();
        trackerState.refreshInProgress = true;
        trackerState.refreshStartedAt = new Date().toISOString();
        storageGetSpy.mockResolvedValue(trackerState);

        await liveTrackerDO.alarm();

        // Alarm should reschedule without executing update
        expect(storageSetAlarmSpy).toHaveBeenCalled();

        // Should NOT have called Discord service to update message
        const editMessageSpy = vi.spyOn(services.discordService, "editMessage");
        expect(editMessageSpy).not.toHaveBeenCalled();
      });

      it("clears stale lock and proceeds with alarm execution", async () => {
        // State with stale lock (2 minutes old)
        const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000);
        const trackerState = createMockTrackerState();
        trackerState.refreshInProgress = true;
        trackerState.refreshStartedAt = twoMinutesAgo.toISOString();
        storageGetSpy.mockResolvedValue(trackerState);

        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

        await liveTrackerDO.alarm();

        // Should clear stale lock and execute update
        const editMessageSpy = vi.spyOn(services.discordService, "editMessage");
        expect(editMessageSpy).toHaveBeenCalled();
      });

      it("sets lock before executing update", async () => {
        const trackerState = createMockTrackerState();
        storageGetSpy.mockResolvedValue(trackerState);

        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

        await liveTrackerDO.alarm();

        // Verify lock was set and then cleared across all setState calls
        const setStateCalls = storagePutSpy.mock.calls;
        expect(setStateCalls.length).toBeGreaterThanOrEqual(2); // At least 2: set lock, clear lock

        // Find a call where lock was set (should be before the final call)
        const callsWithLockSet = setStateCalls.filter((call) => {
          const [key, value] = call;
          if (key !== "trackerState") {
            return false;
          }
          const state = value;
          return state.refreshInProgress === true;
        });

        expect(callsWithLockSet.length).toBeGreaterThan(0);

        // Verify last call clears the lock
        const [lastCall] = setStateCalls.slice(-1);
        if (lastCall == null) {
          throw new Error("Expected at least one setState call");
        }
        const [lastKey, lastValue] = lastCall;
        expect(lastKey).toBe("trackerState");
        const lastState = lastValue;
        expect(lastState.refreshInProgress).toBe(false);
        expect(lastState.refreshStartedAt).toBeUndefined();
      });

      it("clears lock in finally block after alarm execution", async () => {
        const trackerState = createMockTrackerState();
        storageGetSpy.mockResolvedValue(trackerState);

        vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

        await liveTrackerDO.alarm();

        // Verify lock was cleared (last setState call should clear lock)
        const setStateCalls = storagePutSpy.mock.calls;
        const [lastCall] = setStateCalls.slice(-1);
        if (lastCall != null) {
          const [, savedState] = lastCall;
          expect(savedState.refreshInProgress).toBe(false);
          expect(savedState.refreshStartedAt).toBeUndefined();
        }
      });

      it("clears lock even when Discord API fails", async () => {
        const trackerState = createMockTrackerState();
        storageGetSpy.mockResolvedValue(trackerState);

        vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");

        // Force Discord API error
        vi.spyOn(services.discordService, "editMessage").mockRejectedValue(
          new DiscordError(500, { message: "Internal Server Error", code: 0 }),
        );

        await liveTrackerDO.alarm();

        // Verify lock was still cleared despite error
        const setStateCalls = storagePutSpy.mock.calls;
        const [lastCall] = setStateCalls.slice(-1);
        if (lastCall != null) {
          const [, savedState] = lastCall;
          expect(savedState.refreshInProgress).toBe(false);
          expect(savedState.refreshStartedAt).toBeUndefined();
        }
      });
    });

    describe("Mutual exclusion between alarm and refresh", () => {
      it("alarm respects active refresh lock", async () => {
        // State showing refresh started 10 seconds ago (not stale)
        const tenSecondsAgo = new Date(Date.now() - 10 * 1000);
        const trackerState = createMockTrackerState();
        trackerState.refreshInProgress = true;
        trackerState.refreshStartedAt = tenSecondsAgo.toISOString();
        storageGetSpy.mockResolvedValue(trackerState);

        await liveTrackerDO.alarm();

        // Alarm should NOT update message
        const editMessageSpy = vi.spyOn(services.discordService, "editMessage");
        expect(editMessageSpy).not.toHaveBeenCalled();

        // Alarm should reschedule itself
        expect(storageSetAlarmSpy).toHaveBeenCalled();
      });

      it("refresh returns 409 when alarm is executing", async () => {
        // State with refresh lock set by alarm (30 seconds ago, not stale)
        const thirtySecondsAgo = new Date(Date.now() - 30 * 1000);
        const trackerState = createMockTrackerState();
        trackerState.refreshInProgress = true;
        trackerState.refreshStartedAt = thirtySecondsAgo.toISOString();
        storageGetSpy.mockResolvedValue(trackerState);

        const response = await liveTrackerDO.fetch(
          new Request("http://do/refresh", {
            method: "POST",
            body: JSON.stringify({ matchCompleted: false }),
          }),
        );

        expect(response.status).toBe(409);
        const body = await response.json<{ error: string }>();
        expect(body.error).toBe("in_progress");
      });
    });
  });

  describe("player matches cache lifecycle", () => {
    it("clears both in-memory caches before each series fetch so a warm DO instance does not miss newly completed matches", async () => {
      const trackerState = aFakeStateWith({
        status: "active",
        isPaused: false,
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const clearPlayerMatchesCacheSpy = vi.spyOn(services.haloService, "clearPlayerMatchesCache");
      const clearUserCacheSpy = vi.spyOn(services.haloService, "clearUserCache");
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      await liveTrackerDO.alarm();

      expect(clearPlayerMatchesCacheSpy).toHaveBeenCalledOnce();
      expect(clearUserCacheSpy).toHaveBeenCalledOnce();
    });

    it("clears both caches on every alarm cycle for deterministic warm DO state", async () => {
      const baseState = aFakeStateWith({ status: "active", isPaused: false });
      // Return a fresh copy on each getState() so the second alarm is not
      // blocked by the stale-lock guard (refreshInProgress mutated on the same ref).
      storageGetSpy.mockImplementation(async () => Promise.resolve({ ...baseState }));

      const clearPlayerMatchesCacheSpy = vi.spyOn(services.haloService, "clearPlayerMatchesCache");
      const clearUserCacheSpy = vi.spyOn(services.haloService, "clearUserCache");
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      await liveTrackerDO.alarm();
      await liveTrackerDO.alarm();

      expect(clearPlayerMatchesCacheSpy).toHaveBeenCalledTimes(2);
      expect(clearUserCacheSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe("KV Storage Integration", () => {
    it("saves newly discovered matches to KV storage during alarm", async () => {
      const eightPlayerSetup = createEightPlayerSetup();
      const trackerState = createAlarmTestTrackerState({
        ...eightPlayerSetup,
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const mockMatches = [
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
      ];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:0");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      const kvPutSpy = vi.spyOn(env.APP_DATA, "put");

      await liveTrackerDO.alarm();

      expect(kvPutSpy).toHaveBeenCalledWith(
        "live-tracker-match:9535b946-f30c-4a43-b852-000000slayer",
        expect.any(String),
        { expirationTtl: 86400 },
      );
      expect(kvPutSpy).toHaveBeenCalledWith(
        "live-tracker-match:d81554d7-ddfe-44da-a6cb-000000000ctf",
        expect.any(String),
        { expirationTtl: 86400 },
      );

      const firstCallData = kvPutSpy.mock.calls[0]?.[1];
      if (typeof firstCallData === "string") {
        const parsedMatch = JSON.parse(firstCallData) as (typeof mockMatches)[number];
        expect(parsedMatch).toHaveProperty("MatchId");
        expect(parsedMatch.MatchId).toBe("9535b946-f30c-4a43-b852-000000slayer");
      }
    });

    it("stores match IDs in state instead of full match data", async () => {
      const eightPlayerSetup = createEightPlayerSetup();
      const trackerState = createAlarmTestTrackerState({
        ...eightPlayerSetup,
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      await liveTrackerDO.alarm();

      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          matchIds: expect.arrayContaining(["9535b946-f30c-4a43-b852-000000slayer"]) as string[],
        }),
      );

      const storedState = storagePutSpy.mock.calls[0]?.[1];
      expect(storedState).toBeDefined();
      expect(storedState?.matchIds).toHaveLength(1);
    });

    it("loads matches from KV when calculating series scores", async () => {
      const mockMatch = getMatchStats("9535b946-f30c-4a43-b852-000000slayer");
      if (!mockMatch) {
        throw new Error("Test setup error: match not found");
      }

      const trackerState = createAlarmTestTrackerState({
        matchIds: ["9535b946-f30c-4a43-b852-000000slayer"],
        discoveredMatches: {
          "9535b946-f30c-4a43-b852-000000slayer": aMatchSummaryWith({
            matchId: "9535b946-f30c-4a43-b852-000000slayer",
          }),
        },
      });
      storageGetSpy.mockResolvedValue(trackerState);

      // KV.get with "json" parameter returns parsed object, not string
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockResolvedValue(mockMatch);
      const getSeriesScoreSpy = vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      await liveTrackerDO.alarm();

      expect(kvGetSpy).toHaveBeenCalledWith("live-tracker-match:9535b946-f30c-4a43-b852-000000slayer", "json");
      expect(getSeriesScoreSpy).toHaveBeenCalled();

      const [seriesScoreCall] = getSeriesScoreSpy.mock.calls;
      expect(seriesScoreCall?.[0]).toHaveLength(1);
      expect(seriesScoreCall?.[0]?.[0]).toMatchObject({
        MatchId: "9535b946-f30c-4a43-b852-000000slayer",
      });
    });

    it("marks the series score unavailable when only part of its KV history remains", async () => {
      const retained = Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"));
      const trackerState = createAlarmTestTrackerState({
        matchIds: [retained.MatchId, "expired-match-id"],
        discoveredMatches: {
          "expired-match-id": aMatchSummaryWith({
            matchId: "expired-match-id",
          }),
        },
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation(async (key: string) =>
        Promise.resolve(key === `live-tracker-match:${retained.MatchId}` ? retained : null),
      );
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      const scoreSpy = vi.spyOn(services.haloService, "getSeriesScore");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      await liveTrackerDO.alarm();

      expect(storagePutSpy).toHaveBeenCalled();
      const updatedState = storagePutSpy.mock.calls[0]?.[1];
      expect(updatedState?.seriesScore).toBeNull();
      expect(scoreSpy).not.toHaveBeenCalled();
    });

    it("loads matches from KV for series data endpoint", async () => {
      const mockMatch = getMatchStats("9535b946-f30c-4a43-b852-000000slayer");
      if (!mockMatch) {
        throw new Error("Test setup error: match not found");
      }

      const trackerState = createMockTrackerState();
      trackerState.teams = [
        { name: " \t ", playerIds: ["player1"] },
        { name: "Configured Cobra", playerIds: ["player2"] },
      ];
      trackerState.substitutions = [
        {
          playerOutId: "player2",
          playerInId: "player3",
          teamIndex: 0,
          teamName: "",
          timestamp: "2024-01-01T00:30:00Z",
        },
        {
          playerOutId: "player1",
          playerInId: "player4",
          teamIndex: 1,
          teamName: "Original team name",
          timestamp: "2024-01-01T00:45:00Z",
        },
      ];
      trackerState.matchIds = ["9535b946-f30c-4a43-b852-000000slayer"];
      trackerState.discoveredMatches = {
        "9535b946-f30c-4a43-b852-000000slayer": aMatchSummaryWith({ matchId: "9535b946-f30c-4a43-b852-000000slayer" }),
      };
      storageGetSpy.mockResolvedValue(trackerState);

      // KV.get with "json" returns parsed object
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockResolvedValue(mockMatch);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);

      const response = await liveTrackerDO.fetch(new Request("http://do/series-data", { method: "GET" }));

      expect(response.status).toBe(200);
      expect(kvGetSpy).toHaveBeenCalledWith("live-tracker-match:9535b946-f30c-4a43-b852-000000slayer", "json");

      const data = await response.json<{
        rawMatches: (typeof mockMatch)[];
        teams: { name: string; playerIds: string[] }[];
        substitutions: { teamName: string; teamIndex: number }[];
      }>();
      expect(data).toHaveProperty("rawMatches");
      expect(data.rawMatches).toHaveLength(1);
      expect(data.rawMatches).toContainEqual(
        expect.objectContaining({ MatchId: "9535b946-f30c-4a43-b852-000000slayer" }),
      );
      expect(data.teams.map((team) => team.name)).toEqual(["Eagle", "Configured Cobra"]);
      expect(data.substitutions).toMatchObject([
        { teamIndex: 0, teamName: "Eagle" },
        { teamIndex: 1, teamName: "Original team name" },
      ]);
    });

    it("continues operation when KV put fails", async () => {
      const eightPlayerSetup = createEightPlayerSetup();
      const trackerState = createAlarmTestTrackerState({
        ...eightPlayerSetup,
      });
      storageGetSpy.mockResolvedValue(trackerState);

      const mockMatches = [Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer"))];
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue(mockMatches);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("1:0");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      const kvPutSpy = vi.spyOn(env.APP_DATA, "put").mockRejectedValue(new Error("KV storage full"));

      // Alarm catches KV errors internally and increments error counter
      await liveTrackerDO.alarm();

      expect(kvPutSpy).toHaveBeenCalled();
      expect(storagePutSpy).toHaveBeenCalledWith(
        "trackerState",
        expect.objectContaining({
          errorState: expect.objectContaining({
            consecutiveErrors: 1,
          }) as LiveTrackerState["errorState"],
        }),
      );
      expect(storageSetAlarmSpy).toHaveBeenCalled();
    });

    it("uses KV stored matches for pause handler series score", async () => {
      const mockMatch1 = getMatchStats("9535b946-f30c-4a43-b852-000000slayer");
      const mockMatch2 = getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf");
      if (!mockMatch1 || !mockMatch2) {
        throw new Error("Test setup error: matches not found");
      }

      const trackerState = createMockTrackerStateWithMatches();
      trackerState.status = "active";
      storageGetSpy.mockResolvedValue(trackerState);

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation(async (key) => {
        if (key === "live-tracker-match:match1") {
          return Promise.resolve(mockMatch1);
        }
        if (key === "live-tracker-match:match2") {
          return Promise.resolve(mockMatch2);
        }
        return Promise.resolve(null);
      });

      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      const getSeriesScoreSpy = vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("2:0");

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));

      expect(response.status).toBe(200);
      expect(getSeriesScoreSpy).toHaveBeenCalled();

      const [seriesScoreCall] = getSeriesScoreSpy.mock.calls;
      expect(seriesScoreCall?.[0]).toHaveLength(2);
    });
  });

  describe("handleWebSocket()", () => {
    it("returns 426 when upgrade header is missing", async () => {
      const response = await liveTrackerDO.fetch(new Request("http://do/websocket", { method: "GET" }));

      expect(response.status).toBe(426);
    });

    it("returns 404 when no tracker state exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/websocket", { headers: { Upgrade: "websocket" } }),
      );

      expect(response.status).toBe(404);
    });

    it("delegates upgrade to webSocketAdapter with initial state message", async () => {
      const trackerState = aFakeStateWith();
      storageGetSpy.mockResolvedValue(trackerState);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);

      const response = await liveTrackerDO.fetch(
        new Request("http://do/websocket", { headers: { Upgrade: "websocket" } }),
      );

      expect(response.headers.get("x-fake-upgrade")).toBe("websocket");
      expect(fakeWebSocketAdapter.initialMessages).toHaveLength(1);
      const [initialMessage] = fakeWebSocketAdapter.initialMessages;
      expect(initialMessage).toBeDefined();
      const parsed = tryParseLiveTrackerMessage(Preconditions.checkExists(initialMessage));
      expect(parsed?.type).toBe("state");
      expect(parsed?.data.seriesStartedAt).toBe(trackerState.startTime);
    });

    it.each(["", "?format=condensed"])("rejects an upgrade that finishes during disposal (%s)", async (query) => {
      storageGetSpy.mockResolvedValue(aFakeStateWith({ status: "active" }));
      const socket = aFakeWebSocket();
      configureWebSocketRecipients([socket], []);
      const initialStarted = Promise.withResolvers<boolean>();
      const finalStarted = Promise.withResolvers<boolean>();
      const initialGuild = Promise.withResolvers<typeof guild>();
      const finalGuild = Promise.withResolvers<typeof guild>();
      vi.spyOn(services.discordService, "getGuild")
        .mockImplementationOnce(async () => {
          initialStarted.resolve(true);
          return initialGuild.promise;
        })
        .mockImplementationOnce(async () => {
          finalStarted.resolve(true);
          return finalGuild.promise;
        });

      const upgrade = liveTrackerDO.fetch(
        new Request(`http://do/websocket${query}`, { headers: { Upgrade: "websocket" } }),
      );
      await initialStarted.promise;
      const stop = liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));
      await finalStarted.promise;
      initialGuild.resolve(guild);
      const response = await upgrade;
      const closesBeforeFinal = fakeWebSocketAdapter.closes.length;
      finalGuild.resolve(guild);
      await stop;
      expect(response.status).toBe(404);
      expect(fakeWebSocketAdapter.initialMessages).toHaveLength(0);
      expect(closesBeforeFinal).toBe(0);
      expect(tryParseLiveTrackerMessage(messageBroadcastTo(socket))?.data.status).toBe("stopped");
      expect(fakeWebSocketAdapter.closes).toHaveLength(1);
    });

    it.each(["?format=legacy", "?format=", "?format=condensed&format=condensed"])(
      "rejects an invalid supplied format (%s)",
      async (query) => {
        const response = await liveTrackerDO.fetch(
          new Request(`http://do/websocket${query}`, { headers: { Upgrade: "websocket" } }),
        );

        expect(response.status).toBe(400);
        expect(await response.text()).toContain("Invalid WebSocket format");
        expect(fakeWebSocketAdapter.initialMessages).toHaveLength(0);
      },
    );

    it("sends a compact initial snapshot without raw matches and keeps a smaller synthetic frame", async () => {
      const matchId = "9535b946-f30c-4a43-b852-000000slayer";
      const match = Preconditions.checkExists(getMatchStats(matchId));
      const trackerState = aFakeStateWith({
        matchIds: [matchId],
        discoveredMatches: {
          [matchId]: aMatchSummaryWith({
            matchId,
            gameInfo: {
              mapAssetId: match.MatchInfo.MapVariant.AssetId,
              mapVersionId: match.MatchInfo.MapVariant.VersionId,
              gameVariantCategory: match.MatchInfo.GameVariantCategory,
            },
          }),
        },
      });
      storageGetSpy.mockImplementation(
        async (key) => await Promise.resolve(key === "trackerState" ? trackerState : null),
      );
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockResolvedValue(match);

      await liveTrackerDO.fetch(new Request("http://do/websocket", { headers: { Upgrade: "websocket" } }));
      await liveTrackerDO.fetch(
        new Request("http://do/websocket?format=condensed", { headers: { Upgrade: "websocket" } }),
      );

      const [legacyMessage, condensedMessage] = fakeWebSocketAdapter.initialMessages;
      const legacy = Preconditions.checkExists(tryParseLiveTrackerMessage(Preconditions.checkExists(legacyMessage)));
      const condensed = Preconditions.checkExists(
        tryParseLiveTrackerMessage(Preconditions.checkExists(condensedMessage)),
      );
      expect(legacy.type).toBe("state");
      expect(legacy.data.rawMatches).toEqual({ [matchId]: match });
      expect(condensed.type).toBe("state");
      expect(condensed.data.rawMatches).toEqual({});
      expect(fakeWebSocketAdapter.acceptedTags).toEqual([undefined, ["live-tracker:format:condensed"]]);
      expect(kvGetSpy).toHaveBeenCalledTimes(2);
      const legacyBytes = new TextEncoder().encode(legacyMessage ?? "").byteLength;
      const condensedBytes = new TextEncoder().encode(condensedMessage ?? "").byteLength;
      expect(legacyBytes - condensedBytes).toBeGreaterThan(100);
    });

    it.each([
      "resolved",
      "blank team names",
      "equal team names",
      "missing match",
      "unlinked team",
      "misaligned configured rosters",
      "ambiguous continuity",
    ])("projects configured numeric scores in compact snapshots (%s)", async (scenario) => {
      const first = aFakeSeriesDetailMatchWith(0);
      const second = aFakeSeriesDetailMatchWith(1, true, true);
      second.MatchInfo.GameVariantCategory = GameVariantCategory.MultiplayerOddball;
      for (const team of second.Teams) {
        team.Stats.CoreStats.RoundsWon = team.TeamId === 7 ? 2 : 1;
      }
      if (scenario === "ambiguous continuity") {
        for (const player of second.Players) {
          player.PlayerId = player.LastTeamId === 7 ? "xuid(40)" : "xuid(41)";
        }
      }
      const context = aFakeConfiguredTeamContextWith();
      if (scenario === "blank team names") {
        for (const [teamIndex, team] of context.teams.entries()) {
          team.name = teamIndex === 0 ? "" : " \t ";
        }
      } else if (scenario === "equal team names") {
        for (const team of context.teams) {
          team.name = "Same team";
        }
      } else if (scenario === "misaligned configured rosters") {
        context.teams = [
          { name: "", playerIds: ["d4", "d1"] },
          { name: "", playerIds: ["d8", "d9"] },
        ];
      }
      const associations = Object.fromEntries(
        Object.entries(context.playersAssociationData).map(([id, value]) => [
          id,
          aFakePlayerAssociationDataWith({ discordId: id, xboxId: value.xboxId }),
        ]),
      );
      if (scenario === "unlinked team") {
        for (const id of Preconditions.checkExists(context.teams[0]).playerIds) {
          associations[id] = aFakePlayerAssociationDataWith({ discordId: id, xboxId: null });
        }
      }
      const matches = [first, second];
      const trackerState = aFakeStateWith({
        teams: context.teams,
        substitutions: context.substitutions.map((sub) => ({
          ...sub,
          timestamp: sub.timestamp ?? "2024-01-01T00:30:00Z",
          teamName: Preconditions.checkExists(context.teams[sub.teamIndex]).name,
        })),
        playersAssociationData: associations,
        matchIds: matches.map((match) => match.MatchId),
        discoveredMatches: Object.fromEntries(
          matches.map((match) => [match.MatchId, aMatchSummaryWith({ matchId: match.MatchId })]),
        ),
      });
      storageGetSpy.mockImplementation(
        async (key) => await Promise.resolve(key === "trackerState" ? trackerState : null),
      );
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation(
        async (key: string) =>
          await Promise.resolve(
            scenario === "missing match" && key.endsWith(second.MatchId)
              ? null
              : (matches.find((match) => key.endsWith(match.MatchId)) ?? null),
          ),
      );
      await liveTrackerDO.fetch(
        new Request("http://do/websocket?format=condensed", { headers: { Upgrade: "websocket" } }),
      );
      const message = Preconditions.checkExists(
        tryParseLiveTrackerMessage(Preconditions.checkExists(fakeWebSocketAdapter.initialMessages[0])),
      );
      expect(message.data.rawMatches).toEqual({});
      expect(message.data.teams.map((team) => team.name)).toEqual(
        scenario === "blank team names" || scenario === "misaligned configured rosters"
          ? ["Eagle", "Cobra"]
          : scenario === "equal team names"
            ? ["Same team", "Same team"]
            : ["Configured A", "Configured B"],
      );
      if (scenario === "blank team names") {
        expect(message.data.substitutions).toMatchObject([{ teamIndex: 1, teamName: "Cobra" }]);
      }
      expect(message.data.configuredScores).toEqual(
        scenario === "resolved" || scenario === "blank team names" || scenario === "equal team names"
          ? {
              seriesScore: [0, 2],
              matches: {
                [first.MatchId]: { gameScore: [40, 50], gameSubScore: null },
                [second.MatchId]: { gameScore: [2, 1], gameSubScore: [50, 40] },
              },
            }
          : null,
      );
    });

    it("restores gameInfo for compact legacy summaries only when the match remains in KV", async () => {
      const matchId = "9535b946-f30c-4a43-b852-000000slayer";
      const match = Preconditions.checkExists(getMatchStats(matchId));
      const trackerState = aFakeStateWith({
        discoveredMatches: { [matchId]: aMatchSummaryWith({ matchId }) },
      });
      storageGetSpy.mockImplementation(
        async (key) => await Promise.resolve(key === "trackerState" ? trackerState : null),
      );
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockResolvedValueOnce(match).mockResolvedValueOnce(null);

      await liveTrackerDO.fetch(
        new Request("http://do/websocket?format=condensed", { headers: { Upgrade: "websocket" } }),
      );
      await liveTrackerDO.fetch(
        new Request("http://do/websocket?format=condensed", { headers: { Upgrade: "websocket" } }),
      );

      const [availableMessage, missingMessage] = fakeWebSocketAdapter.initialMessages;
      const available = Preconditions.checkExists(
        tryParseLiveTrackerMessage(Preconditions.checkExists(availableMessage)),
      );
      const missing = Preconditions.checkExists(tryParseLiveTrackerMessage(Preconditions.checkExists(missingMessage)));
      expect(available.data.matchSummaries[0]?.gameInfo).toEqual({
        mapAssetId: match.MatchInfo.MapVariant.AssetId,
        mapVersionId: match.MatchInfo.MapVariant.VersionId,
        gameVariantCategory: match.MatchInfo.GameVariantCategory,
      });
      expect(missing.data.matchSummaries[0]).not.toHaveProperty("gameInfo");
      expect(available.data.rawMatches).toEqual({});
      expect(missing.data.rawMatches).toEqual({});
      expect(kvGetSpy).toHaveBeenCalledTimes(2);
    });

    it("includes confirmed maps in the initial WebSocket state", async () => {
      const trackerState = aFakeStateWith();
      const plannedMaps: LiveTrackerMap[] = [{ mode: "FFA Slayer", map: "Live Fire" }];
      storageGetSpy.mockImplementation(async (key) =>
        Promise.resolve(
          key === "trackerState" ? trackerState : key === "plannedMaps" ? { maps: plannedMaps, token: "token" } : null,
        ),
      );
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);

      await liveTrackerDO.fetch(new Request("http://do/websocket", { headers: { Upgrade: "websocket" } }));

      const [message] = fakeWebSocketAdapter.initialMessages;
      const parsed = JSON.parse(message ?? "") as { data: { plannedMaps: LiveTrackerMap[] } };
      expect(parsed.data.plannedMaps).toEqual(plannedMaps);
    });
  });

  describe("broadcastStateUpdate()", () => {
    it("broadcasts state to connected clients when state is saved", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);
      vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(fakeWebSocketAdapter.broadcasts.length).toBeGreaterThan(0);
      const lastBroadcast = fakeWebSocketAdapter.broadcasts.at(-1);
      expect(lastBroadcast).toBeDefined();
      const parsed = JSON.parse(lastBroadcast ?? "") as { type: string };
      expect(parsed.type).toBe("state");
    });

    it("skips broadcast when no clients are connected", async () => {
      const trackerState = createMockTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
      vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);

      await liveTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(fakeWebSocketAdapter.broadcasts).toHaveLength(0);
    });

    it("sends separate update snapshots to tagged and untagged hibernated sockets", async () => {
      const matchId = "9535b946-f30c-4a43-b852-000000slayer";
      const match = Preconditions.checkExists(getMatchStats(matchId));
      const trackerState = aFakeStateWith({ matchIds: [matchId] });
      storageGetSpy.mockImplementation(
        async (key) => await Promise.resolve(key === "trackerState" ? trackerState : null),
      );
      const condensedSocket = aFakeWebSocket();
      const legacySocket = aFakeWebSocket();
      const hibernatedUntaggedSocket = aFakeWebSocket();
      const sockets = [condensedSocket, legacySocket, hibernatedUntaggedSocket];
      configureWebSocketRecipients(sockets, [condensedSocket]);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      const appDataGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      appDataGetSpy.mockResolvedValue(match);

      await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));

      expect(fakeWebSocketAdapter.broadcastRecipients).toHaveLength(2);
      expect(fakeWebSocketAdapter.broadcastRecipients).toContainEqual([legacySocket, hibernatedUntaggedSocket]);
      expect(fakeWebSocketAdapter.broadcastRecipients).toContainEqual([condensedSocket]);
      const legacy = Preconditions.checkExists(tryParseLiveTrackerMessage(messageBroadcastTo(legacySocket)));
      const condensed = Preconditions.checkExists(tryParseLiveTrackerMessage(messageBroadcastTo(condensedSocket)));
      expect(legacy.data.rawMatches).toEqual({ [matchId]: match });
      expect(condensed.data.rawMatches).toEqual({});
    });

    it("keeps the legacy update when compact metadata lookup fails", async () => {
      const matchId = "legacy-summary";
      const trackerState = aFakeStateWith({
        discoveredMatches: { [matchId]: aMatchSummaryWith({ matchId }) },
      });
      storageGetSpy.mockImplementation(
        async (key) => await Promise.resolve(key === "trackerState" ? trackerState : null),
      );
      const condensedSocket = aFakeWebSocket();
      const legacySocket = aFakeWebSocket();
      configureWebSocketRecipients([condensedSocket, legacySocket], [condensedSocket]);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      vi.spyOn(env.APP_DATA, "get").mockRejectedValue(new Error("Compact summary KV unavailable"));

      const response = await liveTrackerDO.fetch(new Request("http://do/pause", { method: "POST" }));

      expect(response.status).toBe(500);
      expect(fakeWebSocketAdapter.broadcastRecipients).toEqual([[legacySocket]]);
      const [legacyMessage] = fakeWebSocketAdapter.broadcasts;
      const legacy = Preconditions.checkExists(tryParseLiveTrackerMessage(Preconditions.checkExists(legacyMessage)));
      expect(legacy.data.rawMatches).toEqual({});
    });
  });

  describe("dispose() WebSocket behaviour", () => {
    it("closes all sockets when tracker stops", async () => {
      const trackerState = aFakeStateWith({ status: "active" });
      storageGetSpy.mockResolvedValue(trackerState);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);

      await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));

      expect(fakeWebSocketAdapter.closes).toHaveLength(1);
      expect(fakeWebSocketAdapter.closes[0]).toEqual({ code: 1000, reason: "Tracker stopped" });
    });

    it("broadcasts final state before closing sockets on stop", async () => {
      const trackerState = aFakeStateWith({ status: "active" });
      storageGetSpy.mockResolvedValue(trackerState);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);

      await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));

      expect(fakeWebSocketAdapter.broadcasts).toHaveLength(1);
      const [broadcast] = fakeWebSocketAdapter.broadcasts;
      const parsed = JSON.parse(broadcast ?? "") as { type: string };
      expect(parsed.type).toBe("state");
    });

    it("broadcasts status=stopped in the final message even when tracker was active at dispose time", async () => {
      const trackerState = aFakeStateWith({ status: "active" });
      storageGetSpy.mockResolvedValue(trackerState);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);

      await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));

      const [broadcast] = fakeWebSocketAdapter.broadcasts;
      const parsed = tryParseLiveTrackerMessage(Preconditions.checkExists(broadcast));
      expect(parsed?.data.status).toBe("stopped");
      expect(parsed?.data.seriesStartedAt).toBe(trackerState.startTime);
    });

    it("sends separate final snapshots before closing compact and legacy sockets", async () => {
      const matchId = "9535b946-f30c-4a43-b852-000000slayer";
      const match = Preconditions.checkExists(getMatchStats(matchId));
      const trackerState = aFakeStateWith({ status: "active", matchIds: [matchId] });
      storageGetSpy.mockImplementation(
        async (key) => await Promise.resolve(key === "trackerState" ? trackerState : null),
      );
      const condensedSocket = aFakeWebSocket();
      const legacySocket = aFakeWebSocket();
      const sockets = [condensedSocket, legacySocket];
      configureWebSocketRecipients(sockets, [condensedSocket]);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);
      const appDataGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      appDataGetSpy.mockResolvedValue(match);

      await liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));

      expect(fakeWebSocketAdapter.actions.map((action) => action.type)).toEqual(["broadcast", "broadcast", "close"]);
      const legacy = Preconditions.checkExists(tryParseLiveTrackerMessage(messageBroadcastTo(legacySocket)));
      const condensed = Preconditions.checkExists(tryParseLiveTrackerMessage(messageBroadcastTo(condensedSocket)));
      expect(legacy.data.status).toBe("stopped");
      expect(condensed.data.status).toBe("stopped");
      expect(legacy.data.rawMatches).toEqual({ [matchId]: match });
      expect(condensed.data.rawMatches).toEqual({});
      expect(fakeWebSocketAdapter.broadcastRecipients).toContainEqual([legacySocket]);
      expect(fakeWebSocketAdapter.broadcastRecipients).toContainEqual([condensedSocket]);
    });

    it("delivers the compact final and waits to close when legacy KV loading fails", async () => {
      const matchId = "9535b946-f30c-4a43-b852-000000slayer";
      const trackerState = aFakeStateWith({
        status: "active",
        matchIds: [matchId],
        discoveredMatches: {
          [matchId]: aMatchSummaryWith({
            matchId,
            gameInfo: {
              mapAssetId: "map-asset",
              mapVersionId: "map-version",
              gameVariantCategory: 1,
            },
          }),
        },
      });
      storageGetSpy.mockImplementation(
        async (key) => await Promise.resolve(key === "trackerState" ? trackerState : null),
      );
      const condensedSocket = aFakeWebSocket();
      const legacySocket = aFakeWebSocket();
      configureWebSocketRecipients([condensedSocket, legacySocket], [condensedSocket]);
      let guildCalls = 0;
      let compactSerializationStarted = false;
      let releaseCompactSerialization: (() => void) | undefined;
      const compactSerialization = new Promise<void>((resolve) => {
        releaseCompactSerialization = resolve;
      });
      let releaseLegacyKvStarted: (() => void) | undefined;
      const legacyKvStarted = new Promise<void>((resolve) => {
        releaseLegacyKvStarted = resolve;
      });
      vi.spyOn(services.discordService, "getGuild").mockImplementation(async () => {
        guildCalls += 1;
        if (guildCalls === 2) {
          compactSerializationStarted = true;
          await compactSerialization;
        }
        return guild;
      });
      const appDataGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      appDataGetSpy.mockImplementation(async () => {
        Preconditions.checkExists(releaseLegacyKvStarted)();
        await Promise.resolve();
        throw new Error("Legacy match KV unavailable");
      });
      const warnSpy = vi.spyOn(services.logService, "warn");

      const stopResponse = liveTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));
      await legacyKvStarted;
      await Promise.resolve();
      const compactWasBuildingBeforeRelease = compactSerializationStarted;
      const closesBeforeRelease = fakeWebSocketAdapter.closes.length;
      Preconditions.checkExists(releaseCompactSerialization)();
      await stopResponse;

      expect(compactWasBuildingBeforeRelease).toBe(true);
      expect(closesBeforeRelease).toBe(0);
      expect(fakeWebSocketAdapter.actions.map((action) => action.type)).toEqual(["broadcast", "close"]);
      const [compactMessage] = fakeWebSocketAdapter.broadcasts;
      const compact = Preconditions.checkExists(tryParseLiveTrackerMessage(Preconditions.checkExists(compactMessage)));
      expect(compact.data.status).toBe("stopped");
      expect(compact.data.rawMatches).toEqual({});
      expect(fakeWebSocketAdapter.broadcastRecipients).toEqual([[condensedSocket]]);
      expect(warnSpy).toHaveBeenCalledWith("LiveTracker: Failed to build stop message state", expect.any(Map));
    });

    it("does not persist state after disposal when finally block runs", async () => {
      const trackerState = createAlarmTestTrackerState();
      storageGetSpy.mockResolvedValue(trackerState);
      const discordError = new DiscordError(404, { code: 10003, message: "Unknown channel" });
      vi.spyOn(services.haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getSeriesScore").mockReturnValue("0:0");
      vi.spyOn(services.discordService, "editMessage").mockRejectedValue(discordError);
      vi.spyOn(services.discordService, "getGuild").mockResolvedValue(guild);

      await liveTrackerDO.alarm();

      expect(trackerDeleteSpy).toHaveBeenCalled();
      const deleteCallIndex = storagePutSpy.mock.invocationCallOrder.findIndex(
        (order) => order > (trackerDeleteSpy.mock.invocationCallOrder[0] ?? 0),
      );
      expect(deleteCallIndex).toBe(-1);
    });
  });
});

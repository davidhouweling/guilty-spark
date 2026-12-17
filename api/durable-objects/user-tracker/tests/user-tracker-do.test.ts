import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock, MockInstance } from "vitest";
import { aTrackerWith } from "@guilty-spark/shared/contracts/individual-tracker/fakes/follow.fake";
import {
  userTrackerDirectoryMessageContract,
  userTrackerStatusContract,
  userTrackerViewStateContract,
} from "@guilty-spark/shared/contracts/durable-objects/user-tracker/management";
import { individualTrackerViewStateContract } from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/management";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { withStreamerViewSettingsDefaults } from "@guilty-spark/shared/individual-tracker/streamer-view-settings";
import { UserTrackerDO } from "../user-tracker-do";
import type { IndividualTrackerDO } from "../../individual-tracker/individual-tracker-do";
import {
  aFakeDurableObjectNamespaceWith,
  aFakeDurableObjectId,
  aFakeDurableObjectStateWith,
  aFakeDurableObjectStorageWith,
  aFakeWebSocket,
} from "../../../base/fakes/do.fake";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import { aFakeLogServiceWith } from "../../../services/log/fakes/log.fake";
import {
  aFakeIndividualTrackerDOWith,
  aFakeIndividualTrackerViewStateWith,
} from "../../individual-tracker/fakes/individual-tracker-do.fake";
import { aFakeIndividualTrackersRow } from "../../../services/database/fakes/database.fake";
import type { DatabaseService } from "../../../services/database/database";
import { installFakeServicesWith } from "../../../services/fakes/services";
import { aFakeWebSocketHibernationAdapter } from "../../../base/fakes/websocket-hibernation-adapter.fake";
import type { FakeWebSocketHibernationAdapter } from "../../../base/fakes/websocket-hibernation-adapter.fake";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    protected readonly ctx: DurableObjectState;
    protected readonly env: Env;

    constructor(ctx: DurableObjectState, env: Env) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const USER_TRACKER_STATE_KEY = "userTrackerState";

interface PersistentStateHarness {
  state: DurableObjectState & { storage: DurableObjectStorage };
  persistedStorage: Map<string, unknown>;
  setAlarmMock: Mock<DurableObjectStorage["setAlarm"]>;
  deleteAlarmMock: Mock<DurableObjectStorage["deleteAlarm"]>;
}

function aPersistentStateHarness(): PersistentStateHarness {
  const persistedStorage = new Map<string, unknown>();
  let alarmTime: number | null = null;
  const setAlarmMock = vi.fn<DurableObjectStorage["setAlarm"]>(async (scheduledTime) => {
    alarmTime = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
    return Promise.resolve();
  });
  const getAlarmMock = vi.fn<DurableObjectStorage["getAlarm"]>(async () => Promise.resolve(alarmTime));
  const deleteAlarmMock = vi.fn<DurableObjectStorage["deleteAlarm"]>(async () => {
    alarmTime = null;
    return Promise.resolve();
  });
  const storage = aFakeDurableObjectStorageWith({
    get: (async (key: string) => Promise.resolve(persistedStorage.get(key))) as DurableObjectStorage["get"],
    put: (async (key: string, value: unknown) => {
      persistedStorage.set(key, value);
      await Promise.resolve();
    }) as DurableObjectStorage["put"],
    delete: (async (key: string) => Promise.resolve(persistedStorage.delete(key))) as DurableObjectStorage["delete"],
    setAlarm: setAlarmMock,
    getAlarm: getAlarmMock,
    deleteAlarm: deleteAlarmMock,
  });

  return {
    state: aFakeDurableObjectStateWith({ storage }),
    persistedStorage,
    setAlarmMock,
    deleteAlarmMock,
  };
}

describe("UserTrackerDO", () => {
  let userTrackerDO: UserTrackerDO;
  let env: Env;
  let mockState: DurableObjectState & { storage: DurableObjectStorage };
  let webSocketAdapter: FakeWebSocketHibernationAdapter;
  let setAlarmMock: typeof mockState.storage.setAlarm;
  let deleteAlarmMock: typeof mockState.storage.deleteAlarm;

  beforeEach(() => {
    env = aFakeEnvWith();
    setAlarmMock = vi.fn<DurableObjectStorage["setAlarm"]>();
    deleteAlarmMock = vi.fn<DurableObjectStorage["deleteAlarm"]>();
    mockState = aFakeDurableObjectStateWith({
      storage: aFakeDurableObjectStorageWith({
        setAlarm: setAlarmMock,
        deleteAlarm: deleteAlarmMock,
      }),
    });
    webSocketAdapter = aFakeWebSocketHibernationAdapter();
    userTrackerDO = new UserTrackerDO(mockState, env, installFakeServicesWith, webSocketAdapter);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns 404 for unknown endpoints", async () => {
    const response = await userTrackerDO.fetch(new Request("http://do/unknown", { method: "GET" }));

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("Not Found");
  });

  it("returns null state for status when no state is stored", async () => {
    const response = await userTrackerDO.fetch(new Request("http://do/status", { method: "GET" }));

    expect(response.status).toBe(200);
    await expect(userTrackerStatusContract.fromResponse(response)).resolves.toEqual({ state: null });
  });

  it("routes status requests by final action segment", async () => {
    const response = await userTrackerDO.fetch(new Request("http://do/user-tracker/status", { method: "GET" }));

    expect(response.status).toBe(200);
    await expect(userTrackerStatusContract.fromResponse(response)).resolves.toEqual({ state: null });
  });

  it("returns null state for view-state when no state is stored", async () => {
    const response = await userTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));

    expect(response.status).toBe(200);
    await expect(userTrackerViewStateContract.fromResponse(response)).resolves.toEqual({ state: null });
  });

  it("builds view-state on demand when userId is passed in the request", async () => {
    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
        }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    const findTrackersByUserIdSpy = vi.spyOn(services.databaseService, "findIndividualTrackersByUserId");
    findTrackersByUserIdSpy.mockResolvedValue([
      aFakeIndividualTrackersRow({
        TrackerId: "t1",
        UserId: "user-1",
        Gamertag: "KnownTag",
        Status: "active",
        IsLive: 1,
      }),
    ]);
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    const response = await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=%20user-1%20", { method: "GET" }),
    );

    expect(response.status).toBe(200);
    const parsed = await userTrackerViewStateContract.fromResponse(response);
    expect(parsed.state?.userId).toBe("user-1");
    expect(findTrackersByUserIdSpy).toHaveBeenCalledWith("user-1");
    expect(parsed.state?.directory.liveTrackerId).toBe("t1");
    expect(parsed.state?.directory.trackers).toHaveLength(1);
    expect(parsed.state?.directory.trackers[0]?.type).toBe("user");
    expect(parsed.state?.directory.trackers[0]?.isLive).toBe(false);
  });

  it("rebuilds the first directory for its owner when settings change during projection", async () => {
    const harness = aPersistentStateHarness();
    const services = installFakeServicesWith({ env });
    let releaseInitial: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    const findTrackers = vi
      .spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockImplementationOnce(async () => {
        await blocked;
        return [aFakeIndividualTrackersRow({ TrackerId: "stale", UserId: "user-1", Status: "active" })];
      })
      .mockResolvedValue([]);
    const tracker = new UserTrackerDO(harness.state, env, () => services, webSocketAdapter);

    const initial = tracker.fetch(new Request("http://do/view-state?userId=user-1"));
    await vi.waitFor(() => {
      expect(findTrackers).toHaveBeenCalledOnce();
    });
    expect((await tracker.fetch(new Request("http://do/settings-changed", { method: "POST" }))).status).toBe(204);
    Preconditions.checkExists(releaseInitial)();

    const response = await initial;
    expect((await userTrackerViewStateContract.fromResponse(response)).state).toMatchObject({
      userId: "user-1",
      directory: { trackers: [] },
    });
    expect(findTrackers.mock.calls.map(([userId]) => userId)).toEqual(["user-1", "user-1"]);
    expect(harness.persistedStorage.get(USER_TRACKER_STATE_KEY)).toMatchObject({ state: { userId: "user-1" } });
    expect(webSocketAdapter.broadcasts).toHaveLength(1);
    expect(
      userTrackerDirectoryMessageContract.parse(Preconditions.checkExists(webSocketAdapter.broadcasts[0])),
    ).toMatchObject({ directory: { trackers: [] } });
  });

  it.each(["lookup", "error context", "new owner"])("handles a queued retry during %s", async (phase) => {
    const harness = aPersistentStateHarness();
    const services = installFakeServicesWith({ env });
    const logError = vi.spyOn(services.logService, "error");
    const lookupError = new Error("owner lookup unavailable");
    const lookupStarted = Promise.withResolvers<undefined>();
    const releaseLookup = Promise.withResolvers<undefined>();
    const get = harness.state.storage.get.bind(harness.state.storage);
    let remainingReads = 0;
    let errorContextPending = false;
    vi.spyOn(harness.state.storage, "get").mockImplementation((async (key: string) => {
      if (key === USER_TRACKER_STATE_KEY && remainingReads > 0 && --remainingReads === 0) {
        if (phase !== "lookup") {
          errorContextPending = true;
          throw lookupError;
        }
        lookupStarted.resolve(undefined);
        await releaseLookup.promise;
        throw lookupError;
      }
      if (key === USER_TRACKER_STATE_KEY && errorContextPending) {
        errorContextPending = false;
        lookupStarted.resolve(undefined);
        await releaseLookup.promise;
      }
      return await get(key);
    }) as DurableObjectStorage["get"]);
    const findTrackers = vi
      .spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockImplementationOnce(async () => {
        remainingReads = 2;
        return await Promise.resolve([]);
      })
      .mockResolvedValue([]);
    const tracker = new UserTrackerDO(harness.state, env, () => services, webSocketAdapter);
    const initial = tracker.fetch(new Request("http://do/view-state?userId=user-1"));
    await lookupStarted.promise;
    const newer = phase === "new owner" ? tracker.fetch(new Request("http://do/view-state?userId=user-2")) : undefined;
    if (newer == null) {
      const nudge = await tracker.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify({ userId: "user-1", trackerId: "player", lastUpdateTime: "2026-12-17T00:00:00Z" }),
        }),
      );
      expect(nudge.status).toBe(200);
    } else {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    releaseLookup.resolve(undefined);
    const owner = newer == null ? "user-1" : "user-2";
    expect((await userTrackerViewStateContract.fromResponse(await initial)).state?.userId ?? null).toBe(
      newer == null ? owner : null,
    );
    if (newer != null) {
      expect((await userTrackerViewStateContract.fromResponse(await newer)).state?.userId).toBe(owner);
    }
    expect(findTrackers.mock.calls.map(([userId]) => userId)).toEqual(["user-1", owner]);
    expect(harness.persistedStorage.get(USER_TRACKER_STATE_KEY)).toMatchObject({ state: { userId: owner } });
    expect(webSocketAdapter.broadcasts).toHaveLength(1);
    expect(logError.mock.calls.some(([error]) => error === lookupError)).toBe(true);
  });

  it("reports an owner lookup failure when no refresh is queued", async () => {
    const harness = aPersistentStateHarness();
    const services = installFakeServicesWith({ env });
    const logError = vi.spyOn(services.logService, "error");
    const lookupError = new Error("owner lookup unavailable");
    const get = harness.state.storage.get.bind(harness.state.storage);
    let remainingReads = 0;
    vi.spyOn(harness.state.storage, "get").mockImplementation((async (key: string) => {
      if (key === USER_TRACKER_STATE_KEY && remainingReads > 0 && --remainingReads === 0) {
        throw lookupError;
      }
      return await get(key);
    }) as DurableObjectStorage["get"]);
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockImplementationOnce(async () => {
        remainingReads = 2;
        return await Promise.resolve([]);
      })
      .mockResolvedValue([]);
    const tracker = new UserTrackerDO(harness.state, env, () => services, webSocketAdapter);
    expect((await tracker.fetch(new Request("http://do/view-state?userId=user-1"))).status).toBe(500);
    expect(harness.persistedStorage.has(USER_TRACKER_STATE_KEY)).toBe(false);
    expect(logError.mock.calls.some(([error]) => error === lookupError)).toBe(true);
    expect(webSocketAdapter.broadcasts).toHaveLength(0);
    const retry = await tracker.fetch(new Request("http://do/view-state?userId=user-2"));
    expect((await userTrackerViewStateContract.fromResponse(retry)).state?.userId).toBe("user-2");
  });

  it("keeps a newer queued owner when the first projection is superseded", async () => {
    const harness = aPersistentStateHarness();
    const services = installFakeServicesWith({ env });
    let releaseInitial: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    const findTrackers = vi
      .spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockImplementationOnce(async () => {
        await blocked;
        return [];
      })
      .mockResolvedValue([]);
    const tracker = new UserTrackerDO(harness.state, env, () => services, webSocketAdapter);

    const first = tracker.fetch(new Request("http://do/view-state?userId=user-1"));
    await vi.waitFor(() => {
      expect(findTrackers).toHaveBeenCalledOnce();
    });
    const second = tracker.fetch(new Request("http://do/view-state?userId=user-2"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    Preconditions.checkExists(releaseInitial)();

    const [firstResponse, response] = await Promise.all([first, second]);
    expect((await userTrackerViewStateContract.fromResponse(firstResponse)).state).toBeNull();
    expect((await userTrackerViewStateContract.fromResponse(response)).state?.userId).toBe("user-2");
    expect(findTrackers.mock.calls.map(([userId]) => userId)).toEqual(["user-1", "user-2"]);
    expect(harness.persistedStorage.get(USER_TRACKER_STATE_KEY)).toMatchObject({ state: { userId: "user-2" } });
    expect(webSocketAdapter.broadcasts).toHaveLength(1);
  });

  it("returns an error when the initial directory build fails", async () => {
    const localEnv = aFakeEnvWith();
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockRejectedValue(
      new Error("directory unavailable"),
    );
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    const response = await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=user-1", { method: "GET" }),
    );

    expect(response.status).toBe(500);
  });

  it("returns the cached directory when a non-source refresh fails", async () => {
    const harness = aPersistentStateHarness();
    const services = installFakeServicesWith({ env });
    const findTrackers = vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([]);
    const tracker = new UserTrackerDO(harness.state, env, () => services, webSocketAdapter);
    const request = new Request("http://do/view-state?userId=user-1");
    const initial = await userTrackerViewStateContract.fromResponse(await tracker.fetch(request));
    expect(initial.state?.userId).toBe("user-1");

    findTrackers.mockRejectedValueOnce(new Error("directory unavailable"));
    const reloaded = new UserTrackerDO(harness.state, env, () => services, webSocketAdapter);
    const response = await reloaded.fetch(request);
    expect(response.status).toBe(200);
    expect(await userTrackerViewStateContract.fromResponse(response)).toEqual(initial);
  });

  it("reports a refresh failure when an initialized owner has no cached directory", async () => {
    const harness = aPersistentStateHarness();
    const services = installFakeServicesWith({ env });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockRejectedValue(
      new Error("directory unavailable"),
    );
    const tracker = new UserTrackerDO(harness.state, env, () => services, webSocketAdapter);
    await tracker.initializeOwner("user-1");
    const response = await tracker.fetch(new Request("http://do/view-state?userId=user-1"));
    expect(response.status).toBe(500);
  });

  it("preserves enriched active series and pre-series player fields in follow directory entries", async () => {
    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          hasActiveSeries: true,
          activeSeriesContext: {
            title: "Alpha vs Beta",
            subtitle: "Bo5",
            guildIconUrl: "https://cdn.example.com/icon.png",
            teams: [
              {
                id: 0,
                name: "Alpha",
                players: [
                  {
                    discordId: "123",
                    discordName: "AlphaOne",
                    gamertag: "AlphaTag",
                    xboxId: "xuid-1",
                    currentRank: 1550,
                    currentRankTier: "Diamond",
                    currentRankSubTier: 5,
                    currentRankMeasurementMatchesRemaining: 0,
                    currentRankInitialMeasurementMatches: 5,
                    allTimePeakRank: 1675,
                    esra: 1610,
                    lastRankedGamePlayed: "2026-07-15T11:00:00.000Z",
                  },
                ],
              },
            ],
          },
          preSeriesPlayerInfo: {
            currentRank: 1550,
            currentRankTier: "Diamond",
            currentRankSubTier: 5,
            currentRankMeasurementMatchesRemaining: 0,
            currentRankInitialMeasurementMatches: 5,
            allTimePeakRank: 1675,
            esra: 1610,
            lastRankedGamePlayed: "2026-07-15T11:00:00.000Z",
          },
        }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([
      aFakeIndividualTrackersRow({
        TrackerId: "t1",
        UserId: "user-1",
        Gamertag: "KnownTag",
        Status: "active",
        IsLive: 1,
      }),
    ]);
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    const response = await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=user-1", { method: "GET" }),
    );

    expect(response.status).toBe(200);
    const parsed = await userTrackerViewStateContract.fromResponse(response);
    const tracker = parsed.state?.directory.trackers[0];
    const firstTeamPlayer = tracker?.activeSeriesContext?.teams[0]?.players[0];

    expect(tracker?.activeSeriesContext?.guildIconUrl).toBe("https://cdn.example.com/icon.png");
    expect(firstTeamPlayer?.currentRank).toBe(1550);
    expect(firstTeamPlayer?.currentRankTier).toBe("Diamond");
    expect(firstTeamPlayer?.allTimePeakRank).toBe(1675);
    expect(firstTeamPlayer?.esra).toBe(1610);
    expect(firstTeamPlayer?.lastRankedGamePlayed).toBe("2026-07-15T11:00:00.000Z");
    expect(tracker?.preSeriesPlayerInfo?.currentRank).toBe(1550);
    expect(tracker?.preSeriesPlayerInfo?.esra).toBe(1610);
    expect(tracker?.preSeriesPlayerInfo?.lastRankedGamePlayed).toBe("2026-07-15T11:00:00.000Z");
  });

  it("filters stopped trackers, keeps paused trackers, and selects liveTrackerId from included trackers", async () => {
    const trackerDo = aFakeIndividualTrackerDOWith({ viewStateResponse: { state: null } });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([
      aFakeIndividualTrackersRow({
        TrackerId: "t-active",
        UserId: "user-1",
        Gamertag: "KnownTag",
        Status: "active",
        IsLive: 1,
      }),
      aFakeIndividualTrackersRow({
        TrackerId: "t-paused",
        UserId: "user-1",
        Gamertag: "KnownTag",
        Status: "paused",
        IsLive: 0,
      }),
      aFakeIndividualTrackersRow({
        TrackerId: "t-stopped",
        UserId: "user-1",
        Gamertag: "KnownTag",
        Status: "stopped",
        IsLive: 1,
      }),
    ]);
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    const response = await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=user-1", { method: "GET" }),
    );

    expect(response.status).toBe(200);
    const parsed = await userTrackerViewStateContract.fromResponse(response);
    expect(parsed.state?.directory.trackers.map((tracker) => tracker.trackerId)).toEqual(["t-active", "t-paused"]);
    expect(parsed.state?.directory.liveTrackerId).toBe("t-active");
  });

  it("filters a stopped DO tracker even when its registry row still says active", async () => {
    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "stopped-in-do",
          status: "stopped",
          matches: [],
        }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([
      aFakeIndividualTrackersRow({
        TrackerId: "stopped-in-do",
        UserId: "user-1",
        Gamertag: "KnownTag",
        Status: "active",
        IsLive: 1,
      }),
    ]);
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    const response = await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=user-1", { method: "GET" }),
    );

    expect(response.status).toBe(200);
    const parsed = await userTrackerViewStateContract.fromResponse(response);
    expect(parsed.state?.directory.trackers).toEqual([]);
    expect(parsed.state?.directory.liveTrackerId).toBeNull();
  });

  it("refreshes only dirty tracker entries after nudge when a cached directory exists", async () => {
    const persistedStorage = new Map<string, unknown>();
    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const currentValue = persistedStorage.get(currentKey);
            if (currentValue !== undefined) {
              values.set(currentKey, currentValue);
            }
          }

          return await Promise.resolve(values);
        }

        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
    });

    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
          lastUpdateTime: "2026-07-05T00:00:00.000Z",
        }),
      },
    });
    const trackerDoFetchSpy = vi.spyOn(trackerDo, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([
      aFakeIndividualTrackersRow({
        TrackerId: "t1",
        UserId: "user-1",
        Gamertag: "KnownTag",
        Status: "active",
        IsLive: 1,
      }),
      aFakeIndividualTrackersRow({
        TrackerId: "t2",
        UserId: "user-1",
        Gamertag: "KnownTag2",
        Status: "active",
        IsLive: 0,
      }),
    ]);
    const state = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const localUserTrackerDO = new UserTrackerDO(state, localEnv, () => services, webSocketAdapter);

    const initialResponse = await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=user-1", { method: "GET" }),
    );
    expect(initialResponse.status).toBe(200);
    expect(trackerDoFetchSpy).toHaveBeenCalledTimes(2);

    const nudgeResponse = await localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "user-1",
          trackerId: "t1",
          lastUpdateTime: "2026-07-05T00:01:00.000Z",
        }),
      }),
    );
    expect(nudgeResponse.status).toBe(200);

    trackerDoFetchSpy.mockResolvedValueOnce(
      individualTrackerViewStateContract.toResponse({
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          status: "stopped",
          matches: [],
          lastUpdateTime: "2026-07-05T00:01:00.000Z",
        }),
      }),
    );

    await vi.waitFor(() => {
      expect(trackerDoFetchSpy).toHaveBeenCalledTimes(3);
    });
    await vi.waitFor(() => {
      expect(persistedStorage.get(USER_TRACKER_STATE_KEY)).toMatchObject({
        viewState: {
          directory: {
            trackers: [{ trackerId: "t2" }],
            liveTrackerId: "t2",
          },
        },
      });
    });
  });

  it("adds non-stopped trackers missing from cached directory during incremental refresh", async () => {
    const persistedStorage = new Map<string, unknown>();
    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const currentValue = persistedStorage.get(currentKey);
            if (currentValue !== undefined) {
              values.set(currentKey, currentValue);
            }
          }

          return await Promise.resolve(values);
        }

        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
    });

    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
          lastUpdateTime: "2026-07-05T00:00:00.000Z",
        }),
      },
    });
    const trackerDoFetchSpy = vi.spyOn(trackerDo, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
      ])
      .mockResolvedValue([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
        aFakeIndividualTrackersRow({
          TrackerId: "t2",
          UserId: "user-1",
          Gamertag: "KnownTag2",
          Status: "active",
          IsLive: 0,
        }),
      ]);
    const state = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const localUserTrackerDO = new UserTrackerDO(state, localEnv, () => services, webSocketAdapter);

    const initialResponse = await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=user-1", { method: "GET" }),
    );
    expect(initialResponse.status).toBe(200);
    expect(trackerDoFetchSpy).toHaveBeenCalledTimes(1);

    const nudgeResponse = await localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "user-1",
          trackerId: "t1",
          lastUpdateTime: "2026-07-05T00:01:00.000Z",
        }),
      }),
    );
    expect(nudgeResponse.status).toBe(200);

    await vi.waitFor(() => {
      expect(trackerDoFetchSpy).toHaveBeenCalledTimes(3);
    });

    const refreshedResponse = await localUserTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
    expect(refreshedResponse.status).toBe(200);
    const refreshed = await userTrackerViewStateContract.fromResponse(refreshedResponse);
    expect(refreshed.state?.directory.trackers.map((tracker) => tracker.trackerId)).toEqual(["t1", "t2"]);
  });

  it("restores consumed dirty tracker ids when directory refresh fails", async () => {
    const persistedStorage = new Map<string, unknown>();
    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const currentValue = persistedStorage.get(currentKey);
            if (currentValue !== undefined) {
              values.set(currentKey, currentValue);
            }
          }

          return await Promise.resolve(values);
        }

        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
    });

    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
          lastUpdateTime: "2026-07-05T00:00:00.000Z",
        }),
      },
    });
    const trackerDoFetchSpy = vi.spyOn(trackerDo, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    const findTrackersByUserIdSpy = vi.spyOn(services.databaseService, "findIndividualTrackersByUserId");
    findTrackersByUserIdSpy
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
      ])
      .mockRejectedValueOnce(new Error("rebuild failed"))
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
      ]);
    const state = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const localUserTrackerDO = new UserTrackerDO(state, localEnv, () => services, webSocketAdapter);

    const initialResponse = await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=user-1", { method: "GET" }),
    );
    expect(initialResponse.status).toBe(200);
    expect(trackerDoFetchSpy).toHaveBeenCalledTimes(1);

    const nudgeResponse = await localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "user-1",
          trackerId: "t1",
          lastUpdateTime: "2026-07-05T00:01:00.000Z",
        }),
      }),
    );
    expect(nudgeResponse.status).toBe(200);

    await vi.waitFor(() => {
      expect(findTrackersByUserIdSpy).toHaveBeenCalledTimes(2);
    });

    const secondNudgeResponse = await localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "user-1",
          trackerId: "t1",
          lastUpdateTime: "2026-07-05T00:02:00.000Z",
        }),
      }),
    );
    expect(secondNudgeResponse.status).toBe(200);

    await vi.waitFor(() => {
      expect(findTrackersByUserIdSpy).toHaveBeenCalledTimes(3);
    });

    await vi.waitFor(() => {
      expect(trackerDoFetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  it("falls back to full rebuild when stats highlight slots change", async () => {
    const persistedStorage = new Map<string, unknown>();
    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const currentValue = persistedStorage.get(currentKey);
            if (currentValue !== undefined) {
              values.set(currentKey, currentValue);
            }
          }

          return await Promise.resolve(values);
        }

        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
    });

    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
          lastUpdateTime: "2026-07-05T00:00:00.000Z",
        }),
      },
    });
    const trackerDoFetchSpy = vi.spyOn(trackerDo, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([
      aFakeIndividualTrackersRow({
        TrackerId: "t1",
        UserId: "user-1",
        Gamertag: "KnownTag",
        Status: "active",
        IsLive: 1,
      }),
      aFakeIndividualTrackersRow({
        TrackerId: "t2",
        UserId: "user-1",
        Gamertag: "KnownTag2",
        Status: "active",
        IsLive: 0,
      }),
    ]);
    const getSettingsForViewSpy = vi.spyOn(services.individualTrackerService, "getSettingsForView");
    getSettingsForViewSpy
      .mockResolvedValueOnce({
        visibleSections: {
          statsHighlightSlots: ["kills", "deaths"],
        },
      })
      .mockResolvedValueOnce({
        visibleSections: {
          statsHighlightSlots: ["assists", "kda"],
        },
      });

    const state = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const localUserTrackerDO = new UserTrackerDO(state, localEnv, () => services, webSocketAdapter);

    const initialResponse = await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=user-1", { method: "GET" }),
    );
    expect(initialResponse.status).toBe(200);
    expect(trackerDoFetchSpy).toHaveBeenCalledTimes(2);

    const nudgeResponse = await localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "user-1",
          trackerId: "t1",
          lastUpdateTime: "2026-07-05T00:01:00.000Z",
        }),
      }),
    );
    expect(nudgeResponse.status).toBe(200);

    await vi.waitFor(() => {
      expect(trackerDoFetchSpy).toHaveBeenCalledTimes(4);
    });
  });

  it("accepts a valid tracker changed nudge payload", async () => {
    const response = await userTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "u1",
          trackerId: "t1",
          lastUpdateTime: "2026-07-03T00:00:00.000Z",
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });
  });

  it("deduplicates repeated tracker nudges with the same marker", async () => {
    const persistedStorage = new Map<string, unknown>();
    persistedStorage.set("userTrackerState", {
      state: {
        userId: "user-1",
        lastUpdateTime: "2026-07-04T00:00:00.000Z",
      },
      viewState: null,
    });

    let markerWriteCount = 0;
    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const currentValue = persistedStorage.get(currentKey);
            if (currentValue !== undefined) {
              values.set(currentKey, currentValue);
            }
          }

          return await Promise.resolve(values);
        }

        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        if (key === "userTrackerMarkers") {
          markerWriteCount += 1;
        }

        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
    });

    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
          lastUpdateTime: "2026-07-04T00:00:00.000Z",
        }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([
      aFakeIndividualTrackersRow({
        TrackerId: "t1",
        UserId: "user-1",
        Gamertag: "KnownTag",
        Status: "active",
        IsLive: 1,
      }),
    ]);
    const state = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const localUserTrackerDO = new UserTrackerDO(state, localEnv, () => services, webSocketAdapter);

    const payload = {
      userId: "user-1",
      trackerId: "t1",
      lastUpdateTime: "2026-07-04T00:00:00.000Z",
    };

    const firstResponse = await localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    );
    expect(firstResponse.status).toBe(200);

    const secondResponse = await localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    );
    expect(secondResponse.status).toBe(200);

    expect(markerWriteCount).toBe(1);
    expect(persistedStorage.get("userTrackerMarkers")).toEqual([["user-1:t1", "2026-07-04T00:00:00.000Z"]]);
  });

  it("deduplicates stale tracker nudges after a DO restart", async () => {
    const persistedStorage = new Map<string, unknown>();
    persistedStorage.set("userTrackerState", {
      state: {
        userId: "user-1",
        lastUpdateTime: "2026-07-04T00:00:00.000Z",
      },
      viewState: null,
    });

    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const currentValue = persistedStorage.get(currentKey);
            if (currentValue !== undefined) {
              values.set(currentKey, currentValue);
            }
          }

          return await Promise.resolve(values);
        }

        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
    });

    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
          lastUpdateTime: "2026-07-04T00:00:00.000Z",
        }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    const findTrackersByUserIdSpy = vi.spyOn(services.databaseService, "findIndividualTrackersByUserId");
    findTrackersByUserIdSpy.mockResolvedValue([
      aFakeIndividualTrackersRow({
        TrackerId: "t1",
        UserId: "user-1",
        Gamertag: "KnownTag",
        Status: "active",
        IsLive: 1,
      }),
    ]);

    const stateForFirstInstance = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const firstInstance = new UserTrackerDO(stateForFirstInstance, localEnv, () => services, webSocketAdapter);
    const nudgePayload = {
      userId: "user-1",
      trackerId: "t1",
      lastUpdateTime: "2026-07-04T00:00:00.000Z",
    };

    const firstResponse = await firstInstance.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify(nudgePayload),
      }),
    );
    expect(firstResponse.status).toBe(200);

    await vi.waitFor(() => {
      expect(findTrackersByUserIdSpy.mock.calls.length).toBeGreaterThan(0);
    });
    const callsAfterFirstInstanceNudge = findTrackersByUserIdSpy.mock.calls.length;

    const stateForSecondInstance = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const secondInstance = new UserTrackerDO(stateForSecondInstance, localEnv, () => services, webSocketAdapter);
    const secondResponse = await secondInstance.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify(nudgePayload),
      }),
    );
    expect(secondResponse.status).toBe(200);

    const markersAfterSecondNudge = persistedStorage.get("userTrackerMarkers");
    expect(markersAfterSecondNudge).toEqual([["user-1:t1", "2026-07-04T00:00:00.000Z"]]);
    expect(findTrackersByUserIdSpy.mock.calls.length).toBe(callsAfterFirstInstanceNudge);
  });

  it("accepts a newer marker when timestamps are not lexicographically ordered", async () => {
    const persistedStorage = new Map<string, unknown>();
    persistedStorage.set("userTrackerState", {
      state: {
        userId: "user-1",
        lastUpdateTime: "2026-07-04T00:00:00.000Z",
      },
      viewState: null,
    });

    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const currentValue = persistedStorage.get(currentKey);
            if (currentValue !== undefined) {
              values.set(currentKey, currentValue);
            }
          }

          return await Promise.resolve(values);
        }

        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
    });

    const localEnv = aFakeEnvWith();
    const state = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const localUserTrackerDO = new UserTrackerDO(state, localEnv, installFakeServicesWith, webSocketAdapter);

    const firstResponse = await localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "user-1",
          trackerId: "t1",
          lastUpdateTime: "2026-07-04T00:00:00+02:00",
        }),
      }),
    );
    expect(firstResponse.status).toBe(200);

    const secondResponse = await localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "user-1",
          trackerId: "t1",
          lastUpdateTime: "2026-07-03T23:30:00Z",
        }),
      }),
    );
    expect(secondResponse.status).toBe(200);

    expect(persistedStorage.get("userTrackerMarkers")).toEqual([["user-1:t1", "2026-07-03T23:30:00Z"]]);
  });

  it("persists the latest marker when nudges overlap", async () => {
    const persistedStorage = new Map<string, unknown>();
    persistedStorage.set("userTrackerState", {
      state: {
        userId: "user-1",
        lastUpdateTime: "2026-07-04T00:00:00.000Z",
      },
      viewState: null,
    });

    let releaseFirstMarkerWrite: () => void = () => {
      // replaced when first marker write blocks
    };
    let firstMarkerWriteBlocked = false;
    let markerWriteCount = 0;
    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const currentValue = persistedStorage.get(currentKey);
            if (currentValue !== undefined) {
              values.set(currentKey, currentValue);
            }
          }

          return await Promise.resolve(values);
        }

        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        if (key === "userTrackerMarkers") {
          markerWriteCount += 1;
          if (markerWriteCount === 1) {
            await new Promise<void>((resolve) => {
              firstMarkerWriteBlocked = true;
              releaseFirstMarkerWrite = resolve;
            });
          }
        }

        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
    });

    const localEnv = aFakeEnvWith();
    const state = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const localUserTrackerDO = new UserTrackerDO(state, localEnv, installFakeServicesWith, webSocketAdapter);

    const firstNudgePromise = localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "user-1",
          trackerId: "t1",
          lastUpdateTime: "2026-07-04T00:00:00.000Z",
        }),
      }),
    );

    await vi.waitFor(() => {
      expect(firstMarkerWriteBlocked).toBe(true);
    });

    const secondNudgePromise = localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "user-1",
          trackerId: "t1",
          lastUpdateTime: "2026-07-04T00:01:00.000Z",
        }),
      }),
    );

    releaseFirstMarkerWrite();
    const [firstNudgeResponse, secondNudgeResponse] = await Promise.all([firstNudgePromise, secondNudgePromise]);
    expect(firstNudgeResponse.status).toBe(200);
    expect(secondNudgeResponse.status).toBe(200);

    const storedMarkers = persistedStorage.get("userTrackerMarkers");
    expect(storedMarkers).toEqual([["user-1:t1", "2026-07-04T00:01:00.000Z"]]);
  });

  it("ignores nudges when payload userId does not match stored userId", async () => {
    const persistedStorage = new Map<string, unknown>();
    persistedStorage.set("userTrackerState", {
      state: {
        userId: "user-1",
        lastUpdateTime: "2026-07-04T00:00:00.000Z",
      },
      viewState: null,
    });

    let markerWriteCount = 0;
    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const currentValue = persistedStorage.get(currentKey);
            if (currentValue !== undefined) {
              values.set(currentKey, currentValue);
            }
          }

          return await Promise.resolve(values);
        }

        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        if (key === "userTrackerMarkers") {
          markerWriteCount += 1;
        }

        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
    });

    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
        }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([
      aFakeIndividualTrackersRow({
        TrackerId: "t1",
        UserId: "user-1",
        Gamertag: "KnownTag",
        Status: "active",
        IsLive: 1,
      }),
    ]);
    const state = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const localUserTrackerDO = new UserTrackerDO(state, localEnv, () => services, webSocketAdapter);

    const response = await localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "different-user",
          trackerId: "t1",
          lastUpdateTime: "2026-07-04T00:00:00.000Z",
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });

    expect(markerWriteCount).toBe(0);
    expect(persistedStorage.get("userTrackerMarkers")).toBeUndefined();
  });

  it("returns 405 when nudge is called with a non-POST method", async () => {
    const response = await userTrackerDO.fetch(new Request("http://do/nudge", { method: "GET" }));

    expect(response.status).toBe(405);
    await expect(response.text()).resolves.toBe("Method Not Allowed");
  });

  it("returns 204 for a settings-changed POST and queues a directory push", async () => {
    const persistedStorage = new Map<string, unknown>();
    persistedStorage.set("userTrackerState", {
      state: { userId: "user-1", lastUpdateTime: "2026-07-16T00:00:00.000Z" },
      viewState: null,
    });

    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const value = persistedStorage.get(currentKey);
            if (value !== undefined) {
              values.set(currentKey, value);
            }
          }
          return await Promise.resolve(values);
        }
        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
    });

    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({ trackerId: "t1", gamertag: "G", matches: [] }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([
      aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-1", Gamertag: "G", Status: "active", IsLive: 1 }),
    ]);
    vi.spyOn(services.individualTrackerService, "getSettingsForView").mockResolvedValue({
      styleFlags: { playerTeamColor: "cerulean", playerEnemyColor: "salmon" },
    });

    const state = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const localUserTrackerDO = new UserTrackerDO(state, localEnv, () => services, webSocketAdapter);

    const response = await localUserTrackerDO.fetch(new Request("http://do/settings-changed", { method: "POST" }));

    expect(response.status).toBe(204);

    await vi.waitFor(() => {
      const stored = persistedStorage.get("userTrackerState") as { viewState: { directory: unknown } } | undefined;
      expect(stored?.viewState.directory).toBeDefined();
    });
  });

  it("returns 405 when settings-changed is called with a non-POST method", async () => {
    const response = await userTrackerDO.fetch(new Request("http://do/settings-changed", { method: "GET" }));

    expect(response.status).toBe(405);
    await expect(response.text()).resolves.toBe("Method Not Allowed");
  });

  it("handles legacy stored directories without streamerSettings or tracker type during settings-changed refresh", async () => {
    const persistedStorage = new Map<string, unknown>();
    const legacyEntry: Record<string, unknown> = {
      ...aTrackerWith({ trackerId: "legacy-tracker" }),
    };
    delete legacyEntry["type"];
    delete legacyEntry["displayName"];
    persistedStorage.set("userTrackerState", {
      state: { userId: "user-1", lastUpdateTime: "2026-07-16T00:00:00.000Z" },
      viewState: {
        userId: "user-1",
        lastUpdateTime: "2026-07-16T00:00:00.000Z",
        directory: {
          trackers: [legacyEntry],
          liveTrackerId: null,
        },
      },
    });

    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const value = persistedStorage.get(currentKey);
            if (value !== undefined) {
              values.set(currentKey, value);
            }
          }
          return await Promise.resolve(values);
        }

        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
    });

    const localEnv = aFakeEnvWith({
      INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(aFakeIndividualTrackerDOWith()),
    });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([]);
    vi.spyOn(services.individualTrackerService, "getSettingsForView").mockResolvedValue({});

    const state = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const localUserTrackerDO = new UserTrackerDO(state, localEnv, () => services, webSocketAdapter);

    const response = await localUserTrackerDO.fetch(new Request("http://do/settings-changed", { method: "POST" }));

    expect(response.status).toBe(204);

    await vi.waitFor(() => {
      const stored = persistedStorage.get("userTrackerState") as
        | {
            viewState: {
              directory: {
                streamerSettings: Record<string, unknown>;
              };
            };
          }
        | undefined;
      expect(stored?.viewState.directory.streamerSettings).toEqual(withStreamerViewSettingsDefaults({}));
    });
  });

  it("rejects websocket endpoint when request is not an upgrade", async () => {
    const response = await userTrackerDO.fetch(new Request("http://do/websocket", { method: "GET" }));

    expect(response.status).toBe(426);
    await expect(response.text()).resolves.toBe("Expected WebSocket upgrade");
  });

  it("returns 400 for websocket upgrades without stored or requested userId", async () => {
    const response = await userTrackerDO.fetch(
      new Request("http://do/websocket", {
        method: "GET",
        headers: { Upgrade: "websocket" },
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toBe("Missing userId");
    expect(webSocketAdapter.initialMessages).toHaveLength(0);
    expect(setAlarmMock).not.toHaveBeenCalled();
  });

  it("builds websocket initial directory message when userId is passed in the request", async () => {
    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
        }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([
      aFakeIndividualTrackersRow({
        TrackerId: "t1",
        UserId: "user-1",
        Gamertag: "KnownTag",
        Status: "active",
        IsLive: 1,
      }),
    ]);
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    const response = await localUserTrackerDO.fetch(
      new Request("http://do/websocket?userId=user-1", {
        method: "GET",
        headers: { Upgrade: "websocket" },
      }),
    );

    expect(response.status).toBe(200);
    const initialMessage = Preconditions.checkExists(
      webSocketAdapter.initialMessages.at(-1),
      "expected websocket upgrade to include a built directory message",
    );
    const parsed = userTrackerDirectoryMessageContract.parse(initialMessage);
    expect(parsed.directory.liveTrackerId).toBe("t1");
    expect(parsed.directory.trackers).toHaveLength(1);
    expect(setAlarmMock).toHaveBeenCalledOnce();
  });

  it("deletes the scheduled alarm when the last websocket closes", async () => {
    vi.spyOn(mockState, "getWebSockets").mockReturnValue([]);

    await userTrackerDO.webSocketClose(aFakeWebSocket(), 1000, "bye", true);

    expect(deleteAlarmMock).toHaveBeenCalledOnce();
  });

  it("refreshes and reschedules through the DO alarm API when websocket clients are connected", async () => {
    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
        }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const logService = aFakeLogServiceWith();
    const debugSpy = vi.spyOn(logService, "debug");
    const services = installFakeServicesWith({ env: localEnv, logService });
    const persistedStorage = new Map<string, unknown>();
    persistedStorage.set(USER_TRACKER_STATE_KEY, {
      state: { userId: "user-1", lastUpdateTime: new Date().toISOString() },
      viewState: null,
    });
    mockState.storage.get = (async (key: string | string[]) => {
      if (typeof key !== "string") {
        return await Promise.resolve(new Map());
      }

      return await Promise.resolve(persistedStorage.get(key));
    }) as DurableObjectStorage["get"];
    mockState.storage.put = (async (key: string, value: unknown) => {
      persistedStorage.set(key, value);
      await Promise.resolve();
    }) as DurableObjectStorage["put"];
    vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
      ])
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
      ]);
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    await localUserTrackerDO.fetch(new Request("http://do/view-state?userId=user-1", { method: "GET" }));
    await localUserTrackerDO.alarm();

    expect(setAlarmMock).toHaveBeenCalledTimes(1);
    const [startMessage, startContext] =
      debugSpy.mock.calls.find(([currentMessage]) => currentMessage === "UserTracker alarm start") ?? [];
    expect(startMessage).toBe("UserTracker alarm start");
    expect(startContext?.get("userId")).toBe("user-1");
    expect(startContext?.get("hasConnectedClients")).toBe("true");
    expect(startContext?.get("connectedClientCount")).toBe("1");
    const [message, context] =
      debugSpy.mock.calls.find(([currentMessage]) => currentMessage === "UserTracker follow tick") ?? [];
    expect(message).toBe("UserTracker follow tick");
    expect(context?.get("userId")).toBe("user-1");
    expect(context?.get("tickType")).toBe("follow");
    expect(context?.get("connectedClientCount")).toBe("1");
  });

  it("pauses the follow alarm once a connected client has no active or paused trackers", async () => {
    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
        }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const logService = aFakeLogServiceWith();
    const debugSpy = vi.spyOn(logService, "debug");
    const services = installFakeServicesWith({ env: localEnv, logService });
    const persistedStorage = new Map<string, unknown>();
    mockState.storage.get = (async (key: string | string[]) => {
      if (typeof key !== "string") {
        return await Promise.resolve(new Map());
      }

      return await Promise.resolve(persistedStorage.get(key));
    }) as DurableObjectStorage["get"];
    mockState.storage.put = (async (key: string, value: unknown) => {
      persistedStorage.set(key, value);
      await Promise.resolve();
    }) as DurableObjectStorage["put"];
    vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
      ])
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "stopped",
          IsLive: 0,
        }),
      ]);
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    await localUserTrackerDO.fetch(new Request("http://do/view-state?userId=user-1", { method: "GET" }));
    await localUserTrackerDO.alarm();

    expect(setAlarmMock).not.toHaveBeenCalled();
    expect(deleteAlarmMock).toHaveBeenCalledOnce();
    const [message, context] =
      debugSpy.mock.calls.find(
        ([currentMessage]) => currentMessage === "UserTracker alarm loop paused - no active or paused trackers",
      ) ?? [];
    expect(message).toBe("UserTracker alarm loop paused - no active or paused trackers");
    expect(context?.get("userId")).toBe("user-1");
  });

  it("resumes the follow alarm when a nudge makes a tracker followable again", async () => {
    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
        }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    const persistedStorage = new Map<string, unknown>();
    mockState.storage.get = (async (key: string | string[]) => {
      if (typeof key !== "string") {
        return await Promise.resolve(new Map());
      }

      return await Promise.resolve(persistedStorage.get(key));
    }) as DurableObjectStorage["get"];
    mockState.storage.put = (async (key: string, value: unknown) => {
      persistedStorage.set(key, value);
      await Promise.resolve();
    }) as DurableObjectStorage["put"];
    vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
      ]);
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    await localUserTrackerDO.fetch(new Request("http://do/view-state?userId=user-1", { method: "GET" }));
    expect(setAlarmMock).not.toHaveBeenCalled();

    const nudgeResponse = await localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "user-1",
          trackerId: "t1",
          lastUpdateTime: "2026-07-05T00:01:00.000Z",
        }),
      }),
    );
    expect(nudgeResponse.status).toBe(200);

    await vi.waitFor(() => {
      expect(setAlarmMock).toHaveBeenCalledOnce();
    });
  });

  it("reinstalls tracker subscriptions on nudge when followable trackers return", async () => {
    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
        }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    const persistedStorage = new Map<string, unknown>();
    mockState.storage.get = (async (key: string | string[]) => {
      if (typeof key !== "string") {
        return await Promise.resolve(new Map());
      }

      return await Promise.resolve(persistedStorage.get(key));
    }) as DurableObjectStorage["get"];
    mockState.storage.put = (async (key: string, value: unknown) => {
      persistedStorage.set(key, value);
      await Promise.resolve();
    }) as DurableObjectStorage["put"];
    vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
    const findByUserIdSpy = vi
      .spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
      ])
      .mockResolvedValue([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
      ]);
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    await localUserTrackerDO.fetch(new Request("http://do/view-state?userId=user-1", { method: "GET" }));
    expect(findByUserIdSpy).toHaveBeenCalledTimes(1);

    const nudgeResponse = await localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "user-1",
          trackerId: "t1",
          lastUpdateTime: "2026-07-05T00:01:00.000Z",
        }),
      }),
    );
    expect(nudgeResponse.status).toBe(200);

    await vi.waitFor(() => {
      expect(findByUserIdSpy).toHaveBeenCalledTimes(3);
    });
  });

  it("reinstalls subscriptions after follow websocket start with an initially empty directory", async () => {
    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
        }),
      },
    });
    const trackerFetchSpy = vi.spyOn(trackerDo, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    const persistedStorage = new Map<string, unknown>();
    mockState.storage.get = (async (key: string | string[]) => {
      if (typeof key !== "string") {
        return await Promise.resolve(new Map());
      }

      return await Promise.resolve(persistedStorage.get(key));
    }) as DurableObjectStorage["get"];
    mockState.storage.put = (async (key: string, value: unknown) => {
      persistedStorage.set(key, value);
      await Promise.resolve();
    }) as DurableObjectStorage["put"];
    vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
      ])
      .mockResolvedValue([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
      ]);
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    const socketResponse = await localUserTrackerDO.fetch(
      new Request("http://do/websocket?userId=user-1", {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(socketResponse.status).toBe(200);
    expect(trackerFetchSpy).toHaveBeenCalledTimes(0);

    const nudgeResponse = await localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "user-1",
          trackerId: "t1",
          lastUpdateTime: "2026-07-05T00:01:00.000Z",
        }),
      }),
    );
    expect(nudgeResponse.status).toBe(200);

    await vi.waitFor(() => {
      expect(trackerFetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  it("keeps subscription state when nudge cannot load directory state", async () => {
    const localEnv = aFakeEnvWith();
    const services = installFakeServicesWith({ env: localEnv });
    const persistedStorage = new Map<string, unknown>();
    const closeSubscriptions = vi.fn();
    mockState.storage.get = (async (key: string | string[]) => {
      if (typeof key !== "string") {
        return await Promise.resolve(new Map());
      }

      return await Promise.resolve(persistedStorage.get(key));
    }) as DurableObjectStorage["get"];
    mockState.storage.put = (async (key: string, value: unknown) => {
      persistedStorage.set(key, value);
      await Promise.resolve();
    }) as DurableObjectStorage["put"];
    vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([]);
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);
    Object.assign(localUserTrackerDO, {
      trackerSubscriptionsInstalled: true,
      closeTrackerSubscriptions: closeSubscriptions,
      loadStateForTickLog: vi.fn(async () => Promise.resolve({ state: { userId: "user-1" }, viewState: null })),
    });

    const nudgeResponse = await localUserTrackerDO.fetch(
      new Request("http://do/nudge", {
        method: "POST",
        body: JSON.stringify({
          userId: "user-1",
          trackerId: "t1",
          lastUpdateTime: "2026-07-05T00:01:00.000Z",
        }),
      }),
    );
    expect(nudgeResponse.status).toBe(200);

    await vi.waitFor(() => {
      expect(setAlarmMock).toHaveBeenCalledTimes(1);
    });
    expect(closeSubscriptions).not.toHaveBeenCalled();
  });

  it("refreshes clientless view-state requests on demand", async () => {
    const persistedStorage = new Map<string, unknown>();
    let alarmTime: number | null = null;
    const localSetAlarmMock = vi.fn<DurableObjectStorage["setAlarm"]>(async (scheduledTime) => {
      alarmTime = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
      return Promise.resolve();
    });
    const localGetAlarmMock = vi.fn<DurableObjectStorage["getAlarm"]>(async () => {
      return Promise.resolve(alarmTime);
    });
    const localDeleteAlarmMock = vi.fn<DurableObjectStorage["deleteAlarm"]>(async () => {
      alarmTime = null;
      return Promise.resolve();
    });
    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const currentValue = persistedStorage.get(currentKey);
            if (currentValue !== undefined) {
              values.set(currentKey, currentValue);
            }
          }

          return await Promise.resolve(values);
        }

        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
      setAlarm: localSetAlarmMock,
      getAlarm: localGetAlarmMock,
      deleteAlarm: localDeleteAlarmMock,
    });
    const localState = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const trackerDo = aFakeIndividualTrackerDOWith({ viewStateResponse: { state: null } });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(localState, "getWebSockets").mockReturnValue([]);
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
      ])
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "stopped",
          IsLive: 1,
        }),
      ]);
    const localUserTrackerDO = new UserTrackerDO(localState, localEnv, () => services, webSocketAdapter);

    const initialResponse = await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=user-1", { method: "GET" }),
    );
    const initialPayload = await userTrackerViewStateContract.fromResponse(initialResponse);
    expect(initialPayload.state?.directory.trackers).toHaveLength(1);

    const reconciledResponse = await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=user-1", { method: "GET" }),
    );
    const reconciledPayload = await userTrackerViewStateContract.fromResponse(reconciledResponse);
    expect(reconciledPayload.state?.directory.trackers).toHaveLength(0);
    expect(localSetAlarmMock).not.toHaveBeenCalled();
    expect(localDeleteAlarmMock).not.toHaveBeenCalled();
  });

  it("clears an alarm when it fires without websocket clients", async () => {
    const harness = aPersistentStateHarness();
    harness.persistedStorage.set("userTrackerState", {
      state: { userId: "user-1", lastUpdateTime: new Date().toISOString() },
      viewState: null,
    });
    const localEnv = aFakeEnvWith({
      INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(
        aFakeIndividualTrackerDOWith({ viewStateResponse: { state: null } }),
      ),
    });
    const logService = aFakeLogServiceWith();
    const debugSpy = vi.spyOn(logService, "debug");
    const services = installFakeServicesWith({ env: localEnv, logService });
    vi.spyOn(harness.state, "getWebSockets").mockReturnValue([]);
    const findTrackersSpy = vi.spyOn(services.databaseService, "findIndividualTrackersByUserId");
    const localUserTrackerDO = new UserTrackerDO(harness.state, localEnv, () => services, webSocketAdapter);

    await localUserTrackerDO.alarm();

    expect(harness.deleteAlarmMock).toHaveBeenCalledOnce();
    expect(harness.setAlarmMock).not.toHaveBeenCalled();
    expect(findTrackersSpy).not.toHaveBeenCalled();
    const [message, context] =
      debugSpy.mock.calls.find(([currentMessage]) => currentMessage === "UserTracker alarm start") ?? [];
    expect(message).toBe("UserTracker alarm start");
    expect(context?.get("userId")).toBe("user-1");
    expect(context?.get("hasConnectedClients")).toBe("false");
    expect(context?.get("connectedClientCount")).toBe("0");
  });

  it("logs directory refresh failures from a connected-client alarm", async () => {
    const persistedStorage = new Map<string, unknown>();
    let alarmTime: number | null = null;
    const localSetAlarmMock = vi.fn<DurableObjectStorage["setAlarm"]>(async (scheduledTime) => {
      alarmTime = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
      return Promise.resolve();
    });
    const localGetAlarmMock = vi.fn<DurableObjectStorage["getAlarm"]>(async () => {
      return Promise.resolve(alarmTime);
    });
    const localDeleteAlarmMock = vi.fn<DurableObjectStorage["deleteAlarm"]>(async () => {
      alarmTime = null;
      return Promise.resolve();
    });
    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const currentValue = persistedStorage.get(currentKey);
            if (currentValue !== undefined) {
              values.set(currentKey, currentValue);
            }
          }

          return await Promise.resolve(values);
        }

        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
      setAlarm: localSetAlarmMock,
      getAlarm: localGetAlarmMock,
      deleteAlarm: localDeleteAlarmMock,
    });
    const localState = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const trackerDo = aFakeIndividualTrackerDOWith({ viewStateResponse: { state: null } });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const logService = aFakeLogServiceWith();
    const errorSpy = vi.spyOn(logService, "error");
    const services = installFakeServicesWith({ env: localEnv, logService });
    const transientFailure = new Error("transient reconcile failure");
    vi.spyOn(localState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
      ])
      .mockRejectedValueOnce(transientFailure);
    const localUserTrackerDO = new UserTrackerDO(localState, localEnv, () => services, webSocketAdapter);

    const initialResponse = await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=user-1", { method: "GET" }),
    );
    expect(initialResponse.status).toBe(200);
    await localUserTrackerDO.alarm();

    expect(localSetAlarmMock).toHaveBeenCalledOnce();
    expect(localDeleteAlarmMock).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    const [loggedError, loggedContext] = errorSpy.mock.calls.at(-1) ?? [];
    expect(loggedError).toBe(transientFailure);
    expect(loggedContext?.get("context")).toBe("UserTracker directory refresh error");
    expect(loggedContext?.get("userId")).toBe("user-1");
    expect(loggedContext?.get("refreshMode")).toBe("full");
    expect(loggedContext?.get("dirtyTrackerCount")).toBe("0");
  });

  it("logs alarm errors with userId context when state is available", async () => {
    const persistedStorage = new Map<string, unknown>();
    const localSetAlarmMock = vi.fn<DurableObjectStorage["setAlarm"]>(async () => {
      return Promise.resolve();
    });
    const localGetAlarmMock = vi.fn<DurableObjectStorage["getAlarm"]>(async () => {
      return Promise.resolve(null);
    });
    const localDeleteAlarmMock = vi.fn<DurableObjectStorage["deleteAlarm"]>(async () => {
      return Promise.resolve();
    });
    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const currentValue = persistedStorage.get(currentKey);
            if (currentValue !== undefined) {
              values.set(currentKey, currentValue);
            }
          }

          return await Promise.resolve(values);
        }

        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
      setAlarm: localSetAlarmMock,
      getAlarm: localGetAlarmMock,
      deleteAlarm: localDeleteAlarmMock,
    });
    const localState = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const trackerDo = aFakeIndividualTrackerDOWith({ viewStateResponse: { state: null } });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const logService = aFakeLogServiceWith();
    const errorSpy = vi.spyOn(logService, "error");
    const services = installFakeServicesWith({ env: localEnv, logService });
    vi.spyOn(localState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([
      aFakeIndividualTrackersRow({
        TrackerId: "t1",
        UserId: "user-1",
        Gamertag: "KnownTag",
        Status: "active",
        IsLive: 1,
      }),
    ]);
    const localUserTrackerDO = new UserTrackerDO(localState, localEnv, () => services, webSocketAdapter);
    const alarmFailure = new Error("alarm queue failure");

    const initialResponse = await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=user-1", { method: "GET" }),
    );
    expect(initialResponse.status).toBe(200);

    vi.spyOn(
      localUserTrackerDO as unknown as { queueDirectoryPush: () => Promise<void> },
      "queueDirectoryPush",
    ).mockRejectedValueOnce(alarmFailure);
    await localUserTrackerDO.alarm();

    expect(errorSpy).toHaveBeenCalled();
    const [loggedError, loggedContext] = errorSpy.mock.calls.at(-1) ?? [];
    expect(loggedError).toBe(alarmFailure);
    expect(loggedContext?.get("context")).toBe("UserTracker alarm error");
    expect(loggedContext?.get("userId")).toBe("user-1");
    expect(loggedContext?.get("tickType")).toBe("follow");
  });

  it("logs alarm errors with fallback context when state enrichment fails", async () => {
    const stateLoadFailure = new Error("state load failed in alarm catch");
    const localSetAlarmMock = vi.fn<DurableObjectStorage["setAlarm"]>(async () => {
      return Promise.resolve();
    });
    const localGetAlarmMock = vi.fn<DurableObjectStorage["getAlarm"]>(async () => {
      return Promise.resolve(null);
    });
    const localDeleteAlarmMock = vi.fn<DurableObjectStorage["deleteAlarm"]>(async () => {
      return Promise.resolve();
    });
    const sharedStorage = aFakeDurableObjectStorageWith({
      get: async () => {
        await Promise.resolve();
        throw stateLoadFailure;
      },
      setAlarm: localSetAlarmMock,
      getAlarm: localGetAlarmMock,
      deleteAlarm: localDeleteAlarmMock,
    });
    const localState = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const localEnv = aFakeEnvWith();
    const logService = aFakeLogServiceWith();
    const errorSpy = vi.spyOn(logService, "error");
    const warnSpy = vi.spyOn(logService, "warn");
    const services = installFakeServicesWith({ env: localEnv, logService });
    vi.spyOn(localState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
    const localUserTrackerDO = new UserTrackerDO(localState, localEnv, () => services, webSocketAdapter);
    const alarmFailure = new Error("alarm queue failure");
    vi.spyOn(
      localUserTrackerDO as unknown as { queueDirectoryPush: () => Promise<void> },
      "queueDirectoryPush",
    ).mockRejectedValueOnce(alarmFailure);

    await localUserTrackerDO.alarm();

    expect(localSetAlarmMock).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalled();
    const [warnError, warnContext] = warnSpy.mock.calls.at(-1) ?? [];
    expect(warnError).toBe(stateLoadFailure);
    expect(warnContext?.get("context")).toBe("UserTracker alarm error context load failed");
    const [loggedError, loggedContext] = errorSpy.mock.calls.at(-1) ?? [];
    expect(loggedError).toBe(alarmFailure);
    expect(loggedContext?.get("context")).toBe("UserTracker alarm error");
    expect(loggedContext?.get("userId")).toBe("unknown");
  });

  it("logs attempted incremental refresh context when a post-consume refresh fails", async () => {
    const persistedStorage = new Map<string, unknown>();
    const postConsumeFailure = new Error("post-consume store failure");
    let shouldFailNextPut = false;
    let alarmTime: number | null = null;
    const localSetAlarmMock = vi.fn<DurableObjectStorage["setAlarm"]>(async (scheduledTime) => {
      alarmTime = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
      return Promise.resolve();
    });
    const localGetAlarmMock = vi.fn<DurableObjectStorage["getAlarm"]>(async () => {
      return Promise.resolve(alarmTime);
    });
    const localDeleteAlarmMock = vi.fn<DurableObjectStorage["deleteAlarm"]>(async () => {
      alarmTime = null;
      return Promise.resolve();
    });
    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        if (typeof key !== "string") {
          const values = new Map<string, unknown>();
          for (const currentKey of key) {
            const currentValue = persistedStorage.get(currentKey);
            if (currentValue !== undefined) {
              values.set(currentKey, currentValue);
            }
          }

          return await Promise.resolve(values);
        }

        return await Promise.resolve(persistedStorage.get(key));
      }) as DurableObjectStorage["get"],
      put: (async (key: string, value: unknown) => {
        if (shouldFailNextPut) {
          shouldFailNextPut = false;
          throw postConsumeFailure;
        }

        persistedStorage.set(key, value);
        await Promise.resolve();
      }) as DurableObjectStorage["put"],
      setAlarm: localSetAlarmMock,
      getAlarm: localGetAlarmMock,
      deleteAlarm: localDeleteAlarmMock,
    });
    const localState = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const trackerDo = aFakeIndividualTrackerDOWith({ viewStateResponse: { state: null } });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const logService = aFakeLogServiceWith();
    const errorSpy = vi.spyOn(logService, "error");
    const services = installFakeServicesWith({ env: localEnv, logService });
    vi.spyOn(localState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([
      aFakeIndividualTrackersRow({
        TrackerId: "t1",
        UserId: "user-1",
        Gamertag: "KnownTag",
        Status: "active",
        IsLive: 1,
      }),
    ]);
    const localUserTrackerDO = new UserTrackerDO(localState, localEnv, () => services, webSocketAdapter);

    const initialResponse = await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=user-1", { method: "GET" }),
    );
    expect(initialResponse.status).toBe(200);

    (localUserTrackerDO as unknown as { dirtyTrackerIds: Set<string> }).dirtyTrackerIds.add("t1");
    shouldFailNextPut = true;
    await localUserTrackerDO.alarm();

    expect(localSetAlarmMock).toHaveBeenCalledOnce();
    expect(localDeleteAlarmMock).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    const [loggedError, loggedContext] = errorSpy.mock.calls.at(-1) ?? [];
    expect(loggedError).toBe(postConsumeFailure);
    expect(loggedContext?.get("context")).toBe("UserTracker directory refresh error");
    expect(loggedContext?.get("userId")).toBe("user-1");
    expect(loggedContext?.get("refreshMode")).toBe("incremental");
    expect(loggedContext?.get("dirtyTrackerCount")).toBe("1");
  });

  it("logs refresh errors with fallback context when state enrichment fails", async () => {
    const refreshFailure = new Error("refresh state load failed");
    const enrichFailure = new Error("refresh context load failed");
    let getCalls = 0;
    let alarmTime: number | null = null;
    const localSetAlarmMock = vi.fn<DurableObjectStorage["setAlarm"]>(async (scheduledTime) => {
      alarmTime = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
      return Promise.resolve();
    });
    const localGetAlarmMock = vi.fn<DurableObjectStorage["getAlarm"]>(async () => {
      return Promise.resolve(alarmTime);
    });
    const localDeleteAlarmMock = vi.fn<DurableObjectStorage["deleteAlarm"]>(async () => {
      alarmTime = null;
      return Promise.resolve();
    });
    const sharedStorage = aFakeDurableObjectStorageWith({
      get: (async (key: string | string[]) => {
        getCalls += 1;
        if (getCalls === 2) {
          throw refreshFailure;
        }
        if (getCalls === 3) {
          throw enrichFailure;
        }
        if (typeof key === "string") {
          await Promise.resolve(undefined);
          return;
        }

        return await Promise.resolve(new Map<string, unknown>());
      }) as DurableObjectStorage["get"],
      setAlarm: localSetAlarmMock,
      getAlarm: localGetAlarmMock,
      deleteAlarm: localDeleteAlarmMock,
    });
    const localState = aFakeDurableObjectStateWith({ storage: sharedStorage });
    const localEnv = aFakeEnvWith();
    const logService = aFakeLogServiceWith();
    const errorSpy = vi.spyOn(logService, "error");
    const warnSpy = vi.spyOn(logService, "warn");
    const services = installFakeServicesWith({ env: localEnv, logService });
    vi.spyOn(localState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
    const localUserTrackerDO = new UserTrackerDO(localState, localEnv, () => services, webSocketAdapter);

    await localUserTrackerDO.alarm();

    expect(localSetAlarmMock).toHaveBeenCalledOnce();
    expect(localDeleteAlarmMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    const [warnError, warnContext] = warnSpy.mock.calls.at(-1) ?? [];
    expect(warnError).toBe(enrichFailure);
    expect(warnContext?.get("context")).toBe("UserTracker directory refresh error context load failed");
    expect(errorSpy).toHaveBeenCalled();
    const [loggedError, loggedContext] = errorSpy.mock.calls.at(-1) ?? [];
    expect(loggedError).toBe(refreshFailure);
    expect(loggedContext?.get("context")).toBe("UserTracker directory refresh error");
    expect(loggedContext?.get("userId")).toBe("unknown");
    expect(loggedContext?.get("refreshMode")).toBe("full");
    expect(loggedContext?.get("dirtyTrackerCount")).toBe("0");
  });

  it("stops the update loop through alarm when no websocket clients are connected", async () => {
    vi.spyOn(mockState, "getWebSockets").mockReturnValue([]);

    await userTrackerDO.alarm();

    expect(deleteAlarmMock).toHaveBeenCalledOnce();
  });

  it("does not re-arm follow alarm when the last websocket disconnects during a tick", async () => {
    vi.spyOn(mockState, "getWebSockets").mockReturnValueOnce([aFakeWebSocket()]).mockReturnValue([]);

    await userTrackerDO.alarm();

    expect(setAlarmMock).not.toHaveBeenCalled();
    expect(deleteAlarmMock).toHaveBeenCalledOnce();
  });

  it("resets tracker subscriptions when alarm refresh confirms an empty directory", async () => {
    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
        }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    const persistedStorage = new Map<string, unknown>();
    const closeSubscriptions = vi.fn();
    mockState.storage.get = (async (key: string | string[]) => {
      if (typeof key !== "string") {
        return await Promise.resolve(new Map());
      }

      return await Promise.resolve(persistedStorage.get(key));
    }) as DurableObjectStorage["get"];
    mockState.storage.put = (async (key: string, value: unknown) => {
      persistedStorage.set(key, value);
      await Promise.resolve();
    }) as DurableObjectStorage["put"];
    vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "active",
          IsLive: 1,
        }),
      ])
      .mockResolvedValueOnce([
        aFakeIndividualTrackersRow({
          TrackerId: "t1",
          UserId: "user-1",
          Gamertag: "KnownTag",
          Status: "stopped",
          IsLive: 0,
        }),
      ]);
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);
    Object.assign(localUserTrackerDO, {
      trackerSubscriptionsInstalled: true,
      closeTrackerSubscriptions: closeSubscriptions,
    });

    await localUserTrackerDO.fetch(new Request("http://do/view-state?userId=user-1", { method: "GET" }));
    await localUserTrackerDO.alarm();

    expect(closeSubscriptions).toHaveBeenCalledOnce();
    expect(deleteAlarmMock).toHaveBeenCalledOnce();
  });

  it("retries tracker subscription setup after a transient installation failure", async () => {
    const localEnv = aFakeEnvWith();
    const services = installFakeServicesWith({ env: localEnv });
    const subscriptionError = new Error("transient subscription failure");
    vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
    const findTrackersSpy = vi
      .spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockRejectedValueOnce(subscriptionError)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    await localUserTrackerDO.fetch(
      new Request("http://do/websocket?userId=user-1", {
        method: "GET",
        headers: { Upgrade: "websocket" },
      }),
    );
    await vi.waitFor(() => {
      expect(findTrackersSpy).toHaveBeenCalledTimes(1);
    });

    await localUserTrackerDO.fetch(
      new Request("http://do/websocket?userId=user-1", {
        method: "GET",
        headers: { Upgrade: "websocket" },
      }),
    );
    await vi.waitFor(() => {
      expect(findTrackersSpy).toHaveBeenCalledTimes(2);
    });
  });

  it("auto-starts a tracker when the auto-start action is requested and none is running for the xuid", async () => {
    const localEnv = aFakeEnvWith();
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([]);
    const createTrackerSpy = vi
      .spyOn(services.individualTrackerService, "createTracker")
      .mockResolvedValue(aFakeIndividualTrackersRow({ UserId: "user-1", Gamertag: "KnownTag", Xuid: "xuid-1" }));
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    const res = await localUserTrackerDO.fetch(
      new Request("http://do/auto-start?userId=user-1&gamertag=KnownTag&xuid=xuid-1", { method: "POST" }),
    );

    expect(res.status).toBe(200);
    expect(createTrackerSpy).toHaveBeenCalledWith({ userId: "user-1", gamertag: "KnownTag", xuid: "xuid-1" });
  });

  it("refreshes a connected websocket after auto-start creates its first tracker", async () => {
    const trackerRow = aFakeIndividualTrackersRow({
      TrackerId: "t1",
      UserId: "user-1",
      Gamertag: "KnownTag",
      Xuid: "xuid-1",
      Status: "active",
      IsLive: 1,
    });
    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
        }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValue([trackerRow]);
    const createTrackerSpy = vi.spyOn(services.individualTrackerService, "createTracker").mockResolvedValue(trackerRow);
    vi.spyOn(mockState, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    await localUserTrackerDO.fetch(
      new Request("http://do/websocket?userId=user-1", {
        method: "GET",
        headers: { Upgrade: "websocket" },
      }),
    );
    await localUserTrackerDO.fetch(
      new Request("http://do/auto-start?userId=user-1&gamertag=KnownTag&xuid=xuid-1", { method: "POST" }),
    );

    expect(createTrackerSpy).toHaveBeenCalledOnce();
    const broadcast = Preconditions.checkExists(
      webSocketAdapter.broadcasts.at(-1),
      "expected auto-start to broadcast the refreshed directory",
    );
    const parsed = userTrackerDirectoryMessageContract.parse(broadcast);
    expect(parsed.directory.liveTrackerId).toBe("t1");
    expect(parsed.directory.trackers).toHaveLength(1);
  });

  it("serializes an initial websocket directory build with auto-start", async () => {
    const trackerRow = aFakeIndividualTrackersRow({
      TrackerId: "t1",
      UserId: "user-1",
      Gamertag: "KnownTag",
      Xuid: "xuid-1",
      Status: "active",
      IsLive: 1,
    });
    const trackerDo = aFakeIndividualTrackerDOWith({
      viewStateResponse: {
        state: aFakeIndividualTrackerViewStateWith({
          trackerId: "t1",
          gamertag: "KnownTag",
          matches: [],
        }),
      },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo) });
    const services = installFakeServicesWith({ env: localEnv });
    const harness = aPersistentStateHarness();
    vi.spyOn(harness.state, "getWebSockets").mockReturnValue([aFakeWebSocket()]);

    let resolveInitialDirectory: (() => void) | undefined;
    const initialDirectoryBlocked = new Promise<void>((resolve) => {
      resolveInitialDirectory = resolve;
    });
    let lookupCount = 0;
    const findTrackersSpy = vi
      .spyOn(services.databaseService, "findIndividualTrackersByUserId")
      .mockImplementation(async () => {
        lookupCount += 1;
        if (lookupCount === 1) {
          await initialDirectoryBlocked;
          return [];
        }
        if (lookupCount === 2) {
          return [];
        }
        return [trackerRow];
      });
    vi.spyOn(services.individualTrackerService, "createTracker").mockResolvedValue(trackerRow);
    const localUserTrackerDO = new UserTrackerDO(harness.state, localEnv, () => services, webSocketAdapter);

    const websocketPromise = localUserTrackerDO.fetch(
      new Request("http://do/websocket?userId=user-1", {
        method: "GET",
        headers: { Upgrade: "websocket" },
      }),
    );
    await vi.waitFor(() => {
      expect(findTrackersSpy).toHaveBeenCalledTimes(1);
    });

    const autoStartPromise = localUserTrackerDO.fetch(
      new Request("http://do/auto-start?userId=user-1&gamertag=KnownTag&xuid=xuid-1", { method: "POST" }),
    );
    await vi.waitFor(() => {
      expect(findTrackersSpy).toHaveBeenCalledTimes(2);
    });
    Preconditions.checkExists(resolveInitialDirectory, "expected initial directory resolver")();

    await Promise.all([websocketPromise, autoStartPromise]);

    const initialMessage = Preconditions.checkExists(
      webSocketAdapter.initialMessages.at(-1),
      "expected websocket upgrade to include the post-auto-start directory",
    );
    const parsed = userTrackerDirectoryMessageContract.parse(initialMessage);
    expect(parsed.directory.liveTrackerId).toBe("t1");
    expect(parsed.directory.trackers).toHaveLength(1);
  });

  it("returns 405 when the auto-start action is requested with a non-POST method", async () => {
    const localEnv = aFakeEnvWith();
    const services = installFakeServicesWith({ env: localEnv });
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    const res = await localUserTrackerDO.fetch(
      new Request("http://do/auto-start?userId=user-1&gamertag=KnownTag&xuid=xuid-1", { method: "GET" }),
    );

    expect(res.status).toBe(405);
  });

  it("returns 400 from the auto-start action when gamertag or xuid are not provided", async () => {
    const localEnv = aFakeEnvWith();
    const services = installFakeServicesWith({ env: localEnv });
    const createTrackerSpy = vi.spyOn(services.individualTrackerService, "createTracker");
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    const res = await localUserTrackerDO.fetch(new Request("http://do/auto-start?userId=user-1", { method: "POST" }));

    expect(res.status).toBe(400);
    expect(createTrackerSpy).not.toHaveBeenCalled();
  });

  it("does not auto-start when view-state is requested", async () => {
    const localEnv = aFakeEnvWith();
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([]);
    const createTrackerSpy = vi.spyOn(services.individualTrackerService, "createTracker");
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    await localUserTrackerDO.fetch(
      new Request("http://do/view-state?userId=user-1&gamertag=KnownTag&xuid=xuid-1", { method: "GET" }),
    );

    expect(createTrackerSpy).not.toHaveBeenCalled();
  });

  it("does not auto-start when a websocket connects", async () => {
    const localEnv = aFakeEnvWith();
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([]);
    const createTrackerSpy = vi.spyOn(services.individualTrackerService, "createTracker");
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    await localUserTrackerDO.fetch(
      new Request("http://do/websocket?userId=user-1&gamertag=KnownTag&xuid=xuid-1", {
        method: "GET",
        headers: { Upgrade: "websocket" },
      }),
    );

    expect(createTrackerSpy).not.toHaveBeenCalled();
  });

  it("serializes concurrent auto-start attempts so only one tracker is created for the xuid", async () => {
    const localEnv = aFakeEnvWith();
    const services = installFakeServicesWith({ env: localEnv });

    let created = false;
    vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockImplementation(async () => {
      await Promise.resolve();
      return created ? [aFakeIndividualTrackersRow({ Xuid: "xuid-1", Status: "active" })] : [];
    });
    const createTrackerSpy = vi
      .spyOn(services.individualTrackerService, "createTracker")
      .mockImplementation(async () => {
        await Promise.resolve();
        created = true;
        return aFakeIndividualTrackersRow({ UserId: "user-1", Gamertag: "KnownTag", Xuid: "xuid-1" });
      });
    const localUserTrackerDO = new UserTrackerDO(mockState, localEnv, () => services, webSocketAdapter);

    const firstRequest = localUserTrackerDO.fetch(
      new Request("http://do/auto-start?userId=user-1&gamertag=KnownTag&xuid=xuid-1", { method: "POST" }),
    );
    const secondRequest = localUserTrackerDO.fetch(
      new Request("http://do/auto-start?userId=user-1&gamertag=KnownTag&xuid=xuid-1", { method: "POST" }),
    );

    await Promise.all([firstRequest, secondRequest]);

    expect(createTrackerSpy).toHaveBeenCalledTimes(1);
  });

  describe("source coordination", () => {
    async function setup(userId = "user-1"): Promise<{
      tracker: UserTrackerDO;
      create: () => UserTrackerDO;
      harness: PersistentStateHarness;
      findTrackers: MockInstance<DatabaseService["findIndividualTrackersByUserId"]>;
      player: ReturnType<typeof aFakeIndividualTrackerDOWith>;
    }> {
      const harness = aPersistentStateHarness();
      const sourceOne = aFakeIndividualTrackerDOWith({
        viewStateResponse: { state: aFakeIndividualTrackerViewStateWith({ trackerId: "source-1", gamertag: null }) },
      });
      const sourceTwo = aFakeIndividualTrackerDOWith({
        viewStateResponse: { state: aFakeIndividualTrackerViewStateWith({ trackerId: "source-2", gamertag: null }) },
      });
      const player = aFakeIndividualTrackerDOWith({ viewStateResponse: { state: null } });
      const namespace = aFakeDurableObjectNamespaceWith<IndividualTrackerDO>(player);
      vi.spyOn(namespace, "idFromName").mockImplementation((name) => aFakeDurableObjectId(name));
      vi.spyOn(namespace, "get").mockImplementation((id) => {
        if (id.toString().endsWith(":source-1")) {
          return sourceOne;
        }
        if (id.toString().endsWith(":source-2")) {
          return sourceTwo;
        }
        return player;
      });
      const localEnv = aFakeEnvWith({
        INDIVIDUAL_TRACKER_DO: namespace,
      });
      const services = installFakeServicesWith({ env: localEnv });
      const findTrackers = vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([]);
      const create = (): UserTrackerDO => new UserTrackerDO(harness.state, localEnv, () => services, webSocketAdapter);
      const tracker = create();
      const response = await tracker.fetch(new Request(`http://do/view-state?userId=${userId}`));
      expect(response.status).toBe(200);
      return { tracker, create, harness, findTrackers, player };
    }

    it("does not grant explicit authority to legacy live or first-active display choices", async () => {
      const { tracker, findTrackers } = await setup();
      findTrackers.mockResolvedValue([
        aFakeIndividualTrackersRow({ UserId: "user-1", TrackerId: "player", Status: "active", IsLive: 1 }),
      ]);
      await expect(tracker.getSourceCoordination("user-1")).resolves.toMatchObject({
        selection: { type: "user", trackerId: "player" },
      });
      await expect(tracker.getExplicitSelection("user-1")).resolves.toBeNull();
      findTrackers.mockResolvedValue([
        aFakeIndividualTrackersRow({ UserId: "user-1", TrackerId: "player", Status: "active", IsLive: 0 }),
      ]);
      await expect(tracker.getSourceCoordination("user-1")).resolves.toMatchObject({
        selection: { type: "user", trackerId: "player" },
      });
      await expect(tracker.getExplicitSelection("user-1")).resolves.toBeNull();
    });

    it("preserves a source selection made while the directory lookup is pending", async () => {
      const { tracker, findTrackers } = await setup();
      await tracker.addSourceReference("user-1", "source-1");
      const lookupStarted = Promise.withResolvers<undefined>();
      const releaseLookup = Promise.withResolvers<undefined>();
      findTrackers.mockImplementationOnce(async () => {
        lookupStarted.resolve(undefined);
        await releaseLookup.promise;
        return [];
      });

      const coordination = tracker.getSourceCoordination("user-1");
      await lookupStarted.promise;
      await tracker.selectSourceReference("user-1", "source-1");
      releaseLookup.resolve(undefined);

      await expect(coordination).resolves.toEqual({
        sourceTrackerIds: ["source-1"],
        selection: { type: "neatqueue", trackerId: "source-1" },
      });
    });

    it("keeps the previous source choice when player capture fails", async () => {
      const { tracker, player } = await setup();
      await tracker.addSourceReference("user-1", "source-1");
      await tracker.selectSourceReference("user-1", "source-1");
      vi.spyOn(player, "getPlayerRun").mockRejectedValueOnce(new Error("capture unavailable"));
      await expect(tracker.selectPlayerTracker("user-1", "player")).rejects.toThrow("capture unavailable");
      await expect(tracker.getExplicitSelection("user-1")).resolves.toEqual({
        type: "neatqueue",
        trackerId: "source-1",
      });
    });

    it("persists an explicit player run and switches between player and source choices", async () => {
      const { tracker, create, player } = await setup();
      const run = { userId: "user-1", trackerId: "player", runId: "run-1" };
      vi.spyOn(player, "getPlayerRun").mockResolvedValue({ ...run, [Symbol.dispose]: vi.fn() });
      const validate = vi.spyOn(player, "validatePlayerRun").mockResolvedValue(true);
      await tracker.addSourceReference("user-1", "source-1");
      await tracker.selectSourceReference("user-1", "source-1");
      await expect(create().getExplicitSelection("user-1")).resolves.toEqual({
        type: "neatqueue",
        trackerId: "source-1",
      });
      await tracker.selectPlayerTracker("user-1", "player");
      await expect(create().getExplicitSelection("user-1")).resolves.toEqual({ type: "user", run });
      expect(validate).toHaveBeenCalledWith(run);
      await tracker.addSourceReference("user-1", "source-2");
      await expect(create().getExplicitSelection("user-1")).resolves.toEqual({ type: "user", run });
      await tracker.selectSourceReference("user-1", "source-1");
      await expect(create().getExplicitSelection("user-1")).resolves.toEqual({
        type: "neatqueue",
        trackerId: "source-1",
      });
      await tracker.removeSourceReference("user-1", "source-1");
      await expect(create().getExplicitSelection("user-1")).resolves.toBeNull();
    });

    it("fails closed for stopped, replaced or unavailable selected runs without rebinding", async () => {
      const { tracker, create, player } = await setup();
      const run = { userId: "user-1", trackerId: "player", runId: "old-run" };
      const capture = vi.spyOn(player, "getPlayerRun").mockResolvedValue({ ...run, [Symbol.dispose]: vi.fn() });
      const validate = vi.spyOn(player, "validatePlayerRun").mockResolvedValue(false);
      await tracker.selectPlayerTracker("user-1", "player");
      await expect(create().getExplicitSelection("user-1")).resolves.toBeNull();
      expect(capture).toHaveBeenCalledTimes(1);
      validate.mockRejectedValueOnce(new Error("run unavailable"));
      await expect(tracker.getExplicitSelection("user-1")).rejects.toThrow("run unavailable");
      capture.mockResolvedValueOnce(null);
      await expect(tracker.selectPlayerTracker("user-1", "player")).rejects.toThrow("run is unavailable");
      await expect(tracker.getExplicitSelection("user-1")).resolves.toBeNull();
    });

    it("rejects wrong owners and serializes simultaneous player and source choices", async () => {
      const { tracker, player } = await setup();
      const run = { userId: "user-1", trackerId: "player", runId: "run-1" };
      vi.spyOn(player, "getPlayerRun").mockResolvedValue({ ...run, [Symbol.dispose]: vi.fn() });
      await tracker.addSourceReference("user-1", "source-1");
      await expect(tracker.selectPlayerTracker("user-2", "player")).rejects.toThrow("owner mismatch");
      await expect(tracker.getExplicitSelection("user-2")).rejects.toThrow("owner mismatch");
      const playerChoice = tracker.selectPlayerTracker("user-1", "player");
      const sourceChoice = tracker.selectSourceReference("user-1", "source-1");
      await Promise.all([playerChoice, sourceChoice]);
      await expect(tracker.getExplicitSelection("user-1")).resolves.toEqual({
        type: "neatqueue",
        trackerId: "source-1",
      });
    });

    it("persists references and selection across reloads and directory refreshes", async () => {
      const { tracker, create } = await setup();
      await Promise.all([
        tracker.addSourceReference("user-1", "source-1"),
        tracker.addSourceReference("user-1", "source-2"),
        tracker.addSourceReference("user-1", "source-1"),
      ]);
      await tracker.selectSourceReference("user-1", "source-1");
      await tracker.selectSourceReference("user-1", "source-2");

      const reloaded = create();
      await reloaded.fetch(new Request("http://do/view-state?userId=user-1"));
      await expect(reloaded.getSourceCoordination("user-1")).resolves.toEqual({
        sourceTrackerIds: ["source-1", "source-2"],
        selection: { type: "neatqueue", trackerId: "source-2" },
      });
      await reloaded.removeSourceReference("user-1", "source-1");
      await expect(create().getSourceCoordination("user-1")).resolves.toEqual({
        sourceTrackerIds: ["source-2"],
        selection: { type: "neatqueue", trackerId: "source-2" },
      });
    });

    describe("source directory projection", () => {
      async function setupProjection(withPlayer = true): Promise<{
        tracker: UserTrackerDO;
        create: () => UserTrackerDO;
        harness: PersistentStateHarness;
        sourceFetch: MockInstance<ReturnType<typeof aFakeIndividualTrackerDOWith>["fetch"]>;
        playerFetch: MockInstance<ReturnType<typeof aFakeIndividualTrackerDOWith>["fetch"]>;
        logError: MockInstance<ReturnType<typeof aFakeLogServiceWith>["error"]>;
        localEnv: Env;
        idFromName: MockInstance<Env["INDIVIDUAL_TRACKER_DO"]["idFromName"]>;
        player: ReturnType<typeof aFakeIndividualTrackerDOWith>;
      }> {
        const harness = aPersistentStateHarness();
        const player = aFakeIndividualTrackerDOWith({
          viewStateResponse: { state: aFakeIndividualTrackerViewStateWith({ trackerId: "player" }) },
        });
        const playerFetch = vi.spyOn(player, "fetch");
        const source = aFakeIndividualTrackerDOWith();
        const secondSource = aFakeIndividualTrackerDOWith({
          viewStateResponse: { state: aFakeIndividualTrackerViewStateWith({ trackerId: "source-2", gamertag: null }) },
        });
        const sourceFetch = vi.spyOn(source, "fetch").mockImplementation(
          async () =>
            await Promise.resolve(
              individualTrackerViewStateContract.toResponse({
                state: aFakeIndividualTrackerViewStateWith({
                  trackerId: "source",
                  displayName: "Finals",
                  gamertag: null,
                  activeSeriesContext: {
                    title: "Finals",
                    subtitle: null,
                    guildIconUrl: null,
                    teams: [
                      {
                        id: 0,
                        name: "Team",
                        players: [{ discordId: "private", discordName: "private", gamertag: "Player", xboxId: "xuid" }],
                      },
                    ],
                  },
                }),
              }),
            ),
        );
        const namespace = aFakeDurableObjectNamespaceWith<IndividualTrackerDO>(player);
        const idFromName = vi.spyOn(namespace, "idFromName").mockImplementation((name) => aFakeDurableObjectId(name));
        vi.spyOn(namespace, "get").mockImplementation((id) => {
          if (id.toString() === "user-1:source") {
            return source;
          }
          return id.toString() === "user-1:source-2" ? secondSource : player;
        });
        const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: namespace });
        const services = installFakeServicesWith({ env: localEnv });
        const logError = vi.spyOn(services.logService, "error");
        vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue(
          withPlayer
            ? [
                aFakeIndividualTrackersRow({
                  UserId: "user-1",
                  TrackerId: "player",
                  Gamertag: "Player",
                  Status: "active",
                  IsLive: 1,
                }),
              ]
            : [],
        );
        const create = (): UserTrackerDO =>
          new UserTrackerDO(harness.state, localEnv, () => services, webSocketAdapter);
        const tracker = create();
        expect((await tracker.fetch(new Request("http://do/view-state?userId=user-1"))).status).toBe(200);
        await tracker.addSourceReference("user-1", "source");
        return { tracker, create, harness, sourceFetch, playerFetch, logError, localEnv, idFromName, player };
      }
      it("projects an explicitly selected run and falls back after that run is replaced", async () => {
        const { tracker, harness, player } = await setupProjection();
        const run = { userId: "user-1", trackerId: "player", runId: "run-1" };
        vi.spyOn(player, "getPlayerRun").mockResolvedValue({ ...run, [Symbol.dispose]: vi.fn() });
        const validate = vi.spyOn(player, "validatePlayerRun").mockResolvedValue(true);
        await expect(tracker.selectPlayerTracker("user-1", "player")).resolves.toEqual({ status: "refreshed" });
        let response = await tracker.fetch(new Request("http://do/view-state?userId=user-1"));
        let directory = (await userTrackerViewStateContract.fromResponse(response)).state?.directory;
        expect(directory?.liveTrackerId).toBe("player");
        expect(directory?.trackers[0]?.isLive).toBe(true);

        await tracker.fetch(
          new Request("http://do/nudge", {
            method: "POST",
            body: JSON.stringify({ userId: "user-1", trackerId: "player", lastUpdateTime: "2026-12-16T00:00:00Z" }),
          }),
        );
        await vi.waitFor(() => {
          expect(player.validatePlayerRun).toHaveBeenCalledTimes(3);
        });
        expect(harness.persistedStorage.get(USER_TRACKER_STATE_KEY)).toMatchObject({
          viewState: { directory: { liveTrackerId: "player", trackers: [{ isLive: true }, { isLive: false }] } },
        });
        validate.mockResolvedValue(false);
        await tracker.fetch(
          new Request("http://do/nudge", {
            method: "POST",
            body: JSON.stringify({ userId: "user-1", trackerId: "player", lastUpdateTime: "2026-12-17T00:00:00Z" }),
          }),
        );
        await vi.waitFor(() => {
          expect(harness.persistedStorage.get(USER_TRACKER_STATE_KEY)).toMatchObject({
            viewState: { directory: { liveTrackerId: "player", trackers: [{ isLive: false }, { isLive: false }] } },
          });
        });
        response = await tracker.fetch(new Request("http://do/view-state?userId=user-1"));
        directory = (await userTrackerViewStateContract.fromResponse(response)).state?.directory;
        expect(directory?.liveTrackerId).toBe("player");
        expect(directory?.trackers[0]?.isLive).toBe(false);
        await expect(tracker.getExplicitSelection("user-1")).resolves.toBeNull();
      });
      it("projects mixed entries and selected source without exposing Discord identities", async () => {
        const { tracker, idFromName } = await setupProjection();
        let response = await tracker.fetch(new Request("http://do/view-state?userId=user-1"));
        let directory = (await userTrackerViewStateContract.fromResponse(response)).state?.directory;
        expect(directory?.liveTrackerId).toBe("player");
        expect(directory?.trackers.map(({ type, trackerId, isLive }) => ({ type, trackerId, isLive }))).toEqual([
          { type: "user", trackerId: "player", isLive: false },
          { type: "neatqueue", trackerId: "source", isLive: false },
        ]);
        expect(directory?.trackers[1]?.activeSeriesContext?.teams[0]?.players[0]).toMatchObject({
          discordId: null,
          discordName: null,
          gamertag: "Player",
          xboxId: "xuid",
        });
        expect(idFromName).toHaveBeenCalledWith("user-1:source");
        await tracker.selectSourceReference("user-1", "source");
        response = await tracker.fetch(new Request("http://do/view-state?userId=user-1"));
        directory = (await userTrackerViewStateContract.fromResponse(response)).state?.directory;
        expect(directory?.liveTrackerId).toBe("source");
        expect(directory?.trackers.map(({ isLive }) => isLive)).toEqual([false, true]);
      });
      it.each(["completed", "stopped"] as const)(
        "retains a selected %s source and falls back on removal",
        async (outcome) => {
          const { tracker, sourceFetch } = await setupProjection();
          await tracker.selectSourceReference("user-1", "source");
          sourceFetch.mockImplementation(
            async () =>
              await Promise.resolve(
                individualTrackerViewStateContract.toResponse({
                  state: aFakeIndividualTrackerViewStateWith({
                    trackerId: "source",
                    displayName: "Finals",
                    gamertag: null,
                    status: "stopped",
                    series: [
                      {
                        id: "series",
                        title: "Finals",
                        subtitle: "",
                        matchIds: [],
                        matchBackgroundUrls: [],
                        score: "0:0",
                        killsDeathsAssistsKda: "",
                        damageDealtTakenRatio: "",
                        sourceOutcome: outcome,
                      },
                    ],
                  }),
                }),
              ),
          );
          const response = await tracker.fetch(new Request("http://do/view-state?userId=user-1"));
          const directory = (await userTrackerViewStateContract.fromResponse(response)).state?.directory;
          expect(directory?.liveTrackerId).toBe("source");
          expect(directory?.trackers[1]).toMatchObject({
            status: "stopped",
            isLive: true,
            series: [{ sourceOutcome: outcome }],
          });
          await tracker.removeSourceReference("user-1", "source");
          const removed = await tracker.fetch(new Request("http://do/view-state?userId=user-1"));
          const afterRemoval = (await userTrackerViewStateContract.fromResponse(removed)).state?.directory;
          expect(afterRemoval?.liveTrackerId).toBe("player");
          expect(afterRemoval?.trackers).toHaveLength(1);
          expect(afterRemoval?.trackers[0]?.isLive).toBe(false);
        },
      );
      it("surfaces temporary and invalid source views without removing the reference", async () => {
        const { tracker, sourceFetch, harness } = await setupProjection();
        await tracker.selectSourceReference("user-1", "source");
        sourceFetch.mockRejectedValueOnce(new Error("unavailable"));
        expect((await tracker.fetch(new Request("http://do/view-state?userId=user-1"))).status).toBe(500);
        sourceFetch.mockResolvedValueOnce(individualTrackerViewStateContract.toResponse({ state: null }));
        expect((await tracker.fetch(new Request("http://do/view-state?userId=user-1"))).status).toBe(500);
        sourceFetch.mockResolvedValueOnce(
          individualTrackerViewStateContract.toResponse({
            state: aFakeIndividualTrackerViewStateWith({ trackerId: "source", gamertag: "Not a source" }),
          }),
        );
        expect((await tracker.fetch(new Request("http://do/view-state?userId=user-1"))).status).toBe(500);
        expect(harness.persistedStorage.get("userTrackerSources")).toEqual({
          sourceTrackerIds: ["source"],
          selectedSourceTrackerId: "source",
        });
        const recovered = await tracker.fetch(new Request("http://do/view-state?userId=user-1"));
        expect((await userTrackerViewStateContract.fromResponse(recovered)).state?.directory.liveTrackerId).toBe(
          "source",
        );
      });
      it("resolves identical source IDs against each owner rather than another owner's tracker", async () => {
        const { tracker, localEnv, idFromName } = await setupProjection();
        const otherState = aPersistentStateHarness().state;
        const services = installFakeServicesWith({ env: localEnv });
        vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockResolvedValue([]);
        const other = new UserTrackerDO(otherState, localEnv, () => services, webSocketAdapter);
        await other.fetch(new Request("http://do/view-state?userId=user-2"));
        await expect(other.addSourceReference("user-2", "source")).resolves.toMatchObject({ status: "refresh-failed" });
        expect(idFromName).toHaveBeenCalledWith("user-2:source");
        expect((await tracker.fetch(new Request("http://do/view-state?userId=user-1"))).status).toBe(200);
        await expect(tracker.selectSourceReference("user-2", "source")).rejects.toThrow("owner mismatch");
      });
      it("refreshes source views on nudges without losing the player fallback", async () => {
        const { tracker, harness, sourceFetch } = await setupProjection();
        await tracker.selectSourceReference("user-1", "source");
        await tracker.fetch(new Request("http://do/view-state?userId=user-1"));
        sourceFetch.mockImplementation(
          async () =>
            await Promise.resolve(
              individualTrackerViewStateContract.toResponse({
                state: aFakeIndividualTrackerViewStateWith({
                  trackerId: "source",
                  gamertag: null,
                  displayName: "Updated",
                }),
              }),
            ),
        );
        await tracker.fetch(
          new Request("http://do/nudge", {
            method: "POST",
            body: JSON.stringify({ userId: "user-1", trackerId: "source", lastUpdateTime: "2026-12-17T00:00:00Z" }),
          }),
        );
        await vi.waitFor(() => {
          expect(harness.persistedStorage.get(USER_TRACKER_STATE_KEY)).toMatchObject({
            viewState: {
              directory: { liveTrackerId: "source", trackers: [{ trackerId: "player" }, { displayName: "Updated" }] },
            },
          });
        });
        await tracker.removeSourceReference("user-1", "source");
        await tracker.fetch(
          new Request("http://do/nudge", {
            method: "POST",
            body: JSON.stringify({ userId: "user-1", trackerId: "player", lastUpdateTime: "2026-12-17T00:00:01Z" }),
          }),
        );
        await vi.waitFor(() => {
          expect(harness.persistedStorage.get(USER_TRACKER_STATE_KEY)).toMatchObject({
            viewState: { directory: { liveTrackerId: "player", trackers: [{ trackerId: "player", isLive: false }] } },
          });
        });
      });
      it.each(["resolves", "rejects", "later"] as const)("preserves nudges: %s", async (outcome) => {
        const { tracker, harness, sourceFetch, playerFetch, logError } = await setupProjection();
        const lookupError = new Error("owner lookup unavailable");
        vi.spyOn(harness.state, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
        const write = vi.spyOn(harness.state.storage, "put");
        const get = harness.state.storage.get.bind(harness.state.storage);
        const lookupStarted = Promise.withResolvers<undefined>();
        const releaseLookup = Promise.withResolvers<undefined>();
        let delayNextStateRead = false;
        vi.spyOn(harness.state.storage, "get").mockImplementation((async (key: string) => {
          if (key === USER_TRACKER_STATE_KEY && delayNextStateRead) {
            delayNextStateRead = false;
            lookupStarted.resolve(undefined);
            await releaseLookup.promise;
            if (outcome !== "resolves") {
              throw lookupError;
            }
          }
          return await get(key);
        }) as DurableObjectStorage["get"]);
        playerFetch.mockClear();
        playerFetch.mockImplementation(
          async () =>
            await Promise.resolve(
              individualTrackerViewStateContract.toResponse({
                state: aFakeIndividualTrackerViewStateWith({
                  trackerId: "player",
                  lastUpdateTime: "2026-12-17T01:00:00.000Z",
                }),
              }),
            ),
        );
        sourceFetch.mockImplementationOnce(async () => {
          delayNextStateRead = true;
          return await Promise.resolve(
            individualTrackerViewStateContract.toResponse({
              state: aFakeIndividualTrackerViewStateWith({
                trackerId: "source",
                gamertag: null,
                displayName: "Stale source",
              }),
            }),
          );
        });
        const nudge = async (trackerId: string): Promise<Response> =>
          await tracker.fetch(
            new Request("http://do/nudge", {
              method: "POST",
              body: JSON.stringify({ userId: "user-1", trackerId, lastUpdateTime: "2026-12-17T00:00:00Z" }),
            }),
          );
        expect((await nudge("player")).status).toBe(200);
        await lookupStarted.promise;
        if (outcome !== "later") {
          expect((await nudge("source")).status).toBe(200);
        }
        releaseLookup.resolve(undefined);
        if (outcome === "later") {
          await vi.waitFor(() => {
            expect(logError.mock.calls.some(([error]) => error === lookupError)).toBe(true);
          });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect((await nudge("source")).status).toBe(200);
        }
        await vi.waitFor(() => {
          expect(harness.persistedStorage.get(USER_TRACKER_STATE_KEY)).toMatchObject({
            viewState: {
              directory: {
                liveTrackerId: "player",
                trackers: [{ lastUpdateTime: "2026-12-17T01:00:00.000Z" }, { displayName: "Finals" }],
              },
            },
          });
        });
        expect(JSON.stringify(write.mock.calls)).not.toContain("Stale source");
        expect(JSON.stringify(webSocketAdapter.broadcasts)).not.toContain("Stale source");
        expect(
          playerFetch.mock.calls.filter(([input]) => typeof input === "string" && input.includes("/view-state")),
        ).toHaveLength(2);
        if (outcome !== "resolves") {
          expect(logError.mock.calls.some(([error]) => error === lookupError)).toBe(true);
        }
      });
      it("does not overwrite a different owner discovered before publication", async () => {
        const { create, harness, sourceFetch } = await setupProjection();
        const tracker = create();
        const write = vi.spyOn(harness.state.storage, "put");
        const broadcastCount = webSocketAdapter.broadcasts.length;
        sourceFetch.mockImplementationOnce(async () => {
          harness.persistedStorage.set(USER_TRACKER_STATE_KEY, {
            state: { userId: "user-2", lastUpdateTime: "2026-01-01T00:00:00.000Z" },
            viewState: null,
          });
          return await Promise.resolve(
            individualTrackerViewStateContract.toResponse({
              state: aFakeIndividualTrackerViewStateWith({ trackerId: "source", gamertag: null }),
            }),
          );
        });
        const response = await tracker.fetch(new Request("http://do/view-state?userId=user-1"));
        expect(response.status).toBe(500);
        expect(harness.persistedStorage.get(USER_TRACKER_STATE_KEY)).toMatchObject({ state: { userId: "user-2" } });
        expect(write).not.toHaveBeenCalled();
        expect(webSocketAdapter.broadcasts).toHaveLength(broadcastCount);
      });
      it("broadcasts mutations to connected clients and starts and stops the alarm", async () => {
        const { tracker, harness } = await setupProjection(false);
        await tracker.removeSourceReference("user-1", "source");
        vi.spyOn(harness.state, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
        await expect(tracker.addSourceReference("user-1", "source")).resolves.toEqual({ status: "refreshed" });
        await expect(tracker.selectSourceReference("user-1", "source")).resolves.toEqual({ status: "refreshed" });
        expect(
          userTrackerDirectoryMessageContract.parse(Preconditions.checkExists(webSocketAdapter.broadcasts.at(-1)))
            .directory.liveTrackerId,
        ).toBe("source");
        expect(harness.setAlarmMock).toHaveBeenCalled();
        await expect(tracker.removeSourceReference("user-1", "source")).resolves.toEqual({ status: "refreshed" });
        expect(
          userTrackerDirectoryMessageContract.parse(Preconditions.checkExists(webSocketAdapter.broadcasts.at(-1)))
            .directory,
        ).toMatchObject({ trackers: [], liveTrackerId: null });
        expect(harness.deleteAlarmMock).toHaveBeenCalled();
      });
      it.each(["add source", "select source", "clear selection", "remove source"] as const)(
        "does not broadcast a stale in-flight view after %s",
        async (action) => {
          const { tracker, harness, sourceFetch } = await setupProjection();
          if (action !== "select source") {
            await tracker.selectSourceReference("user-1", "source");
          }
          vi.spyOn(harness.state, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
          let resolveLookup: ((response: Response) => void) | undefined;
          const delayed = new Promise<Response>((resolve) => {
            resolveLookup = resolve;
          });
          sourceFetch.mockImplementationOnce(async () => await delayed);
          const calls = sourceFetch.mock.calls.length;
          const refresh = tracker.alarm();
          await vi.waitFor(() => {
            expect(sourceFetch).toHaveBeenCalledTimes(calls + 1);
          });
          const mutation =
            action === "add source"
              ? tracker.addSourceReference("user-1", "source-2")
              : action === "remove source"
                ? tracker.removeSourceReference("user-1", "source")
                : tracker.selectSourceReference("user-1", action === "select source" ? "source" : null);
          await vi.waitFor(() => {
            expect(harness.persistedStorage.get("userTrackerSources")).toMatchObject({
              selectedSourceTrackerId: action === "select source" || action === "add source" ? "source" : null,
              sourceTrackerIds:
                action === "remove source" ? [] : action === "add source" ? ["source", "source-2"] : ["source"],
            });
          });
          Preconditions.checkExists(resolveLookup)(
            individualTrackerViewStateContract.toResponse({
              state: aFakeIndividualTrackerViewStateWith({
                trackerId: "source",
                gamertag: null,
                displayName: "Stale view",
              }),
            }),
          );
          await Promise.all([refresh, mutation]);
          const directories = webSocketAdapter.broadcasts.map(
            (message) => userTrackerDirectoryMessageContract.parse(message).directory,
          );
          expect(
            directories.some((directory) => directory.trackers.some((entry) => entry.displayName === "Stale view")),
          ).toBe(false);
          const sourceSelected = action === "select source" || action === "add source";
          expect(directories.at(-1)?.liveTrackerId).toBe(sourceSelected ? "source" : "player");
          expect(directories.at(-1)?.trackers[0]?.isLive).toBe(false);
          expect(directories.at(-1)?.trackers.some((entry) => entry.trackerId === "source-2")).toBe(
            action === "add source",
          );
        },
      );
      it("retains retry alarms for repeated source lookup failures with an empty cached directory", async () => {
        const { tracker, harness, sourceFetch } = await setupProjection(false);
        await tracker.removeSourceReference("user-1", "source");
        const connect = async (): Promise<Response> =>
          await tracker.fetch(new Request("http://do/websocket?userId=user-1", { headers: { Upgrade: "websocket" } }));
        expect((await connect()).status).toBe(200);
        vi.spyOn(harness.state, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
        harness.setAlarmMock.mockClear();
        harness.deleteAlarmMock.mockClear();
        sourceFetch
          .mockRejectedValueOnce(new Error("unavailable"))
          .mockRejectedValueOnce(new Error("unavailable"))
          .mockRejectedValueOnce(new Error("unavailable"));
        await expect(tracker.addSourceReference("user-1", "source")).resolves.toEqual({
          status: "refresh-failed",
          error: "Source tracker directory lookup failed: unavailable",
        });
        expect(harness.persistedStorage.get("userTrackerSources")).toMatchObject({
          sourceTrackerIds: ["source"],
          selectedSourceTrackerId: null,
        });
        expect(harness.persistedStorage.get(USER_TRACKER_STATE_KEY)).toMatchObject({
          viewState: { directory: { trackers: [] } },
        });
        expect(await harness.state.storage.getAlarm()).not.toBeNull();
        expect((await connect()).status).toBe(200);
        expect(await harness.state.storage.getAlarm()).not.toBeNull();
        await tracker.alarm();
        await tracker.alarm();
        expect(harness.setAlarmMock).toHaveBeenCalledTimes(4);
        expect(harness.deleteAlarmMock).not.toHaveBeenCalled();
        await tracker.alarm();
        expect(
          userTrackerDirectoryMessageContract.parse(Preconditions.checkExists(webSocketAdapter.broadcasts.at(-1)))
            .directory.trackers[0]?.trackerId,
        ).toBe("source");
        harness.setAlarmMock.mockRejectedValueOnce(new Error("alarm unavailable"));
        await expect(tracker.selectSourceReference("user-1", "source")).resolves.toEqual({
          status: "sync-failed",
          error: "alarm unavailable",
        });
        expect(harness.persistedStorage.get("userTrackerSources")).toMatchObject({ selectedSourceTrackerId: "source" });
        await expect(tracker.selectSourceReference("user-1", "source")).resolves.toEqual({ status: "refreshed" });
      });
      it("preserves an existing source retry across reconstruction but pauses for an empty unreferenced directory", async () => {
        const { tracker, create, harness, sourceFetch } = await setupProjection(false);
        await tracker.removeSourceReference("user-1", "source");
        const connect = async (target: UserTrackerDO): Promise<Response> =>
          await target.fetch(new Request("http://do/websocket?userId=user-1", { headers: { Upgrade: "websocket" } }));
        expect((await connect(tracker)).status).toBe(200);
        vi.spyOn(harness.state, "getWebSockets").mockReturnValue([aFakeWebSocket()]);
        sourceFetch.mockRejectedValueOnce(new Error("unavailable"));
        await expect(tracker.addSourceReference("user-1", "source")).resolves.toMatchObject({
          status: "refresh-failed",
        });
        const retryAt = await harness.state.storage.getAlarm();
        expect(retryAt).not.toBeNull();

        const reloaded = create();
        vi.spyOn(harness.state.storage, "getAlarm").mockRejectedValueOnce(new Error("storage unavailable"));
        expect((await connect(reloaded)).status).toBe(500);
        expect(await harness.state.storage.getAlarm()).toBe(retryAt);
        await harness.state.storage.deleteAlarm();
        expect((await connect(reloaded)).status).toBe(200);
        expect(await harness.state.storage.getAlarm()).toBeNull();
        await harness.state.storage.setAlarm(Preconditions.checkExists(retryAt));
        expect((await connect(reloaded)).status).toBe(200);
        expect(await harness.state.storage.getAlarm()).toBe(retryAt);
        await reloaded.alarm();
        expect(
          userTrackerDirectoryMessageContract.parse(Preconditions.checkExists(webSocketAdapter.broadcasts.at(-1)))
            .directory.trackers[0]?.trackerId,
        ).toBe("source");

        await reloaded.removeSourceReference("user-1", "source");
        await harness.state.storage.setAlarm(Date.now() + 10_000);
        expect((await connect(create())).status).toBe(200);
        expect(await harness.state.storage.getAlarm()).toBeNull();
      });
    });

    it("isolates owners and rejects operations against another or uninitialized owner", async () => {
      const first = await setup();
      const second = await setup("user-2");
      await first.tracker.addSourceReference("user-1", "source-1");
      await second.tracker.addSourceReference("user-2", "source-2");
      await expect(first.tracker.hasSourceReference("user-1", "source-1")).resolves.toBe(true);
      await expect(first.tracker.hasSourceReference("user-1", "source-2")).resolves.toBe(false);
      await expect(first.tracker.hasSourceReference("user-2", "source-1")).rejects.toThrow("owner mismatch");
      await expect(first.tracker.selectSourceReference("user-2", "source-1")).rejects.toThrow("owner mismatch");
      await expect(first.tracker.removeSourceReference("user-2", "source-1")).rejects.toThrow("owner mismatch");
      await expect(first.tracker.getSourceCoordination("user-2")).rejects.toThrow("owner mismatch");
      const uninitialized = new UserTrackerDO(aPersistentStateHarness().state, env, installFakeServicesWith);
      await expect(uninitialized.addSourceReference("user-1", "source-3")).rejects.toThrow("not initialized");
      await expect(uninitialized.selectPlayerTracker("user-1", "player")).rejects.toThrow("not initialized");
      await expect(uninitialized.getExplicitSelection("user-1")).rejects.toThrow("not initialized");
      await expect(first.create().getSourceCoordination("user-1")).resolves.toMatchObject({
        sourceTrackerIds: ["source-1"],
      });
      await expect(second.create().getSourceCoordination("user-2")).resolves.toMatchObject({
        sourceTrackerIds: ["source-2"],
      });
    });

    it("restores display fallback after an explicitly selected player stops and restarts", async () => {
      const { tracker, create, player, findTrackers } = await setup();
      const run = { userId: "user-1", trackerId: "player", runId: "old-run" };
      vi.spyOn(player, "getPlayerRun").mockResolvedValue({ ...run, [Symbol.dispose]: vi.fn() });
      const validate = vi.spyOn(player, "validatePlayerRun").mockResolvedValue(true);
      findTrackers.mockResolvedValue([
        aFakeIndividualTrackersRow({ UserId: "user-1", TrackerId: "player", Status: "active", IsLive: 0 }),
      ]);
      await tracker.selectPlayerTracker("user-1", "player");
      validate.mockResolvedValue(false);
      findTrackers.mockResolvedValue([]);
      await expect(create().getSourceCoordination("user-1")).resolves.toMatchObject({ selection: null });
      findTrackers.mockResolvedValue([
        aFakeIndividualTrackersRow({ UserId: "user-1", TrackerId: "player", Status: "active", IsLive: 0 }),
      ]);
      const restarted = create();
      await expect(restarted.getSourceCoordination("user-1")).resolves.toMatchObject({
        selection: { type: "user", trackerId: "player" },
      });
      await expect(restarted.getExplicitSelection("user-1")).resolves.toBeNull();
    });

    it("binds a previously uninitialized owner before accepting player selection", async () => {
      const harness = aPersistentStateHarness();
      const player = aFakeIndividualTrackerDOWith();
      const run = { userId: "user-1", trackerId: "player", runId: "run" };
      vi.spyOn(player, "getPlayerRun").mockResolvedValue({ ...run, [Symbol.dispose]: vi.fn() });
      vi.spyOn(player, "validatePlayerRun").mockResolvedValue(true);
      const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(player) });
      const tracker = new UserTrackerDO(harness.state, localEnv, installFakeServicesWith, webSocketAdapter);
      await tracker.initializeOwner("user-1");
      await expect(tracker.initializeOwner("user-2")).rejects.toThrow("owner mismatch");
      await tracker.selectPlayerTracker("user-1", "player");
      const reloaded = new UserTrackerDO(harness.state, localEnv, installFakeServicesWith, webSocketAdapter);
      await expect(reloaded.getExplicitSelection("user-1")).resolves.toEqual({ type: "user", run });
      await expect(reloaded.getExplicitSelection("user-2")).rejects.toThrow("owner mismatch");
    });

    it("falls back to first active or no player on removal or clearing selection", async () => {
      const { tracker, findTrackers } = await setup();
      const paused = aFakeIndividualTrackersRow({ UserId: "user-1", TrackerId: "paused", Status: "paused", IsLive: 0 });
      const active = aFakeIndividualTrackersRow({ UserId: "user-1", TrackerId: "active", Status: "active", IsLive: 0 });
      const live = aFakeIndividualTrackersRow({ UserId: "user-1", TrackerId: "live", Status: "active", IsLive: 1 });
      findTrackers.mockResolvedValue([paused, active, live]);
      await tracker.addSourceReference("user-1", "source-1");
      await tracker.selectSourceReference("user-1", "source-1");
      await tracker.removeSourceReference("user-1", "source-1");
      await expect(tracker.getSourceCoordination("user-1")).resolves.toEqual({
        sourceTrackerIds: [],
        selection: { type: "user", trackerId: "active" },
      });
      findTrackers.mockResolvedValue([paused, active]);
      await tracker.addSourceReference("user-1", "source-2");
      await tracker.selectSourceReference("user-1", "source-2");
      await tracker.selectSourceReference("user-1", null);
      await expect(tracker.getSourceCoordination("user-1")).resolves.toEqual({
        sourceTrackerIds: ["source-2"],
        selection: { type: "user", trackerId: "active" },
      });
      findTrackers.mockResolvedValue([paused]);
      await expect(tracker.getSourceCoordination("user-1")).resolves.toMatchObject({ selection: null });
    });

    it("keeps references through lookup and storage failures and rejects unregistered selection", async () => {
      const { tracker, create, harness, findTrackers } = await setup();
      await tracker.addSourceReference("user-1", "source-1");
      await expect(tracker.selectSourceReference("user-1", "missing")).rejects.toThrow("not registered");
      findTrackers.mockRejectedValueOnce(new Error("lookup unavailable"));
      await expect(tracker.getSourceCoordination("user-1")).rejects.toThrow("lookup unavailable");
      vi.spyOn(harness.state.storage, "put").mockRejectedValueOnce(new Error("storage unavailable"));
      await expect(tracker.selectSourceReference("user-1", "source-1")).rejects.toThrow("storage unavailable");
      await expect(create().getSourceCoordination("user-1")).resolves.toEqual({
        sourceTrackerIds: ["source-1"],
        selection: null,
      });
      await tracker.selectSourceReference("user-1", "source-1");
      findTrackers.mockRejectedValue(new Error("lookup unavailable"));
      await expect(create().getSourceCoordination("user-1")).resolves.toEqual({
        sourceTrackerIds: ["source-1"],
        selection: { type: "neatqueue", trackerId: "source-1" },
      });
    });
  });
});

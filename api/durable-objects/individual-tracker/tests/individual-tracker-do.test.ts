import { AssetKind, MatchType, RequestError, GameVariantCategory, MatchOutcome } from "halo-infinite-api";
import { describe, beforeEach, it, expect, vi, afterEach } from "vitest";
import type { MockInstance } from "vitest";
import { addSeconds } from "date-fns";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { getDurationInSeconds } from "@guilty-spark/shared/halo/duration";
import { trackerViewMessageContract } from "@guilty-spark/shared/contracts/individual-tracker/view";
import {
  aFakeCoreStatsWith,
  aFakeMatchStatsWith,
  aFakePlayerWith,
  aFakeTeamWith,
} from "@guilty-spark/shared/halo/fakes/data";
import type { HaloInfiniteClient, PlayerMatchHistory } from "halo-infinite-api";
import type { MockProxy } from "vitest-mock-extended";
import { mock } from "vitest-mock-extended";
import type { IndividualTrackerStartRequest } from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/lifecycle";
import { individualTrackerStartContract } from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/lifecycle";
import type { LiveTrackerObserverSnapshot } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-snapshot";
import type {
  SeriesStartedPayload,
  SeriesSubstitutedPayload,
} from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/nudge";
import { trackerChangedPayloadSchema } from "@guilty-spark/shared/contracts/durable-objects/user-tracker/nudge";
import { IndividualTrackerDO } from "../individual-tracker-do";
import { aFakeMapAssetWith } from "../../../services/halo/fakes/data";
import { installFakeServicesWith } from "../../../services/fakes/services";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import type { Services } from "../../../services/install";
import type { UserTokenProvider } from "../../../services/halo/user-token-provider";
import {
  aFakeDurableObjectNamespaceWith,
  aFakeDurableObjectStateWith,
  aFakeWebSocket,
} from "../../../base/fakes/do.fake";
import { aFakeWebSocketHibernationAdapter } from "../../../base/fakes/websocket-hibernation-adapter.fake";
import type { FakeWebSocketHibernationAdapter } from "../../../base/fakes/websocket-hibernation-adapter.fake";
import { aFakeUserTrackerDOWith } from "../../user-tracker/fakes/user-tracker-do.fake";
import type {
  IndividualTrackerInternalState,
  IndividualTrackerStartResponse,
  IndividualTrackerStatusResponse,
  IndividualTrackerViewStateResponse,
  IndividualTrackerSelectMatchesResponse,
  IndividualTrackerStartSeriesRequest,
  ActiveSeries,
  ActiveSeriesContext,
  IndividualTrackerMatchSummary,
  SeriesTeam,
} from "../types";
import {
  aFakeIndividualTrackerInternalStateWith,
  aFakeIndividualTrackerMatchSummaryWith,
  aFakeFollowedSourceWith,
} from "../fakes/individual-tracker-do.fake";
import { aFakeIndividualTrackersRow } from "../../../services/database/fakes/database.fake";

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

const aFakeWinMatchStats = (): ReturnType<typeof aFakeMatchStatsWith> =>
  aFakeMatchStatsWith({
    MatchInfo: { ...aFakeMatchStatsWith().MatchInfo, GameVariantCategory: GameVariantCategory.MultiplayerSlayer },
    Teams: [
      aFakeTeamWith({
        TeamId: 0,
        Stats: { CoreStats: aFakeCoreStatsWith({ Score: 50 }), PvpStats: { Kills: 0, Deaths: 0, Assists: 0, KDA: 0 } },
      }),
      aFakeTeamWith({
        TeamId: 1,
        Stats: { CoreStats: aFakeCoreStatsWith({ Score: 42 }), PvpStats: { Kills: 0, Deaths: 0, Assists: 0, KDA: 0 } },
      }),
    ],
  });

type IndividualTrackerUserStartRequest = Extract<IndividualTrackerStartRequest, { type?: "user" | undefined }>;

const createMockStartRequest = (
  overrides: Partial<Pick<IndividualTrackerUserStartRequest, "seriesSeed" | "selection">> & {
    searchStartTime?: string | undefined;
  } = {},
): IndividualTrackerUserStartRequest => {
  const { searchStartTime, ...optionalOverrides } = overrides;
  return {
    userId: "test-user-id",
    trackerId: "test-tracker-id",
    xuid: "test-xuid",
    gamertag: "TestGamertag",
    searchStartTime: searchStartTime ?? new Date().toISOString(),
    ...optionalOverrides,
  };
};

const aFakePlayerMatch = (
  matchId: string,
  startTime: string,
  outcome = 2,
  duration = "PT10M",
  isMatchmaking = false,
): PlayerMatchHistory =>
  ({
    MatchId: matchId,
    Outcome: outcome,
    MatchInfo: {
      StartTime: startTime,
      EndTime: addSeconds(new Date(startTime), getDurationInSeconds(duration)).toISOString(),
      Duration: duration,
      GameVariantCategory: 6,
      MapVariant: { AssetId: "map-asset", VersionId: "v1" },
      UgcGameVariant: { AssetId: "mode-asset", VersionId: "v1" },
      ...(isMatchmaking ? { Playlist: { AssetId: "playlist-asset", VersionId: "v1" } } : {}),
    },
  }) as unknown as PlayerMatchHistory;

const lastPersistedState = (
  spy: MockInstance<(key: string, value: IndividualTrackerInternalState) => Promise<void>>,
): IndividualTrackerInternalState => {
  const lastCall = spy.mock.calls.at(-1);
  if (lastCall == null) {
    throw new Error("expected state to be persisted");
  }
  return lastCall[1];
};

describe("IndividualTrackerDO", () => {
  let individualTrackerDO: IndividualTrackerDO;
  let mockState: DurableObjectState;
  let mockStorage: DurableObjectStorage;
  let services: Services;
  let env: Env;
  let storageGetSpy: MockInstance<(key: string) => Promise<IndividualTrackerInternalState | null>>;
  let storagePutSpy: MockInstance<(key: string, value: IndividualTrackerInternalState) => Promise<void>>;
  let storageDeleteSpy: MockInstance<typeof mockStorage.delete>;
  let storageSetAlarmSpy: MockInstance<typeof mockStorage.setAlarm>;
  let storageDeleteAlarmSpy: MockInstance<typeof mockStorage.deleteAlarm>;
  let ownerClient: MockProxy<HaloInfiniteClient>;
  let getClientForUser: MockInstance<UserTokenProvider["getClientForUser"]>;
  let clearCachedClient: MockInstance<UserTokenProvider["clearCachedClient"]>;
  let userTokenProvider: UserTokenProvider;

  beforeEach(() => {
    vi.useFakeTimers({
      now: new Date("2024-11-26T12:00:00.000Z"),
    });

    mockState = aFakeDurableObjectStateWith();
    mockStorage = mockState.storage;

    ownerClient = mock<HaloInfiniteClient>();
    ownerClient.getPlayerMatches.mockResolvedValue([]);
    ownerClient.getMatchStats.mockResolvedValue(aFakeWinMatchStats());
    getClientForUser = vi.fn<UserTokenProvider["getClientForUser"]>().mockResolvedValue(ownerClient);
    clearCachedClient = vi.fn<UserTokenProvider["clearCachedClient"]>();
    userTokenProvider = { getClientForUser, clearCachedClient } as unknown as UserTokenProvider;

    services = installFakeServicesWith({ userTokenProvider });
    env = aFakeEnvWith();

    storageGetSpy = vi.spyOn(mockStorage, "get");
    storagePutSpy = vi.spyOn(mockStorage, "put");
    storageDeleteSpy = vi.spyOn(mockStorage, "delete");
    storageSetAlarmSpy = vi.spyOn(mockStorage, "setAlarm");
    storageDeleteAlarmSpy = vi.spyOn(mockStorage, "deleteAlarm");

    individualTrackerDO = new IndividualTrackerDO(mockState, env, () => services);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("constructor", () => {
    it("initializes services correctly", () => {
      expect(individualTrackerDO).toBeInstanceOf(IndividualTrackerDO);
    });
  });

  describe("fetch()", () => {
    it("returns 404 for unknown endpoints", async () => {
      const response = await individualTrackerDO.fetch(new Request("http://do/unknown", { method: "GET" }));

      expect(response.status).toBe(404);
      const text = await response.text();
      expect(text).toBe("Not Found");
    });

    it("returns 500 when storage throws", async () => {
      storageGetSpy.mockRejectedValue(new Error("Storage error"));

      const response = await individualTrackerDO.fetch(new Request("http://do/status", { method: "GET" }));

      expect(response.status).toBe(500);
      const text = await response.text();
      expect(text).toBe("Internal Server Error");
    });
  });

  describe("player runs", () => {
    let persisted: IndividualTrackerInternalState | null;
    const userId = "test-user-id";
    const trackerId = "test-tracker-id";
    const start = async (): Promise<Response> =>
      await individualTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(createMockStartRequest()) }),
      );

    beforeEach(() => {
      persisted = null;
      storageGetSpy.mockImplementation(async () => Promise.resolve(structuredClone(persisted)));
      storagePutSpy.mockImplementation(async (_key, value) => {
        persisted = structuredClone(value);
        return Promise.resolve();
      });
    });

    it("retains a run through import retry and object recreation without exposing it in public state", async () => {
      const response = await start();
      expect(response.status).toBe(200);
      expect(await response.json()).not.toHaveProperty("state.playerRunId");
      const run = Preconditions.checkExists(await individualTrackerDO.getPlayerRun(userId, trackerId));
      const update = await individualTrackerDO.fetch(
        new Request("http://do/select-matches", { method: "PUT", body: JSON.stringify({ matchIds: [] }) }),
      );
      expect(update.status).toBe(200);
      individualTrackerDO = new IndividualTrackerDO(mockState, env, () => services);
      expect(await individualTrackerDO.getPlayerRun(userId, trackerId)).toEqual(run);
      expect(await individualTrackerDO.validatePlayerRun(run)).toBe(true);
    });

    it("invalidates replacement and stopped runs even when every start has the same timestamp", async () => {
      await start();
      const first = Preconditions.checkExists(await individualTrackerDO.getPlayerRun(userId, trackerId));
      await start();
      const replacement = Preconditions.checkExists(await individualTrackerDO.getPlayerRun(userId, trackerId));
      expect(replacement.runId).not.toBe(first.runId);
      expect(await individualTrackerDO.validatePlayerRun(first)).toBe(false);
      storageDeleteSpy.mockImplementation(async () => {
        persisted = null;
        return Promise.resolve(1);
      });
      expect((await individualTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }))).status).toBe(200);
      expect(await individualTrackerDO.validatePlayerRun(replacement)).toBe(false);
      await start();
      const restarted = Preconditions.checkExists(await individualTrackerDO.getPlayerRun(userId, trackerId));
      expect(restarted.runId).not.toBe(first.runId);
      expect(restarted.runId).not.toBe(replacement.runId);
      expect(await individualTrackerDO.validatePlayerRun(replacement)).toBe(false);
    });

    it("rejects foreign owners, tracker IDs, legacy state and source-only state", async () => {
      await start();
      const run = Preconditions.checkExists(await individualTrackerDO.getPlayerRun(userId, trackerId));
      expect(await individualTrackerDO.validatePlayerRun({ ...run, userId: "other-user" })).toBe(false);
      expect(await individualTrackerDO.validatePlayerRun({ ...run, trackerId: "other-tracker" })).toBe(false);
      persisted = aFakeIndividualTrackerInternalStateWith({ userId, trackerId });
      expect(await individualTrackerDO.getPlayerRun(userId, trackerId)).toBeNull();
      persisted = aFakeIndividualTrackerInternalStateWith({
        userId,
        trackerId,
        type: "neatqueue",
        playerRunId: run.runId,
      });
      expect(await individualTrackerDO.validatePlayerRun(run)).toBe(false);
    });

    it("invalidates an idle-stopped run even when registry cleanup fails", async () => {
      await start();
      const run = Preconditions.checkExists(await individualTrackerDO.getPlayerRun(userId, trackerId));
      vi.spyOn(services.databaseService, "getIndividualTracker").mockRejectedValue(new Error("D1 unavailable"));
      vi.setSystemTime(new Date("2024-11-29T12:00:00.000Z"));
      await individualTrackerDO.alarm();
      individualTrackerDO = new IndividualTrackerDO(mockState, env, () => services);
      expect(await individualTrackerDO.getPlayerRun(userId, trackerId)).toBeNull();
      expect(await individualTrackerDO.validatePlayerRun(run)).toBe(false);
    });

    it("retains the persisted run after alarm setup fails and propagates unavailable validation", async () => {
      storageSetAlarmSpy.mockRejectedValueOnce(new Error("Alarm unavailable"));
      expect((await start()).status).toBe(500);
      const run = Preconditions.checkExists(await individualTrackerDO.getPlayerRun(userId, trackerId));
      individualTrackerDO = new IndividualTrackerDO(mockState, env, () => services);
      await individualTrackerDO.alarm();
      expect(await individualTrackerDO.getPlayerRun(userId, trackerId)).toEqual(run);
      storageGetSpy.mockRejectedValueOnce(new Error("Storage unavailable"));
      await expect(individualTrackerDO.validatePlayerRun(run)).rejects.toThrow("Storage unavailable");
    });

    it("does not publish an unpersisted run when startup storage fails", async () => {
      storagePutSpy.mockRejectedValueOnce(new Error("Storage unavailable"));
      expect((await start()).status).toBe(500);
      expect(await individualTrackerDO.getPlayerRun(userId, trackerId)).toBeNull();
      expect((await start()).status).toBe(200);
      expect(await individualTrackerDO.getPlayerRun(userId, trackerId)).not.toBeNull();
    });

    it("preserves the previous run when replacement persistence fails", async () => {
      await start();
      const run = Preconditions.checkExists(await individualTrackerDO.getPlayerRun(userId, trackerId));
      storagePutSpy.mockRejectedValueOnce(new Error("Storage unavailable"));
      expect((await start()).status).toBe(500);
      expect(await individualTrackerDO.validatePlayerRun(run)).toBe(true);
    });

    it("orders validation between an in-flight stop and a queued restart", async () => {
      await start();
      const run = Preconditions.checkExists(await individualTrackerDO.getPlayerRun(userId, trackerId));
      const entered = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<boolean>();
      storageDeleteSpy.mockImplementation(async () => {
        entered.resolve(true);
        await release.promise;
        persisted = null;
        return 1;
      });
      const stop = individualTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));
      await entered.promise;
      const validation = individualTrackerDO.validatePlayerRun(run);
      const restart = start();
      release.resolve(true);
      expect((await stop).status).toBe(200);
      expect(await validation).toBe(false);
      expect((await restart).status).toBe(200);
      expect(await individualTrackerDO.validatePlayerRun(run)).toBe(false);
      const current = Preconditions.checkExists(await individualTrackerDO.getPlayerRun(userId, trackerId));
      expect(await individualTrackerDO.validatePlayerRun(current)).toBe(true);
    });

    it("orders a queued validation after an in-flight replacement rather than validating old state", async () => {
      await start();
      const run = Preconditions.checkExists(await individualTrackerDO.getPlayerRun(userId, trackerId));
      const entered = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<boolean>();
      storagePutSpy.mockImplementationOnce(async (_key, value) => {
        entered.resolve(true);
        await release.promise;
        persisted = structuredClone(value);
      });
      const replacement = start();
      await entered.promise;
      const validation = individualTrackerDO.validatePlayerRun(run);
      release.resolve(true);
      expect((await replacement).status).toBe(200);
      expect(await validation).toBe(false);
    });
  });

  describe("handleStart()", () => {
    it("rejects source-only startup even when supplied player identity", async () => {
      const response = await individualTrackerDO.fetch(
        new Request("http://do/start", {
          method: "POST",
          body: JSON.stringify({ ...createMockStartRequest(), type: "neatqueue" }),
        }),
      );
      expect(response.status).toBe(400);
      expect(storagePutSpy).not.toHaveBeenCalled();
      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
    });

    let followerSpy: MockInstance<typeof services.liveTrackerService.updateObserverFollower>;
    beforeEach(() => {
      followerSpy = vi.spyOn(services.liveTrackerService, "updateObserverFollower").mockResolvedValue(undefined);
    });
    const sourceRequest = {
      type: "neatqueue",
      userId: "test-user-id",
      trackerId: "source-tracker-id",
      searchStartTime: "2024-11-26T10:00:00.000Z",
      seriesSeed: {
        queue: { guildId: "guild-1", queueNumber: 5 },
        title: "Source Series",
        subtitle: "Queue #5",
        guildIconUrl: null,
        startedAt: "2024-11-26T10:00:00.000Z",
        teams: [],
        matchIds: [],
      },
    };

    it.each(["completed", "stopped"] as const)(
      "delivers a %s terminal result after alarm cleanup fails and keeps retries at 409",
      async (status) => {
        storageGetSpy.mockImplementation(async () =>
          Promise.resolve(storagePutSpy.mock.calls.length === 0 ? null : lastPersistedState(storagePutSpy)),
        );
        storageDeleteAlarmSpy.mockRejectedValueOnce(new Error("cleanup failed"));
        const warning = vi.spyOn(services.logService, "warn");
        const userTracker = aFakeUserTrackerDOWith();
        const userTrackerFetchSpy = vi.spyOn(userTracker, "fetch");
        const adapter = aFakeWebSocketHibernationAdapter();
        const tracker = new IndividualTrackerDO(
          mockState,
          aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTracker) }),
          () => services,
          adapter,
        );
        const start = (): Request =>
          new Request("http://do/start", { method: "POST", body: JSON.stringify(sourceRequest) });
        expect((await tracker.fetch(start())).status).toBe(200);
        expect(userTrackerFetchSpy).toHaveBeenCalledOnce();
        userTrackerFetchSpy.mockClear();

        const response = await tracker.fetch(
          new Request("http://do/followed-terminal", {
            method: "POST",
            body: JSON.stringify({
              ...sourceRequest.seriesSeed.queue,
              startedAt: sourceRequest.seriesSeed.startedAt,
              lastUpdateTime: sourceRequest.seriesSeed.startedAt,
              status,
              teams: [],
              matchIds: [],
              plannedMaps: [],
              knownResultsIncomplete: false,
            }),
          }),
        );

        expect(await response.json()).toEqual({ success: true, applied: true });
        expect(lastPersistedState(storagePutSpy).completedSeries).toHaveLength(1);
        expect(warning).toHaveBeenCalledWith(new Error("cleanup failed"), expect.any(Map));
        expect(userTrackerFetchSpy).toHaveBeenCalledOnce();
        expect(adapter.broadcasts).toHaveLength(1);
        await tracker.alarm();
        expect(storageDeleteAlarmSpy).toHaveBeenCalledTimes(2);
        expect((await tracker.fetch(start())).status).toBe(409);
        expect(storageSetAlarmSpy).toHaveBeenCalledOnce();
      },
    );

    it("registers start lifetime before persisting and skips import when selection is omitted", async () => {
      const waitUntilSpy = vi.spyOn(mockState, "waitUntil");
      const response = await individualTrackerDO.fetch(
        new Request("http://do/start", {
          method: "POST",
          body: JSON.stringify(createMockStartRequest()),
        }),
      );
      const result = await individualTrackerStartContract.fromResponse(response);
      expect(result.importResult).toBeUndefined();
      expect(lastPersistedState(storagePutSpy).type).toBe("user");
      expect(storageGetSpy).not.toHaveBeenCalled();
      expect(getClientForUser).not.toHaveBeenCalled();
      expect(waitUntilSpy).toHaveBeenCalledOnce();
      expect(waitUntilSpy.mock.invocationCallOrder[0]).toBeLessThan(
        Preconditions.checkExists(storagePutSpy.mock.invocationCallOrder[0]),
      );
      await expect(waitUntilSpy.mock.calls[0]?.[0]).resolves.toBeInstanceOf(Response);
    });

    it("retains started state after hydration failure and retries import without resetting", async () => {
      storageGetSpy.mockImplementation(async () => Promise.resolve(lastPersistedState(storagePutSpy)));
      ownerClient.getMatchStats.mockRejectedValue(new Error("upstream secret details"));
      const selection = { matchIds: ["m1"], seriesGroups: [] };
      const response = await individualTrackerDO.fetch(
        new Request("http://do/start", {
          method: "POST",
          body: JSON.stringify(createMockStartRequest({ selection })),
        }),
      );
      const result = await individualTrackerStartContract.fromResponse(response);
      expect(response.status).toBe(200);
      expect(result.state.trackerId).toBe("test-tracker-id");
      expect(result.importResult).toEqual({ success: false, error: "Failed to hydrate matches: m1" });
      expect(storagePutSpy).toHaveBeenCalledOnce();
      const started = lastPersistedState(storagePutSpy);
      expect(started.status).toBe("active");
      expect(started.selectedMatchIds).toEqual([]);
      ownerClient.getPlayerMatches.mockResolvedValueOnce([aFakePlayerMatch("new-game", "2024-11-26T12:01:00.000Z")]);
      await individualTrackerDO.alarm();
      expect(lastPersistedState(storagePutSpy).selectedMatchIds).toEqual(["new-game"]);
      ownerClient.getMatchStats.mockResolvedValue(
        aFakeMatchStatsWith({
          MatchId: "m1",
          Players: [aFakePlayerWith({ PlayerId: "test-xuid", Outcome: MatchOutcome.Win })],
        }),
      );
      const retry = await individualTrackerDO.fetch(
        new Request("http://do/select-matches", {
          method: "PUT",
          body: JSON.stringify({ ...selection, mergeExisting: true }),
        }),
      );
      expect(retry.status).toBe(200);
      expect(lastPersistedState(storagePutSpy)).toMatchObject({
        trackerId: started.trackerId,
        startTime: started.startTime,
        selectedMatchIds: ["m1", "new-game"],
      });
      expect(storagePutSpy).toHaveBeenCalledTimes(3);
    });

    it("reports unexpected import errors without exposing internals or removing started state", async () => {
      storageGetSpy.mockRejectedValue(new Error("private storage detail"));
      const logSpy = vi.spyOn(services.logService, "error");
      const response = await individualTrackerDO.fetch(
        new Request("http://do/start", {
          method: "POST",
          body: JSON.stringify(createMockStartRequest({ selection: { matchIds: ["m1"], seriesGroups: [] } })),
        }),
      );
      expect(await individualTrackerStartContract.fromResponse(response)).toMatchObject({
        state: { trackerId: "test-tracker-id", status: "active" },
        importResult: { success: false, error: "Failed to import selected matches" },
      });
      expect(logSpy).toHaveBeenCalledWith(new Error("private storage detail"), expect.any(Map));
      expect(storageDeleteSpy).not.toHaveBeenCalled();
      expect(storagePutSpy).toHaveBeenCalledOnce();
    });

    it("imports selected IDs and groups under the start lock before another write", async () => {
      const ownerClientGetMatchStatsSpy = vi.spyOn(ownerClient, "getMatchStats");
      expect.assertions(5);
      storageGetSpy.mockImplementation(async () => Promise.resolve(structuredClone(lastPersistedState(storagePutSpy))));
      ownerClient.getMatchStats.mockImplementation(async (matchId) =>
        Promise.resolve(
          aFakeMatchStatsWith({
            MatchId: matchId,
            Players: [aFakePlayerWith({ PlayerId: "test-xuid", Outcome: MatchOutcome.Win })],
          }),
        ),
      );
      const selection = {
        matchIds: ["m1", "m2"],
        seriesGroups: [{ matchIds: ["m1", "m2"], titleOverride: "Finals", subtitleOverride: null }],
      };
      const start = individualTrackerDO.fetch(
        new Request("http://do/start", {
          method: "POST",
          body: JSON.stringify(createMockStartRequest({ selection })),
        }),
      );
      const updatedGroups = [{ matchIds: ["m1", "m2"], titleOverride: "Caster", subtitleOverride: null }];
      const update = individualTrackerDO.fetch(
        new Request("http://do/select-matches", {
          method: "PUT",
          body: JSON.stringify({ matchIds: [], seriesGroups: updatedGroups, mergeExisting: true }),
        }),
      );
      expect(await individualTrackerStartContract.fromResponse(await start)).toMatchObject({
        importResult: { success: true },
      });
      expect((await update).status).toBe(200);
      expect(lastPersistedState(storagePutSpy)).toMatchObject({
        status: "active",
        selectedMatchIds: ["m1", "m2"],
        seriesGroupOverrides: updatedGroups,
      });
      expect(storagePutSpy.mock.calls.map(([, state]) => state.status)).toEqual(["active", "active", "active"]);
      expect(ownerClientGetMatchStatsSpy).toHaveBeenCalledTimes(2);
    });

    it("initializes state to active and returns sanitized state", async () => {
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(createMockStartRequest()),
      });

      const response = await individualTrackerDO.fetch(request);

      expect(response.status).toBe(200);
      const body: IndividualTrackerStartResponse = await response.json();
      expect(body.success).toBe(true);
      expect(body.state.status).toBe("active");
      expect(body.state.gamertag).toBe("TestGamertag");
      expect(body.state.idleTimeoutHours).toBe(1);
    });

    it("initializes source-only state without player identity or participant polling", async () => {
      const response = await individualTrackerDO.fetch(
        new Request("http://do/start", {
          method: "POST",
          body: JSON.stringify(sourceRequest),
        }),
      );

      expect(response.status).toBe(200);
      const result = await individualTrackerStartContract.fromResponse(response);
      expect(result.state).toMatchObject({
        type: "neatqueue",
        trackerId: "source-tracker-id",
        status: "active",
      });
      expect(result.state).not.toHaveProperty("xuid");
      expect(result.state).not.toHaveProperty("gamertag");
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.type).toBe("neatqueue");
      expect(persisted.xuid).toBeNull();
      expect(persisted.gamertag).toBeNull();
      expect(persisted.activeSeries?.followedSource).toBeDefined();
      expect(followerSpy).toHaveBeenCalledExactlyOnceWith(
        "guild-1",
        5,
        { startedAt: sourceRequest.seriesSeed.startedAt, followerId: mockState.id.toString() },
        "register",
      );

      storageGetSpy.mockImplementation(async () => Promise.resolve(persisted));
      const getPlayerMatchesSpy = vi.spyOn(ownerClient, "getPlayerMatches");
      const activeSeries = Preconditions.checkExists(persisted.activeSeries);
      persisted.completedSeries = [{ ...activeSeries, title: "Older Source", isActive: false, endReason: "stopped" }];
      persisted.preSeriesPlayerInfoLatestMatchId = "stale";
      const queue = Preconditions.checkExists(sourceRequest.seriesSeed.queue);
      const snapshot: LiveTrackerObserverSnapshot = {
        ...queue,
        status: "active",
        startedAt: sourceRequest.seriesSeed.startedAt,
        lastUpdateTime: sourceRequest.seriesSeed.startedAt,
        teams: [],
        matchIds: [],
        plannedMaps: [],
      };
      let releaseSourcePoll!: () => void;
      const sourcePollGate = new Promise<void>((resolve) => {
        releaseSourcePoll = resolve;
      });
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockImplementation(async () => {
        await sourcePollGate;
        return snapshot;
      });

      const alarmPromise = individualTrackerDO.alarm();
      await vi.advanceTimersByTimeAsync(0);
      let viewSettled = false;
      const viewPromise = individualTrackerDO
        .fetch(new Request("http://do/view-state", { method: "GET" }))
        .then((viewResponse) => {
          viewSettled = true;
          return viewResponse;
        });
      await vi.advanceTimersByTimeAsync(0);
      const viewSettledBeforePoll = viewSettled;
      releaseSourcePoll();
      await alarmPromise;
      const viewResponse = await viewPromise;
      const view: IndividualTrackerViewStateResponse = await viewResponse.json();

      expect([viewSettledBeforePoll, storagePutSpy.mock.calls.length]).toEqual([true, 2]);
      expect(view.state?.preSeriesPlayerInfo).toBeUndefined();
      expect(getPlayerMatchesSpy).not.toHaveBeenCalled();
    });

    it("rejects invalid source-only startedAt before persistence or alarm creation", async () => {
      const response = await individualTrackerDO.fetch(
        new Request("http://do/start", {
          method: "POST",
          body: JSON.stringify({ ...sourceRequest, seriesSeed: { ...sourceRequest.seriesSeed, startedAt: "invalid" } }),
        }),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid start request" });
      expect(storagePutSpy).not.toHaveBeenCalled();
      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
    });

    it("deduplicates the same source session and rejects replacement sessions", async () => {
      await individualTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(sourceRequest) }),
      );
      const persisted = lastPersistedState(storagePutSpy);
      storageGetSpy.mockImplementation(async () => Promise.resolve(persisted));

      const duplicate = await individualTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(sourceRequest) }),
      );
      expect(duplicate.status).toBe(200);

      const replacement = await individualTrackerDO.fetch(
        new Request("http://do/start", {
          method: "POST",
          body: JSON.stringify({
            ...sourceRequest,
            seriesSeed: { ...sourceRequest.seriesSeed, startedAt: "2024-11-26T11:00:00.000Z" },
          }),
        }),
      );
      expect(replacement.status).toBe(409);
      expect(await replacement.text()).toBe("Tracker session changed");
      expect(followerSpy).toHaveBeenCalledOnce();
    });

    it("does not start when the source rejects registration for the session", async () => {
      followerSpy.mockRejectedValue(new Error("Tracker session unavailable"));
      const response = await individualTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(sourceRequest) }),
      );
      expect(response.status).toBe(500);
      expect(storagePutSpy).not.toHaveBeenCalled();
      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
    });

    it("unregisters the source follower if the start state cannot be persisted", async () => {
      storagePutSpy.mockRejectedValueOnce(new Error("storage unavailable"));
      const response = await individualTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(sourceRequest) }),
      );
      expect(response.status).toBe(500);
      expect(followerSpy).toHaveBeenCalledTimes(2);
      expect(followerSpy).toHaveBeenLastCalledWith(
        "guild-1",
        5,
        { startedAt: sourceRequest.seriesSeed.startedAt, followerId: mockState.id.toString() },
        "unregister",
      );
      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
    });

    it("deletes the followed tracker and unregisters its follower without stopping the source", async () => {
      await individualTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(sourceRequest) }),
      );
      const persisted = lastPersistedState(storagePutSpy);
      storageGetSpy.mockResolvedValue(persisted);
      const stopSource = vi.spyOn(services.liveTrackerService, "stopTracker");
      expect(await individualTrackerDO.removeSourceTracker(persisted.userId, persisted.trackerId)).toBe(true);
      expect(storageDeleteAlarmSpy).toHaveBeenCalled();
      expect(storageDeleteSpy).toHaveBeenCalledWith("individualTrackerState");
      expect(followerSpy).toHaveBeenLastCalledWith(
        "guild-1",
        5,
        { startedAt: sourceRequest.seriesSeed.startedAt, followerId: mockState.id.toString() },
        "unregister",
      );
      expect(stopSource).not.toHaveBeenCalled();
    });

    it("continues removal if the source session no longer accepts follower cleanup", async () => {
      await individualTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(sourceRequest) }),
      );
      const persisted = lastPersistedState(storagePutSpy);
      storageGetSpy.mockResolvedValue(persisted);
      followerSpy.mockRejectedValueOnce(new Error("source unavailable"));
      const warn = vi.spyOn(services.logService, "warn");
      expect(await individualTrackerDO.removeSourceTracker(persisted.userId, persisted.trackerId)).toBe(true);
      expect(storageDeleteSpy).toHaveBeenCalledWith("individualTrackerState");
      expect(warn).toHaveBeenCalled();
    });

    it("cleans up a retired followed series when removing retained results", async () => {
      await individualTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(sourceRequest) }),
      );
      const state = lastPersistedState(storagePutSpy);
      const series = Preconditions.checkExists(state.activeSeries);
      delete state.activeSeries;
      state.completedSeries = [series];
      storageGetSpy.mockResolvedValue(state);
      expect(await individualTrackerDO.removeSourceTracker(state.userId, state.trackerId)).toBe(true);
      expect(followerSpy).toHaveBeenLastCalledWith(
        "guild-1",
        5,
        { startedAt: sourceRequest.seriesSeed.startedAt, followerId: mockState.id.toString() },
        "unregister",
      );
    });

    it("rejects player trackers and mismatched source ownership without deleting state", async () => {
      const state = aFakeIndividualTrackerInternalStateWith({ userId: "owner", trackerId: "tracker" });
      storageGetSpy.mockResolvedValue(state);
      expect(await individualTrackerDO.removeSourceTracker("owner", "tracker")).toBe(false);
      storageGetSpy.mockResolvedValue({ ...state, type: "neatqueue" });
      expect(await individualTrackerDO.removeSourceTracker("other", "tracker")).toBe(false);
      expect(await individualTrackerDO.removeSourceTracker("owner", "other")).toBe(false);
      expect(storageDeleteSpy).not.toHaveBeenCalled();
      expect(storageDeleteAlarmSpy).not.toHaveBeenCalled();
      expect(followerSpy).not.toHaveBeenCalled();
    });

    it("allows retry after the tracker state was already deleted", async () => {
      storageGetSpy.mockResolvedValue(null);
      expect(await individualTrackerDO.removeSourceTracker("owner", "tracker")).toBe(true);
      expect(storageDeleteSpy).not.toHaveBeenCalled();
    });

    it("persists source state before applying a terminal delivery racing registration", async () => {
      storageGetSpy.mockImplementation(async () =>
        Promise.resolve(storagePutSpy.mock.calls.length === 0 ? null : lastPersistedState(storagePutSpy)),
      );
      let terminal: Promise<Response> | undefined;
      followerSpy.mockImplementation(async () => {
        terminal = individualTrackerDO.fetch(
          new Request("http://do/followed-terminal", {
            method: "POST",
            body: JSON.stringify({
              ...sourceRequest.seriesSeed.queue,
              status: "completed",
              startedAt: sourceRequest.seriesSeed.startedAt,
              lastUpdateTime: sourceRequest.seriesSeed.startedAt,
              teams: [],
              matchIds: [],
              plannedMaps: [],
              knownResultsIncomplete: false,
            }),
          }),
        );
        await Promise.resolve();
      });
      const response = await individualTrackerDO.fetch(
        new Request("http://do/start", { method: "POST", body: JSON.stringify(sourceRequest) }),
      );
      expect(response.status).toBe(200);
      expect(await (await Preconditions.checkExists(terminal)).json()).toEqual({ success: true, applied: true });
      expect(lastPersistedState(storagePutSpy).completedSeries).toMatchObject([
        { endReason: "completed", startedAt: sourceRequest.seriesSeed.startedAt },
      ]);
    });

    it("registers before delayed nonempty seed hydration and retains a racing terminal result", async () => {
      const hydrationStarted = Promise.withResolvers<boolean>();
      const releaseHydration = Promise.withResolvers<boolean>();
      storageGetSpy.mockImplementation(async () =>
        Promise.resolve(storagePutSpy.mock.calls.length === 0 ? null : lastPersistedState(storagePutSpy)),
      );
      vi.spyOn(services.haloService, "getMatchDetails").mockImplementation(async () => {
        hydrationStarted.resolve(true);
        await releaseHydration.promise;
        return [{ ...aFakeWinMatchStats(), MatchId: "seed-match" }];
      });
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue(null);
      const start = individualTrackerDO.fetch(
        new Request("http://do/start", {
          method: "POST",
          body: JSON.stringify({
            ...sourceRequest,
            seriesSeed: { ...sourceRequest.seriesSeed, matchIds: ["seed-match"] },
          }),
        }),
      );
      await hydrationStarted.promise;
      expect(followerSpy).toHaveBeenCalledExactlyOnceWith(
        "guild-1",
        5,
        { startedAt: sourceRequest.seriesSeed.startedAt, followerId: mockState.id.toString() },
        "register",
      );
      const terminal = individualTrackerDO.fetch(
        new Request("http://do/followed-terminal", {
          method: "POST",
          body: JSON.stringify({
            ...sourceRequest.seriesSeed.queue,
            startedAt: sourceRequest.seriesSeed.startedAt,
            lastUpdateTime: sourceRequest.seriesSeed.startedAt,
            status: "completed",
            matchIds: ["seed-match"],
            teams: [],
            plannedMaps: [],
            knownResultsIncomplete: false,
          }),
        }),
      );
      expect(storagePutSpy).not.toHaveBeenCalled();
      releaseHydration.resolve(true);
      expect((await start).status).toBe(200);
      expect(await (await terminal).json()).toEqual({ success: true, applied: true });
      expect(lastPersistedState(storagePutSpy)).toMatchObject({
        selectedMatchIds: ["seed-match"],
        completedSeries: [{ endReason: "completed", matchIds: ["seed-match"] }],
      });
      expect(storageDeleteAlarmSpy).toHaveBeenCalledOnce();
      expect(getClientForUser).not.toHaveBeenCalled();
    });

    it("repairs a failed initial alarm on same-session retry without duplicate registration", async () => {
      storageSetAlarmSpy.mockRejectedValueOnce(new Error("alarm unavailable"));
      storageGetSpy.mockImplementation(async () =>
        Promise.resolve(storagePutSpy.mock.calls.length === 0 ? null : lastPersistedState(storagePutSpy)),
      );
      const request = (): Request =>
        new Request("http://do/start", { method: "POST", body: JSON.stringify(sourceRequest) });
      expect((await individualTrackerDO.fetch(request())).status).toBe(500);
      const started = lastPersistedState(storagePutSpy);
      const retried = await individualTrackerDO.fetch(request());
      expect(await individualTrackerStartContract.fromResponse(retried)).toMatchObject({
        state: { trackerId: started.trackerId, startTime: started.startTime },
      });
      expect(storageSetAlarmSpy).toHaveBeenCalledTimes(2);
      expect(storageSetAlarmSpy).toHaveBeenLastCalledWith(Date.now());
      expect(followerSpy).toHaveBeenCalledOnce();
      expect(storagePutSpy).toHaveBeenCalledOnce();
    });

    it("preserves a pending alarm on same-session retry", async () => {
      storageGetSpy.mockImplementation(async () =>
        Promise.resolve(storagePutSpy.mock.calls.length === 0 ? null : lastPersistedState(storagePutSpy)),
      );
      const request = (): Request =>
        new Request("http://do/start", { method: "POST", body: JSON.stringify(sourceRequest) });
      expect((await individualTrackerDO.fetch(request())).status).toBe(200);
      const pendingAlarm = Date.now() + 60_000;
      const getAlarmSpy = vi.spyOn(mockStorage, "getAlarm").mockResolvedValue(pendingAlarm);

      expect((await individualTrackerDO.fetch(request())).status).toBe(200);

      expect(getAlarmSpy).toHaveBeenCalledOnce();
      expect(storageSetAlarmSpy).toHaveBeenCalledOnce();
      expect(storageSetAlarmSpy).toHaveBeenCalledWith(Date.now());
      expect(followerSpy).toHaveBeenCalledOnce();
    });

    it("persists initial state with active status and zero check count", async () => {
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(createMockStartRequest()),
      });

      await individualTrackerDO.fetch(request);

      expect(storagePutSpy).toHaveBeenCalledWith(
        "individualTrackerState",
        expect.objectContaining({ status: "active", checkCount: 0 }),
      );
    });

    it("schedules an alarm", async () => {
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(createMockStartRequest()),
      });

      await individualTrackerDO.fetch(request);

      expect(storageSetAlarmSpy).toHaveBeenCalled();
    });

    it("seeds the active series and backdates searchStartTime when a series seed is provided", async () => {
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(
          createMockStartRequest({
            searchStartTime: "2024-11-26T12:00:00.000Z",
            seriesSeed: {
              title: "Test Server",
              subtitle: "Queue #5",
              guildIconUrl: null,
              startedAt: "2024-11-26T10:00:00.000Z",
              searchStartTime: "2024-11-26T09:30:00.000Z",
              teams: [],
              matchIds: [],
              plannedMaps: [{ mode: "FFA Slayer", map: "Live Fire" }],
            },
          }),
        ),
      });

      const response = await individualTrackerDO.fetch(request);

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toMatchObject({
        title: "Test Server",
        subtitle: "Queue #5",
        startedAt: "2024-11-26T10:00:00.000Z",
        isActive: true,
        matchIds: [],
        plannedMaps: [{ mode: "FFA Slayer", map: "Live Fire" }],
      });
      expect(persisted.searchStartTime).toBe("2024-11-26T09:30:00.000Z");
    });

    it("schedules an immediate alarm when a series seed is provided", async () => {
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(
          createMockStartRequest({
            seriesSeed: {
              title: "Test Server",
              subtitle: "Queue #5",
              guildIconUrl: null,
              startedAt: "2024-11-26T10:00:00.000Z",
              teams: [],
              matchIds: [],
            },
          }),
        ),
      });

      await individualTrackerDO.fetch(request);

      const alarmTime = Preconditions.checkExists(storageSetAlarmSpy.mock.calls[0]?.[0]);
      expect(Number(alarmTime)).toBeLessThanOrEqual(Date.now() + 1000);
    });

    it("normalizes an unparseable seed startedAt to a parseable timestamp", async () => {
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(
          createMockStartRequest({
            seriesSeed: {
              title: "Test Server",
              subtitle: "Queue #5",
              guildIconUrl: null,
              startedAt: "not-a-valid-date",
              teams: [],
              matchIds: [],
            },
          }),
        ),
      });

      await individualTrackerDO.fetch(request);

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.startedAt).not.toBe("not-a-valid-date");
      expect(Number.isNaN(Date.parse(persisted.activeSeries?.startedAt ?? ""))).toBe(false);
    });

    it("keeps the requested searchStartTime when the seed window is not earlier", async () => {
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(
          createMockStartRequest({
            searchStartTime: "2024-11-26T08:00:00.000Z",
            seriesSeed: {
              title: "Test Server",
              subtitle: "Queue #5",
              guildIconUrl: null,
              startedAt: "2024-11-26T10:00:00.000Z",
              teams: [],
              matchIds: [],
            },
          }),
        ),
      });

      await individualTrackerDO.fetch(request);

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.searchStartTime).toBe("2024-11-26T08:00:00.000Z");
    });

    it("hydrates and auto-selects seeded series matches", async () => {
      ownerClient.getMatchStats.mockImplementation(async (matchId: string) => {
        const startTime = matchId === "m1" ? "2024-11-26T10:10:00.000Z" : "2024-11-26T10:30:00.000Z";
        return Promise.resolve(
          aFakeMatchStatsWith({
            MatchId: matchId,
            MatchInfo: {
              ...aFakeMatchStatsWith().MatchInfo,
              StartTime: startTime,
            },
            Players: [aFakePlayerWith({ PlayerId: "test-xuid", Outcome: MatchOutcome.Win })],
          }),
        );
      });
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(
          createMockStartRequest({
            searchStartTime: "2024-11-26T12:00:00.000Z",
            seriesSeed: {
              title: "Test Server",
              subtitle: "Queue #5",
              guildIconUrl: null,
              startedAt: "2024-11-26T10:00:00.000Z",
              teams: [],
              matchIds: ["m2", "m1"],
            },
          }),
        ),
      });

      const response = await individualTrackerDO.fetch(request);

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.matchIds).toEqual(["m1", "m2"]);
      expect(persisted.selectedMatchIds).toEqual(["m1", "m2"]);
      expect(persisted.activeSeries?.matchIds).toEqual(["m1", "m2"]);
      expect(persisted.discoveredMatches["m1"]?.startTime).toBe("2024-11-26T10:10:00.000Z");
      expect(persisted.discoveredMatches["m2"]?.startTime).toBe("2024-11-26T10:30:00.000Z");
    });

    it("starts with the series seeded but no matches when hydration fails", async () => {
      ownerClient.getMatchStats.mockRejectedValue(new Error("Halo API unavailable"));
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(
          createMockStartRequest({
            seriesSeed: {
              title: "Test Server",
              subtitle: "Queue #5",
              guildIconUrl: null,
              startedAt: "2024-11-26T10:00:00.000Z",
              teams: [],
              matchIds: ["m1"],
            },
          }),
        ),
      });

      const response = await individualTrackerDO.fetch(request);

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.title).toBe("Test Server");
      expect(persisted.matchIds).toEqual([]);
      expect(persisted.selectedMatchIds).toEqual([]);
    });

    it("notifies UserTrackerDO after start state is persisted", async () => {
      const userTrackerDo = aFakeUserTrackerDOWith();
      const userTrackerFetchSpy = vi.spyOn(userTrackerDo, "fetch");
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });
      const localDO = new IndividualTrackerDO(mockState, localEnv, () => services);
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(createMockStartRequest()),
      });

      const response = await localDO.fetch(request);
      expect(response.status).toBe(200);

      await vi.waitFor(() => {
        expect(userTrackerFetchSpy).toHaveBeenCalled();
      });

      const requestArg = userTrackerFetchSpy.mock.calls[0]?.[0];
      expect(requestArg).toBeInstanceOf(Request);
      const nudgeRequest = requestArg as Request;
      expect(new URL(nudgeRequest.url).pathname).toBe("/nudge");

      const parsedPayload = trackerChangedPayloadSchema.safeParse(await nudgeRequest.json());
      expect(parsedPayload.success).toBe(true);
      if (!parsedPayload.success) {
        return;
      }
      expect(parsedPayload.data.userId).toBe("test-user-id");
      expect(parsedPayload.data.trackerId).toBe("test-tracker-id");
      expect(typeof parsedPayload.data.lastUpdateTime).toBe("string");
    });

    it("does not include internal-only fields in the returned state", async () => {
      const request = new Request("http://do/start", {
        method: "POST",
        body: JSON.stringify(createMockStartRequest()),
      });

      const response = await individualTrackerDO.fetch(request);
      const body: IndividualTrackerStartResponse = await response.json();

      expect(Object.keys(body.state).sort()).toEqual(
        [
          "type",
          "gamertag",
          "hasActiveSeries",
          "idleTimeoutHours",
          "lastUpdateTime",
          "searchStartTime",
          "startTime",
          "status",
          "trackerId",
          "userId",
          "xuid",
        ].sort(),
      );
    });
  });

  it.each(["pause", "resume"])("does not handle the tracker %s action", async (action) => {
    storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());
    const response = await individualTrackerDO.fetch(new Request(`http://do/${action}`, { method: "POST" }));
    expect(response.status).toBe(404);
    expect(storagePutSpy).not.toHaveBeenCalled();
  });

  describe("handleStop()", () => {
    it("deletes the persisted state and clears the alarm", async () => {
      const response = await individualTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));

      expect(response.status).toBe(200);
      expect(storageDeleteSpy).toHaveBeenCalledWith("individualTrackerState");
      expect(storageDeleteAlarmSpy).toHaveBeenCalled();
    });
  });

  describe("handleStatus()", () => {
    it("returns sanitized state when present", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());

      const response = await individualTrackerDO.fetch(new Request("http://do/status", { method: "GET" }));

      expect(response.status).toBe(200);
      const body: IndividualTrackerStatusResponse = await response.json();
      expect(body.state?.gamertag).toBe("FakeGamertag");
    });

    it("returns null state when absent", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await individualTrackerDO.fetch(new Request("http://do/status", { method: "GET" }));

      expect(response.status).toBe(200);
      const body: IndividualTrackerStatusResponse = await response.json();
      expect(body.state).toBeNull();
    });

    it("excludes internal-only fields from the returned state", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());

      const response = await individualTrackerDO.fetch(new Request("http://do/status", { method: "GET" }));
      const body: IndividualTrackerStatusResponse = await response.json();

      expect.assertions(5);
      if (body.state != null) {
        expect(body.state).not.toHaveProperty("errorState");
        expect(body.state.searchStartTime).toBeDefined();
        expect(body.state).not.toHaveProperty("checkCount");
        expect(body.state).not.toHaveProperty("lastMatchDiscoveredAt");
        expect(Object.keys(body.state)).toHaveLength(11);
      }
    });
  });

  describe("handleViewState()", () => {
    it("returns the allowlisted projection with matches ordered chronologically", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          gamertag: "ViewTag",
          status: "active",
          lastUpdateTime: "2024-11-26T12:00:00.000Z",
          lastMatchDiscoveredAt: "2024-11-26T11:55:00.000Z",
          matchIds: ["match-2", "match-1"],
          selectedMatchIds: ["match-1", "match-2"],
          discoveredMatches: {
            "match-1": aFakeIndividualTrackerMatchSummaryWith({
              matchId: "match-1",
              startTime: "2024-11-26T11:00:00.000Z",
              endTime: "2024-11-26T11:10:00.000Z",
              mapAssetId: "map-1",
              mapVersionId: "map-v-1",
              mapName: "Aquarius",
              modeAssetId: "mode-1",
              gameVariantCategory: 6,
              outcome: "Win",
              score: "50:42",
            }),
            "match-2": aFakeIndividualTrackerMatchSummaryWith({
              matchId: "match-2",
              startTime: "2024-11-26T11:30:00.000Z",
              endTime: "2024-11-26T11:40:00.000Z",
              mapAssetId: "map-2",
              mapVersionId: "map-v-2",
              mapName: "Live Fire",
              modeAssetId: "mode-2",
              gameVariantCategory: 7,
              outcome: "Loss",
              score: "42:50",
            }),
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));

      expect(response.status).toBe(200);
      const body: IndividualTrackerViewStateResponse = await response.json();
      expect(body.state?.gamertag).toBe("ViewTag");
      expect(body.state?.displayName).toBe("ViewTag");
      expect(body.state?.status).toBe("active");
      expect(body.state?.lastMatchDiscoveredAt).toBe("2024-11-26T11:55:00.000Z");
      expect(body.state?.matches.map((match) => match.matchId)).toEqual(["match-1", "match-2"]);
    });

    it("returns lastMatchDiscoveredAt as null when no match has been discovered", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ lastMatchDiscoveredAt: undefined }));

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect(body.state?.lastMatchDiscoveredAt).toBeNull();
    });

    it("returns null state when absent", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));

      expect(response.status).toBe(200);
      const body: IndividualTrackerViewStateResponse = await response.json();
      expect(body.state).toBeNull();
    });

    it("excludes internal-only fields from the projection", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect.assertions(7);
      if (body.state != null) {
        expect(body.state).not.toHaveProperty("errorState");
        expect(body.state).not.toHaveProperty("checkCount");
        expect(body.state).not.toHaveProperty("searchStartTime");
        expect(body.state).not.toHaveProperty("idleTimeoutHours");
        expect(body.state).not.toHaveProperty("isPaused");
        expect(body.state).not.toHaveProperty("userId");
        expect(Object.keys(body.state).sort()).toEqual(
          [
            "displayName",
            "gamertag",
            "hasActiveSeries",
            "hasRecentCompletedSeries",
            "lastMatchDiscoveredAt",
            "lastUpdateTime",
            "matches",
            "series",
            "status",
            "trackerId",
          ].sort(),
        );
      }
    });

    it("excludes the internal grouping fields from the public matches", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1"],
          selectedMatchIds: ["m1"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              isMatchmaking: true,
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();
      const match = body.state?.matches[0];

      expect(match).toHaveProperty("isMatchmaking", true);
      expect(match).not.toHaveProperty("teamRosterSignature");
      expect(match).not.toHaveProperty("teamOutcomes");
      expect(Object.keys(match ?? {}).sort()).toEqual(
        [
          "matchId",
          "startTime",
          "endTime",
          "mapAssetId",
          "mapVersionId",
          "mapName",
          "mapBackgroundUrl",
          "modeAssetId",
          "gameVariantCategory",
          "outcome",
          "score",
          "teamCount",
          "killsDeathsAssistsKda",
          "damageDealtTakenRatio",
          "isMatchmaking",
        ].sort(),
      );
    });

    it("emits a series group for consecutive same-roster custom matches", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              startTime: "2024-11-26T11:00:00.000Z",
              mapAssetId: "map-a",
              mapVersionId: "ver-a",
              gameVariantCategory: 6,
              outcome: "Win",
              isMatchmaking: false,
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
            m2: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m2",
              startTime: "2024-11-26T11:30:00.000Z",
              mapAssetId: "map-b",
              mapVersionId: "ver-b",
              gameVariantCategory: 6,
              outcome: "Loss",
              isMatchmaking: false,
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [3, 2],
            }),
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect(body.state?.series).toHaveLength(1);
      const series = body.state?.series[0];
      expect(series?.matchIds).toEqual(["m1", "m2"]);
      expect(series?.id).toBe("series:m1:m2");
      expect(series?.score).toBe("1:1");
      expect(series?.title).toBe("Eagle vs Cobra");
      expect(series?.subtitle).toBe("Best of 3");
    });

    it("keeps sequential same map+mode entries in series matchIds while deduping score", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              startTime: "2024-11-26T11:00:00.000Z",
              mapAssetId: "map-a",
              mapVersionId: "ver-a",
              gameVariantCategory: 6,
              outcome: "Win",
              isMatchmaking: false,
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
            m2: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m2",
              startTime: "2024-11-26T11:05:00.000Z",
              mapAssetId: "map-a",
              mapVersionId: "ver-a",
              gameVariantCategory: 6,
              outcome: "Loss",
              isMatchmaking: false,
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [3, 2],
            }),
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect(body.state?.series).toHaveLength(1);
      const series = body.state?.series[0];
      expect(series?.matchIds).toEqual(["m1", "m2"]);
      expect(series?.matchBackgroundUrls).toHaveLength(2);
      expect(series?.score).toBe("0:1");
    });

    it("keeps series matches played before a roster substitution", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m1", "m2"],
          activeSeries: {
            title: "NeatQueue League",
            subtitle: "Bo3",
            guildIconUrl: null,
            teams: [
              {
                id: 0,
                name: "Alpha",
                players: [
                  { discordId: null, discordName: "A1", gamertag: "A1", xboxId: "a" },
                  { discordId: null, discordName: "Sub", gamertag: "Sub", xboxId: "e" },
                ],
              },
              {
                id: 1,
                name: "Beta",
                players: [
                  { discordId: null, discordName: "B1", gamertag: "B1", xboxId: "c" },
                  { discordId: null, discordName: "B2", gamertag: "B2", xboxId: "d" },
                ],
              },
            ],
            matchIds: ["m1", "m2"],
            startedAt: "2024-11-26T11:00:00.000Z",
            isActive: true,
          },
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              startTime: "2024-11-26T11:00:00.000Z",
              mapAssetId: "map-a",
              mapVersionId: "ver-a",
              gameVariantCategory: 6,
              outcome: "Win",
              isMatchmaking: false,
              teamRosterSignature: "0:a,b|1:c,d",
              teamOutcomes: [2, 3],
            }),
            m2: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m2",
              startTime: "2024-11-26T11:20:00.000Z",
              mapAssetId: "map-b",
              mapVersionId: "ver-b",
              gameVariantCategory: 7,
              outcome: "Win",
              isMatchmaking: false,
              teamRosterSignature: "0:a,e|1:c,d",
              teamOutcomes: [2, 3],
            }),
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect(body.state?.series).toHaveLength(1);
      const series = body.state?.series[0];
      expect(series?.matchIds).toEqual(["m1", "m2"]);
      expect(series?.score).toBe("2:0");
    });

    it("groups a completed series' matches into one series even when a substitution changed the roster", async () => {
      const seriesTeams: SeriesTeam[] = [
        {
          id: 0,
          name: "Alpha",
          players: [
            { discordId: null, discordName: "A1", gamertag: "A1", xboxId: "a" },
            { discordId: null, discordName: "Sub", gamertag: "Sub", xboxId: "e" },
          ],
        },
        {
          id: 1,
          name: "Beta",
          players: [
            { discordId: null, discordName: "B1", gamertag: "B1", xboxId: "c" },
            { discordId: null, discordName: "B2", gamertag: "B2", xboxId: "d" },
          ],
        },
      ];
      const aSummary = (
        matchId: string,
        startTime: string,
        teamRosterSignature: string,
      ): IndividualTrackerMatchSummary =>
        aFakeIndividualTrackerMatchSummaryWith({
          matchId,
          startTime,
          isMatchmaking: false,
          teamRosterSignature,
          teamOutcomes: [2, 3],
        });
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2", "m3", "m4"],
          selectedMatchIds: ["m1", "m2", "m3", "m4"],
          completedSeries: [
            {
              title: "Dog Crew",
              subtitle: "Queue #1",
              guildIconUrl: null,
              teams: seriesTeams,
              matchIds: ["m1", "m2", "m3", "m4"],
              startedAt: "2024-11-26T11:00:00.000Z",
              isActive: false,
            },
          ],
          discoveredMatches: {
            m1: aSummary("m1", "2024-11-26T11:00:00.000Z", "0:a,b|1:c,d"),
            m2: aSummary("m2", "2024-11-26T11:15:00.000Z", "0:a,b|1:c,d"),
            m3: aSummary("m3", "2024-11-26T11:30:00.000Z", "0:a,e|1:c,d"),
            m4: aSummary("m4", "2024-11-26T11:45:00.000Z", "0:a,e|1:c,d"),
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect(body.state?.series).toHaveLength(1);
      expect(body.state?.series[0]).toMatchObject({
        title: "Dog Crew",
        subtitle: "Queue #1",
        matchIds: ["m1", "m2", "m3", "m4"],
      });
    });

    it("keeps empty followed outcomes distinct in the view", async () => {
      const empty: ActiveSeries = {
        title: "Series",
        subtitle: null,
        guildIconUrl: null,
        teams: [],
        matchIds: [],
        followedSource: aFakeFollowedSourceWith(),
        endReason: "stopped",
        startedAt: "2024-11-26T11:00:00.000Z",
        isActive: false,
        queue: { guildId: "guild", queueNumber: 1 },
      };
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ completedSeries: [empty] }));
      const playerResponse = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const playerBody: IndividualTrackerViewStateResponse = await playerResponse.json();
      expect(playerBody.state?.series[0]).toMatchObject({ sourceOutcome: "stopped", sourceStartedAt: empty.startedAt });
      const state = aFakeIndividualTrackerInternalStateWith({
        type: "neatqueue",
        xuid: null,
        gamertag: null,
        preSeriesPlayerInfo: {
          currentRank: 1500,
          currentRankTier: "Onyx",
          currentRankSubTier: 1,
          currentRankMeasurementMatchesRemaining: null,
          currentRankInitialMeasurementMatches: null,
          allTimePeakRank: 2000,
          esra: 42.5,
          lastRankedGamePlayed: "2026-01-01T00:00:00.000Z",
        },
        preSeriesPlayerInfoLatestMatchId: null,
        completedSeries: [empty, { ...empty, title: "Latest Source", queue: { guildId: "guild", queueNumber: 2 } }],
      });
      storageGetSpy.mockResolvedValue(state);
      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();
      expect(body.state?.series).toHaveLength(2);
      expect(body.state?.displayName).toBe("Latest Source");
      expect(body.state?.preSeriesPlayerInfo).toBeUndefined();
      expect(new Set(body.state?.series.map((series) => series.id)).size).toBe(2);
      expect(body.state?.series[0]).toMatchObject({
        sourceOutcome: "stopped",
        sourceStartedAt: empty.startedAt,
        matchIds: [],
      });

      state.activeSeries = { ...empty, title: "Active Source", endReason: undefined, isActive: true };
      const activeResponse = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const activeBody: IndividualTrackerViewStateResponse = await activeResponse.json();
      expect(activeBody.state?.displayName).toBe("Active Source");
    });

    it("shows deselected stopped sources with session identities, but hides completed sources", async () => {
      const sourceSeries = (
        matchId: string,
        title: string,
        endReason: "completed" | "stopped",
        queueNumber: number,
        startedAt: string,
      ): ActiveSeries => ({
        queue: { guildId: "guild", queueNumber },
        followedSource: aFakeFollowedSourceWith({ matchIds: [matchId] }),
        title,
        subtitle: null,
        guildIconUrl: null,
        teams: [],
        matchIds: [matchId],
        startedAt,
        isActive: false,
        endReason,
      });
      const state = aFakeIndividualTrackerInternalStateWith({
        type: "neatqueue",
        xuid: null,
        gamertag: null,
        matchIds: ["stopped-1", "stopped-2", "completed"],
        selectedMatchIds: [],
        discoveredMatches: {
          "stopped-1": aFakeIndividualTrackerMatchSummaryWith({ matchId: "stopped-1" }),
          "stopped-2": aFakeIndividualTrackerMatchSummaryWith({ matchId: "stopped-2" }),
          completed: aFakeIndividualTrackerMatchSummaryWith({ matchId: "completed" }),
        },
        completedSeries: [
          sourceSeries("stopped-1", "Stopped one", "stopped", 42, "2024-11-26T11:00:00.000Z"),
          sourceSeries("stopped-2", "Stopped two", "stopped", 43, "2024-11-26T12:00:00.000Z"),
          sourceSeries("completed", "Completed", "completed", 44, "2024-11-26T13:00:00.000Z"),
        ],
      });
      storageGetSpy.mockResolvedValue(state);

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();
      const { series } = Preconditions.checkExists(body.state);

      expect(series).toHaveLength(2);
      expect(series.map(({ matchIds }) => matchIds)).toEqual([[], []]);
      expect(series.map(({ sourceOutcome }) => sourceOutcome)).toEqual(["stopped", "stopped"]);
      expect(new Set(series.map(({ id }) => id))).toEqual(
        new Set(["series:source:guild:42:2024-11-26T11:00:00.000Z", "series:source:guild:43:2024-11-26T12:00:00.000Z"]),
      );
      expect(state.selectedMatchIds).toEqual([]);
    });

    it("exposes a followed series outcome and known missing results", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1"],
          selectedMatchIds: ["m1"],
          discoveredMatches: { m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }) },
          completedSeries: [
            {
              title: "Series",
              subtitle: null,
              guildIconUrl: null,
              teams: [],
              matchIds: ["m1"],
              followedSource: aFakeFollowedSourceWith({ matchIds: ["m1", "missing"] }),
              endReason: "completed",
              startedAt: "2024-11-26T11:00:00.000Z",
              isActive: false,
            },
          ],
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();
      expect(body.state?.series[0]).toMatchObject({ sourceOutcome: "completed", knownResultsIncomplete: true });
    });

    it("exposes incomplete discovery even when all delivered matches were hydrated", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1"],
          selectedMatchIds: ["m1"],
          discoveredMatches: { m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }) },
          completedSeries: [
            {
              title: "Series",
              subtitle: null,
              guildIconUrl: null,
              teams: [],
              matchIds: ["m1"],
              followedSource: aFakeFollowedSourceWith({
                matchIds: ["m1"],
                terminalSnapshot: {
                  guildId: "guild-1",
                  queueNumber: 42,
                  status: "completed",
                  startedAt: "2024-11-26T11:00:00.000Z",
                  lastUpdateTime: "2024-11-26T12:00:00.000Z",
                  teams: [],
                  matchIds: ["m1"],
                  plannedMaps: [],
                  knownResultsIncomplete: true,
                },
              }),
              endReason: "completed",
              startedAt: "2024-11-26T11:00:00.000Z",
              isActive: false,
            },
          ],
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();
      expect(body.state?.series[0]).toMatchObject({ sourceOutcome: "completed", knownResultsIncomplete: true });
    });

    it("orders matches chronologically and groups time-adjacent matches regardless of discovery order", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m2", "m1", "m3"],
          selectedMatchIds: ["m1", "m2", "m3"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              startTime: "2024-11-26T11:00:00.000Z",
              mapAssetId: "map-a",
              mapVersionId: "ver-a",
              outcome: "Win",
              isMatchmaking: false,
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
            m2: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m2",
              startTime: "2024-11-26T11:30:00.000Z",
              mapAssetId: "map-b",
              mapVersionId: "ver-b",
              outcome: "Loss",
              isMatchmaking: false,
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [3, 2],
            }),
            m3: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m3",
              startTime: "2024-11-26T12:00:00.000Z",
              mapAssetId: "map-c",
              mapVersionId: "ver-c",
              outcome: "Win",
              isMatchmaking: false,
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect(body.state?.matches.map((match) => match.matchId)).toEqual(["m1", "m2", "m3"]);
      expect(body.state?.series).toHaveLength(1);
      expect(body.state?.series[0]?.matchIds).toEqual(["m1", "m2", "m3"]);
    });

    it("does not group matchmaking matches into a series", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              isMatchmaking: true,
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
            m2: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m2",
              isMatchmaking: true,
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [3, 2],
            }),
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect(body.state?.series).toEqual([]);
    });
  });

  describe("handleSelectMatches()", () => {
    const selectRequest = (matchIds: string[], seriesGroups: unknown[] = [], mergeExisting = false): Request =>
      new Request("http://do/select-matches", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ matchIds, seriesGroups, mergeExisting }),
      });

    it("returns 404 when no state exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await individualTrackerDO.fetch(selectRequest(["match-1"]));

      expect(response.status).toBe(404);
    });

    it("merges selections and group overrides without trimming active series on import retry", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["old-1", "old-2", "new-1", "new-2", "short"],
          selectedMatchIds: ["new-1", "new-2"],
          discoveredMatches: Object.fromEntries(
            ["old-1", "old-2", "new-1", "new-2", "short"].map((matchId) => [
              matchId,
              aFakeIndividualTrackerMatchSummaryWith({ matchId }),
            ]),
          ),
          seriesGroupOverrides: [
            { matchIds: ["new-1", "new-2"], titleOverride: "New", subtitleOverride: null },
            { matchIds: ["old-2", "old-1"], titleOverride: "Stale", subtitleOverride: null },
          ],
          activeSeries: {
            title: "Active",
            subtitle: null,
            guildIconUrl: null,
            teams: [],
            matchIds: ["new-1", "short"],
            startedAt: new Date().toISOString(),
            isActive: true,
          },
        }),
      );
      const groups = [{ matchIds: ["old-1", "old-2"], titleOverride: "Chosen", subtitleOverride: null }];
      const response = await individualTrackerDO.fetch(selectRequest(["old-1", "old-2"], groups, true));

      expect(response.status).toBe(200);
      const updated = lastPersistedState(storagePutSpy);
      expect(updated.selectedMatchIds).toEqual(["new-1", "new-2", "old-1", "old-2"]);
      expect(updated.activeSeries?.matchIds).toEqual(["new-1", "short"]);
      expect(updated.seriesGroupOverrides).toEqual([
        { matchIds: ["new-1", "new-2"], titleOverride: "New", subtitleOverride: null },
        ...groups,
      ]);

      storageGetSpy.mockResolvedValue(updated);
      storagePutSpy.mockClear();
      expect((await individualTrackerDO.fetch(selectRequest(["old-1", "old-2"], groups, true))).status).toBe(200);
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("sets selectedMatchIds from the request body and returns success", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["match-1", "match-2"],
          discoveredMatches: {
            "match-1": aFakeIndividualTrackerMatchSummaryWith({ matchId: "match-1" }),
            "match-2": aFakeIndividualTrackerMatchSummaryWith({ matchId: "match-2" }),
          },
        }),
      );

      const response = await individualTrackerDO.fetch(selectRequest(["match-2"]));

      expect(response.status).toBe(200);
      const body: IndividualTrackerSelectMatchesResponse = await response.json();
      expect(body.success).toBe(true);
      expect(storagePutSpy).toHaveBeenCalledWith(
        "individualTrackerState",
        expect.objectContaining({ selectedMatchIds: ["match-2"] }),
      );
    });

    it("replaces an existing selectedMatchIds with the new list", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2", "m3"],
          selectedMatchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }),
            m2: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m2" }),
            m3: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m3" }),
          },
        }),
      );

      await individualTrackerDO.fetch(selectRequest(["m2", "m3"]));

      expect(storagePutSpy).toHaveBeenCalledWith(
        "individualTrackerState",
        expect.objectContaining({ selectedMatchIds: ["m2", "m3"] }),
      );
    });

    it("hydrates and includes unknown match IDs via the Halo API", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: [],
          discoveredMatches: {},
        }),
      );
      ownerClient.getMatchStats.mockImplementation(async (matchId: string) => {
        if (matchId === "z-match") {
          return Promise.resolve(
            aFakeMatchStatsWith({
              MatchId: "z-match",
              MatchInfo: {
                ...aFakeMatchStatsWith().MatchInfo,
                StartTime: "2024-11-26T10:00:00.000Z",
              },
              Players: [
                aFakePlayerWith({
                  PlayerId: "fake-xuid",
                  Outcome: MatchOutcome.Win,
                }),
              ],
            }),
          );
        }

        if (matchId === "a-match") {
          return Promise.resolve(
            aFakeMatchStatsWith({
              MatchId: "a-match",
              MatchInfo: {
                ...aFakeMatchStatsWith().MatchInfo,
                StartTime: "2024-11-26T12:00:00.000Z",
              },
              Players: [
                aFakePlayerWith({
                  PlayerId: "fake-xuid",
                  Outcome: MatchOutcome.Win,
                }),
              ],
            }),
          );
        }

        return Promise.reject(new Error(`Unexpected match ID: ${matchId}`));
      });

      const response = await individualTrackerDO.fetch(selectRequest(["z-match", "a-match"]));

      expect(response.status).toBe(200);
      expect(storagePutSpy).toHaveBeenCalledWith(
        "individualTrackerState",
        expect.objectContaining({
          selectedMatchIds: ["a-match", "z-match"],
          matchIds: ["z-match", "a-match"],
        }),
      );
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.discoveredMatches["z-match"]?.startTime).toBe("2024-11-26T10:00:00.000Z");
      expect(persisted.discoveredMatches["a-match"]?.startTime).toBe("2024-11-26T12:00:00.000Z");
    });

    it("returns 400 and does not persist when hydration fails for an ID", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1"],
          discoveredMatches: { m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }) },
        }),
      );
      ownerClient.getMatchStats.mockRejectedValueOnce(new Error("Match not found"));

      const response = await individualTrackerDO.fetch(selectRequest(["m1", "bad-id"]));

      expect(response.status).toBe(400);
      const body: { error: string } = await response.json();
      expect(body.error).toContain("bad-id");
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("returns 400 and does not persist when hydration cannot find the tracked player", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1"],
          discoveredMatches: { m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }) },
        }),
      );
      ownerClient.getMatchStats.mockResolvedValueOnce(
        aFakeMatchStatsWith({
          Players: [],
        }),
      );

      const response = await individualTrackerDO.fetch(selectRequest(["m1", "orphaned-match"]));

      expect(response.status).toBe(400);
      const body: { error: string } = await response.json();
      expect(body.error).toContain("orphaned-match");
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("returns 500 and does not persist when map-name hydration hits an auth error", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: [],
          discoveredMatches: {},
        }),
      );
      ownerClient.getMatchStats.mockResolvedValueOnce(
        aFakeMatchStatsWith({
          MatchId: "m1",
          Players: [
            aFakePlayerWith({
              PlayerId: "fake-xuid",
              Outcome: MatchOutcome.Win,
            }),
          ],
        }),
      );
      ownerClient.getSpecificAssetVersion.mockRejectedValue(
        new RequestError(new URL("https://halo"), new Response(null, { status: 401 })),
      );

      const response = await individualTrackerDO.fetch(selectRequest(["m1"]));

      expect(response.status).toBe(500);
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("reports only failing IDs when batch hydration has partial failures", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: [],
          discoveredMatches: {},
        }),
      );
      ownerClient.getMatchStats.mockRejectedValueOnce(new Error("Not found")).mockResolvedValueOnce(
        aFakeMatchStatsWith({
          MatchId: "m1",
          Players: [
            aFakePlayerWith({
              PlayerId: "fake-xuid",
              Outcome: MatchOutcome.Win,
            }),
          ],
        }),
      );

      const response = await individualTrackerDO.fetch(selectRequest(["bad-id", "m1"]));

      expect(response.status).toBe(400);
      const body: { error: string } = await response.json();
      expect(body.error).toContain("bad-id");
      expect(body.error).not.toContain("m1");
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("persists seriesGroupOverrides from the request body", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2", "m3", "m4"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }),
            m2: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m2" }),
            m3: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m3" }),
            m4: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m4" }),
          },
        }),
      );

      await individualTrackerDO.fetch(
        selectRequest(
          ["m1", "m2", "m3", "m4"],
          [
            { matchIds: ["m1", "m2"], titleOverride: "Custom Title", subtitleOverride: "Custom Sub" },
            { matchIds: ["m3", "m4"], titleOverride: null, subtitleOverride: null },
          ],
        ),
      );

      expect(storagePutSpy).toHaveBeenCalledWith(
        "individualTrackerState",
        expect.objectContaining({
          seriesGroupOverrides: [
            { matchIds: ["m1", "m2"], titleOverride: "Custom Title", subtitleOverride: "Custom Sub" },
            { matchIds: ["m3", "m4"], titleOverride: null, subtitleOverride: null },
          ],
        }),
      );
    });

    it("reconciles activeSeries matchIds by intersection with synced matchIds", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2", "m3"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }),
            m2: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m2" }),
            m3: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m3" }),
          },
          activeSeries: {
            title: "Series Title",
            subtitle: "Series Sub",
            guildIconUrl: null,
            teams: [],
            matchIds: ["m1", "m2", "m3"],
            startedAt: new Date().toISOString(),
            isActive: true,
          },
        }),
      );

      await individualTrackerDO.fetch(selectRequest(["m1", "m2"]));

      expect(storagePutSpy).toHaveBeenCalledWith(
        "individualTrackerState",
        expect.objectContaining({
          activeSeries: expect.objectContaining({ matchIds: ["m1", "m2"] }) as ActiveSeries,
        }),
      );
    });

    it("does not mutate activeSeries title or subtitle during sync", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }),
            m2: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m2" }),
          },
          activeSeries: {
            title: "Kept Title",
            subtitle: "Kept Sub",
            guildIconUrl: null,
            teams: [],
            matchIds: ["m1", "m2"],
            startedAt: new Date().toISOString(),
            isActive: true,
          },
        }),
      );

      await individualTrackerDO.fetch(
        selectRequest(
          ["m1", "m2"],
          [{ matchIds: ["m1", "m2"], titleOverride: "Override Title", subtitleOverride: null }],
        ),
      );

      expect(storagePutSpy).toHaveBeenCalledWith(
        "individualTrackerState",
        expect.objectContaining({
          activeSeries: expect.objectContaining({ title: "Kept Title", subtitle: "Kept Sub" }) as ActiveSeries,
        }),
      );
    });

    it("clears accumulatedPlayerTotals and accumulatedMatchIds after selection changes", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m1"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }),
            m2: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m2" }),
          },
          accumulatedMatchIds: ["m1"],
          accumulatedPlayerTotals: {
            kills: 5,
            deaths: 2,
            assists: 1,
            headshotKills: 1,
            shotsFired: 50,
            shotsHit: 25,
            damageDealt: 2000,
            damageTaken: 1000,
            totalLifeSeconds: 60,
            totalSpawns: 2,
            totalLifeSpawns: 2,
          },
        }),
      );

      await individualTrackerDO.fetch(selectRequest(["m1", "m2"]));

      expect(storagePutSpy).toHaveBeenCalledWith(
        "individualTrackerState",
        expect.objectContaining({
          selectedMatchIds: ["m1", "m2"],
          accumulatedMatchIds: [],
        }),
      );
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted).not.toHaveProperty("accumulatedPlayerTotals");
    });

    it("schedules an immediate alarm after selection changes", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }),
            m2: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m2" }),
          },
        }),
      );

      await individualTrackerDO.fetch(selectRequest(["m1"]));

      expect(storageSetAlarmSpy).toHaveBeenCalledWith(Date.now());
    });

    it("does not schedule an alarm when selecting matches on a paused tracker", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          status: "paused",
          matchIds: ["m1"],
          discoveredMatches: { m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }) },
        }),
      );

      await individualTrackerDO.fetch(selectRequest(["m1"]));

      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
    });

    it("persists seriesGroupOverrides without clearing totals when selection is unchanged", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }),
            m2: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m2" }),
          },
          accumulatedMatchIds: ["m1"],
          accumulatedPlayerTotals: {
            kills: 5,
            deaths: 2,
            assists: 1,
            headshotKills: 1,
            shotsFired: 50,
            shotsHit: 25,
            damageDealt: 2000,
            damageTaken: 1000,
            totalLifeSeconds: 60,
            totalSpawns: 2,
            totalLifeSpawns: 2,
          },
        }),
      );

      await individualTrackerDO.fetch(
        selectRequest(
          ["m1", "m2"],
          [{ matchIds: ["m1", "m2"], titleOverride: "Series Title", subtitleOverride: null }],
        ),
      );

      expect(storagePutSpy).toHaveBeenCalledWith(
        "individualTrackerState",
        expect.objectContaining({
          selectedMatchIds: ["m1", "m2"],
          seriesGroupOverrides: [
            expect.objectContaining({
              matchIds: ["m1", "m2"],
              titleOverride: "Series Title",
              subtitleOverride: null,
            }),
          ],
          accumulatedMatchIds: ["m1"],
        }),
      );
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted).toHaveProperty("accumulatedPlayerTotals");
      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
    });

    it("treats seriesGroupOverrides with different matchId orderings as unchanged", async () => {
      storagePutSpy.mockClear();
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }),
            m2: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m2" }),
          },
          seriesGroupOverrides: [
            {
              matchIds: ["m1", "m2"],
              titleOverride: "Series Title",
              subtitleOverride: null,
            },
          ],
          accumulatedMatchIds: ["m1"],
          accumulatedPlayerTotals: {
            kills: 5,
            deaths: 2,
            assists: 1,
            headshotKills: 1,
            shotsFired: 50,
            shotsHit: 25,
            damageDealt: 2000,
            damageTaken: 1000,
            totalLifeSeconds: 60,
            totalSpawns: 2,
            totalLifeSpawns: 2,
          },
        }),
      );

      await individualTrackerDO.fetch(
        selectRequest(
          ["m1", "m2"],
          [{ matchIds: ["m2", "m1"], titleOverride: "Series Title", subtitleOverride: null }],
        ),
      );

      expect(storagePutSpy).not.toHaveBeenCalled();
      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
    });

    it("treats seriesGroupOverrides in different group order as unchanged", async () => {
      storagePutSpy.mockClear();
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2", "m3", "m4"],
          selectedMatchIds: ["m1", "m2", "m3", "m4"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }),
            m2: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m2" }),
            m3: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m3" }),
            m4: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m4" }),
          },
          seriesGroupOverrides: [
            { matchIds: ["m1", "m2"], titleOverride: "Group A", subtitleOverride: null },
            { matchIds: ["m3", "m4"], titleOverride: "Group B", subtitleOverride: null },
          ],
          accumulatedMatchIds: ["m1"],
          accumulatedPlayerTotals: {
            kills: 5,
            deaths: 2,
            assists: 1,
            headshotKills: 1,
            shotsFired: 50,
            shotsHit: 25,
            damageDealt: 2000,
            damageTaken: 1000,
            totalLifeSeconds: 60,
            totalSpawns: 2,
            totalLifeSpawns: 2,
          },
        }),
      );

      await individualTrackerDO.fetch(
        selectRequest(
          ["m1", "m2", "m3", "m4"],
          [
            { matchIds: ["m3", "m4"], titleOverride: "Group B", subtitleOverride: null },
            { matchIds: ["m1", "m2"], titleOverride: "Group A", subtitleOverride: null },
          ],
        ),
      );

      expect(storagePutSpy).not.toHaveBeenCalled();
      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
    });

    it("treats null and empty string titleOverride as distinct changes", async () => {
      storagePutSpy.mockClear();
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }),
            m2: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m2" }),
          },
          seriesGroupOverrides: [{ matchIds: ["m1", "m2"], titleOverride: null, subtitleOverride: null }],
          accumulatedMatchIds: ["m1"],
          accumulatedPlayerTotals: {
            kills: 5,
            deaths: 2,
            assists: 1,
            headshotKills: 1,
            shotsFired: 50,
            shotsHit: 25,
            damageDealt: 2000,
            damageTaken: 1000,
            totalLifeSeconds: 60,
            totalSpawns: 2,
            totalLifeSpawns: 2,
          },
        }),
      );

      // Request same matchIds but with empty string override instead of null
      const response = await individualTrackerDO.fetch(
        selectRequest(["m1", "m2"], [{ matchIds: ["m1", "m2"], titleOverride: "", subtitleOverride: null }]),
      );

      // Should detect the change and persist it
      expect(storagePutSpy).toHaveBeenCalled();
      // Verify the state was updated with the new override
      const [, updatedState] = storagePutSpy.mock.calls[0] ?? [];
      expect(updatedState?.seriesGroupOverrides?.[0]?.titleOverride).toBe("");
      expect(response.status).toBe(200);
    });

    it("treats null and empty string subtitleOverride as distinct changes", async () => {
      storagePutSpy.mockClear();
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }),
            m2: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m2" }),
          },
          seriesGroupOverrides: [{ matchIds: ["m1", "m2"], titleOverride: "Title", subtitleOverride: null }],
          accumulatedMatchIds: ["m1"],
          accumulatedPlayerTotals: {
            kills: 5,
            deaths: 2,
            assists: 1,
            headshotKills: 1,
            shotsFired: 50,
            shotsHit: 25,
            damageDealt: 2000,
            damageTaken: 1000,
            totalLifeSeconds: 60,
            totalSpawns: 2,
            totalLifeSpawns: 2,
          },
        }),
      );

      // Request same group but with empty string subtitle override instead of null
      const response = await individualTrackerDO.fetch(
        selectRequest(["m1", "m2"], [{ matchIds: ["m1", "m2"], titleOverride: "Title", subtitleOverride: "" }]),
      );

      // Should detect the change and persist it
      expect(storagePutSpy).toHaveBeenCalled();
      // Verify the state was updated with the new override
      const [, updatedState] = storagePutSpy.mock.calls[0] ?? [];
      expect(updatedState?.seriesGroupOverrides?.[0]?.subtitleOverride).toBe("");
      expect(response.status).toBe(200);
    });
  });

  describe("toViewState() selection filtering", () => {
    it("shows only selectedMatchIds matches when selectedMatchIds is set", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }),
            m2: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m2" }),
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect(body.state?.matches.map((m) => m.matchId)).toEqual(["m2"]);
    });

    it("shows only selected matches when selectedMatchIds is set", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1" }),
            m2: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m2" }),
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect(body.state?.matches.map((m) => m.matchId)).toEqual(["m1", "m2"]);
    });

    it("filters series groupings to selectedMatchIds", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
            m2: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m2",
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect(body.state?.matches).toHaveLength(1);
      expect(body.state?.matches[0]?.matchId).toBe("m2");
    });

    it("applies seriesGroupOverride title and subtitle to series when no active/completed series context", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
            m2: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m2",
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
          },
          seriesGroupOverrides: [
            { matchIds: ["m2", "m1"], titleOverride: "Custom Series", subtitleOverride: "Custom Sub" },
          ],
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect(body.state?.series[0]?.title).toBe("Custom Series");
      expect(body.state?.series[0]?.subtitle).toBe("Custom Sub");
    });

    it("does not apply a seriesGroupOverride to a non-matching group with overlapping matchIds", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2", "m3", "m4"],
          selectedMatchIds: ["m1", "m2", "m3", "m4"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
            m2: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m2",
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
            m3: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m3",
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
            m4: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m4",
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
          },
          seriesGroupOverrides: [
            { matchIds: ["m1", "m2", "m3"], titleOverride: "Overlapping Override", subtitleOverride: "Bad Match" },
          ],
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect(body.state?.series.map((series) => series.title)).not.toContain("Overlapping Override");
      expect(body.state?.series.map((series) => series.subtitle)).not.toContain("Bad Match");
    });

    it("active series title takes precedence over seriesGroupOverride title", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
            m2: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m2",
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
          },
          activeSeries: {
            title: "Active Series Title",
            subtitle: "Active Sub",
            guildIconUrl: null,
            teams: [],
            matchIds: ["m1", "m2"],
            startedAt: new Date().toISOString(),
            isActive: true,
          },
          seriesGroupOverrides: [
            { matchIds: ["m1", "m2"], titleOverride: "Override Title", subtitleOverride: "Override Sub" },
          ],
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect(body.state?.series[0]?.title).toBe("Active Series Title");
      expect(body.state?.series[0]?.subtitle).toBe("Active Sub");
    });

    it("uses active series title and subtitle for the leading group even when activeSeries has no matchIds yet", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
            m2: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m2",
              teamRosterSignature: "0:1|1:2",
              teamOutcomes: [2, 3],
            }),
          },
          activeSeries: {
            title: "Active Series Title",
            subtitle: "Active Sub",
            guildIconUrl: null,
            teams: [],
            matchIds: [],
            startedAt: new Date().toISOString(),
            isActive: true,
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: IndividualTrackerViewStateResponse = await response.json();

      expect(body.state?.series).toHaveLength(2);
      expect(body.state?.series[0]?.title).toBe("Active Series Title");
      expect(body.state?.series[0]?.subtitle).toBe("Active Sub");
      expect(body.state?.series[0]?.matchIds).toEqual([]);
      expect(body.state?.series[1]?.matchIds).toEqual(["m1", "m2"]);
    });
  });

  describe("alarm()", () => {
    const NORMAL_INTERVAL_MS = 30 * 1000 - 8 * 1000;
    const now = new Date("2024-11-26T12:00:00.000Z");

    it("bumps check count and reschedules at the normal interval on success", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({ checkCount: 2, startTime: now.toISOString() }),
      );

      await individualTrackerDO.alarm();

      expect(storagePutSpy).toHaveBeenCalledWith("individualTrackerState", expect.objectContaining({ checkCount: 3 }));
      expect(storageSetAlarmSpy).toHaveBeenCalledWith(now.getTime() + NORMAL_INTERVAL_MS);
    });

    it("polls getPlayerMatches and appends only genuinely-new matches at/after searchStartTime", async () => {
      const ownerClientGetPlayerMatchesSpy = vi.spyOn(ownerClient, "getPlayerMatches");
      const searchStartTime = "2024-11-26T11:00:00.000Z";
      // Initial poll (no marker set): fetch page 0 with matches, then page 1 (empty) to end pagination
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([
          aFakePlayerMatch("match-existing", "2024-11-26T11:40:00.000Z"),
          aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z"),
          aFakePlayerMatch("match-too-old", "2024-11-26T10:00:00.000Z"),
        ])
        .mockResolvedValueOnce([]); // Second page is empty, stop polling
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime,
          matchIds: ["match-existing"],
          discoveredMatches: {
            "match-existing": aFakeIndividualTrackerMatchSummaryWith({
              matchId: "match-existing",
              startTime: "2024-11-26T11:40:00.000Z",
              endTime: "2024-11-26T11:40:00.000Z",
              mapAssetId: "map-asset",
              mapVersionId: "v1",
              mapName: "Recharge",
              modeAssetId: "mode-asset",
              gameVariantCategory: 6,
              outcome: "Win",
              score: "50:42",
            }),
          },
        }),
      );

      await individualTrackerDO.alarm();

      expect(ownerClientGetPlayerMatchesSpy).toHaveBeenCalledWith("fake-xuid", MatchType.All, 25, 0, expect.anything());
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.matchIds).toEqual(["match-existing", "match-new"]);
      expect(persisted.discoveredMatches["match-new"]).toMatchObject({
        matchId: "match-new",
        mapAssetId: "map-asset",
        mapVersionId: "v1",
        modeAssetId: "mode-asset",
        gameVariantCategory: 6,
        outcome: "Win",
        score: "50:42",
      });
      expect(persisted.discoveredMatches).not.toHaveProperty("match-too-old");
    });

    it("stops polling when marker is found and only processes matches before it", async () => {
      const ownerClientGetPlayerMatchesSpy = vi.spyOn(ownerClient, "getPlayerMatches");
      const searchStartTime = "2024-11-26T11:00:00.000Z";
      // Marker-based poll: page 0 and 1 have matches, page 1 contains marker, should stop polling
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([
          aFakePlayerMatch("match-new-1", "2024-11-26T11:50:00.000Z"),
          aFakePlayerMatch("match-new-2", "2024-11-26T11:45:00.000Z"),
        ])
        .mockResolvedValueOnce([
          aFakePlayerMatch("match-marker", "2024-11-26T11:40:00.000Z"),
          aFakePlayerMatch("match-old-3", "2024-11-26T11:35:00.000Z"),
        ]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime,
          matchIds: [],
          lastSeenMatchId: "match-marker",
        }),
      );

      await individualTrackerDO.alarm();

      // Should find marker on page 1 and stop polling (no page 2 fetched)
      expect(ownerClientGetPlayerMatchesSpy).toHaveBeenCalledTimes(2);
      const persisted = lastPersistedState(storagePutSpy);
      // Should only process matches before marker in time order (oldest to newest)
      expect(persisted.matchIds).toEqual(["match-new-2", "match-new-1"]);
      expect(persisted.matchIds).not.toContain("match-old-3");
      // Marker becomes new lastSeenMatchId for next poll
      expect(persisted.lastSeenMatchId).toBe("match-new-1");
    });

    it("falls back to searchStartTime filter when marker is not found after pagination", async () => {
      const ownerClientGetPlayerMatchesSpy = vi.spyOn(ownerClient, "getPlayerMatches");
      const searchStartTime = "2024-11-26T11:00:00.000Z";
      // Marker not found: fetch pages until empty or max cap
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([
          aFakePlayerMatch("match-new-1", "2024-11-26T11:50:00.000Z"),
          aFakePlayerMatch("match-new-2", "2024-11-26T11:45:00.000Z"),
        ])
        .mockResolvedValueOnce([aFakePlayerMatch("match-new-3", "2024-11-26T11:30:00.000Z")])
        .mockResolvedValueOnce([]); // Stop pagination
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime,
          matchIds: [],
          lastSeenMatchId: "match-missing",
        }),
      );

      await individualTrackerDO.alarm();

      // Should fetch multiple pages looking for marker
      expect(ownerClientGetPlayerMatchesSpy).toHaveBeenCalledTimes(3);
      const persisted = lastPersistedState(storagePutSpy);
      // Should process all matches since marker not found (fallback to searchStartTime)
      expect(persisted.matchIds).toContain("match-new-1");
      expect(persisted.matchIds).toContain("match-new-2");
      expect(persisted.matchIds).toContain("match-new-3");
    });

    it("processes no matches when marker is found at index 0 (marker is newest)", async () => {
      const ownerClientGetPlayerMatchesSpy = vi.spyOn(ownerClient, "getPlayerMatches");
      const searchStartTime = "2024-11-26T11:00:00.000Z";
      // Edge case: marker is the newest match
      ownerClient.getPlayerMatches.mockResolvedValueOnce([
        aFakePlayerMatch("match-marker", "2024-11-26T11:50:00.000Z"),
        aFakePlayerMatch("match-old-1", "2024-11-26T11:40:00.000Z"),
      ]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime,
          matchIds: [],
          lastSeenMatchId: "match-marker",
        }),
      );

      await individualTrackerDO.alarm();

      // Should find marker at index 0 and process zero matches
      expect(ownerClientGetPlayerMatchesSpy).toHaveBeenCalledTimes(1);
      const persisted = lastPersistedState(storagePutSpy);
      // No new matches added (slice(0, 0) is empty)
      expect(persisted.matchIds).toEqual([]);
    });

    it("auto-appends a new match to selectedMatchIds when duration >= 120s", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2, "PT5M")])
        .mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: ["match-existing"],
          discoveredMatches: {
            "match-existing": aFakeIndividualTrackerMatchSummaryWith({ matchId: "match-existing" }),
          },
          selectedMatchIds: ["match-existing"],
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.selectedMatchIds).toEqual(["match-existing", "match-new"]);
    });

    it("does not append a new match to selectedMatchIds when duration < 120s", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2, "PT1M")])
        .mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: ["match-existing"],
          discoveredMatches: {
            "match-existing": aFakeIndividualTrackerMatchSummaryWith({ matchId: "match-existing" }),
          },
          selectedMatchIds: ["match-existing"],
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.selectedMatchIds).toEqual(["match-existing"]);
    });

    it("auto-appends to selectedMatchIds even when it starts empty", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z")])
        .mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          selectedMatchIds: [],
          discoveredMatches: {},
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.selectedMatchIds).toEqual(["match-new"]);
    });

    it("retires the active series to history with its metadata before appending a newly discovered matchmaking match", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-matchmaking", "2024-11-26T11:30:00.000Z", 2, "PT5M", true)])
        .mockResolvedValueOnce([]);
      const persistedSeriesGroupOverrides = [
        { matchIds: ["series-custom-match"], titleOverride: "My Series", subtitleOverride: null },
      ];
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: ["series-custom-match"],
          discoveredMatches: {
            "series-custom-match": aFakeIndividualTrackerMatchSummaryWith({
              matchId: "series-custom-match",
              isMatchmaking: false,
            }),
          },
          activeSeries: {
            title: "Active Series",
            subtitle: "Customs",
            guildIconUrl: null,
            teams: [
              {
                id: 0,
                name: "Eagle",
                players: [
                  { discordId: null, discordName: null, gamertag: "Alpha", xboxId: "1111111111" },
                  { discordId: null, discordName: null, gamertag: "Bravo", xboxId: "2222222222" },
                ],
              },
              {
                id: 1,
                name: "Cobra",
                players: [
                  { discordId: null, discordName: null, gamertag: "Charlie", xboxId: "3333333333" },
                  { discordId: null, discordName: null, gamertag: "Delta", xboxId: "4444444444" },
                ],
              },
            ],
            matchIds: ["series-custom-match"],
            startedAt: "2024-11-26T11:00:00.000Z",
            isActive: true,
          },
          seriesGroupOverrides: persistedSeriesGroupOverrides,
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toBeUndefined();
      expect(persisted.completedSeries).toEqual([
        expect.objectContaining({
          title: "Active Series",
          subtitle: "Customs",
          isActive: false,
          matchIds: ["series-custom-match"],
        }),
      ]);
      expect(persisted.seriesGroupOverrides).toEqual(persistedSeriesGroupOverrides);
      expect(persisted.matchIds).toEqual(["series-custom-match", "match-matchmaking"]);
      expect(persisted.discoveredMatches["match-matchmaking"]?.isMatchmaking).toBe(true);
    });

    it("retires the active series with healed identities when a newer matchmaking match appears in the same batch", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([
          aFakePlayerMatch("match-matchmaking", "2024-11-26T11:32:00.000Z", 2, "PT5M", true),
          aFakePlayerMatch("match-custom-older", "2024-11-26T11:25:00.000Z", 2, "PT5M", false),
        ])
        .mockResolvedValueOnce([]);
      ownerClient.getUsers.mockResolvedValue([
        { xuid: "1111111111", gamertag: "Alpha", gamerpic: { small: "", medium: "", large: "", xlarge: "" } },
      ]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: ["series-custom-existing"],
          discoveredMatches: {
            "series-custom-existing": aFakeIndividualTrackerMatchSummaryWith({
              matchId: "series-custom-existing",
              isMatchmaking: false,
            }),
          },
          activeSeries: {
            title: "Active Series",
            subtitle: "Customs",
            guildIconUrl: null,
            teams: [
              {
                id: 0,
                name: "Eagle",
                players: [
                  { discordId: null, discordName: null, gamertag: "Alpha", xboxId: null, currentRank: 1200 },
                  { discordId: null, discordName: null, gamertag: "Bravo", xboxId: "2222222222" },
                ],
              },
              {
                id: 1,
                name: "Cobra",
                players: [
                  { discordId: null, discordName: null, gamertag: "Charlie", xboxId: "3333333333" },
                  { discordId: null, discordName: null, gamertag: "Delta", xboxId: "4444444444" },
                ],
              },
            ],
            matchIds: ["series-custom-existing"],
            startedAt: "2024-11-26T11:00:00.000Z",
            isActive: true,
          },
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toBeUndefined();
      expect(persisted.completedSeries).toEqual([
        expect.objectContaining({
          title: "Active Series",
          isActive: false,
          matchIds: ["series-custom-existing", "match-custom-older"],
        }),
      ]);
      expect(persisted.matchIds).toEqual(["series-custom-existing", "match-custom-older", "match-matchmaking"]);
      expect(persisted.discoveredMatches["match-matchmaking"]?.isMatchmaking).toBe(true);
      expect(persisted.discoveredMatches["match-custom-older"]?.isMatchmaking).toBe(false);
      expect(persisted.completedSeries?.[0]?.teams[0]?.players[0]).toMatchObject({
        xboxId: "1111111111",
        gamertag: "Alpha",
        currentRank: 1200,
      });
    });

    it("retires the active series to history when an older matchmaking match is the boundary", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([
          aFakePlayerMatch("match-custom-newer", "2024-11-26T11:32:00.000Z", 2, "PT5M", false),
          aFakePlayerMatch("match-matchmaking-older", "2024-11-26T11:25:00.000Z", 2, "PT5M", true),
        ])
        .mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: ["series-custom-existing"],
          discoveredMatches: {
            "series-custom-existing": aFakeIndividualTrackerMatchSummaryWith({
              matchId: "series-custom-existing",
              isMatchmaking: false,
            }),
          },
          activeSeries: {
            title: "Active Series",
            subtitle: "Customs",
            guildIconUrl: null,
            teams: [],
            matchIds: ["series-custom-existing"],
            startedAt: "2024-11-26T11:00:00.000Z",
            isActive: true,
          },
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toBeUndefined();
      expect(persisted.completedSeries).toEqual([
        expect.objectContaining({ title: "Active Series", isActive: false, matchIds: ["series-custom-existing"] }),
      ]);
      expect(persisted.matchIds).toEqual(["series-custom-existing", "match-matchmaking-older", "match-custom-newer"]);
      expect(persisted.discoveredMatches["match-matchmaking-older"]?.isMatchmaking).toBe(true);
      expect(persisted.discoveredMatches["match-custom-newer"]?.isMatchmaking).toBe(false);
    });

    it("keeps a freshly-started series active when a matchmaking match is discovered before any series match is recorded", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-matchmaking", "2024-11-26T11:55:00.000Z", 2, "PT5M", true)])
        .mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          activeSeries: {
            title: "Active Series",
            subtitle: "Customs",
            guildIconUrl: null,
            teams: [],
            matchIds: [],
            startedAt: "2024-11-26T11:50:00.000Z",
            isActive: true,
          },
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.matchIds).toEqual([]);
      expect(persisted.matchIds).toEqual(["match-matchmaking"]);
      expect(persisted.discoveredMatches["match-matchmaking"]?.isMatchmaking).toBe(true);
    });

    it("ends a still-empty series once it has sat stale for too long despite matchmaking matches being discovered", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-matchmaking", "2024-11-26T11:59:00.000Z", 2, "PT5M", true)])
        .mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          activeSeries: {
            title: "Active Series",
            subtitle: "Customs",
            guildIconUrl: null,
            teams: [],
            matchIds: [],
            startedAt: "2024-11-26T11:44:00.000Z",
            isActive: true,
          },
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toBeUndefined();
      expect(persisted.completedSeries).toBeUndefined();
    });

    it("ends a still-empty series with an unparseable startedAt rather than leaving it stuck active forever", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-matchmaking", "2024-11-26T11:59:00.000Z", 2, "PT5M", true)])
        .mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          activeSeries: {
            title: "Active Series",
            subtitle: "Customs",
            guildIconUrl: null,
            teams: [],
            matchIds: [],
            startedAt: "not-a-valid-date",
            isActive: true,
          },
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toBeUndefined();
      expect(persisted.completedSeries).toBeUndefined();
    });

    it("stores outcome, score, and the resolved map name for a newly discovered match", async () => {
      const ownerClientGetMatchStatsSpy = vi.spyOn(ownerClient, "getMatchStats");
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 3)])
        .mockResolvedValueOnce([]);
      const ownerClientGetSpecificAssetVersionSpy = ownerClient.getSpecificAssetVersion.mockResolvedValue(
        aFakeMapAssetWith({ PublicName: "Aquarius" }),
      );
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.discoveredMatches["match-new"]?.outcome).toBe("Loss");
      expect(persisted.discoveredMatches["match-new"]?.score).toBe("50:42");
      expect(persisted.discoveredMatches["match-new"]?.mapName).toBe("Aquarius");
      expect(ownerClientGetSpecificAssetVersionSpy).toHaveBeenCalledWith(
        AssetKind.Map,
        "map-asset",
        "v1",
        expect.anything(),
      );
      expect(ownerClientGetMatchStatsSpy).toHaveBeenCalledWith("match-new", expect.anything());
    });

    it("uses LastTeamId to select tracked-player stats when multiple team stat entries are present", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      ownerClient.getMatchStats.mockResolvedValueOnce(
        aFakeMatchStatsWith({
          MatchInfo: { ...aFakeMatchStatsWith().MatchInfo, GameVariantCategory: GameVariantCategory.MultiplayerSlayer },
          Teams: [
            aFakeTeamWith({
              TeamId: 0,
              Stats: {
                CoreStats: aFakeCoreStatsWith({ Score: 50 }),
                PvpStats: { Kills: 0, Deaths: 0, Assists: 0, KDA: 0 },
              },
            }),
            aFakeTeamWith({
              TeamId: 1,
              Stats: {
                CoreStats: aFakeCoreStatsWith({ Score: 42 }),
                PvpStats: { Kills: 0, Deaths: 0, Assists: 0, KDA: 0 },
              },
            }),
          ],
          Players: [
            aFakePlayerWith({
              PlayerId: "xuid(1234567890)",
              LastTeamId: 1,
              PlayerTeamStats: [
                {
                  TeamId: 0,
                  Stats: {
                    CoreStats: aFakeCoreStatsWith({
                      Kills: 1,
                      Deaths: 10,
                      Assists: 0,
                      DamageDealt: 100,
                      DamageTaken: 1000,
                    }),
                    PvpStats: { Kills: 1, Deaths: 10, Assists: 0, KDA: 0 },
                  },
                },
                {
                  TeamId: 1,
                  Stats: {
                    CoreStats: aFakeCoreStatsWith({
                      Kills: 11,
                      Deaths: 8,
                      Assists: 4,
                      DamageDealt: 4400,
                      DamageTaken: 3900,
                    }),
                    PvpStats: { Kills: 11, Deaths: 8, Assists: 4, KDA: 0 },
                  },
                },
              ],
            }),
          ],
        }),
      );
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          xuid: "1234567890",
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.discoveredMatches["match-new"]?.killsDeathsAssistsKda).toBe("11:8:4 (1.54)");
      expect(persisted.discoveredMatches["match-new"]?.damageDealtTakenRatio).toBe("4,400:3,900 (1.13)");
    });

    it("stores the team roster signature and team outcomes from getMatchStats", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      const summary = persisted.discoveredMatches["match-new"];
      expect(summary?.teamRosterSignature).toBe("0:1111111111,2222222222|1:3333333333,4444444444");
      expect(summary?.teamOutcomes).toEqual([2, 2]);
      expect(summary?.isMatchmaking).toBe(false);
    });

    it("attaches a discovered match when the active roster contains an unresolved Xbox identity", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      const activeSeries: ActiveSeries = {
        title: "Active Series",
        subtitle: "Customs",
        guildIconUrl: null,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [
              { discordId: null, discordName: null, gamertag: "Alpha", xboxId: "1111111111" },
              { discordId: null, discordName: null, gamertag: "Bravo", xboxId: "" },
            ],
          },
          {
            id: 1,
            name: "Cobra",
            players: [
              { discordId: null, discordName: null, gamertag: "Charlie", xboxId: "3333333333" },
              { discordId: null, discordName: null, gamertag: "Delta", xboxId: "4444444444" },
            ],
          },
        ],
        matchIds: [],
        startedAt: "2024-11-26T11:00:00.000Z",
        isActive: true,
      };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          activeSeries,
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.matchIds).toEqual(["match-new"]);
    });

    it("does not attach a discovered match to the active series when the rosters are a different set of players despite matching team sizes", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      const activeSeries: ActiveSeries = {
        title: "Active Series",
        subtitle: "Customs",
        guildIconUrl: null,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [
              { discordId: null, discordName: null, gamertag: "Zulu", xboxId: "9999999901" },
              { discordId: null, discordName: null, gamertag: "Yankee", xboxId: "9999999902" },
            ],
          },
          {
            id: 1,
            name: "Cobra",
            players: [
              { discordId: null, discordName: null, gamertag: "Xray", xboxId: "9999999903" },
              { discordId: null, discordName: null, gamertag: "Whiskey", xboxId: "9999999904" },
            ],
          },
        ],
        matchIds: [],
        startedAt: "2024-11-26T11:00:00.000Z",
        isActive: true,
      };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          activeSeries,
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.matchIds).toEqual([]);
      expect(persisted.matchIds).toContain("match-new");
    });

    it("does not attach a match with an unrecorded substitution to the active series", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      const activeSeries: ActiveSeries = {
        title: "Active Series",
        subtitle: "Customs",
        guildIconUrl: null,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [
              { discordId: null, discordName: null, gamertag: "Alpha", xboxId: "1111111111" },
              { discordId: null, discordName: null, gamertag: "Old Bravo", xboxId: "9999999999" },
            ],
          },
          {
            id: 1,
            name: "Cobra",
            players: [
              { discordId: null, discordName: null, gamertag: "Charlie", xboxId: "3333333333" },
              { discordId: null, discordName: null, gamertag: "Delta", xboxId: "4444444444" },
            ],
          },
        ],
        matchIds: [],
        startedAt: "2024-11-26T11:00:00.000Z",
        isActive: true,
      };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          activeSeries,
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.matchIds).toEqual([]);
    });

    it("disregards a player who joins after the match begins", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      ownerClient.getMatchStats.mockResolvedValueOnce(
        aFakeMatchStatsWith({
          MatchId: "match-new",
          Players: [
            aFakePlayerWith({ PlayerId: "xuid(1111111111)", LastTeamId: 0 }),
            aFakePlayerWith({ PlayerId: "xuid(2222222222)", LastTeamId: 0 }),
            aFakePlayerWith({
              PlayerId: "xuid(9999999998)",
              LastTeamId: 0,
              ParticipationInfo: { ...aFakePlayerWith().ParticipationInfo, PresentAtBeginning: false },
            }),
            aFakePlayerWith({ PlayerId: "xuid(3333333333)", LastTeamId: 1 }),
            aFakePlayerWith({ PlayerId: "xuid(4444444444)", LastTeamId: 1 }),
          ],
        }),
      );

      const activeSeries: ActiveSeries = {
        title: "Active Series",
        subtitle: "Customs",
        guildIconUrl: null,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [
              { discordId: null, discordName: null, gamertag: "Alpha", xboxId: "1111111111" },
              { discordId: null, discordName: null, gamertag: "Bravo", xboxId: "2222222222" },
            ],
          },
          {
            id: 1,
            name: "Cobra",
            players: [
              { discordId: null, discordName: null, gamertag: "Charlie", xboxId: "3333333333" },
              { discordId: null, discordName: null, gamertag: "Delta", xboxId: "4444444444" },
            ],
          },
        ],
        matchIds: [],
        startedAt: "2024-11-26T11:00:00.000Z",
        isActive: true,
      };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          activeSeries,
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.matchIds).toEqual(["match-new"]);
    });

    it("does not tolerate a team's only known identity mismatching, even within team-size and single-mismatch bounds", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      const activeSeries: ActiveSeries = {
        title: "Active Series",
        subtitle: "Customs",
        guildIconUrl: null,
        teams: [
          {
            id: 0,
            name: "Eagle",
            // Only one player has a resolved xuid, and it doesn't match either actual player -
            // this must still reject (a single mismatch that consumes 100% of the known identities
            // is not the same as tolerating one swap out of a larger, still-partially-confirmed roster).
            players: [
              { discordId: null, discordName: null, gamertag: "Alpha", xboxId: "9999999999" },
              { discordId: null, discordName: null, gamertag: "Bravo", xboxId: null },
            ],
          },
          {
            id: 1,
            name: "Cobra",
            players: [
              { discordId: null, discordName: null, gamertag: "Charlie", xboxId: "3333333333" },
              { discordId: null, discordName: null, gamertag: "Delta", xboxId: "4444444444" },
            ],
          },
        ],
        matchIds: [],
        startedAt: "2024-11-26T11:00:00.000Z",
        isActive: true,
      };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          activeSeries,
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.matchIds).toEqual([]);
    });

    it("attaches a discovered match to the active series when a series player has no linked Xbox identity", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      const activeSeries: ActiveSeries = {
        title: "Active Series",
        subtitle: "Customs",
        guildIconUrl: null,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [
              { discordId: null, discordName: null, gamertag: "Alpha", xboxId: "1111111111" },
              { discordId: "unlinked", discordName: "Unlinked", gamertag: null, xboxId: null },
            ],
          },
          {
            id: 1,
            name: "Cobra",
            players: [
              { discordId: null, discordName: null, gamertag: "Charlie", xboxId: "3333333333" },
              { discordId: null, discordName: null, gamertag: "Delta", xboxId: "4444444444" },
            ],
          },
        ],
        matchIds: [],
        startedAt: "2024-11-26T11:00:00.000Z",
        isActive: true,
      };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          activeSeries,
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.matchIds).toEqual(["match-new"]);
    });

    it("does not attach a late-discovered match already claimed by a completed series to the next series", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      const teams: SeriesTeam[] = [
        {
          id: 0,
          name: "Eagle",
          players: [
            { discordId: null, discordName: null, gamertag: "Alpha", xboxId: "1111111111" },
            { discordId: null, discordName: null, gamertag: "Bravo", xboxId: "2222222222" },
          ],
        },
        {
          id: 1,
          name: "Cobra",
          players: [
            { discordId: null, discordName: null, gamertag: "Charlie", xboxId: "3333333333" },
            { discordId: null, discordName: null, gamertag: "Delta", xboxId: "4444444444" },
          ],
        },
      ];
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          completedSeries: [
            {
              title: "Queue #1",
              subtitle: null,
              guildIconUrl: null,
              teams,
              matchIds: ["match-new"],
              startedAt: "2024-11-26T11:00:00.000Z",
              isActive: false,
            },
          ],
          activeSeries: {
            title: "Queue #2",
            subtitle: null,
            guildIconUrl: null,
            teams,
            matchIds: [],
            startedAt: "2024-11-26T11:40:00.000Z",
            isActive: true,
          },
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.matchIds).toContain("match-new");
      expect(persisted.activeSeries?.matchIds).toEqual([]);
    });

    it("attaches a discovered match to the active series when the same two rosters swap sides", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      ownerClient.getMatchStats.mockResolvedValueOnce(
        aFakeMatchStatsWith({
          MatchId: "match-new",
          Teams: [aFakeTeamWith({ TeamId: 0, Outcome: 2 }), aFakeTeamWith({ TeamId: 1, Outcome: 3 })],
          Players: [
            aFakePlayerWith({ PlayerId: "xuid(3333333333)", LastTeamId: 0 }),
            aFakePlayerWith({ PlayerId: "xuid(4444444444)", LastTeamId: 0 }),
            aFakePlayerWith({ PlayerId: "xuid(1111111111)", LastTeamId: 1 }),
            aFakePlayerWith({ PlayerId: "xuid(2222222222)", LastTeamId: 1 }),
          ],
        }),
      );

      const activeSeries: ActiveSeries = {
        title: "Active Series",
        subtitle: "Customs",
        guildIconUrl: null,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [
              { discordId: null, discordName: null, gamertag: "Alpha", xboxId: "1111111111" },
              { discordId: null, discordName: null, gamertag: "Bravo", xboxId: "2222222222" },
            ],
          },
          {
            id: 1,
            name: "Cobra",
            players: [
              { discordId: null, discordName: null, gamertag: "Charlie", xboxId: "3333333333" },
              { discordId: null, discordName: null, gamertag: "Delta", xboxId: "4444444444" },
            ],
          },
        ],
        matchIds: [],
        startedAt: "2024-11-26T11:00:00.000Z",
        isActive: true,
      };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          activeSeries,
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.matchIds).toEqual(["match-new"]);
    });

    it("does not attach a discovered custom match to active series when match stats have more than two teams", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      ownerClient.getMatchStats.mockResolvedValueOnce(
        aFakeMatchStatsWith({
          Teams: [
            aFakeTeamWith({ TeamId: 0, Outcome: 2 }),
            aFakeTeamWith({ TeamId: 1, Outcome: 3 }),
            aFakeTeamWith({ TeamId: 2, Outcome: 3 }),
          ],
        }),
      );

      const activeSeries: ActiveSeries = {
        title: "Active Series",
        subtitle: "Customs",
        guildIconUrl: null,
        teams: [],
        matchIds: [],
        startedAt: "2024-11-26T11:00:00.000Z",
        isActive: true,
      };

      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          activeSeries,
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.matchIds).toEqual([]);
      expect(persisted.matchIds).toContain("match-new");
      expect(persisted.discoveredMatches["match-new"]?.teamOutcomes).toEqual([2, 3, 3]);
    });

    it("does not attach a discovered custom match to active series when match stats have zero teams", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      ownerClient.getMatchStats.mockResolvedValueOnce(
        aFakeMatchStatsWith({
          Teams: [],
        }),
      );

      const activeSeries: ActiveSeries = {
        title: "Active Series",
        subtitle: "Customs",
        guildIconUrl: null,
        teams: [],
        matchIds: [],
        startedAt: "2024-11-26T11:00:00.000Z",
        isActive: true,
      };

      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          activeSeries,
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.matchIds).toEqual([]);
      expect(persisted.matchIds).toContain("match-new");
      expect(persisted.discoveredMatches["match-new"]?.teamOutcomes).toEqual([]);
      expect(persisted.discoveredMatches["match-new"]?.teamCount).toBe(0);
    });

    it("falls back to an empty score and re-enriches on the next poll when getMatchStats fails", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      ownerClient.getMatchStats.mockRejectedValueOnce(new Error("stats not ready"));
      const state = aFakeIndividualTrackerInternalStateWith({
        startTime: now.toISOString(),
        searchStartTime: "2024-11-26T11:00:00.000Z",
        matchIds: [],
        discoveredMatches: {},
      });
      storageGetSpy.mockResolvedValue(state);

      await individualTrackerDO.alarm();

      const afterFirst = lastPersistedState(storagePutSpy);
      expect(afterFirst.discoveredMatches["match-new"]?.outcome).toBe("Win");
      expect(afterFirst.discoveredMatches["match-new"]?.score).toBe("");

      await individualTrackerDO.alarm();

      const afterSecond = lastPersistedState(storagePutSpy);
      expect(afterSecond.discoveredMatches["match-new"]?.score).toBe("50:42");
    });

    it("retroactively attaches a match to the active series once backfill enrichment resolves its roster signature", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      ownerClient.getMatchStats.mockRejectedValueOnce(new Error("stats not ready"));
      const activeSeries: ActiveSeries = {
        title: "Active Series",
        subtitle: "Customs",
        guildIconUrl: null,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [
              { discordId: null, discordName: null, gamertag: "Alpha", xboxId: "1111111111" },
              { discordId: null, discordName: null, gamertag: "Bravo", xboxId: "2222222222" },
            ],
          },
          {
            id: 1,
            name: "Cobra",
            players: [
              { discordId: null, discordName: null, gamertag: "Charlie", xboxId: "3333333333" },
              { discordId: null, discordName: null, gamertag: "Delta", xboxId: "4444444444" },
            ],
          },
        ],
        matchIds: [],
        startedAt: "2024-11-26T11:00:00.000Z",
        isActive: true,
      };
      const state = aFakeIndividualTrackerInternalStateWith({
        startTime: now.toISOString(),
        searchStartTime: "2024-11-26T11:00:00.000Z",
        matchIds: [],
        discoveredMatches: {},
        activeSeries,
      });
      storageGetSpy.mockResolvedValue(state);

      await individualTrackerDO.alarm();

      const afterFirst = lastPersistedState(storagePutSpy);
      expect(afterFirst.discoveredMatches["match-new"]?.teamRosterSignature).toBeNull();
      expect(afterFirst.activeSeries?.matchIds).toEqual([]);

      await individualTrackerDO.alarm();

      const afterSecond = lastPersistedState(storagePutSpy);
      expect(afterSecond.discoveredMatches["match-new"]?.teamRosterSignature).toBe(
        "0:1111111111,2222222222|1:3333333333,4444444444",
      );
      expect(afterSecond.activeSeries?.matchIds).toEqual(["match-new"]);
    });

    it("heals named identities after match enrichment without replacing captured metadata", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z")])
        .mockResolvedValue([]);
      ownerClient.getMatchStats.mockRejectedValueOnce(new Error("stats not ready"));
      ownerClient.getUsers.mockResolvedValue([
        { xuid: "1111111111", gamertag: "ALPHA", gamerpic: { small: "", medium: "", large: "", xlarge: "" } },
        { xuid: "3333333333", gamertag: "Charlie", gamerpic: { small: "", medium: "", large: "", xlarge: "" } },
      ]);
      const state = aFakeIndividualTrackerInternalStateWith({
        searchStartTime: "2024-11-26T11:00:00.000Z",
        matchIds: [],
        discoveredMatches: {},
        activeSeries: {
          title: "Series",
          subtitle: null,
          guildIconUrl: null,
          startedAt: "2024-11-26T11:00:00.000Z",
          isActive: true,
          matchIds: [],
          teams: [
            {
              id: 0,
              name: "A",
              players: [
                { discordId: "d1", discordName: "D1", gamertag: "Alpha", xboxId: null, currentRank: 1200 },
                { discordId: null, discordName: null, gamertag: "Bravo", xboxId: "2222222222" },
              ],
            },
            {
              id: 1,
              name: "B",
              players: [
                { discordId: null, discordName: null, gamertag: null, xboxId: "3333333333" },
                { discordId: null, discordName: null, gamertag: "Delta", xboxId: "4444444444" },
              ],
            },
          ],
        },
      });
      storageGetSpy.mockResolvedValue(state);

      await individualTrackerDO.alarm();
      expect(lastPersistedState(storagePutSpy).activeSeries?.teams[0]?.players[0]?.xboxId).toBeNull();
      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.matchIds).toEqual(["match-new"]);
      expect(persisted.activeSeries?.teams[0]?.players[0]).toMatchObject({
        gamertag: "Alpha",
        xboxId: "1111111111",
        discordId: "d1",
        currentRank: 1200,
      });
      expect(persisted.activeSeries?.teams[1]?.players[0]?.gamertag).toBe("Charlie");
    });

    it("leaves ambiguous roster identities unresolved", async () => {
      ownerClient.getPlayerMatches.mockResolvedValue([]);
      ownerClient.getUsers.mockResolvedValue([
        { xuid: "1111111111", gamertag: "Alpha", gamerpic: { small: "", medium: "", large: "", xlarge: "" } },
        { xuid: "2222222222", gamertag: "alpha", gamerpic: { small: "", medium: "", large: "", xlarge: "" } },
      ]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["match-old"],
          discoveredMatches: {
            "match-old": aFakeIndividualTrackerMatchSummaryWith({
              matchId: "match-old",
              isMatchmaking: false,
              teamRosterSignature: "0:1111111111,2222222222|1:3333333333,4444444444",
            }),
          },
          activeSeries: {
            title: "Series",
            subtitle: null,
            guildIconUrl: null,
            startedAt: "2024-11-26T11:00:00.000Z",
            isActive: true,
            matchIds: ["match-old"],
            teams: [
              { id: 0, name: "A", players: [{ discordId: null, discordName: null, gamertag: "Alpha", xboxId: null }] },
            ],
          },
        }),
      );

      await individualTrackerDO.alarm();
      expect(lastPersistedState(storagePutSpy).activeSeries?.teams[0]?.players[0]?.xboxId).toBeNull();
    });

    it("resolves identities when discovered custom matches contain more than 100 candidates", async () => {
      const xuids = Array.from({ length: 101 }, (_, index) => String(index + 1));
      const userService = services.haloService.withUserClient(ownerClient);
      vi.spyOn(services.haloService, "withUserClient").mockReturnValue(userService);
      const lookup = vi.spyOn(userService, "getUsersByXuids").mockResolvedValue([{ xuid: "101", gamertag: "Alpha" }]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["match-old"],
          discoveredMatches: {
            "match-old": aFakeIndividualTrackerMatchSummaryWith({
              teamRosterSignature: `0:${xuids.join(",")}|1:102`,
              teamOutcomes: [],
            }),
          },
          activeSeries: {
            title: "Series",
            subtitle: null,
            guildIconUrl: null,
            startedAt: "2024-11-26T11:00:00.000Z",
            isActive: true,
            matchIds: ["match-old"],
            teams: [
              { id: 0, name: "A", players: [{ discordId: null, discordName: null, gamertag: "Alpha", xboxId: null }] },
            ],
          },
        }),
      );

      await individualTrackerDO.alarm();
      expect(lookup).toHaveBeenCalledWith([...xuids, "102"], { propagateFailures: true });
      expect(lastPersistedState(storagePutSpy).activeSeries?.teams[0]?.players[0]?.xboxId).toBe("101");
    });

    it("does not retroactively attach a backfilled match with an invalid (NaN) duration to the active series", async () => {
      ownerClient.getPlayerMatches.mockResolvedValue([]);
      const activeSeries: ActiveSeries = {
        title: "Active Series",
        subtitle: "Customs",
        guildIconUrl: null,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [
              { discordId: null, discordName: null, gamertag: "Alpha", xboxId: "1111111111" },
              { discordId: null, discordName: null, gamertag: "Bravo", xboxId: "2222222222" },
            ],
          },
          {
            id: 1,
            name: "Cobra",
            players: [
              { discordId: null, discordName: null, gamertag: "Charlie", xboxId: "3333333333" },
              { discordId: null, discordName: null, gamertag: "Delta", xboxId: "4444444444" },
            ],
          },
        ],
        matchIds: [],
        startedAt: "2024-11-26T11:00:00.000Z",
        isActive: true,
      };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: ["match-bad-times"],
          discoveredMatches: {
            "match-bad-times": aFakeIndividualTrackerMatchSummaryWith({
              matchId: "match-bad-times",
              // Empty timestamps make differenceInSeconds return NaN, and NaN < 120 is false -
              // without an explicit finite/non-negative guard this would bypass the duration check.
              startTime: "",
              endTime: "",
              isMatchmaking: false,
              teamRosterSignature: "0:1111111111,2222222222|1:3333333333,4444444444",
              teamOutcomes: [2, 3],
              killsDeathsAssistsKda: "10:5:2 (3.3)",
              damageDealtTakenRatio: "500:300 (1.7)",
            }),
          },
          activeSeries,
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.matchIds).toEqual([]);
    });

    it("retries enrichment for migrated match with null KDA fields when getMatchStats fails transiently", async () => {
      ownerClient.getPlayerMatches.mockResolvedValue([]);
      ownerClient.getMatchStats
        .mockRejectedValueOnce(new Error("stats not ready"))
        .mockResolvedValue(aFakeMatchStatsWith());
      const state = aFakeIndividualTrackerInternalStateWith({
        startTime: now.toISOString(),
        searchStartTime: "2024-11-26T11:00:00.000Z",
        matchIds: ["match-migrated"],
        selectedMatchIds: ["match-migrated"],
        accumulatedMatchIds: ["match-migrated"],
        discoveredMatches: {
          "match-migrated": aFakeIndividualTrackerMatchSummaryWith({
            matchId: "match-migrated",
            teamOutcomes: [1, 2],
            killsDeathsAssistsKda: null as unknown as string,
            damageDealtTakenRatio: null as unknown as string,
          }),
        },
      });
      storageGetSpy.mockResolvedValue(state);

      await individualTrackerDO.alarm();

      const afterFirst = lastPersistedState(storagePutSpy);
      expect(afterFirst.discoveredMatches["match-migrated"]?.killsDeathsAssistsKda).toBeNull();
      expect(afterFirst.discoveredMatches["match-migrated"]?.damageDealtTakenRatio).toBeNull();

      await individualTrackerDO.alarm();

      const afterSecond = lastPersistedState(storagePutSpy);
      expect(afterSecond.discoveredMatches["match-migrated"]?.killsDeathsAssistsKda).not.toBeNull();
      expect(afterSecond.discoveredMatches["match-migrated"]?.damageDealtTakenRatio).not.toBeNull();
    });

    it("does not re-fetch stats every poll for an enriched match whose stats have no teams", async () => {
      const ownerClientGetMatchStatsSpy = vi.spyOn(ownerClient, "getMatchStats");
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      ownerClient.getMatchStats.mockResolvedValue(
        aFakeMatchStatsWith({
          MatchInfo: { ...aFakeMatchStatsWith().MatchInfo, GameVariantCategory: GameVariantCategory.MultiplayerSlayer },
          Teams: [],
        }),
      );
      const state = aFakeIndividualTrackerInternalStateWith({
        startTime: now.toISOString(),
        searchStartTime: "2024-11-26T11:00:00.000Z",
        matchIds: ["match-new"],
        selectedMatchIds: ["match-new"],
        accumulatedMatchIds: ["match-new"],
        discoveredMatches: {
          "match-new": aFakeIndividualTrackerMatchSummaryWith({ matchId: "match-new", score: "", teamOutcomes: [] }),
        },
      });
      storageGetSpy.mockResolvedValue(state);

      await individualTrackerDO.alarm();
      await individualTrackerDO.alarm();

      expect(state.discoveredMatches["match-new"]?.score).toBe("");
      expect(state.discoveredMatches["match-new"]?.teamOutcomes).toEqual([]);
      expect(ownerClientGetMatchStatsSpy).not.toHaveBeenCalled();
    });

    it("retries map-name resolution on a later poll when it initially fails", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      ownerClient.getSpecificAssetVersion
        .mockRejectedValueOnce(new Error("asset blip"))
        .mockResolvedValue(aFakeMapAssetWith({ PublicName: "Aquarius" }));
      const state = aFakeIndividualTrackerInternalStateWith({
        startTime: now.toISOString(),
        searchStartTime: "2024-11-26T11:00:00.000Z",
        matchIds: [],
        discoveredMatches: {},
      });
      storageGetSpy.mockResolvedValue(state);

      await individualTrackerDO.alarm();
      expect(state.discoveredMatches["match-new"]?.mapName).toBe("");

      await individualTrackerDO.alarm();
      expect(state.discoveredMatches["match-new"]?.mapName).toBe("Aquarius");
    });

    it("clears the cached client and backs off when getMatchStats throws an auth error", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      ownerClient.getMatchStats.mockRejectedValue(new Error("401 Unauthorized: spartan token expired"));
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          errorState: { consecutiveErrors: 0, backoffMinutes: 0.5, lastSuccessTime: "old" },
        }),
      );

      await expect(individualTrackerDO.alarm()).resolves.toBeUndefined();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.errorState.consecutiveErrors).toBe(1);
    });

    it("treats a typed RequestError 401 as an auth error and clears the cached client", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      ownerClient.getMatchStats.mockRejectedValue(
        new RequestError(new URL("https://halo"), new Response(null, { status: 401 })),
      );
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          errorState: { consecutiveErrors: 0, backoffMinutes: 0.5, lastSuccessTime: "old" },
        }),
      );

      await individualTrackerDO.alarm();
      await individualTrackerDO.alarm();

      expect(getClientForUser).toHaveBeenCalledTimes(2);
      expect(clearCachedClient).toHaveBeenCalled();
    });

    it("does not treat a non-401 RequestError as an auth error", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      ownerClient.getMatchStats.mockRejectedValue(
        new RequestError(new URL("https://halo"), new Response(null, { status: 500 })),
      );
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
        }),
      );

      await individualTrackerDO.alarm();
      await individualTrackerDO.alarm();

      expect(getClientForUser).toHaveBeenCalledTimes(1);
    });

    it("clears the cached client and backs off when resolveMapName throws an auth error", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z", 2)])
        .mockResolvedValueOnce([]);
      ownerClient.getSpecificAssetVersion.mockRejectedValue(
        new RequestError(new URL("https://halo"), new Response(null, { status: 401 })),
      );
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          matchIds: [],
          discoveredMatches: {},
          errorState: { consecutiveErrors: 0, backoffMinutes: 0.5, lastSuccessTime: "old" },
        }),
      );

      await expect(individualTrackerDO.alarm()).resolves.toBeUndefined();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.errorState.consecutiveErrors).toBe(1);

      await individualTrackerDO.alarm();
      expect(getClientForUser).toHaveBeenCalledTimes(2);
      expect(clearCachedClient).toHaveBeenCalled();
    });

    it("sets lastMatchDiscoveredAt and resets errorState when new matches are found", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("match-new", "2024-11-26T11:30:00.000Z")])
        .mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          searchStartTime: "2024-11-26T11:00:00.000Z",
          errorState: { consecutiveErrors: 2, backoffMinutes: 2, lastSuccessTime: "old", lastErrorMessage: "boom" },
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.lastMatchDiscoveredAt).toBe(now.toISOString());
      expect(persisted.errorState.consecutiveErrors).toBe(0);
      expect(persisted.errorState.backoffMinutes).toBe(0.5);
      expect(persisted.errorState.lastErrorMessage).toBeUndefined();
    });

    it("does not set lastMatchDiscoveredAt when no new matches are found", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({ startTime: now.toISOString(), lastMatchDiscoveredAt: undefined }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.lastMatchDiscoveredAt).toBeUndefined();
    });

    it("auto-stops after one hour even when persisted state has a longer legacy timeout", async () => {
      const ownerClientGetPlayerMatchesSpy = vi.spyOn(ownerClient, "getPlayerMatches");
      const lastActivity = new Date(Date.now() - 61 * 60 * 1000).toISOString();
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          idleTimeoutHours: 6,
          startTime: lastActivity,
          lastMatchDiscoveredAt: lastActivity,
        }),
      );

      await individualTrackerDO.alarm();

      expect(storageDeleteSpy).toHaveBeenCalledWith("individualTrackerState");
      expect(lastPersistedState(storagePutSpy).status).toBe("stopped");
      expect(storageDeleteAlarmSpy).toHaveBeenCalled();
      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
      expect(ownerClientGetPlayerMatchesSpy).not.toHaveBeenCalled();
    });

    it("does not auto-stop before one hour of inactivity", async () => {
      const lastActivity = new Date(Date.now() - 59 * 60 * 1000).toISOString();
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          idleTimeoutHours: 6,
          startTime: lastActivity,
          lastMatchDiscoveredAt: lastActivity,
        }),
      );

      await individualTrackerDO.alarm();

      expect(storageDeleteSpy).not.toHaveBeenCalledWith("individualTrackerState");
      expect(storageSetAlarmSpy).toHaveBeenCalled();
    });

    it("marks the registry row stopped when it auto-stops on idle timeout", async () => {
      const row = aFakeIndividualTrackersRow({ TrackerId: "idle-tracker", Status: "active" });
      vi.spyOn(services.databaseService, "getIndividualTracker").mockResolvedValue(row);
      const markSpy = vi.spyOn(services.individualTrackerService, "markTrackerStatus");
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          trackerId: "idle-tracker",
          idleTimeoutHours: 6,
          startTime: "2024-11-26T05:00:00.000Z",
          lastMatchDiscoveredAt: "2024-11-26T05:00:00.000Z",
        }),
      );

      await individualTrackerDO.alarm();

      expect(markSpy).toHaveBeenCalledWith(row, "stopped");
    });

    it("notifies UserTrackerDO only after idle-timeout registry status is persisted", async () => {
      const row = aFakeIndividualTrackersRow({ TrackerId: "idle-tracker", Status: "active" });
      vi.spyOn(services.databaseService, "getIndividualTracker").mockResolvedValue(row);
      const markSpy = vi.spyOn(services.individualTrackerService, "markTrackerStatus");
      const userTrackerDo = aFakeUserTrackerDOWith();
      const userTrackerFetchSpy = vi.spyOn(userTrackerDo, "fetch");
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });
      const localDO = new IndividualTrackerDO(mockState, localEnv, () => services);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          trackerId: "idle-tracker",
          idleTimeoutHours: 6,
          startTime: "2024-11-26T05:00:00.000Z",
          lastMatchDiscoveredAt: "2024-11-26T05:00:00.000Z",
        }),
      );

      await localDO.alarm();

      await vi.waitFor(() => {
        expect(userTrackerFetchSpy).toHaveBeenCalled();
      });

      expect(markSpy).toHaveBeenCalledWith(row, "stopped");
      const markStatusCallOrder = Preconditions.checkExists(markSpy.mock.invocationCallOrder[0]);
      const userTrackerNudgeCallOrder = Preconditions.checkExists(userTrackerFetchSpy.mock.invocationCallOrder[0]);
      expect(markStatusCallOrder).toBeLessThan(userTrackerNudgeCallOrder);
    });

    it("retains stopped state and retries registry persistence after a database failure", async () => {
      const row = aFakeIndividualTrackersRow({ TrackerId: "idle-tracker", Status: "active" });
      vi.spyOn(services.databaseService, "getIndividualTracker").mockResolvedValue(row);
      const markSpy = vi
        .spyOn(services.individualTrackerService, "markTrackerStatus")
        .mockRejectedValueOnce(new Error("database unavailable"));
      const activeState = aFakeIndividualTrackerInternalStateWith({
        trackerId: "idle-tracker",
        idleTimeoutHours: 6,
        startTime: "2024-11-26T05:00:00.000Z",
        lastMatchDiscoveredAt: "2024-11-26T05:00:00.000Z",
      });
      storageGetSpy.mockResolvedValueOnce(activeState).mockResolvedValueOnce({ ...activeState, status: "stopped" });

      await individualTrackerDO.alarm();

      expect(lastPersistedState(storagePutSpy).status).toBe("stopped");
      expect(storageDeleteSpy).not.toHaveBeenCalledWith("individualTrackerState");
      expect(storageSetAlarmSpy).toHaveBeenCalled();

      await individualTrackerDO.alarm();

      expect(markSpy).toHaveBeenCalledTimes(2);
      expect(storageDeleteSpy).toHaveBeenCalledWith("individualTrackerState");
    });

    it("does not notify UserTrackerDO on steady-state polls without new matches", async () => {
      ownerClient.getPlayerMatches.mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ matchIds: [] }));
      const userTrackerDo = aFakeUserTrackerDOWith();
      const userTrackerFetchSpy = vi.spyOn(userTrackerDo, "fetch");
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });
      const localDO = new IndividualTrackerDO(mockState, localEnv, () => services);

      await localDO.alarm();

      expect(userTrackerFetchSpy).not.toHaveBeenCalled();
    });

    it("notifies UserTrackerDO on manual refresh even when no new matches are discovered", async () => {
      ownerClient.getPlayerMatches.mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ matchIds: [] }));
      const userTrackerDo = aFakeUserTrackerDOWith();
      const userTrackerFetchSpy = vi.spyOn(userTrackerDo, "fetch");
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });
      const localDO = new IndividualTrackerDO(mockState, localEnv, () => services);

      const response = await localDO.fetch(new Request("http://do/refresh", { method: "POST" }));
      expect(response.status).toBe(200);

      await vi.waitFor(() => {
        expect(userTrackerFetchSpy).toHaveBeenCalled();
      });

      const nudgeRequestArg = userTrackerFetchSpy.mock.calls[0]?.[0];
      expect(nudgeRequestArg).toBeInstanceOf(Request);
      const nudgeRequest = nudgeRequestArg as Request;
      expect(new URL(nudgeRequest.url).pathname).toBe("/nudge");
      expect(nudgeRequest.method).toBe("POST");
    });

    it("increments consecutiveErrors, grows backoff, reschedules at backoff and does not throw on poll failure", async () => {
      ownerClient.getPlayerMatches.mockRejectedValue(new Error("Halo unavailable"));
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          errorState: { consecutiveErrors: 0, backoffMinutes: 0.5, lastSuccessTime: "old" },
        }),
      );

      await expect(individualTrackerDO.alarm()).resolves.toBeUndefined();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.errorState.consecutiveErrors).toBe(1);
      expect(persisted.errorState.backoffMinutes).toBe(1);
      expect(persisted.errorState.lastErrorMessage).toBe("Halo unavailable");
      expect(storageSetAlarmSpy).toHaveBeenCalledWith(now.getTime() + 1 * 60 * 1000);
    });

    it("caps backoff at the maximum interval", async () => {
      ownerClient.getPlayerMatches.mockRejectedValue(new Error("still down"));
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: now.toISOString(),
          errorState: { consecutiveErrors: 5, backoffMinutes: 3, lastSuccessTime: "old" },
        }),
      );

      await individualTrackerDO.alarm();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.errorState.consecutiveErrors).toBe(6);
      expect(persisted.errorState.backoffMinutes).toBe(3);
    });

    it("mints the owner client via userTokenProvider.getClientForUser", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({ startTime: now.toISOString(), userId: "owner-123" }),
      );

      await individualTrackerDO.alarm();

      expect(getClientForUser).toHaveBeenCalledWith("owner-123");
    });

    it("treats a null client as a poll error (backoff) without crashing", async () => {
      getClientForUser.mockResolvedValue(null);
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ startTime: now.toISOString() }));

      await expect(individualTrackerDO.alarm()).resolves.toBeUndefined();

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.errorState.consecutiveErrors).toBe(1);
      expect(storageSetAlarmSpy).toHaveBeenCalledWith(now.getTime() + 1 * 60 * 1000);
    });

    it("reuses the cached client across polls (getClientForUser not called every alarm)", async () => {
      const ownerClientGetPlayerMatchesSpy = vi.spyOn(ownerClient, "getPlayerMatches");
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ startTime: now.toISOString() }));

      await individualTrackerDO.alarm();
      await individualTrackerDO.alarm();

      expect(getClientForUser).toHaveBeenCalledTimes(1);
      expect(ownerClientGetPlayerMatchesSpy).toHaveBeenCalledTimes(2);
    });

    it("clears the cached client on auth failure so the next poll re-mints", async () => {
      ownerClient.getPlayerMatches
        .mockRejectedValueOnce(new Error("401 Unauthorized: spartan token expired"))
        .mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ startTime: now.toISOString() }));

      await individualTrackerDO.alarm();
      await individualTrackerDO.alarm();

      expect(getClientForUser).toHaveBeenCalledTimes(2);
    });

    it("does nothing when state is absent", async () => {
      storageGetSpy.mockResolvedValue(null);

      await individualTrackerDO.alarm();

      expect(storagePutSpy).not.toHaveBeenCalled();
      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
      expect(getClientForUser).not.toHaveBeenCalled();
    });

    it("does nothing when paused", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ status: "paused" }));

      await individualTrackerDO.alarm();

      expect(storagePutSpy).not.toHaveBeenCalled();
      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
      expect(getClientForUser).not.toHaveBeenCalled();
    });

    it("does nothing when stopped", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ status: "stopped" }));

      await individualTrackerDO.alarm();

      expect(storagePutSpy).not.toHaveBeenCalled();
      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
      expect(getClientForUser).not.toHaveBeenCalled();
    });
  });

  describe("websocket", () => {
    let webSocketAdapter: FakeWebSocketHibernationAdapter;

    beforeEach(() => {
      webSocketAdapter = aFakeWebSocketHibernationAdapter();
      individualTrackerDO = new IndividualTrackerDO(mockState, env, () => services, webSocketAdapter);
    });

    const wsRequest = (query = ""): Request =>
      new Request(`http://do/websocket${query}`, { method: "GET", headers: { Upgrade: "websocket" } });

    it("returns 426 when the Upgrade header is missing", async () => {
      const response = await individualTrackerDO.fetch(new Request("http://do/websocket", { method: "GET" }));

      expect(response.status).toBe(426);
    });

    it("upgrades via the adapter and returns its response", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await individualTrackerDO.fetch(wsRequest());

      expect(response.headers.get("x-fake-upgrade")).toBe("websocket");
    });

    it("sends the current view as the initial message when state exists", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          trackerId: "t1",
          gamertag: "Tag1",
          status: "active",
          matchIds: ["m1"],
          selectedMatchIds: ["m1"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              startTime: "s",
              endTime: "e",
              mapAssetId: "map",
              mapVersionId: "map-v",
              mapName: "Streets",
              modeAssetId: "mode",
              gameVariantCategory: 6,
              outcome: "Win",
              score: "50:42",
            }),
          },
        }),
      );

      await individualTrackerDO.fetch(wsRequest());

      expect(webSocketAdapter.initialMessages).toHaveLength(1);
      const parsed = trackerViewMessageContract.parse(Preconditions.checkExists(webSocketAdapter.initialMessages[0]));
      expect(parsed.type).toBe("view");
      expect(parsed.view.trackerId).toBe("t1");
      expect(parsed.view.status).toBe("active");
      expect(parsed.view.matches).toHaveLength(1);
    });

    it("uses default stats highlight slots when websocket query is absent", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          trackerId: "t1",
          gamertag: "Tag1",
          status: "active",
          matchIds: ["m1"],
          selectedMatchIds: ["m1"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              startTime: "s",
              endTime: "e",
              mapAssetId: "map",
              mapVersionId: "map-v",
              mapName: "Streets",
              modeAssetId: "mode",
              gameVariantCategory: 6,
              outcome: "Win",
              score: "50:42",
            }),
          },
        }),
      );

      await individualTrackerDO.fetch(wsRequest());

      const parsed = trackerViewMessageContract.parse(Preconditions.checkExists(webSocketAdapter.initialMessages[0]));
      expect(parsed.view.statsHighlights).toBeDefined();
      expect(parsed.view.statsHighlights?.length).toBeGreaterThan(0);
    });

    it("keeps statsHighlights as an empty array when statsHighlightSlots is explicitly empty", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          trackerId: "t1",
          gamertag: "Tag1",
          status: "active",
          matchIds: ["m1"],
          selectedMatchIds: ["m1"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              startTime: "s",
              endTime: "e",
              mapAssetId: "map",
              mapVersionId: "map-v",
              mapName: "Streets",
              modeAssetId: "mode",
              gameVariantCategory: 6,
              outcome: "Win",
              score: "50:42",
            }),
          },
        }),
      );

      await individualTrackerDO.fetch(wsRequest("?statsHighlightSlots=%5B%5D"));

      const parsed = trackerViewMessageContract.parse(Preconditions.checkExists(webSocketAdapter.initialMessages[0]));
      expect(parsed.view.statsHighlights).toEqual([]);
    });

    it("keeps configured stats highlight slots after the DO instance is recreated (hibernation)", async () => {
      // Backs storageGetSpy/storagePutSpy with a real key-value store (get returns a deep clone
      // of whatever was last put) instead of a single shared object reference - otherwise this
      // test would "pass" from in-memory object identity alone without proving persistence.
      let persistedState: IndividualTrackerInternalState = aFakeIndividualTrackerInternalStateWith({
        trackerId: "t1",
        gamertag: "Tag1",
        status: "active",
        matchIds: ["m1"],
        selectedMatchIds: ["m1"],
        discoveredMatches: {
          m1: aFakeIndividualTrackerMatchSummaryWith({
            matchId: "m1",
            startTime: "s",
            endTime: "e",
            mapAssetId: "map",
            mapVersionId: "map-v",
            mapName: "Streets",
            modeAssetId: "mode",
            gameVariantCategory: 6,
            outcome: "Win",
            score: "50:42",
          }),
        },
      });
      storageGetSpy.mockImplementation(async () => Promise.resolve(structuredClone(persistedState)));
      storagePutSpy.mockImplementation(async (_key, value) => {
        persistedState = value;
        return Promise.resolve();
      });

      await individualTrackerDO.fetch(
        wsRequest(`?statsHighlightSlots=${encodeURIComponent('["kills-deaths-assists-kda"]')}`),
      );

      expect(persistedState.websocketStatsHighlightSlots).toEqual(["kills-deaths-assists-kda"]);

      // Simulates the DO instance being evicted and recreated on wake from hibernation - the
      // in-memory instance field is gone, but the underlying storage (mockState) is unchanged.
      const rehydratedWebSocketAdapter = aFakeWebSocketHibernationAdapter();
      const rehydratedDO = new IndividualTrackerDO(mockState, env, () => services, rehydratedWebSocketAdapter);

      await rehydratedDO.fetch(wsRequest());

      const parsed = trackerViewMessageContract.parse(
        Preconditions.checkExists(rehydratedWebSocketAdapter.initialMessages[0]),
      );
      expect(parsed.view.statsHighlights).toHaveLength(1);
    });

    it("does not overwrite configured stats highlight slots when websocket query is absent", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          trackerId: "t1",
          gamertag: "Tag1",
          status: "active",
          matchIds: ["m1"],
          selectedMatchIds: ["m1"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              startTime: "s",
              endTime: "e",
              mapAssetId: "map",
              mapVersionId: "map-v",
              mapName: "Streets",
              modeAssetId: "mode",
              gameVariantCategory: 6,
              outcome: "Win",
              score: "50:42",
            }),
          },
        }),
      );

      await individualTrackerDO.fetch(wsRequest("?statsHighlightSlots=%5B%5D"));
      await individualTrackerDO.fetch(wsRequest());

      const firstMessage = trackerViewMessageContract.parse(
        Preconditions.checkExists(webSocketAdapter.initialMessages[0]),
      );
      const secondMessage = trackerViewMessageContract.parse(
        Preconditions.checkExists(webSocketAdapter.initialMessages[1]),
      );
      expect(firstMessage.view.statsHighlights).toEqual([]);
      expect(secondMessage.view.statsHighlights).toEqual([]);
    });

    it("does not persist pre-series profile updates during websocket view generation", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          trackerId: "t1",
          gamertag: "Tag1",
          status: "active",
          xuid: "tracked-xuid",
          lastSeenMatchId: "m2",
          preSeriesPlayerInfoLatestMatchId: "m1",
          preSeriesPlayerInfo: {
            currentRank: 1200,
            currentRankTier: "Gold",
            currentRankSubTier: 1,
            currentRankMeasurementMatchesRemaining: null,
            currentRankInitialMeasurementMatches: null,
            allTimePeakRank: 1250,
            esra: 1200,
            lastRankedGamePlayed: "2024-11-25T10:00:00.000Z",
          },
          matchIds: ["m1"],
          selectedMatchIds: ["m1"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              startTime: "s",
              endTime: "e",
              mapAssetId: "map",
              mapVersionId: "map-v",
              mapName: "Streets",
              modeAssetId: "mode",
              gameVariantCategory: 6,
              outcome: "Win",
              score: "50:42",
            }),
          },
        }),
      );
      storagePutSpy.mockClear();

      await individualTrackerDO.fetch(wsRequest());

      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("does not send an initial message when no state exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      await individualTrackerDO.fetch(wsRequest());

      expect(webSocketAdapter.initialMessages).toEqual([undefined]);
    });

    it("broadcasts the allowlisted view when a poll discovers a new match", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("new-match", new Date("2024-11-26T12:30:00.000Z").toISOString())])
        .mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          startTime: "2024-11-26T12:00:00.000Z",
          matchIds: ["old-match"],
          selectedMatchIds: ["old-match"],
          discoveredMatches: { "old-match": aFakeIndividualTrackerMatchSummaryWith({ matchId: "old-match" }) },
          searchStartTime: "2024-11-26T12:00:00.000Z",
        }),
      );

      await individualTrackerDO.alarm();

      expect(webSocketAdapter.broadcasts).toHaveLength(1);
      const parsed = trackerViewMessageContract.parse(Preconditions.checkExists(webSocketAdapter.broadcasts[0]));
      expect(parsed.type).toBe("view");
      expect(parsed.view.matches.some((m) => m.matchId === "new-match")).toBe(true);
    });

    it("includes teamCount in broadcast match summaries", async () => {
      ownerClient.getPlayerMatches.mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["old-match"],
          selectedMatchIds: ["old-match"],
          discoveredMatches: {
            "old-match": aFakeIndividualTrackerMatchSummaryWith({
              matchId: "old-match",
              teamCount: 3,
              teamOutcomes: [2, 3],
              kills: 10,
              deaths: 7,
              assists: 4,
              damageDealt: 4200,
              damageTaken: 3900,
            }),
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(response.status).toBe(200);
      expect(webSocketAdapter.broadcasts).toHaveLength(1);
      const parsed = trackerViewMessageContract.parse(Preconditions.checkExists(webSocketAdapter.broadcasts[0]));
      const match = parsed.view.matches.find((m) => m.matchId === "old-match");
      expect(match?.teamCount).toBe(3);
    });

    it("does not broadcast when a poll discovers no new match", async () => {
      ownerClient.getPlayerMatches.mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ matchIds: [] }));

      await individualTrackerDO.alarm();

      expect(webSocketAdapter.broadcasts).toHaveLength(0);
    });

    it("broadcasts the current view when a manual refresh discovers no new match", async () => {
      ownerClient.getPlayerMatches.mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ matchIds: [] }));

      const response = await individualTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));

      expect(response.status).toBe(200);
      expect(webSocketAdapter.broadcasts).toHaveLength(1);
      const parsed = trackerViewMessageContract.parse(Preconditions.checkExists(webSocketAdapter.broadcasts[0]));
      expect(parsed.type).toBe("view");
      expect(parsed.view.matches).toHaveLength(0);
    });

    it("does not broadcast on a steady-state poll where an already-enriched match is unchanged", async () => {
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("m1", "2024-11-26T11:30:00.000Z")])
        .mockResolvedValueOnce([]);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1"],
          searchStartTime: "2024-11-26T11:00:00.000Z",
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              teamOutcomes: [2, 3],
              mapName: "Aquarius",
              kills: 10,
              deaths: 7,
              assists: 4,
              damageDealt: 4200,
              damageTaken: 3900,
            }),
          },
        }),
      );

      await individualTrackerDO.alarm();

      expect(webSocketAdapter.broadcasts).toHaveLength(0);
    });

    it("broadcasts a stopped view and closes sockets on stop", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ status: "active" }));

      await individualTrackerDO.fetch(new Request("http://do/stop", { method: "POST" }));

      expect(webSocketAdapter.broadcasts).toHaveLength(1);
      const parsed = trackerViewMessageContract.parse(Preconditions.checkExists(webSocketAdapter.broadcasts[0]));
      expect(parsed.view.status).toBe("stopped");
      expect(webSocketAdapter.closes[0]?.code).toBe(1000);
    });

    it("closes sockets when the tracker auto-stops on idle timeout", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          status: "active",
          idleTimeoutHours: 6,
          startTime: "2024-11-26T05:00:00.000Z",
          lastMatchDiscoveredAt: "2024-11-26T05:00:00.000Z",
        }),
      );

      await individualTrackerDO.alarm();

      expect(webSocketAdapter.closes).toHaveLength(1);
    });

    it("broadcasts a stopped view when the tracker auto-stops on idle timeout", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          status: "active",
          idleTimeoutHours: 6,
          startTime: "2024-11-26T05:00:00.000Z",
          lastMatchDiscoveredAt: "2024-11-26T05:00:00.000Z",
        }),
      );

      await individualTrackerDO.alarm();

      expect(webSocketAdapter.broadcasts).toHaveLength(1);
      const parsed = trackerViewMessageContract.parse(Preconditions.checkExists(webSocketAdapter.broadcasts[0]));
      expect(parsed.view.status).toBe("stopped");
    });

    it("ignores client messages and does not throw on close/error", () => {
      const ws = aFakeWebSocket();
      expect(() => {
        individualTrackerDO.webSocketMessage(ws, "hello");
        individualTrackerDO.webSocketClose(ws, 1000, "bye", true);
        individualTrackerDO.webSocketError(ws, new Error("boom"));
      }).not.toThrow();
    });
  });

  describe("handleStartSeries()", () => {
    const startSeriesRequest = (body: IndividualTrackerStartSeriesRequest): Request =>
      new Request("http://do/start-series", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    it("returns 404 when no state exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await individualTrackerDO.fetch(
        startSeriesRequest({ titleOverride: null, subtitleOverride: null, teams: [] }),
      );

      expect(response.status).toBe(404);
    });

    it("persists activeSeries to state and broadcasts view", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ userId: "user-1" }));

      const webSocketAdapter = aFakeWebSocketHibernationAdapter();
      const do2 = new IndividualTrackerDO(mockState, env, () => services, webSocketAdapter);

      const body: IndividualTrackerStartSeriesRequest = {
        titleOverride: "Eagle vs Cobra",
        subtitleOverride: "Bo5",
        teams: [
          { name: "Eagle", members: ["Alpha", "Bravo"] },
          { name: "Cobra", members: ["Charlie"] },
        ],
        plannedMaps: [{ mode: "Slayer", map: "Live Fire" }],
      };

      const response = await do2.fetch(startSeriesRequest(body));

      expect(response.status).toBe(200);
      const result = await response.json<{ success: boolean }>();
      expect(result.success).toBe(true);

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toMatchObject({
        title: "Eagle vs Cobra",
        subtitle: "Bo5",
        isActive: true,
        plannedMaps: [{ mode: "Slayer", map: "Live Fire" }],
        teams: [
          { name: "Eagle", players: [{ gamertag: "Alpha" }, { gamertag: "Bravo" }] },
          { name: "Cobra", players: [{ gamertag: "Charlie" }] },
        ],
      });
      expect(webSocketAdapter.broadcasts).toHaveLength(1);
    });

    it("stores null subtitle when subtitleOverride is null", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());

      await individualTrackerDO.fetch(startSeriesRequest({ titleOverride: null, subtitleOverride: null, teams: [] }));

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.subtitle).toBeNull();
    });

    it("retires old series to history when starting a new one", async () => {
      const existingSeries: ActiveSeries = {
        title: "Old Series",
        subtitle: "",
        guildIconUrl: null,
        teams: [],
        matchIds: ["match-old-1"],
        startedAt: new Date().toISOString(),
        isActive: true,
      };
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ activeSeries: existingSeries }));

      const response = await individualTrackerDO.fetch(
        startSeriesRequest({ titleOverride: "New Series", subtitleOverride: null, teams: [] }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.completedSeries).toEqual([
        expect.objectContaining({ title: "Old Series", isActive: false, matchIds: ["match-old-1"] }),
      ]);
      expect(persisted.activeSeries).toMatchObject({ title: "New Series", isActive: true });
    });
  });

  describe("handleFollowSeries()", () => {
    let followerSpy: MockInstance<typeof services.liveTrackerService.updateObserverFollower>;
    beforeEach(() => {
      followerSpy = vi.spyOn(services.liveTrackerService, "updateObserverFollower").mockResolvedValue(undefined);
    });

    const queue = { guildId: "guild-1", queueNumber: 42 };
    const source: LiveTrackerObserverSnapshot = {
      ...queue,
      status: "active",
      startedAt: "2024-11-26T11:00:00.000Z",
      lastUpdateTime: "2024-11-26T11:30:00.000Z",
      teams: [{ id: 0, name: "Eagle", players: [{ xboxId: "123", gamertag: "Player" }] }],
      matchIds: ["source-match"],
      plannedMaps: [{ mode: "Slayer", map: "Recharge" }],
    };
    const followRequest = (): Request =>
      new Request("http://do/follow-series", {
        method: "POST",
        body: JSON.stringify({
          ...queue,
          title: "Series",
          subtitle: "Guild",
          guildIconUrl: null,
          trackerStartedAt: source.startedAt,
        }),
      });

    it("stores a redacted source in the existing tracker without restarting it", async () => {
      const state = aFakeIndividualTrackerInternalStateWith({ gamertag: "Observer" });
      storageGetSpy.mockResolvedValue(state);
      const snapshotSpy = vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);
      expect(lastPersistedState(storagePutSpy)).toMatchObject({
        gamertag: "Observer",
        activeSeries: {
          queue,
          followedSource: {
            matchIds: ["source-match"],
            sourceTitle: "Series",
            sourceSubtitle: "Guild",
            sourceTeamNames: [{ id: 0, name: "Eagle" }],
            teamNameOverrides: [],
          },
          title: "Series",
          startedAt: source.startedAt,
          matchIds: [],
          teams: [
            {
              id: 0,
              name: "Eagle",
              players: [{ xboxId: "123", gamertag: "Player", discordId: null, discordName: null }],
            },
          ],
          plannedMaps: source.plannedMaps,
        },
      });
      state.activeSeries = Preconditions.checkExists(lastPersistedState(storagePutSpy).activeSeries);
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);
      expect(snapshotSpy).toHaveBeenCalledOnce();
      expect(followerSpy).toHaveBeenCalledOnce();
      expect(followerSpy).toHaveBeenCalledWith(
        queue.guildId,
        queue.queueNumber,
        { startedAt: source.startedAt, followerId: mockState.id.toString() },
        "register",
      );
      expect(storagePutSpy).toHaveBeenCalledOnce();
    });

    it("leaves the existing series intact when the source ends before registration", async () => {
      const state = aFakeIndividualTrackerInternalStateWith();
      const existingSeries: ActiveSeries = {
        title: "Existing",
        subtitle: null,
        guildIconUrl: null,
        teams: [],
        matchIds: [],
        startedAt: "previous",
        isActive: true,
      };
      state.activeSeries = existingSeries;
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      followerSpy.mockRejectedValue(new Error("Tracker session unavailable"));

      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(500);
      expect(state.activeSeries).toBe(existingSeries);
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("removes the registration if the followed state cannot be persisted", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      storagePutSpy.mockRejectedValueOnce(new Error("storage unavailable"));

      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(500);
      expect(followerSpy).toHaveBeenCalledTimes(2);
      expect(followerSpy).toHaveBeenLastCalledWith(
        queue.guildId,
        queue.queueNumber,
        { startedAt: source.startedAt, followerId: mockState.id.toString() },
        "unregister",
      );
    });

    it("applies a terminal delivery that arrives before registration returns", async () => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      const emptySource = { ...source, matchIds: [] };
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(emptySource);
      let terminal: Promise<Response> | undefined;
      followerSpy.mockImplementation(async () => {
        terminal = individualTrackerDO.fetch(
          new Request("http://do/followed-terminal", {
            method: "POST",
            body: JSON.stringify({ ...emptySource, status: "completed", knownResultsIncomplete: false }),
          }),
        );
        await Promise.resolve();
      });

      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);
      expect(await (await Preconditions.checkExists(terminal)).json()).toEqual({ success: true, applied: true });
      expect(lastPersistedState(storagePutSpy).completedSeries).toMatchObject([
        { isActive: false, endReason: "completed", startedAt: source.startedAt },
      ]);
    });

    it.each(["completed", "stopped"] as const)(
      "persists a source-only %s terminal result and deletes the scheduled alarm",
      async (status) => {
        const state = aFakeIndividualTrackerInternalStateWith({
          type: "neatqueue",
          xuid: null,
          gamertag: null,
          activeSeries: {
            queue,
            followedSource: aFakeFollowedSourceWith({ matchIds: [] }),
            title: "Source Series",
            subtitle: "Queue #42",
            guildIconUrl: null,
            teams: [],
            matchIds: [],
            startedAt: source.startedAt,
            isActive: true,
          },
        });
        storageGetSpy.mockResolvedValue(state);

        const response = await individualTrackerDO.fetch(
          new Request("http://do/followed-terminal", {
            method: "POST",
            body: JSON.stringify({ ...source, matchIds: [], status, knownResultsIncomplete: false }),
          }),
        );

        expect(await response.json()).toEqual({ success: true, applied: true });
        const persisted = lastPersistedState(storagePutSpy);
        expect(persisted.activeSeries).toBeUndefined();
        expect(persisted.completedSeries?.[0]).toMatchObject({
          isActive: false,
          endReason: status,
          followedSource: { terminalSnapshot: { status } },
        });
        expect(storageDeleteAlarmSpy).toHaveBeenCalledOnce();
        expect(storageSetAlarmSpy).not.toHaveBeenCalled();
        await individualTrackerDO.alarm();
        expect(storageDeleteAlarmSpy).toHaveBeenCalledTimes(2);
        expect(storageSetAlarmSpy).not.toHaveBeenCalled();
      },
    );

    it("does not replace the current series when the source is missing or fails", async () => {
      const activeSeries: ActiveSeries = {
        title: "Existing",
        subtitle: null,
        guildIconUrl: null,
        teams: [],
        matchIds: [],
        startedAt: "2024-11-26T11:00:00.000Z",
        isActive: true,
      };
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ activeSeries }));
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot")
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error("unavailable"));
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(404);
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(500);
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("persists delivered final matches and retains the completed series", async () => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        { ...aFakeWinMatchStats(), MatchId: "source-match" },
      ]);
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue(null);
      const adapter = aFakeWebSocketHibernationAdapter();
      const broadcastSpy = vi.spyOn(adapter, "broadcast");
      const tracker = new IndividualTrackerDO(mockState, env, () => services, adapter);
      await tracker.fetch(followRequest());
      broadcastSpy.mockClear();

      const response = await tracker.fetch(
        new Request("http://do/followed-terminal", {
          method: "POST",
          body: JSON.stringify({ ...source, status: "completed", knownResultsIncomplete: false }),
        }),
      );

      expect(await response.json()).toEqual({ success: true, applied: true });
      const persisted = lastPersistedState(storagePutSpy);
      expect(broadcastSpy).toHaveBeenCalledOnce();
      expect(Preconditions.checkExists(storagePutSpy.mock.invocationCallOrder.at(-1))).toBeLessThan(
        Preconditions.checkExists(broadcastSpy.mock.invocationCallOrder[0]),
      );
      expect(persisted.activeSeries).toBeUndefined();
      expect(persisted.selectedMatchIds).toContain("source-match");
      expect(persisted.completedSeries).toHaveLength(1);
      const completed = Preconditions.checkExists(persisted.completedSeries?.[0]);
      expect(completed).toMatchObject({ isActive: false, endReason: "completed", matchIds: ["source-match"] });
      expect(completed.followedSource?.terminalSnapshot?.knownResultsIncomplete).toBe(false);
      expect(storageDeleteAlarmSpy).not.toHaveBeenCalled();
    });

    it("retains an incomplete stopped series when final hydration fails", async () => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      vi.spyOn(services.haloService, "getMatchDetails").mockRejectedValue(new Error("unavailable"));
      await individualTrackerDO.fetch(followRequest());

      const response = await individualTrackerDO.fetch(
        new Request("http://do/followed-terminal", {
          method: "POST",
          body: JSON.stringify({ ...source, status: "stopped", knownResultsIncomplete: false }),
        }),
      );

      expect(await response.json()).toEqual({ success: true, applied: true });
      const { completedSeries } = lastPersistedState(storagePutSpy);
      expect(completedSeries).toHaveLength(1);
      const completed = Preconditions.checkExists(completedSeries?.[0]);
      expect(completed).toMatchObject({ endReason: "stopped", matchIds: [] });
      expect(completed.followedSource?.matchIds).toEqual(["source-match"]);
      expect(completed.followedSource?.terminalSnapshot?.knownResultsIncomplete).toBe(true);
    });

    it("retains successfully hydrated matches on both sides of a failed match", async () => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      const matchSpy = vi.spyOn(services.haloService, "getMatchDetails").mockImplementation(async (matchIds) => {
        const matchId = Preconditions.checkExists(matchIds[0]);
        if (matchId === "failed-match") {
          return Promise.reject(new Error("unavailable"));
        }
        return Promise.resolve([{ ...aFakeWinMatchStats(), MatchId: matchId }]);
      });
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue(null);
      await individualTrackerDO.fetch(followRequest());

      const response = await individualTrackerDO.fetch(
        new Request("http://do/followed-terminal", {
          method: "POST",
          body: JSON.stringify({
            ...source,
            matchIds: ["first-match", "failed-match", "last-match"],
            status: "completed",
            knownResultsIncomplete: false,
          }),
        }),
      );

      expect(await response.json()).toEqual({ success: true, applied: true });
      expect(matchSpy).toHaveBeenCalledWith(["last-match"], undefined, { bypassCache: true });
      const persisted = lastPersistedState(storagePutSpy);
      const completed = Preconditions.checkExists(persisted.completedSeries?.[0]);
      expect(completed.matchIds).toEqual(["first-match", "last-match"]);
      expect(persisted.selectedMatchIds).toEqual(["first-match", "last-match"]);
      expect(completed.followedSource?.terminalSnapshot?.knownResultsIncomplete).toBe(true);
    });

    it.each([
      { score: "", teamOutcomes: [2, 3] },
      { score: "50:42", teamOutcomes: null },
    ])("marks an unrepaired result incomplete: %s", async (result) => {
      const state = aFakeIndividualTrackerInternalStateWith({
        matchIds: ["source-match"],
        discoveredMatches: {
          "source-match": aFakeIndividualTrackerMatchSummaryWith({ matchId: "source-match", ...result }),
        },
      });
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      vi.spyOn(services.haloService, "getMatchDetails").mockRejectedValue(
        new RequestError(new URL("https://example.com"), new Response("", { status: 404 })),
      );
      await individualTrackerDO.fetch(followRequest());

      const response = await individualTrackerDO.fetch(
        new Request("http://do/followed-terminal", {
          method: "POST",
          body: JSON.stringify({ ...source, status: "completed", knownResultsIncomplete: false }),
        }),
      );

      expect(await response.json()).toEqual({ success: true, applied: true });
      const completed = Preconditions.checkExists(lastPersistedState(storagePutSpy).completedSeries?.[0]);
      expect(completed.matchIds).toEqual(["source-match"]);
      expect(completed.followedSource?.terminalSnapshot?.knownResultsIncomplete).toBe(true);
    });

    it("does not mark complete results incomplete when metadata hydration fails", async () => {
      const state = aFakeIndividualTrackerInternalStateWith({
        matchIds: ["source-match"],
        discoveredMatches: {
          "source-match": aFakeIndividualTrackerMatchSummaryWith({
            matchId: "source-match",
            score: "50:42",
            teamOutcomes: [2, 3],
            mapName: "",
          }),
        },
      });
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      vi.spyOn(services.haloService, "getMatchDetails").mockRejectedValue(new Error("unavailable"));
      await individualTrackerDO.fetch(followRequest());

      const response = await individualTrackerDO.fetch(
        new Request("http://do/followed-terminal", {
          method: "POST",
          body: JSON.stringify({ ...source, status: "completed", knownResultsIncomplete: false }),
        }),
      );

      expect(await response.json()).toEqual({ success: true, applied: true });
      const completed = Preconditions.checkExists(lastPersistedState(storagePutSpy).completedSeries?.[0]);
      expect(completed.matchIds).toEqual(["source-match"]);
      expect(completed.followedSource?.terminalSnapshot?.knownResultsIncomplete).toBe(false);
    });

    it.each(["completed", "stopped"])("retains a %s followed series rather than resuming it", async (status) => {
      const state = aFakeIndividualTrackerInternalStateWith({ matchIds: ["source-match"] });
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        { ...aFakeWinMatchStats(), MatchId: "source-match" },
      ]);
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue(null);
      await individualTrackerDO.fetch(followRequest());
      await individualTrackerDO.fetch(
        new Request("http://do/edit-series", {
          method: "PATCH",
          body: JSON.stringify({ teamColors: [{ id: 0, color: "mint" }] }),
        }),
      );
      await individualTrackerDO.fetch(
        new Request("http://do/followed-terminal", {
          method: "POST",
          body: JSON.stringify({ ...source, status, knownResultsIncomplete: false }),
        }),
      );
      const retained = lastPersistedState(storagePutSpy).completedSeries?.slice();
      storagePutSpy.mockClear();

      const viewResponse = await individualTrackerDO.fetch(new Request("http://do/view-state"));
      const view: IndividualTrackerViewStateResponse = await viewResponse.json();
      storagePutSpy.mockClear();
      const resumeResponse = await individualTrackerDO.fetch(
        new Request("http://do/resume-series", { method: "POST" }),
      );

      expect(view.state?.hasRecentCompletedSeries).toBe(false);
      expect(view.state?.series[0]?.teams).toMatchObject([{ id: 0, color: "mint" }]);
      expect(retained?.[0]?.followedSource?.teamColorOverrides).toEqual([{ id: 0, color: "mint" }]);
      expect(resumeResponse.status).toBe(422);
      expect(storagePutSpy).not.toHaveBeenCalled();
      expect(state.completedSeries).toEqual(retained);
      expect(state.activeSeries).toBeUndefined();
    });

    it.each(["terminal", "lookup-exhaustion"])("keeps %s source matches out of a new series", async (ending) => {
      const state = aFakeIndividualTrackerInternalStateWith({ searchStartTime: "2024-11-26T11:00:00.000Z" });
      storageGetSpy.mockResolvedValue(state);
      const snapshot = vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      vi.spyOn(services.haloService, "getMatchDetails").mockRejectedValue(new Error("unavailable"));
      await individualTrackerDO.fetch(followRequest());
      if (ending === "lookup-exhaustion") {
        Preconditions.checkExists(state.activeSeries?.followedSource).consecutiveLookupFailures = 2;
        snapshot.mockResolvedValueOnce(null);
        await individualTrackerDO.alarm();
      } else {
        await individualTrackerDO.fetch(
          new Request("http://do/followed-terminal", {
            method: "POST",
            body: JSON.stringify({ ...source, status: "completed", knownResultsIncomplete: false }),
          }),
        );
      }
      const retained = lastPersistedState(storagePutSpy).completedSeries?.slice();

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify({
            type: "substituted",
            teamId: 0,
            playerOut: { discordId: "out", discordName: null, gamertag: "Out", xboxId: "out-xuid" },
            playerIn: { discordId: "in", discordName: null, gamertag: state.gamertag, xboxId: state.xuid },
          }),
        }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.completedSeries).toEqual(retained);
      expect(persisted.activeSeries).toMatchObject({ title: "Series", matchIds: [], isActive: true });
      expect(persisted.activeSeries?.followedSource).toBeUndefined();
      expect(persisted.activeSeries?.endReason).toBeUndefined();
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("source-match", "2024-11-26T11:30:00.000Z")])
        .mockResolvedValueOnce([]);

      await individualTrackerDO.alarm();

      expect(state.matchIds).toContain("source-match");
      expect(state.activeSeries?.matchIds).toEqual([]);
      expect(state.completedSeries).toEqual(retained);
    });

    it.each(["terminal", "lookup-exhaustion"])("preserves %s results after an ended nudge", async (ending) => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      const snapshot = vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        { ...aFakeWinMatchStats(), MatchId: "source-match" },
      ]);
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue(null);
      await individualTrackerDO.fetch(followRequest());
      if (ending === "lookup-exhaustion") {
        await individualTrackerDO.alarm();
        Preconditions.checkExists(state.activeSeries?.followedSource).consecutiveLookupFailures = 2;
        snapshot.mockResolvedValueOnce(null);
        await individualTrackerDO.alarm();
      } else {
        await individualTrackerDO.fetch(
          new Request("http://do/followed-terminal", {
            method: "POST",
            body: JSON.stringify({ ...source, status: "stopped", knownResultsIncomplete: false }),
          }),
        );
      }

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify({ type: "ended", queue, matchIds: ["later-match"] }),
        }),
      );

      expect(response.status).toBe(200);
      const completed = Preconditions.checkExists(lastPersistedState(storagePutSpy).completedSeries?.[0]);
      expect(completed.matchIds).toEqual(["source-match"]);
      expect(completed.followedSource?.matchIds).toEqual(["source-match"]);
      expect(completed.followedSource?.terminalSnapshot?.matchIds).toEqual(
        ending === "terminal" ? ["source-match"] : undefined,
      );
    });

    it("ignores terminal delivery for a different source session", async () => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      await individualTrackerDO.fetch(followRequest());
      storagePutSpy.mockClear();

      const response = await individualTrackerDO.fetch(
        new Request("http://do/followed-terminal", {
          method: "POST",
          body: JSON.stringify({
            ...source,
            startedAt: "different-session",
            status: "completed",
            knownResultsIncomplete: false,
          }),
        }),
      );

      expect(await response.json()).toEqual({ success: true, applied: false });
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("rejects a stale session selection without replacing the current series", async () => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      const snapshotSpy = vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);
      const original = structuredClone(state.activeSeries);
      snapshotSpy.mockResolvedValue({ ...source, startedAt: "new-session" });
      const response = await individualTrackerDO.fetch(
        new Request("http://do/follow-series", {
          method: "POST",
          body: JSON.stringify({
            ...queue,
            title: "Series",
            subtitle: "Guild",
            guildIconUrl: null,
            trackerStartedAt: "other-session",
          }),
        }),
      );

      expect(response.status).toBe(409);
      expect(state.activeSeries).toEqual(original);
      expect(storagePutSpy).toHaveBeenCalledOnce();
      expect(followerSpy).toHaveBeenCalledOnce();
    });

    it("does not let the observer's matches or personal nudges alter the followed series", async () => {
      const state = aFakeIndividualTrackerInternalStateWith({
        startTime: "2024-11-26T11:59:00.000Z",
        searchStartTime: "2024-11-26T11:00:00.000Z",
      });
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);
      const followed = state.activeSeries;
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([
          aFakePlayerMatch("personal-matchmaking", "2024-11-26T11:40:00.000Z", 2, "PT5M", true),
          aFakePlayerMatch("personal-custom", "2024-11-26T11:30:00.000Z"),
        ])
        .mockResolvedValueOnce([]);
      await individualTrackerDO.alarm();
      expect(state.activeSeries).toEqual(followed);
      expect(state.activeSeries?.matchIds).toEqual([]);
      expect(state.matchIds).toContain("personal-custom");
      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify({ type: "ended", queue, matchIds: ["wrong-match"] }),
        }),
      );
      expect(response.status).toBe(200);
      expect(state.activeSeries).toEqual(followed);
    });

    it("synchronizes a tracker without reselecting a deselected match", async () => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      const snapshotSpy = vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        { ...aFakeWinMatchStats(), MatchId: "source-match" },
      ]);
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue(null);
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);
      snapshotSpy.mockResolvedValue({
        ...source,
        teams: [{ id: 0, name: "Source name", players: [{ xboxId: "456", gamertag: "Substitute" }] }],
        plannedMaps: [{ mode: "Oddball", map: "Streets" }],
      });

      await individualTrackerDO.alarm();

      expect(state.activeSeries).toMatchObject({
        matchIds: ["source-match"],
        teams: [{ id: 0, name: "Source name", players: [{ xboxId: "456", discordId: null, discordName: null }] }],
        plannedMaps: [{ mode: "Oddball", map: "Streets" }],
      });
      expect(state.selectedMatchIds).toContain("source-match");
      expect(state.discoveredMatches["source-match"]).toMatchObject({ outcome: "Unknown" });
      expect(
        (
          await individualTrackerDO.fetch(
            new Request("http://do/select-matches", {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ matchIds: [], seriesGroups: [], mergeExisting: false }),
            }),
          )
        ).status,
      ).toBe(200);
      await individualTrackerDO.alarm();
      expect(state.selectedMatchIds).toEqual([]);
      expect(storageSetAlarmSpy).toHaveBeenCalledTimes(4);
    });

    it("keeps local names and colors across substitutions and resets them independently", async () => {
      const state = aFakeIndividualTrackerInternalStateWith({ status: "active" });
      storageGetSpy.mockResolvedValue(state);
      const snapshot = vi
        .spyOn(services.liveTrackerService, "getObserverSnapshot")
        .mockResolvedValue({ ...source, matchIds: [] });
      const edit = (body: object): Request =>
        new Request("http://do/edit-series", { method: "PATCH", body: JSON.stringify(body) });
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);
      expect(
        (
          await individualTrackerDO.fetch(
            edit({
              titleOverride: "Caster title",
              subtitleOverride: "Caster subtitle",
              teamNames: [{ id: 0, name: "Custom" }],
              teamColors: [{ id: 0, color: "mint" }],
            }),
          )
        ).status,
      ).toBe(200);
      expect(lastPersistedState(storagePutSpy).activeSeries?.followedSource?.teamColorOverrides).toEqual([
        { id: 0, color: "mint" },
      ]);
      snapshot.mockResolvedValue({
        ...source,
        matchIds: [],
        teams: [{ id: 0, name: "Updated source", players: [{ xboxId: "456", gamertag: "Substitute" }] }],
      });

      await individualTrackerDO.alarm();
      expect(state.activeSeries).toMatchObject({
        title: "Caster title",
        subtitle: "Caster subtitle",
        teams: [{ id: 0, name: "Custom", color: "mint", players: [{ xboxId: "456", gamertag: "Substitute" }] }],
      });
      const currentView: IndividualTrackerViewStateResponse = await (
        await individualTrackerDO.fetch(new Request("http://do/view-state"))
      ).json();
      expect(currentView.state?.activeSeriesContext?.teams).toMatchObject([{ id: 0, color: "mint" }]);
      expect(source.teams[0]).not.toHaveProperty("color");
      snapshot.mockResolvedValue({ ...source, matchIds: [], teams: [] });
      await individualTrackerDO.alarm();
      snapshot.mockResolvedValue({
        ...source,
        matchIds: [],
        teams: [{ id: 0, name: "Updated source", players: [{ xboxId: "456", gamertag: "Substitute" }] }],
      });
      await individualTrackerDO.alarm();
      expect(state.activeSeries?.teams).toMatchObject([{ id: 0, color: "mint" }]);
      expect(
        (
          await individualTrackerDO.fetch(
            edit({
              titleOverride: null,
              subtitleOverride: null,
              teamNames: [{ id: 0, name: null }],
              teamColors: [{ id: 0, color: null }],
            }),
          )
        ).status,
      ).toBe(200);
      expect(lastPersistedState(storagePutSpy).activeSeries?.followedSource?.teamColorOverrides).toEqual([]);
      expect(state.activeSeries).toMatchObject({
        title: "Series",
        subtitle: "Guild",
        teams: [{ id: 0, name: "Updated source", players: [{ xboxId: "456", gamertag: "Substitute" }] }],
      });
      snapshot.mockResolvedValue({ ...source, matchIds: [], teams: [{ id: 0, name: "New name", players: [] }] });
      await individualTrackerDO.alarm();
      expect(state.activeSeries?.teams).toEqual([{ id: 0, name: "New name", players: [] }]);
    });

    it("restores local team colors from persisted state after a new object is created", async () => {
      const state = aFakeIndividualTrackerInternalStateWith({ status: "active" });
      storageGetSpy.mockImplementation(async () =>
        Promise.resolve(
          storagePutSpy.mock.calls.length === 0 ? state : structuredClone(lastPersistedState(storagePutSpy)),
        ),
      );
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue({ ...source, matchIds: [] });
      await individualTrackerDO.fetch(followRequest());
      await individualTrackerDO.fetch(
        new Request("http://do/edit-series", {
          method: "PATCH",
          body: JSON.stringify({ teamColors: [{ id: 0, color: "jade" }] }),
        }),
      );
      const restarted = new IndividualTrackerDO(mockState, env, () => services, aFakeWebSocketHibernationAdapter());
      await restarted.alarm();
      const view: IndividualTrackerViewStateResponse = await (
        await restarted.fetch(new Request("http://do/view-state"))
      ).json();
      expect(view.state?.activeSeriesContext?.teams).toMatchObject([{ id: 0, color: "jade" }]);
    });

    it("rejects roster edits and unknown or duplicate source team IDs without changing the followed series", async () => {
      expect.assertions(15);
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);
      const original = structuredClone(state.activeSeries);
      for (const body of [
        { titleOverride: "Changed", teams: [{ name: "A", members: [] }] },
        { titleOverride: "Changed", teamNames: [{ id: 99, name: "A" }] },
        {
          teamNames: [
            { id: 0, name: "A" },
            { id: 0, name: null },
          ],
        },
        { titleOverride: "Changed", teamColors: [{ id: 99, color: "mint" }] },
        { teamColors: [{ id: 0, color: "invalid" }] },
        {
          teamColors: [
            { id: 0, color: "mint" },
            { id: 0, color: null },
          ],
        },
        { teamColors: [] },
      ]) {
        const response = await individualTrackerDO.fetch(
          new Request("http://do/edit-series", { method: "PATCH", body: JSON.stringify(body) }),
        );
        expect(response.status).toBe(400);
        expect(state.activeSeries).toEqual(original);
      }
    });

    it("retries missing source matches and does not treat an unavailable source as completion", async () => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      const snapshotSpy = vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      const matchSpy = vi
        .spyOn(services.haloService, "getMatchDetails")
        .mockRejectedValueOnce(new RequestError(new URL("https://example.com"), new Response("", { status: 404 })))
        .mockResolvedValue([{ ...aFakeWinMatchStats(), MatchId: "source-match" }]);
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue(null);
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);

      await individualTrackerDO.alarm();
      expect(state.activeSeries?.matchIds).toEqual([]);
      expect(state.activeSeries?.followedSource?.matchIds).toEqual(["source-match"]);
      await individualTrackerDO.alarm();
      expect(state.activeSeries?.matchIds).toEqual(["source-match"]);
      expect(matchSpy).toHaveBeenCalledWith(["source-match"], undefined, { bypassCache: true });

      snapshotSpy.mockResolvedValueOnce(null);
      await individualTrackerDO.alarm();
      expect(state.activeSeries?.matchIds).toEqual(["source-match"]);
      expect(state.errorState.consecutiveErrors).toBe(1);
      await individualTrackerDO.alarm();
      expect(state.errorState.consecutiveErrors).toBe(0);
    });

    it("does not adopt a newer tracker for the same queue and retries the original session", async () => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      const snapshotSpy = vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      const matchSpy = vi.spyOn(services.haloService, "getMatchDetails");
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);
      const originalSeries = structuredClone(state.activeSeries);

      snapshotSpy.mockResolvedValueOnce({
        ...source,
        startedAt: "2024-11-26T12:00:00.000Z",
        matchIds: ["unrelated-match"],
        teams: [{ id: 0, name: "Other", players: [] }],
      });
      await individualTrackerDO.alarm();

      expect(state.activeSeries).toEqual({
        ...originalSeries,
        followedSource: { ...originalSeries?.followedSource, consecutiveLookupFailures: 1 },
      });
      expect(matchSpy).not.toHaveBeenCalled();
      expect(state.errorState.consecutiveErrors).toBe(1);

      matchSpy.mockResolvedValue([{ ...aFakeWinMatchStats(), MatchId: "source-match" }]);
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue(null);
      await individualTrackerDO.alarm();
      expect(state.activeSeries?.matchIds).toEqual(["source-match"]);
      expect(state.errorState.consecutiveErrors).toBe(0);
    });

    it.each(["neatqueue", "user"] as const)(
      "stops following after three failed lookups across reconstruction and refresh for %s",
      async (type) => {
        let state = aFakeIndividualTrackerInternalStateWith({
          type,
          xuid: type === "neatqueue" ? null : "123",
          gamertag: type === "neatqueue" ? null : "Player",
          matchIds: ["source-match"],
          selectedMatchIds: ["source-match"],
          discoveredMatches: {
            "source-match": aFakeIndividualTrackerMatchSummaryWith({
              matchId: "source-match",
              ...(type === "neatqueue" ? { score: "", teamOutcomes: [2, 3] } : { teamOutcomes: null }),
            }),
          },
        });
        storageGetSpy.mockImplementation(async () => Promise.resolve(structuredClone(state)));
        storagePutSpy.mockImplementation(async (_key, value) => {
          state = structuredClone(value);
          return Promise.resolve();
        });
        const snapshot = vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
        const socket = aFakeWebSocketHibernationAdapter();
        let tracker = new IndividualTrackerDO(mockState, env, () => services, socket);
        await tracker.fetch(followRequest());
        const series = Preconditions.checkExists(state.activeSeries);
        series.title = "Local title";
        Preconditions.checkExists(series.followedSource).teamNameOverrides = [{ id: 0, name: "Local name" }];
        const observed = structuredClone(series);
        const getMatchDetails = vi.spyOn(services.haloService, "getMatchDetails");
        snapshot.mockClear().mockResolvedValue(null);

        await tracker.alarm();
        expect(state.activeSeries?.followedSource?.consecutiveLookupFailures).toBe(1);
        expect(storageSetAlarmSpy).toHaveBeenLastCalledWith(Date.now() + 60_000);
        tracker = new IndividualTrackerDO(mockState, env, () => services, socket);
        await tracker.fetch(new Request("http://do/refresh", { method: "POST" }));
        expect(state.activeSeries?.followedSource?.consecutiveLookupFailures).toBe(2);
        expect(storageSetAlarmSpy).toHaveBeenLastCalledWith(Date.now() + 90_000);
        tracker = new IndividualTrackerDO(mockState, env, () => services, socket);
        socket.broadcasts.length = 0;
        const broadcast = vi.spyOn(socket, "broadcast");
        await tracker.alarm();

        expect(state.activeSeries).toBeUndefined();
        expect(state.completedSeries).toEqual([
          {
            ...observed,
            matchIds: ["source-match"],
            isActive: false,
            endReason: "stopped",
            followedSource: { ...observed.followedSource, consecutiveLookupFailures: 3 },
          },
        ]);
        expect(state.status).toBe("active");
        expect(state.selectedMatchIds).toEqual(["source-match"]);
        expect(state.discoveredMatches["source-match"]).toBeDefined();
        if (type === "neatqueue") {
          expect(getMatchDetails).not.toHaveBeenCalled();
        } else {
          expect(getMatchDetails).toHaveBeenCalled();
        }
        expect(storageDeleteSpy).not.toHaveBeenCalled();
        expect(broadcast).toHaveBeenCalledOnce();
        expect(Preconditions.checkExists(storagePutSpy.mock.invocationCallOrder.at(-1))).toBeLessThan(
          Preconditions.checkExists(broadcast.mock.invocationCallOrder[0]),
        );
        const alarmCount = storageSetAlarmSpy.mock.calls.length;
        await tracker.alarm();
        expect(snapshot).toHaveBeenCalledTimes(3);
        expect(state.checkCount).toBe(type === "user" ? 4 : 0);
        expect(storageSetAlarmSpy).toHaveBeenCalledTimes(alarmCount + (type === "user" ? 1 : 0));
        expect(storageDeleteAlarmSpy.mock.calls.length > 0).toBe(type === "neatqueue");
        expect((await tracker.fetch(new Request("http://do/resume-series", { method: "POST" }))).status).toBe(422);
        const view: IndividualTrackerViewStateResponse = await (
          await tracker.fetch(new Request("http://do/view-state"))
        ).json();
        expect(view.state?.hasRecentCompletedSeries).toBe(false);
        expect(view.state?.series[0]).toMatchObject({
          sourceOutcome: "stopped",
          title: "Local title",
          ...(type === "neatqueue" ? { knownResultsIncomplete: true } : {}),
        });
        if (type === "neatqueue") {
          const summary = Preconditions.checkExists(state.discoveredMatches["source-match"]);
          summary.score = "50:42";
          summary.teamOutcomes = null;
          const outcomesView: IndividualTrackerViewStateResponse = await (
            await tracker.fetch(new Request("http://do/view-state"))
          ).json();
          expect(outcomesView.state?.series[0]).toMatchObject({ knownResultsIncomplete: true });
        }
      },
    );

    it.each(["neatqueue", "user"] as const)(
      "retains validated source IDs when %s hydration fails before lookup exhaustion",
      async (type) => {
        const state = aFakeIndividualTrackerInternalStateWith({
          type,
          xuid: type === "neatqueue" ? null : "fake-xuid",
          gamertag: type === "neatqueue" ? null : "FakeGamertag",
          lastUpdateTime: "2024-11-26T10:00:00.000Z",
          activeSeries: {
            queue,
            followedSource: aFakeFollowedSourceWith(),
            title: "Series",
            subtitle: "Guild",
            guildIconUrl: null,
            teams: [],
            matchIds: [],
            startedAt: source.startedAt,
            isActive: true,
          },
        });
        storageGetSpy.mockResolvedValue(state);
        const snapshot = vi
          .spyOn(services.liveTrackerService, "getObserverSnapshot")
          .mockResolvedValue({ ...source, matchIds: ["unhydrated-match"] });
        const hydrationError = new Error("Hydration failed");
        const getMatchDetails = vi.spyOn(services.haloService, "getMatchDetails").mockRejectedValue(hydrationError);
        const logError = vi.spyOn(services.logService, "error");
        const adapter = aFakeWebSocketHibernationAdapter();
        const broadcast = vi.spyOn(adapter, "broadcast");
        const tracker = new IndividualTrackerDO(mockState, env, () => services, adapter);

        await tracker.alarm();

        expect(state.activeSeries?.followedSource?.matchIds).toEqual(["unhydrated-match"]);
        expect(state.activeSeries?.followedSource?.consecutiveLookupFailures).toBe(0);
        expect(state.activeSeries?.matchIds).toEqual([]);
        expect(state.selectedMatchIds).toEqual([]);
        expect(state.activeSeries?.followedSource?.sourceTeamNames).toEqual([{ id: 0, name: "Eagle" }]);
        expect(state.activeSeries?.teams).toMatchObject([
          { id: 0, name: "Eagle", players: [{ xboxId: "123", discordId: null, discordName: null }] },
        ]);
        expect(state.activeSeries?.plannedMaps).toEqual(source.plannedMaps);
        const persistedAfterHydrationFailure = lastPersistedState(storagePutSpy);
        expect(persistedAfterHydrationFailure.activeSeries?.teams).toMatchObject([
          { id: 0, name: "Eagle", players: [{ xboxId: "123", discordId: null, discordName: null }] },
        ]);
        expect(persistedAfterHydrationFailure.activeSeries?.plannedMaps).toEqual(source.plannedMaps);
        expect(getMatchDetails).toHaveBeenCalledOnce();
        expect(state.lastUpdateTime).toBe("2024-11-26T12:00:00.000Z");
        expect(state.errorState.consecutiveErrors).toBe(1);
        expect(state.errorState.backoffMinutes).toBeGreaterThan(0.5);
        expect(storageSetAlarmSpy).toHaveBeenLastCalledWith(Date.now() + state.errorState.backoffMinutes * 60 * 1000);
        expect(logError).toHaveBeenCalledWith(hydrationError, expect.any(Map));
        expect(broadcast).toHaveBeenCalledOnce();
        expect(Preconditions.checkExists(storagePutSpy.mock.invocationCallOrder.at(-1))).toBeLessThan(
          Preconditions.checkExists(broadcast.mock.invocationCallOrder[0]),
        );

        snapshot.mockResolvedValue(null);
        await tracker.alarm();
        await tracker.alarm();
        await tracker.alarm();

        const response: IndividualTrackerViewStateResponse = await (
          await tracker.fetch(new Request("http://do/view-state"))
        ).json();
        expect(state.completedSeries?.[0]?.followedSource?.matchIds).toEqual(["unhydrated-match"]);
        expect(state.completedSeries?.[0]?.teams).toMatchObject([
          { id: 0, name: "Eagle", players: [{ xboxId: "123", discordId: null, discordName: null }] },
        ]);
        expect(state.completedSeries?.[0]?.plannedMaps).toEqual(source.plannedMaps);
        expect(response.state?.series[0]).toMatchObject({
          sourceOutcome: "stopped",
          knownResultsIncomplete: true,
        });
        expect(state.checkCount).toBe(type === "user" ? 4 : 0);
      },
    );

    it("notifies for a valid source-ID-only change", async () => {
      const state = aFakeIndividualTrackerInternalStateWith({
        type: "neatqueue",
        xuid: null,
        gamertag: null,
        activeSeries: {
          queue,
          followedSource: aFakeFollowedSourceWith(),
          title: "Series",
          subtitle: "Guild",
          guildIconUrl: null,
          teams: [],
          plannedMaps: [],
          matchIds: [],
          startedAt: source.startedAt,
          isActive: true,
        },
      });
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue({
        ...source,
        teams: [],
        plannedMaps: [],
        matchIds: ["not-ready"],
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockRejectedValue(
        new RequestError(new URL("https://example.com"), new Response("", { status: 404 })),
      );
      const adapter = aFakeWebSocketHibernationAdapter();
      const tracker = new IndividualTrackerDO(mockState, env, () => services, adapter);

      await tracker.alarm();

      expect(state.activeSeries?.followedSource?.matchIds).toEqual(["not-ready"]);
      expect(state.activeSeries?.matchIds).toEqual([]);
      expect(adapter.broadcasts).toHaveLength(1);
    });

    it("keeps a stopped source incomplete when personal polling later finds an unattached result", async () => {
      const state = aFakeIndividualTrackerInternalStateWith({
        searchStartTime: "2024-11-26T10:00:00.000Z",
        completedSeries: [
          {
            queue,
            followedSource: aFakeFollowedSourceWith({ matchIds: ["source-match"] }),
            title: "Series",
            subtitle: "Guild",
            guildIconUrl: null,
            teams: [],
            matchIds: [],
            startedAt: source.startedAt,
            isActive: false,
            endReason: "stopped",
          },
        ],
      });
      storageGetSpy.mockResolvedValue(state);
      ownerClient.getPlayerMatches
        .mockResolvedValueOnce([aFakePlayerMatch("source-match", "2024-11-26T11:30:00.000Z")])
        .mockResolvedValueOnce([]);
      const lookup = vi.spyOn(services.liveTrackerService, "getObserverSnapshot");

      const response = await individualTrackerDO.fetch(new Request("http://do/refresh", { method: "POST" }));
      const view: IndividualTrackerViewStateResponse = await (
        await individualTrackerDO.fetch(new Request("http://do/view-state"))
      ).json();

      expect(response.status).toBe(200);
      expect(state.matchIds).toEqual(["source-match"]);
      expect(state.selectedMatchIds).toEqual(["source-match"]);
      expect(state.completedSeries?.[0]?.matchIds).toEqual([]);
      expect(view.state?.series[0]).toMatchObject({
        sourceOutcome: "stopped",
        matchIds: [],
        knownResultsIncomplete: true,
      });
      expect(lookup).not.toHaveBeenCalled();
    });

    it.each(["neatqueue", "user"] as const)(
      "resets consecutive failures before failed hydration and recovers polling for %s",
      async (type) => {
        const state = aFakeIndividualTrackerInternalStateWith({ type });
        storageGetSpy.mockResolvedValue(state);
        const snapshot = vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
        await individualTrackerDO.fetch(followRequest());
        snapshot.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
        await individualTrackerDO.alarm();
        await individualTrackerDO.alarm();
        expect(state.activeSeries?.followedSource?.consecutiveLookupFailures).toBe(2);
        const details = vi.spyOn(services.haloService, "getMatchDetails").mockRejectedValue(new Error("Halo down"));
        await individualTrackerDO.alarm();
        await individualTrackerDO.alarm();
        await individualTrackerDO.alarm();
        expect(state.activeSeries?.followedSource?.consecutiveLookupFailures).toBe(0);
        expect(state.completedSeries ?? []).toEqual([]);
        expect(details).toHaveBeenCalled();
        snapshot.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
        await individualTrackerDO.alarm();
        await individualTrackerDO.alarm();
        expect(state.activeSeries?.followedSource?.consecutiveLookupFailures).toBe(2);
        details.mockResolvedValue([{ ...aFakeWinMatchStats(), MatchId: "source-match" }]);
        vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
        vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue(null);
        await individualTrackerDO.alarm();
        expect(state.activeSeries?.followedSource?.consecutiveLookupFailures).toBe(0);
        expect(state.activeSeries?.matchIds).toEqual(["source-match"]);
        expect(storageSetAlarmSpy).toHaveBeenLastCalledWith(Date.now() + 22_000);
      },
    );

    it.each([
      { ...source, queueNumber: 43 },
      { ...source, startedAt: "2024-11-26T12:00:00.000Z" },
    ])("counts a mismatched snapshot without adopting it: %s", async (mismatched) => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      const snapshot = vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      await individualTrackerDO.fetch(followRequest());
      const original = structuredClone(state.activeSeries);
      snapshot.mockResolvedValue(mismatched);
      await individualTrackerDO.alarm();
      expect(state.activeSeries).toEqual({
        ...original,
        followedSource: { ...original?.followedSource, consecutiveLookupFailures: 1 },
      });
    });

    it.each([new Error("Request rejected"), new SyntaxError("Malformed snapshot JSON")])(
      "counts rejected or malformed source lookups: %s",
      async (error) => {
        const state = aFakeIndividualTrackerInternalStateWith();
        storageGetSpy.mockResolvedValue(state);
        const snapshot = vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
        await individualTrackerDO.fetch(followRequest());
        snapshot.mockRejectedValue(error);
        await individualTrackerDO.alarm();
        expect(state.activeSeries?.followedSource?.consecutiveLookupFailures).toBe(1);
      },
    );

    it("does not charge player poll failures to the source lookup budget", async () => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      const snapshot = vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      await individualTrackerDO.fetch(followRequest());
      ownerClient.getPlayerMatches.mockRejectedValue(new Error("Player history unavailable"));
      snapshot.mockResolvedValue(null);
      await individualTrackerDO.alarm();
      await individualTrackerDO.alarm();
      expect(state.activeSeries?.followedSource?.consecutiveLookupFailures).toBe(2);
      expect(state.completedSeries ?? []).toEqual([]);
    });

    it.each(["storage", "broadcast"])("does not charge %s errors to the source lookup budget", async (failure) => {
      const state = aFakeIndividualTrackerInternalStateWith({ type: "neatqueue" });
      storageGetSpy.mockResolvedValue(state);
      const snapshot = vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      const socket = aFakeWebSocketHibernationAdapter();
      const tracker = new IndividualTrackerDO(mockState, env, () => services, socket);
      await tracker.fetch(followRequest());
      snapshot.mockResolvedValue({ ...source, matchIds: [] });
      if (failure === "storage") {
        storagePutSpy.mockRejectedValueOnce(new Error("Storage unavailable"));
      } else {
        vi.spyOn(socket, "broadcast").mockImplementationOnce(() => {
          throw new Error("Broadcast unavailable");
        });
      }
      const response = await tracker.fetch(new Request("http://do/refresh", { method: "POST" }));
      expect(response.status).toBe(failure === "storage" ? 500 : 200);
      expect(state.activeSeries?.followedSource?.consecutiveLookupFailures).toBe(0);
      expect(state.completedSeries ?? []).toEqual([]);
    });

    it.each(["terminal-first", "lookup-first"])(
      "serializes terminal delivery against exhaustion: %s",
      async (order) => {
        const state = aFakeIndividualTrackerInternalStateWith({ type: "neatqueue" });
        storageGetSpy.mockResolvedValue(state);
        const snapshot = vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
        await individualTrackerDO.fetch(followRequest());
        Preconditions.checkExists(state.activeSeries?.followedSource).consecutiveLookupFailures = 2;
        const terminal = async (): Promise<Response> =>
          individualTrackerDO.fetch(
            new Request("http://do/followed-terminal", {
              method: "POST",
              body: JSON.stringify({ ...source, matchIds: [], status: "completed", knownResultsIncomplete: false }),
            }),
          );
        let response: Response;
        snapshot.mockClear();
        if (order === "terminal-first") {
          response = await terminal();
          await individualTrackerDO.alarm();
        } else {
          const entered = Promise.withResolvers<boolean>();
          const release = Promise.withResolvers<boolean>();
          snapshot.mockImplementationOnce(async () => {
            entered.resolve(true);
            await release.promise;
            return null;
          });
          const alarm = individualTrackerDO.alarm();
          await entered.promise;
          const delivery = terminal();
          release.resolve(true);
          await alarm;
          response = await delivery;
        }
        expect(await response.json()).toEqual({ success: true, applied: order === "terminal-first" });
        expect(state.completedSeries?.[0]?.endReason).toBe(order === "terminal-first" ? "completed" : "stopped");
        expect(state.activeSeries).toBeUndefined();
        expect(snapshot).toHaveBeenCalledTimes(order === "terminal-first" ? 0 : 1);
        expect(storageDeleteAlarmSpy).toHaveBeenCalled();
      },
    );

    it("repairs an incomplete deselected summary without changing its selection or discovery time", async () => {
      const state = aFakeIndividualTrackerInternalStateWith({
        matchIds: ["source-match"],
        discoveredMatches: {
          "source-match": aFakeIndividualTrackerMatchSummaryWith({
            matchId: "source-match",
            score: "",
            teamOutcomes: null,
          }),
        },
        lastMatchDiscoveredAt: "2024-11-26T10:00:00.000Z",
      });
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        { ...aFakeWinMatchStats(), MatchId: "source-match" },
      ]);
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue(null);
      const webSocketAdapter = aFakeWebSocketHibernationAdapter();
      const tracker = new IndividualTrackerDO(mockState, env, () => services, webSocketAdapter);
      expect((await tracker.fetch(followRequest())).status).toBe(200);
      webSocketAdapter.broadcasts.length = 0;

      await tracker.alarm();

      expect(state.discoveredMatches["source-match"]).toMatchObject({ score: "50:42", teamOutcomes: [2, 2] });
      expect(state.selectedMatchIds).toEqual([]);
      expect(state.lastMatchDiscoveredAt).toBe("2024-11-26T10:00:00.000Z");
      expect(webSocketAdapter.broadcasts).toHaveLength(1);
    });

    it("recomputes participant totals from source and personal matches", async () => {
      const state = aFakeIndividualTrackerInternalStateWith({
        xuid: "1111111111",
        websocketStatsHighlightSlots: ["kills-deaths-assists-kda"],
        matchIds: ["personal-match"],
        selectedMatchIds: ["personal-match"],
        discoveredMatches: {
          "personal-match": aFakeIndividualTrackerMatchSummaryWith({ matchId: "personal-match" }),
        },
      });
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      const match = aFakeWinMatchStats();
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([{ ...match, MatchId: "source-match" }]);
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue(null);
      ownerClient.getMatchStats.mockResolvedValue({ ...match, MatchId: "personal-match" });
      const webSocketAdapter = aFakeWebSocketHibernationAdapter();
      const tracker = new IndividualTrackerDO(mockState, env, () => services, webSocketAdapter);
      expect((await tracker.fetch(followRequest())).status).toBe(200);
      webSocketAdapter.broadcasts.length = 0;

      await tracker.alarm();

      expect(state.accumulatedMatchIds).toEqual(["personal-match", "source-match"]);
      expect(state.accumulatedPlayerTotals?.kills).toBe(
        2 * Preconditions.checkExists(match.Players[0]?.PlayerTeamStats[0]).Stats.CoreStats.Kills,
      );
      const message = trackerViewMessageContract.parse(Preconditions.checkExists(webSocketAdapter.broadcasts[0]));
      expect(message.view.statsHighlights).toEqual([{ label: "Kills:Deaths:Assists (KDA)", value: "20:30:10 (0.78)" }]);
    });

    it.each(["mapName", "mapBackgroundUrl"] as const)("repairs a missing %s", async (missingField) => {
      const state = aFakeIndividualTrackerInternalStateWith({
        matchIds: ["source-match"],
        discoveredMatches: {
          "source-match": aFakeIndividualTrackerMatchSummaryWith({
            matchId: "source-match",
            teamOutcomes: [],
            [missingField]: "",
          }),
        },
      });
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        { ...aFakeWinMatchStats(), MatchId: "source-match" },
      ]);
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue("https://example.com/map.jpg");
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);
      await individualTrackerDO.alarm();
      expect(state.discoveredMatches["source-match"]?.[missingField]).toBe(
        missingField === "mapName" ? "Recharge" : "https://example.com/map.jpg",
      );
      expect(state.selectedMatchIds).toEqual([]);
    });

    it("retries failed thumbnails without blocking source updates", async () => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        { ...aFakeWinMatchStats(), MatchId: "source-match" },
      ]);
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      const thumbnail = vi
        .spyOn(services.haloService, "getMapThumbnailUrlStrict")
        .mockRejectedValueOnce(new Error("thumbnail unavailable"))
        .mockResolvedValue("https://example.com/map.jpg");
      const warning = vi.spyOn(services.logService, "warn");
      const socket = aFakeWebSocketHibernationAdapter();
      const tracker = new IndividualTrackerDO(mockState, env, () => services, socket);
      expect((await tracker.fetch(followRequest())).status).toBe(200);
      socket.broadcasts.length = 0;

      await tracker.alarm();
      expect(state.activeSeries?.matchIds).toEqual(["source-match"]);
      expect(state.discoveredMatches["source-match"]).toMatchObject({ score: "50:42", mapBackgroundUrl: "" });
      expect(warning).toHaveBeenCalled();
      expect(socket.broadcasts).toHaveLength(1);

      await tracker.alarm();
      expect(state.discoveredMatches["source-match"]?.mapBackgroundUrl).toBe("https://example.com/map.jpg");
      expect(socket.broadcasts).toHaveLength(2);
      expect(thumbnail.mock.calls[0]?.[2]).toEqual({ bypassCache: false });
      expect(thumbnail.mock.calls[1]?.[2]).toEqual({ bypassCache: true });
      await tracker.alarm();
      expect(thumbnail).toHaveBeenCalledTimes(2);
    });

    it("does not retry a valid map with no thumbnail", async () => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        { ...aFakeWinMatchStats(), MatchId: "source-match" },
      ]);
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      const thumbnail = vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue(null);
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);
      await individualTrackerDO.alarm();
      await individualTrackerDO.alarm();
      expect(state.discoveredMatches["source-match"]?.mapBackgroundUrl).toBe("data:,");
      expect(thumbnail).toHaveBeenCalledOnce();
    });

    it("repairs map name and thumbnail after a tracker is recreated", async () => {
      const state = aFakeIndividualTrackerInternalStateWith();
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        { ...aFakeWinMatchStats(), MatchId: "source-match" },
      ]);
      vi.spyOn(services.haloService, "getMapName")
        .mockRejectedValueOnce(new Error("name unavailable"))
        .mockResolvedValue("Recharge");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict")
        .mockRejectedValueOnce(new Error("thumbnail unavailable"))
        .mockResolvedValue("https://example.com/map.jpg");
      const warning = vi.spyOn(services.logService, "warn");
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);
      await individualTrackerDO.alarm();
      expect(state.activeSeries?.matchIds).toEqual(["source-match"]);
      expect(state.discoveredMatches["source-match"]).toMatchObject({
        score: "50:42",
        mapName: "",
        mapBackgroundUrl: "",
      });
      expect(warning).toHaveBeenCalledWith(expect.objectContaining({ message: "name unavailable" }), expect.any(Map));
      expect(warning).toHaveBeenCalledWith(
        expect.objectContaining({ message: "thumbnail unavailable" }),
        expect.any(Map),
      );

      const socket = aFakeWebSocketHibernationAdapter();
      const recreated = new IndividualTrackerDO(mockState, env, () => services, socket);
      await recreated.alarm();
      expect(state.discoveredMatches["source-match"]).toMatchObject({
        mapName: "Recharge",
        mapBackgroundUrl: "https://example.com/map.jpg",
      });
      expect(socket.broadcasts).toHaveLength(1);
    });

    it("preserves existing map metadata when other summary details need repair", async () => {
      const state = aFakeIndividualTrackerInternalStateWith({
        matchIds: ["source-match"],
        discoveredMatches: {
          "source-match": aFakeIndividualTrackerMatchSummaryWith({
            matchId: "source-match",
            score: "",
            mapName: "Existing map",
            mapBackgroundUrl: "https://example.com/existing.jpg",
          }),
        },
      });
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        { ...aFakeWinMatchStats(), MatchId: "source-match" },
      ]);
      vi.spyOn(services.haloService, "getMapName").mockRejectedValue(new Error("unavailable"));
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockRejectedValue(new Error("unavailable"));
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);
      await individualTrackerDO.alarm();
      expect(state.discoveredMatches["source-match"]).toMatchObject({
        score: "50:42",
        mapName: "Existing map",
        mapBackgroundUrl: "https://example.com/existing.jpg",
      });
    });

    it("broadcasts recovered totals when the active personal poll finishes a source retry", async () => {
      const state = aFakeIndividualTrackerInternalStateWith({
        xuid: "1111111111",
        websocketStatsHighlightSlots: ["kills-deaths-assists-kda"],
      });
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      const match = { ...aFakeWinMatchStats(), MatchId: "source-match" };
      vi.spyOn(services.haloService, "getMatchDetails")
        .mockResolvedValueOnce([match])
        .mockRejectedValueOnce(new Error("temporarily unavailable"))
        .mockResolvedValue([match]);
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue(null);
      const socket = aFakeWebSocketHibernationAdapter();
      const tracker = new IndividualTrackerDO(mockState, env, () => services, socket);
      expect((await tracker.fetch(followRequest())).status).toBe(200);
      await tracker.alarm();
      expect(state.accumulatedMatchIds).toEqual([]);
      socket.broadcasts.length = 0;

      await tracker.alarm();

      expect(state.accumulatedMatchIds).toEqual(["source-match"]);
      expect(socket.broadcasts).toHaveLength(1);
      const message = trackerViewMessageContract.parse(Preconditions.checkExists(socket.broadcasts[0]));
      expect(message.view.statsHighlights).toEqual([{ label: "Kills:Deaths:Assists (KDA)", value: "10:15:5 (0.78)" }]);
    });

    it("retries participant totals when source match details temporarily fail", async () => {
      const state = aFakeIndividualTrackerInternalStateWith({ xuid: "1111111111" });
      storageGetSpy.mockResolvedValue(state);
      vi.spyOn(services.liveTrackerService, "getObserverSnapshot").mockResolvedValue(source);
      const match = { ...aFakeWinMatchStats(), MatchId: "source-match" };
      vi.spyOn(services.haloService, "getMatchDetails")
        .mockResolvedValueOnce([match])
        .mockRejectedValueOnce(new Error("temporarily unavailable"))
        .mockResolvedValue([match]);
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Recharge");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue(null);
      expect((await individualTrackerDO.fetch(followRequest())).status).toBe(200);

      await individualTrackerDO.alarm();
      expect(state.selectedMatchIds).toEqual(["source-match"]);
      expect(state.accumulatedMatchIds).toEqual([]);
      await individualTrackerDO.alarm();
      expect(state.accumulatedMatchIds).toEqual(["source-match"]);
      expect(state.accumulatedPlayerTotals?.kills).toBe(
        Preconditions.checkExists(match.Players[0]?.PlayerTeamStats[0]).Stats.CoreStats.Kills,
      );
    });

    it("recomputes spectators after lookup exhaustion without refetching them", async () => {
      const sourceMatchIds = ["spectator", "participant", "null-summary", "empty-outcomes", "missing"];
      const state = aFakeIndividualTrackerInternalStateWith({
        xuid: "1111111111",
        matchIds: sourceMatchIds,
        selectedMatchIds: sourceMatchIds,
        discoveredMatches: {
          spectator: aFakeIndividualTrackerMatchSummaryWith({
            matchId: "spectator",
            outcome: "Unknown",
            teamOutcomes: [2, 3],
            killsDeathsAssistsKda: "-:-:- (-)",
            damageDealtTakenRatio: "-:- (-)",
          }),
          participant: aFakeIndividualTrackerMatchSummaryWith({ matchId: "participant" }),
          "null-summary": aFakeIndividualTrackerMatchSummaryWith({
            matchId: "null-summary",
            outcome: "Unknown",
            teamOutcomes: null,
          }),
          "empty-outcomes": aFakeIndividualTrackerMatchSummaryWith({
            matchId: "empty-outcomes",
            outcome: "Unknown",
            teamOutcomes: [],
          }),
        },
        completedSeries: [
          {
            queue,
            followedSource: aFakeFollowedSourceWith({
              matchIds: sourceMatchIds,
              consecutiveLookupFailures: 3,
            }),
            title: "Series",
            subtitle: null,
            guildIconUrl: null,
            teams: [],
            matchIds: sourceMatchIds.filter((matchId) => matchId !== "missing"),
            startedAt: source.startedAt,
            isActive: false,
            endReason: "stopped",
          },
        ],
      });
      storageGetSpy.mockResolvedValue(state);
      const detailLookup = vi.spyOn(ownerClient, "getMatchStats").mockImplementation(async (matchId) => {
        if (matchId === "participant") {
          return Promise.resolve({ ...aFakeWinMatchStats(), MatchId: matchId });
        }
        return Promise.reject(new Error("match details unavailable"));
      });
      await individualTrackerDO.alarm();
      await individualTrackerDO.alarm();

      expect(state.selectedMatchIds).toEqual(sourceMatchIds);
      expect(state.accumulatedMatchIds).toEqual(["spectator", "participant"]);
      expect(state.accumulatedPlayerTotals?.kills).toBeGreaterThan(0);
      expect(detailLookup.mock.calls.map(([matchId]) => matchId)).not.toContain("spectator");
    });
  });

  describe("handleEndSeries()", () => {
    it("returns 404 when no state exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await individualTrackerDO.fetch(new Request("http://do/end-series", { method: "POST" }));

      expect(response.status).toBe(404);
    });

    it("returns 409 when no activeSeries exists", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());

      const response = await individualTrackerDO.fetch(new Request("http://do/end-series", { method: "POST" }));

      expect(response.status).toBe(409);
    });

    it("drops an empty activeSeries from history and broadcasts view", async () => {
      const activeSeries: ActiveSeries = {
        title: "Eagle vs Cobra",
        subtitle: "Bo5",
        guildIconUrl: null,
        teams: [],
        matchIds: [],
        startedAt: new Date().toISOString(),
        isActive: true,
      };
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ activeSeries }));

      const webSocketAdapter = aFakeWebSocketHibernationAdapter();
      const do2 = new IndividualTrackerDO(mockState, env, () => services, webSocketAdapter);

      const response = await do2.fetch(new Request("http://do/end-series", { method: "POST" }));

      expect(response.status).toBe(200);
      const result = await response.json<{ success: boolean }>();
      expect(result.success).toBe(true);

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toBeUndefined();
      expect(persisted.completedSeries).toBeUndefined();
      expect(webSocketAdapter.broadcasts).toHaveLength(1);
    });
  });

  describe("handleNudge()", () => {
    const aSeriesPayload = (overrides: Partial<SeriesStartedPayload> = {}): SeriesStartedPayload => ({
      type: "started",
      title: "Guilty Spark",
      subtitle: "Queue #1",
      guildIconUrl: "https://cdn.discordapp.com/icons/guild-id/icon.webp",
      teams: [
        {
          id: 0,
          name: "Eagle",
          players: [{ discordId: "discord-1", discordName: "PlayerOne", gamertag: "GT1", xboxId: "xuid-1" }],
        },
        {
          id: 1,
          name: "Cobra",
          players: [{ discordId: "discord-2", discordName: "PlayerTwo", gamertag: "GT2", xboxId: "xuid-2" }],
        },
      ],
      ...overrides,
    });

    const anActiveSeries = (overrides: Partial<ActiveSeries> = {}): ActiveSeries => ({
      title: "Guilty Spark",
      subtitle: "Queue #1",
      guildIconUrl: "https://cdn.discordapp.com/icons/guild-id/icon.webp",
      teams: [],
      matchIds: [],
      startedAt: new Date().toISOString(),
      isActive: true,
      ...overrides,
    });

    const aSubstitutionPayload = (): SeriesSubstitutedPayload => ({
      type: "substituted",
      teamId: 0,
      playerOut: {
        discordId: "discord-1",
        discordName: "PlayerOne",
        gamertag: "GT1",
        xboxId: "xuid-1",
      },
      playerIn: {
        discordId: "discord-3",
        discordName: "PlayerThree",
        gamertag: "GT3",
        xboxId: "xuid-3",
      },
    });

    it("returns 404 when no state exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(aSeriesPayload()) }),
      );

      expect(response.status).toBe(404);
    });

    it("sets activeSeries, triggers immediate alarm, broadcasts view, and returns success", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());

      const webSocketAdapter = aFakeWebSocketHibernationAdapter();
      const do2 = new IndividualTrackerDO(mockState, env, () => services, webSocketAdapter);

      const payload = aSeriesPayload();
      const response = await do2.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(payload) }),
      );

      expect(response.status).toBe(200);
      const result = await response.json<{ success: boolean }>();
      expect(result.success).toBe(true);

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toMatchObject({
        title: payload.title,
        subtitle: payload.subtitle,
        guildIconUrl: payload.guildIconUrl,
        teams: payload.teams,
        matchIds: [],
        isActive: true,
      });

      expect(storageSetAlarmSpy).toHaveBeenCalledWith(Date.now());
      expect(webSocketAdapter.broadcasts).toHaveLength(1);
    });

    it("persists maps supplied by the series start nudge", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());
      const plannedMaps = [{ mode: "FFA Slayer", map: "Live Fire" }];

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify(aSeriesPayload({ plannedMaps })),
        }),
      );

      expect(response.status).toBe(200);
      expect(lastPersistedState(storagePutSpy).activeSeries?.plannedMaps).toEqual(plannedMaps);
    });

    it("replaces and clears only the active series maps on update nudges", async () => {
      const previousMaps = [{ mode: "Slayer", map: "Aquarius" }];
      const newMaps = [{ mode: "FFA Slayer", map: "Live Fire" }];
      const activeSeries = anActiveSeries({ plannedMaps: previousMaps });
      const completedSeries = anActiveSeries({ isActive: false, plannedMaps: previousMaps });
      storageGetSpy.mockImplementation(async () =>
        Promise.resolve(aFakeIndividualTrackerInternalStateWith({ activeSeries, completedSeries: [completedSeries] })),
      );

      const updateResponse = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify({ type: "maps-updated", maps: newMaps }),
        }),
      );
      expect(updateResponse.status).toBe(200);
      expect(lastPersistedState(storagePutSpy).activeSeries?.plannedMaps).toEqual(newMaps);
      expect(lastPersistedState(storagePutSpy).completedSeries?.[0]?.plannedMaps).toEqual(previousMaps);

      const clearResponse = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify({ type: "maps-updated", maps: [] }) }),
      );
      expect(clearResponse.status).toBe(200);
      expect(lastPersistedState(storagePutSpy).activeSeries?.plannedMaps).toEqual([]);
      expect(lastPersistedState(storagePutSpy).completedSeries?.[0]?.plannedMaps).toEqual(previousMaps);
    });

    it("retires a still-live activeSeries instead of discarding it when a new started nudge arrives", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          activeSeries: anActiveSeries({
            title: "Unrelated Series",
            teams: [
              {
                id: 0,
                name: "Eagle",
                players: [{ discordId: null, discordName: null, gamertag: "Someone", xboxId: "xuid-unrelated" }],
              },
            ],
            matchIds: ["match-unrelated"],
          }),
          completedSeries: [anActiveSeries({ title: "Older Series", isActive: false })],
        }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(aSeriesPayload()) }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toMatchObject({ title: "Guilty Spark", matchIds: [] });
      expect(persisted.completedSeries).toEqual([
        expect.objectContaining({ title: "Older Series" }),
        expect.objectContaining({ title: "Unrelated Series", matchIds: ["match-unrelated"] }),
      ]);
    });

    it("starts a fresh series via nudge even when the roster matches a previously completed series", async () => {
      const previousSeries = anActiveSeries({
        title: "Guilty Spark",
        subtitle: "Queue #1",
        matchIds: ["match-1", "match-2"],
        isActive: false,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [{ discordId: "discord-1", discordName: "PlayerOne", gamertag: "GT1", xboxId: "xuid-1" }],
          },
          {
            id: 1,
            name: "Cobra",
            players: [{ discordId: "discord-2", discordName: "PlayerTwo", gamertag: "GT2", xboxId: "xuid-2" }],
          },
        ],
      });
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ completedSeries: [previousSeries] }));

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(aSeriesPayload()) }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toMatchObject({
        title: "Guilty Spark",
        matchIds: [],
        isActive: true,
      });
      expect(persisted.completedSeries).toEqual([
        expect.objectContaining({ title: "Guilty Spark", matchIds: ["match-1", "match-2"], isActive: false }),
      ]);
    });

    it("does not fold a started nudge into a previously completed series with a different roster", async () => {
      const previousSeries = anActiveSeries({
        title: "Different Series",
        matchIds: ["match-old"],
        isActive: false,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [{ discordId: null, discordName: null, gamertag: "Someone Else", xboxId: "xuid-different" }],
          },
        ],
      });
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ completedSeries: [previousSeries] }));

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(aSeriesPayload()) }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toMatchObject({ title: "Guilty Spark", matchIds: [] });
      expect(persisted.completedSeries).toEqual([expect.objectContaining({ title: "Different Series" })]);
    });

    it("updates searchStartTime to series startedAt when a started nudge arrives", async () => {
      const startedAt = "2026-07-25T12:00:00Z";
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({ searchStartTime: "2026-01-01T00:00:00Z" }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify(aSeriesPayload({ startedAt })),
        }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.searchStartTime).toBe(startedAt);
    });

    it("prefers payload searchStartTime over startedAt for match discovery while keeping startedAt for display", async () => {
      const startedAt = "2026-07-25T12:00:00Z";
      const searchStartTime = "2026-07-25T11:30:00Z";
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({ searchStartTime: "2026-01-01T00:00:00Z" }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify(aSeriesPayload({ startedAt, searchStartTime })),
        }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.searchStartTime).toBe(searchStartTime);
      expect(persisted.activeSeries?.startedAt).toBe(startedAt);
    });

    it("falls back to startedAt for searchStartTime when payload searchStartTime is unparseable", async () => {
      const startedAt = "2026-07-25T12:00:00Z";
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({ searchStartTime: "2026-01-01T00:00:00Z" }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify(aSeriesPayload({ startedAt, searchStartTime: "not-a-valid-date" })),
        }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.searchStartTime).toBe(startedAt);
    });

    it("keeps existing searchStartTime when a started nudge omits startedAt", async () => {
      const previousSearchStartTime = "2026-01-01T00:00:00Z";
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({ searchStartTime: previousSearchStartTime }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify(aSeriesPayload({ startedAt: undefined })),
        }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.searchStartTime).toBe(previousSearchStartTime);
    });

    it("keeps existing searchStartTime when a started nudge has an unparseable startedAt", async () => {
      const previousSearchStartTime = "2026-01-01T00:00:00Z";
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({ searchStartTime: previousSearchStartTime }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify(aSeriesPayload({ startedAt: "not-a-valid-date" })),
        }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.searchStartTime).toBe(previousSearchStartTime);
    });

    it("falls back activeSeries.startedAt when a started nudge has an unparseable startedAt", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify(aSeriesPayload({ startedAt: "not-a-valid-date" })),
        }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.startedAt).not.toBe("not-a-valid-date");
      expect(Number.isNaN(Date.parse(persisted.activeSeries?.startedAt ?? ""))).toBe(false);
    });

    it("clears preSeriesPlayerInfo cache when a started nudge arrives", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          preSeriesPlayerInfo: {
            currentRank: 1500,
            currentRankTier: "Onyx",
            currentRankSubTier: 1,
            currentRankMeasurementMatchesRemaining: null,
            currentRankInitialMeasurementMatches: null,
            allTimePeakRank: 2000,
            esra: 42.5,
            lastRankedGamePlayed: "2026-01-01T00:00:00.000Z",
          },
          preSeriesPlayerInfoLatestMatchId: "match-old",
        }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(aSeriesPayload()) }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.preSeriesPlayerInfo).toBeUndefined();
      expect(persisted.preSeriesPlayerInfoLatestMatchId).toBeUndefined();
    });

    it("does not force an alarm when nudging a paused tracker", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ status: "paused" }));

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(aSeriesPayload()) }),
      );

      expect(response.status).toBe(200);
      expect(storageSetAlarmSpy).not.toHaveBeenCalled();
    });

    it("returns 400 for malformed JSON body", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: "not-json" }),
      );

      expect(response.status).toBe(400);
    });

    it("keeps the active series running when the ended event is for a different queue", async () => {
      const previousQueue = { guildId: "guild-1", queueNumber: 1 };
      const activeQueue = { guildId: "guild-1", queueNumber: 2 };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          completedSeries: [
            anActiveSeries({ queue: previousQueue, subtitle: "Queue #1", matchIds: ["match-1"], isActive: false }),
          ],
          activeSeries: anActiveSeries({ queue: activeQueue, subtitle: "Queue #2", matchIds: ["match-3"] }),
        }),
      );

      await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify({ type: "ended", queue: previousQueue, matchIds: ["match-1", "match-2"] }),
        }),
      );

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toMatchObject({ subtitle: "Queue #2", isActive: true, matchIds: ["match-3"] });
      expect(persisted.completedSeries).toEqual([
        expect.objectContaining({ subtitle: "Queue #1", matchIds: ["match-1", "match-2"] }),
      ]);
    });

    it("keeps a queue-less manual series active when an ended nudge matches stopped source history", async () => {
      const sourceQueue = { guildId: "guild-1", queueNumber: 1 };
      const stoppedSourceSeries = anActiveSeries({
        queue: sourceQueue,
        followedSource: aFakeFollowedSourceWith({ matchIds: ["source-match"] }),
        matchIds: ["source-match"],
        isActive: false,
        endReason: "stopped",
      });
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          completedSeries: [stoppedSourceSeries],
          activeSeries: anActiveSeries({ title: "Manual series", matchIds: ["manual-match"] }),
        }),
      );

      await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify({ type: "ended", queue: sourceQueue, matchIds: ["late-match"] }),
        }),
      );

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toMatchObject({
        title: "Manual series",
        isActive: true,
        matchIds: ["manual-match"],
      });
      expect(persisted.completedSeries).toEqual([stoppedSourceSeries]);
    });

    it("keeps the existing queue-less fallback when no stopped source history matches", async () => {
      const unrelatedQueue = { guildId: "guild-1", queueNumber: 1 };
      const nudgeQueue = { guildId: "guild-1", queueNumber: 2 };
      const unrelatedStoppedSeries = anActiveSeries({
        queue: unrelatedQueue,
        followedSource: aFakeFollowedSourceWith(),
        isActive: false,
        endReason: "stopped",
      });
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          completedSeries: [unrelatedStoppedSeries],
          activeSeries: anActiveSeries({ title: "Manual series", matchIds: ["manual-match"] }),
        }),
      );

      await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify({ type: "ended", queue: nudgeQueue, matchIds: ["late-match"] }),
        }),
      );

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toBeUndefined();
      expect(persisted.completedSeries?.[0]).toEqual(unrelatedStoppedSeries);
      expect(persisted.completedSeries?.[1]?.matchIds).toEqual(["late-match"]);
    });

    it("reconciles an earlier personal series while following a different queue", async () => {
      const previousQueue = { guildId: "guild-1", queueNumber: 1 };
      const followedQueue = { guildId: "guild-1", queueNumber: 2 };
      const followedSeries = anActiveSeries({
        queue: followedQueue,
        followedSource: aFakeFollowedSourceWith({ matchIds: ["source-match"] }),
        matchIds: [],
      });
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          completedSeries: [anActiveSeries({ queue: previousQueue, matchIds: ["match-1"], isActive: false })],
          activeSeries: followedSeries,
        }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify({ type: "ended", queue: previousQueue, matchIds: ["match-1", "match-2"] }),
        }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toEqual(followedSeries);
      expect(persisted.completedSeries?.[0]?.matchIds).toEqual(["match-1", "match-2"]);
    });

    it("does not apply personal ended nudges to an earlier followed series", async () => {
      const previousQueue = { guildId: "guild-1", queueNumber: 1 };
      const followedQueue = { guildId: "guild-1", queueNumber: 2 };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          completedSeries: [
            anActiveSeries({
              queue: previousQueue,
              followedSource: aFakeFollowedSourceWith({ matchIds: ["old-source-match"] }),
              matchIds: ["old-source-match"],
              isActive: false,
            }),
          ],
          activeSeries: anActiveSeries({ queue: followedQueue, followedSource: aFakeFollowedSourceWith() }),
        }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify({ type: "ended", queue: previousQueue, matchIds: ["personal-match"] }),
        }),
      );

      expect(response.status).toBe(200);
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("ignores an unqualified ended nudge while following a series", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          activeSeries: anActiveSeries({
            queue: { guildId: "guild-1", queueNumber: 2 },
            followedSource: aFakeFollowedSourceWith(),
          }),
        }),
      );
      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify({ type: "ended", matchIds: ["personal-match"] }),
        }),
      );
      expect(response.status).toBe(200);
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("retires the active series when the ended event is for its queue", async () => {
      const queue = { guildId: "guild-1", queueNumber: 2 };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          activeSeries: anActiveSeries({ queue, subtitle: "Queue #2", matchIds: ["match-1"] }),
        }),
      );

      await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify({ type: "ended", queue, matchIds: ["match-1", "match-2"] }),
        }),
      );

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toBeUndefined();
      expect(persisted.completedSeries).toEqual([
        expect.objectContaining({ queue, isActive: false, matchIds: ["match-1", "match-2"] }),
      ]);
    });

    it("records the queue identity when a series starts via nudge", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());

      await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify({
            type: "started",
            queue: { guildId: "guild-1", queueNumber: 7 },
            title: "Dog Crew",
            subtitle: "Queue #7",
            guildIconUrl: null,
            teams: [],
          }),
        }),
      );

      expect(lastPersistedState(storagePutSpy).activeSeries?.queue).toEqual({ guildId: "guild-1", queueNumber: 7 });
    });

    it("retires active series metadata when nudging with ended event", async () => {
      const persistedSeriesGroupOverrides = [
        { matchIds: ["match-1"], titleOverride: "Custom Label", subtitleOverride: null },
      ];
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          activeSeries: anActiveSeries({
            title: "Dog Crew",
            subtitle: "Queue #8018",
            matchIds: ["match-1"],
          }),
          seriesGroupOverrides: persistedSeriesGroupOverrides,
        }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify({ type: "ended" }) }),
      );

      expect(response.status).toBe(200);

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toBeUndefined();
      expect(persisted.completedSeries).toEqual([
        expect.objectContaining({
          title: "Dog Crew",
          subtitle: "Queue #8018",
          isActive: false,
          matchIds: ["match-1"],
        }),
      ]);
      expect(persisted.seriesGroupOverrides).toEqual(persistedSeriesGroupOverrides);
      expect(storageSetAlarmSpy).toHaveBeenCalledWith(Date.now());
    });

    it("retires the active series to history when tracked player is subbed out", async () => {
      const persistedSeriesGroupOverrides = [
        { matchIds: ["match-1"], titleOverride: "Custom Label", subtitleOverride: null },
      ];
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          gamertag: "GT1",
          activeSeries: anActiveSeries({
            teams: [
              {
                id: 0,
                name: "Eagle",
                players: [{ discordId: "discord-1", discordName: "PlayerOne", gamertag: "GT1", xboxId: "xuid-1" }],
              },
            ],
            matchIds: ["match-1"],
          }),
          seriesGroupOverrides: persistedSeriesGroupOverrides,
        }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(aSubstitutionPayload()) }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toBeUndefined();
      expect(persisted.completedSeries).toEqual([
        expect.objectContaining({ title: "Guilty Spark", subtitle: "Queue #1", isActive: false }),
      ]);
      expect(persisted.seriesGroupOverrides).toEqual(persistedSeriesGroupOverrides);
    });

    it("replaces the retired series' matches with the NeatQueue series matches when nudging with ended event", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          activeSeries: anActiveSeries({ title: "Dog Crew", subtitle: "Queue #8018", matchIds: ["match-1"] }),
        }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          body: JSON.stringify({ type: "ended", matchIds: ["match-1", "match-2", "match-3"] }),
        }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toBeUndefined();
      expect(persisted.completedSeries).toEqual([
        expect.objectContaining({
          title: "Dog Crew",
          subtitle: "Queue #8018",
          isActive: false,
          matchIds: ["match-1", "match-2", "match-3"],
        }),
      ]);
    });

    it("keeps the attached matches when the ended event has no NeatQueue series matches", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          activeSeries: anActiveSeries({ matchIds: ["match-1"] }),
        }),
      );

      await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify({ type: "ended", matchIds: [] }) }),
      );

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.completedSeries?.[0]?.matchIds).toEqual(["match-1"]);
    });

    it("resumes completed series and applies substitution when tracked player is subbed in", async () => {
      const completedSeries: ActiveSeries = {
        ...anActiveSeries(),
        isActive: false,
        plannedMaps: [{ mode: "Slayer", map: "Live Fire" }],
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [{ discordId: "discord-1", discordName: "PlayerOne", gamertag: "GT1", xboxId: "xuid-1" }],
          },
        ],
      };

      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          gamertag: "GT3",
          completedSeries: [completedSeries],
        }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(aSubstitutionPayload()) }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.teams[0]?.players[0]?.gamertag).toBe("GT3");
      expect(persisted.activeSeries?.plannedMaps).toBeUndefined();
      expect(persisted.completedSeries).toHaveLength(0);
    });

    it("creates a new minimal active series when tracked player is subbed in with no completed series", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          gamertag: "GT3",
          completedSeries: [],
        }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(aSubstitutionPayload()) }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries).toMatchObject({
        title: "Series",
        subtitle: null,
        guildIconUrl: null,
        teams: [],
        matchIds: [],
        isActive: true,
      });
      expect(persisted.completedSeries).toHaveLength(0);
    });

    it("resumes completed series when tracked player is subbed in by xboxId and gamertag is null", async () => {
      const completedSeries: ActiveSeries = {
        ...anActiveSeries(),
        isActive: false,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [{ discordId: "discord-1", discordName: "PlayerOne", gamertag: null, xboxId: "xuid-1" }],
          },
        ],
      };
      const payloadWithNullGamertags: SeriesSubstitutedPayload = {
        type: "substituted",
        teamId: 0,
        playerOut: {
          discordId: "discord-1",
          discordName: "PlayerOne",
          gamertag: null,
          xboxId: "xuid-1",
        },
        playerIn: {
          discordId: "discord-3",
          discordName: "PlayerThree",
          gamertag: null,
          xboxId: "xuid-3",
        },
      };

      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          xuid: "xuid-3",
          gamertag: "TrackedPlayer",
          completedSeries: [completedSeries],
        }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(payloadWithNullGamertags) }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.teams[0]?.players[0]?.xboxId).toBe("xuid-3");
      expect(persisted.completedSeries).toHaveLength(0);
    });

    it("updates active team roster when tracked player is neither subbed in nor subbed out", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          gamertag: "GTX",
          activeSeries: anActiveSeries({
            teams: [
              {
                id: 0,
                name: "Eagle",
                players: [{ discordId: "discord-1", discordName: "PlayerOne", gamertag: "GT1", xboxId: "xuid-1" }],
              },
            ],
          }),
        }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(aSubstitutionPayload()) }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.teams[0]?.players[0]?.gamertag).toBe("GT3");
    });

    it("updates active team roster by xboxId when player gamertag is null", async () => {
      const payloadWithNullGamertags: SeriesSubstitutedPayload = {
        type: "substituted",
        teamId: 0,
        playerOut: {
          discordId: "discord-1",
          discordName: "PlayerOne",
          gamertag: null,
          xboxId: "xuid-1",
        },
        playerIn: {
          discordId: "discord-3",
          discordName: "PlayerThree",
          gamertag: null,
          xboxId: "xuid-3",
        },
      };

      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          gamertag: "GTX",
          activeSeries: anActiveSeries({
            teams: [
              {
                id: 0,
                name: "Eagle",
                players: [{ discordId: "discord-1", discordName: "PlayerOne", gamertag: null, xboxId: "xuid-1" }],
              },
            ],
          }),
        }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(payloadWithNullGamertags) }),
      );

      expect(response.status).toBe(200);
      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.teams[0]?.players[0]?.xboxId).toBe("xuid-3");
    });

    it("retires existing series metadata instead of discarding it when starting a new one via nudge", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          activeSeries: anActiveSeries({ title: "Old Queue", matchIds: ["stale-match-id"] }),
        }),
      );

      const response = await individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(aSeriesPayload()) }),
      );

      expect(response.status).toBe(200);

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.completedSeries).toEqual([
        expect.objectContaining({ title: "Old Queue", matchIds: ["stale-match-id"], isActive: false }),
      ]);
      expect(persisted.activeSeries).toMatchObject({ title: "Guilty Spark", matchIds: [], isActive: true });
    });
  });

  describe("toViewState() series metadata", () => {
    const makeSeriesMatches = (
      ids: string[],
    ): {
      matchIds: string[];
      selectedMatchIds: string[];
      discoveredMatches: Record<string, ReturnType<typeof aFakeIndividualTrackerMatchSummaryWith>>;
    } => ({
      matchIds: ids,
      selectedMatchIds: ids,
      discoveredMatches: Object.fromEntries(
        ids.map((id) => [
          id,
          aFakeIndividualTrackerMatchSummaryWith({ matchId: id, teamRosterSignature: "sig-a:sig-b" }),
        ]),
      ),
    });

    it("applies activeSeries title, subtitle, guildIconUrl, and teams to the matching series group", async () => {
      const ids = ["match-nq-1", "match-nq-2"];
      const teams = [
        {
          id: 0,
          name: "Eagle",
          players: [{ discordId: "d-1", discordName: "Alice", gamertag: "AliceGT", xboxId: "x-1" }],
        },
        { id: 1, name: "Cobra", players: [{ discordId: "d-2", discordName: "Bob", gamertag: "BobGT", xboxId: "x-2" }] },
      ];
      const activeSeries: ActiveSeries = {
        title: "Guilty Spark",
        subtitle: "Queue #5",
        guildIconUrl: "https://cdn.discordapp.com/icons/guild-id/icon.webp",
        matchIds: ids,
        teams,
        startedAt: new Date().toISOString(),
        isActive: true,
      };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          ...makeSeriesMatches(ids),
          activeSeries,
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));

      expect(response.status).toBe(200);
      const body = await response.json<{
        state: { series: { title: string; subtitle: string; guildIconUrl: string | null; teams?: typeof teams }[] };
      }>();
      const [group] = body.state.series;
      expect(group).toBeDefined();
      expect(group?.title).toBe("Guilty Spark");
      expect(group?.subtitle).toBe("Queue #5");
      expect(group?.guildIconUrl).toBe("https://cdn.discordapp.com/icons/guild-id/icon.webp");
      expect(group?.teams).toEqual(teams);
    });

    it("includes active and past planned maps in their series groups", async () => {
      const activeMaps = [{ mode: "Slayer", map: "Live Fire" }];
      const pastMaps = [{ mode: "FFA Slayer", map: "Recharge" }];
      const activeIds = ["match-active-1", "match-active-2"];
      const pastIds = ["match-past-1", "match-past-2"];
      const seriesMatches = makeSeriesMatches([...activeIds, ...pastIds]);
      for (const matchId of pastIds) {
        seriesMatches.discoveredMatches[matchId] = aFakeIndividualTrackerMatchSummaryWith({
          matchId,
          teamRosterSignature: "sig-past-a:sig-past-b",
        });
      }
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          ...seriesMatches,
          activeSeries: {
            title: "Current",
            subtitle: null,
            guildIconUrl: null,
            teams: [],
            matchIds: activeIds,
            startedAt: new Date().toISOString(),
            isActive: true,
            plannedMaps: activeMaps,
          },
          completedSeries: [
            {
              title: "Past",
              subtitle: null,
              guildIconUrl: null,
              teams: [],
              matchIds: pastIds,
              startedAt: new Date().toISOString(),
              isActive: false,
              plannedMaps: pastMaps,
            },
          ],
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body: {
        state: {
          series: { plannedMaps?: typeof activeMaps }[];
          activeSeriesContext?: { plannedMaps?: typeof activeMaps };
        };
      } = await response.json();

      expect(body.state.activeSeriesContext?.plannedMaps).toEqual(activeMaps);
      expect(body.state.series[0]?.plannedMaps).toEqual(activeMaps);
      expect(body.state.series[1]?.plannedMaps).toEqual(pastMaps);
    });

    it("surfaces an active series group when only one active-series match is currently linked", async () => {
      const ids = ["match-active-1"];
      const activeSeries: ActiveSeries = {
        title: "Queue Live",
        subtitle: "Queue #8",
        guildIconUrl: null,
        matchIds: ids,
        teams: [],
        startedAt: "2026-07-17T09:23:30.659Z",
        isActive: true,
      };

      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          ...makeSeriesMatches(ids),
          activeSeries,
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));

      expect(response.status).toBe(200);
      const body = await response.json<{
        state: {
          hasActiveSeries: boolean;
          activeSeriesContext?: { startedAt?: string };
          series: { title: string; subtitle: string; matchIds: string[]; score: string }[];
        };
      }>();

      expect(body.state.hasActiveSeries).toBe(true);
      expect(body.state.activeSeriesContext?.startedAt).toBe("2026-07-17T09:23:30.659Z");
      expect(body.state.series).toHaveLength(1);
      expect(body.state.series[0]).toMatchObject({
        title: "Queue Live",
        subtitle: "Queue #8",
        matchIds: ["match-active-1"],
        score: "0:0",
      });
    });

    it("computes the series score by roster identity when a team swaps sides mid-series", async () => {
      const ids = ["match-1", "match-2"];
      const teams = [
        {
          id: 0,
          name: "Eagle",
          players: [
            { discordId: null, discordName: null, gamertag: "Alpha", xboxId: "1111111111" },
            { discordId: null, discordName: null, gamertag: "Bravo", xboxId: "2222222222" },
          ],
        },
        {
          id: 1,
          name: "Cobra",
          players: [
            { discordId: null, discordName: null, gamertag: "Charlie", xboxId: "3333333333" },
            { discordId: null, discordName: null, gamertag: "Delta", xboxId: "4444444444" },
          ],
        },
      ];
      const activeSeries: ActiveSeries = {
        title: "Guilty Spark",
        subtitle: "Queue #5",
        guildIconUrl: null,
        matchIds: ids,
        teams,
        startedAt: new Date().toISOString(),
        isActive: true,
      };

      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ids,
          selectedMatchIds: ids,
          discoveredMatches: {
            "match-1": aFakeIndividualTrackerMatchSummaryWith({
              matchId: "match-1",
              mapAssetId: "map-a",
              teamRosterSignature: "0:1111111111,2222222222|1:3333333333,4444444444",
              teamOutcomes: [2, 3],
            }),
            // Same two rosters, but sides have swapped
            "match-2": aFakeIndividualTrackerMatchSummaryWith({
              matchId: "match-2",
              mapAssetId: "map-b",
              teamRosterSignature: "0:3333333333,4444444444|1:1111111111,2222222222",
              teamOutcomes: [2, 3],
            }),
          },
          activeSeries,
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));

      expect(response.status).toBe(200);
      const body = await response.json<{ state: { series: { score: string }[] } }>();
      // Eagle won match-1 (as TeamId 0), then played as TeamId 1 and lost match-2 -> 1 win.
      // Cobra lost match-1, then won match-2 (now on TeamId 0) -> 1 win. A raw TeamId-indexed
      // count would incorrectly report "2:0".
      expect(body.state.series[0]?.score).toBe("1:1");
    });

    it("orients a pre-substitution match by roster overlap when computing the series score", async () => {
      const ids = ["match-1", "match-2"];
      const activeSeries: ActiveSeries = {
        title: "Guilty Spark",
        subtitle: "Queue #5",
        guildIconUrl: null,
        matchIds: ids,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [
              { discordId: null, discordName: null, gamertag: "Alpha", xboxId: "1111111111" },
              { discordId: null, discordName: null, gamertag: "Sub", xboxId: "5555555555" },
            ],
          },
          {
            id: 1,
            name: "Cobra",
            players: [
              { discordId: null, discordName: null, gamertag: "Charlie", xboxId: "3333333333" },
              { discordId: null, discordName: null, gamertag: "Delta", xboxId: "4444444444" },
            ],
          },
        ],
        startedAt: new Date().toISOString(),
        isActive: true,
      };

      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ids,
          selectedMatchIds: ids,
          discoveredMatches: {
            // Played before Bravo was subbed out, with Eagle on TeamId 1
            "match-1": aFakeIndividualTrackerMatchSummaryWith({
              matchId: "match-1",
              mapAssetId: "map-a",
              teamRosterSignature: "0:3333333333,4444444444|1:1111111111,2222222222",
              teamOutcomes: [3, 2],
            }),
            "match-2": aFakeIndividualTrackerMatchSummaryWith({
              matchId: "match-2",
              mapAssetId: "map-b",
              teamRosterSignature: "0:1111111111,5555555555|1:3333333333,4444444444",
              teamOutcomes: [2, 3],
            }),
          },
          activeSeries,
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));

      const body = await response.json<{ state: { series: { score: string }[] } }>();
      expect(body.state.series[0]?.score).toBe("2:0");
    });

    it("applies completedSeries metadata to a matching group after the series ends", async () => {
      const ids = ["match-c-1", "match-c-2"];
      const completedSeries: ActiveSeries = {
        title: "Completed Queue",
        subtitle: "Queue #3",
        guildIconUrl: null,
        matchIds: ids,
        teams: [],
        startedAt: new Date().toISOString(),
        isActive: false,
      };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          ...makeSeriesMatches(ids),
          completedSeries: [completedSeries],
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));

      expect(response.status).toBe(200);
      const body = await response.json<{ state: { series: { title: string; subtitle: string }[] } }>();
      const [group] = body.state.series;
      expect(group?.title).toBe("Completed Queue");
      expect(group?.subtitle).toBe("Queue #3");
    });

    it("gives activeSeries ownership of overlapping matchIds", async () => {
      const ids = ["match-overlap-1", "match-overlap-2"];
      const completedSeries: ActiveSeries = {
        title: "Old Queue",
        subtitle: "Queue #1",
        guildIconUrl: null,
        matchIds: ids,
        teams: [],
        startedAt: new Date().toISOString(),
        isActive: false,
      };
      const activeSeries: ActiveSeries = {
        title: "New Queue",
        subtitle: "Queue #2",
        guildIconUrl: null,
        matchIds: ids,
        teams: [],
        startedAt: new Date().toISOString(),
        isActive: true,
      };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          ...makeSeriesMatches(ids),
          activeSeries,
          completedSeries: [completedSeries],
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));

      expect(response.status).toBe(200);
      const body = await response.json<{
        state: { series: { title: string; subtitle: string; matchIds: string[] }[] };
      }>();
      const [group] = body.state.series;
      expect(group?.title).toBe("New Queue");
      expect(group?.subtitle).toBe("Queue #2");
      expect(group?.matchIds).toEqual(ids);
      expect(body.state.series).toHaveLength(1);
    });

    it("gives newer completed contexts ownership of overlapping matchIds", async () => {
      const ids = ["match-older-1", "match-shared", "match-newer-1"];
      const olderSeries: ActiveSeries = {
        title: "Older Queue",
        subtitle: "Queue #1",
        guildIconUrl: null,
        matchIds: ["match-older-1", "match-shared"],
        teams: [],
        startedAt: "2024-11-26T10:00:00.000Z",
        isActive: false,
      };
      const newerSeries: ActiveSeries = {
        title: "Newer Queue",
        subtitle: "Queue #2",
        guildIconUrl: null,
        matchIds: ["match-shared", "match-newer-1"],
        teams: [],
        startedAt: "2024-11-26T11:00:00.000Z",
        isActive: false,
      };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          ...makeSeriesMatches(ids),
          completedSeries: [olderSeries, newerSeries],
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body = await response.json<{ state: { series: { title: string; matchIds: string[] }[] } }>();

      expect(body.state.series).toHaveLength(2);
      expect(body.state.series).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ title: "Newer Queue", matchIds: ["match-shared", "match-newer-1"] }),
          expect.objectContaining({ title: "Older Queue", matchIds: ["match-older-1"] }),
        ]),
      );
    });

    it("preserves unclaimed auto-group matches after a completed context claims part of the group", async () => {
      const ids = ["match-claimed", "match-unclaimed-1", "match-unclaimed-2"];
      const completedSeries: ActiveSeries = {
        title: "Completed Queue",
        subtitle: "Queue #3",
        guildIconUrl: null,
        matchIds: ["match-claimed"],
        teams: [],
        startedAt: new Date().toISOString(),
        isActive: false,
      };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          ...makeSeriesMatches(ids),
          completedSeries: [completedSeries],
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body = await response.json<{ state: { series: { title: string; matchIds: string[] }[] } }>();

      expect(body.state.series).toHaveLength(2);
      expect(body.state.series).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ title: "Completed Queue", matchIds: ["match-claimed"] }),
          expect.objectContaining({ matchIds: ["match-unclaimed-1", "match-unclaimed-2"] }),
        ]),
      );
    });

    it("uses computed default subtitle when activeSeries subtitle is null", async () => {
      const ids = ["match-sub-1", "match-sub-2"];
      const activeSeries: ActiveSeries = {
        title: "Eagle vs Cobra",
        subtitle: null,
        guildIconUrl: null,
        matchIds: ids,
        teams: [],
        startedAt: new Date().toISOString(),
        isActive: true,
      };
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({ ...makeSeriesMatches(ids), activeSeries }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));

      expect(response.status).toBe(200);
      const body = await response.json<{ state: { series: { subtitle: string }[] } }>();
      const [group] = body.state.series;
      expect(group?.subtitle).toBe("Best of 1");
    });

    it("falls back to computed defaults when no activeSeries or completedSeries set", async () => {
      const ids = ["match-default-1", "match-default-2"];
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ ...makeSeriesMatches(ids) }));

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));

      expect(response.status).toBe(200);
      const body = await response.json<{ state: { series: { title: string; guildIconUrl: string | null }[] } }>();
      const [group] = body.state.series;
      expect(group?.title).toBe("Eagle vs Cobra");
      expect(group?.guildIconUrl).toBeNull();
    });
  });

  describe("handleEditSeries()", () => {
    const editSeriesRequest = (body: object): Request =>
      new Request("http://do/edit-series", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    const anActiveSeries = (): ActiveSeries => ({
      title: "Original Title",
      subtitle: "Original Subtitle",
      guildIconUrl: null,
      teams: [],
      matchIds: ["match-1", "match-2"],
      startedAt: "2024-11-26T11:00:00.000Z",
      isActive: true,
    });

    it("returns 409 when no state exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await individualTrackerDO.fetch(editSeriesRequest({ titleOverride: "New Title" }));

      expect(response.status).toBe(409);
    });

    it("returns 409 when no active series exists", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());

      const response = await individualTrackerDO.fetch(editSeriesRequest({ titleOverride: "New Title" }));

      expect(response.status).toBe(409);
    });

    it("updates title in-place and preserves matchIds and startedAt", async () => {
      const activeSeries = anActiveSeries();
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ activeSeries }));

      const response = await individualTrackerDO.fetch(editSeriesRequest({ titleOverride: "Updated Title" }));

      expect(response.status).toBe(200);
      const result = await response.json<{ success: boolean }>();
      expect(result.success).toBe(true);

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.title).toBe("Updated Title");
      expect(persisted.activeSeries?.subtitle).toBe("Original Subtitle");
      expect(persisted.activeSeries?.matchIds).toEqual(["match-1", "match-2"]);
      expect(persisted.activeSeries?.startedAt).toBe("2024-11-26T11:00:00.000Z");
    });

    it("updates subtitle including null in-place", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ activeSeries: anActiveSeries() }));

      await individualTrackerDO.fetch(editSeriesRequest({ subtitleOverride: null }));

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.subtitle).toBeNull();
    });

    it("resets title to default when titleOverride is null", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ activeSeries: anActiveSeries() }));

      await individualTrackerDO.fetch(editSeriesRequest({ titleOverride: null }));

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.title).toBe("Eagle vs Cobra");
    });

    it("returns 400 for malformed JSON body", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ activeSeries: anActiveSeries() }));

      const response = await individualTrackerDO.fetch(
        new Request("http://do/edit-series", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: "not-valid-json",
        }),
      );

      expect(response.status).toBe(400);
    });

    it("returns 400 when teams is not an array", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ activeSeries: anActiveSeries() }));

      const response = await individualTrackerDO.fetch(
        new Request("http://do/edit-series", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ teams: "not-an-array" }),
        }),
      );

      expect(response.status).toBe(400);
    });

    it("rejects followed team name overrides for a manual series", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ activeSeries: anActiveSeries() }));

      const response = await individualTrackerDO.fetch(editSeriesRequest({ teamNames: [{ id: 0, name: "Custom" }] }));

      expect(response.status).toBe(400);
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("rejects followed team color overrides for a manual series", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ activeSeries: anActiveSeries() }));

      const response = await individualTrackerDO.fetch(editSeriesRequest({ teamColors: [{ id: 0, color: "mint" }] }));

      expect(response.status).toBe(400);
      expect(storagePutSpy).not.toHaveBeenCalled();
    });

    it("remaps teams in-place with null discord fields", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ activeSeries: anActiveSeries() }));

      await individualTrackerDO.fetch(
        editSeriesRequest({
          teams: [
            { name: "Team A", members: ["Player1", "Player2"] },
            { name: "Team B", members: ["Player3"] },
          ],
        }),
      );

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.teams).toEqual([
        {
          id: 0,
          name: "Team A",
          players: [
            { discordId: null, discordName: null, gamertag: "Player1", xboxId: null },
            { discordId: null, discordName: null, gamertag: "Player2", xboxId: null },
          ],
        },
        {
          id: 1,
          name: "Team B",
          players: [{ discordId: null, discordName: null, gamertag: "Player3", xboxId: null }],
        },
      ]);
    });

    it.each([
      { oldIds: ["111"], members: ["Alpha"], preserve: true },
      { oldIds: ["111"], members: ["Beta"], preserve: true },
      { oldIds: [null], members: ["Alpha"], preserve: false },
      { oldIds: ["222"], members: ["Alpha"], preserve: false },
      { oldIds: ["111", "111"], members: ["Beta"], preserve: false },
      { oldIds: ["111"], members: ["Alpha", "Beta"], preserve: false },
    ])(
      "preserves captures only for unique XUIDs with previous IDs $oldIds and members $members",
      async ({ oldIds, members, preserve }) => {
        expect.assertions(3);
        const userService = services.haloService.withUserClient(ownerClient);
        vi.spyOn(services.haloService, "withUserClient").mockReturnValue(userService);
        vi.spyOn(userService, "getUserByGamertag").mockImplementation(async (gamertag) =>
          Promise.resolve({ xuid: "111", gamertag }),
        );
        vi.spyOn(userService, "getRankedArenaCsrs").mockResolvedValue(new Map());
        vi.spyOn(userService, "getPlayersEsras").mockResolvedValue(
          new Map([["111", { esra: 1700, lastRankedGamePlayed: "2024-11-26T12:00:00.000Z" }]]),
        );
        const previous = oldIds.map((xboxId) => ({
          discordId: "discord",
          discordName: "Name",
          gamertag: "Alpha",
          xboxId,
          currentRank: 1234,
          currentRankSubTier: null,
          esra: null,
        }));
        storageGetSpy.mockResolvedValue(
          aFakeIndividualTrackerInternalStateWith({
            activeSeries: { ...anActiveSeries(), teams: [{ id: 0, name: "A", players: previous }] },
          }),
        );

        await individualTrackerDO.fetch(editSeriesRequest({ teams: [{ name: "A", members }] }));
        const player = lastPersistedState(storagePutSpy).activeSeries?.teams[0]?.players[0];
        if (preserve) {
          expect(player).toEqual(Preconditions.checkExists(previous[0]));
          expect(player).not.toHaveProperty("lastRankedGamePlayed");
          expect(player).not.toHaveProperty("currentRankTier");
        } else {
          expect(player).toMatchObject({ xboxId: "111", currentRank: null, esra: 1700 });
          expect(player?.lastRankedGamePlayed).toBe("2024-11-26T12:00:00.000Z");
          expect(player?.gamertag).toBe(members[0]);
        }
      },
    );

    it("broadcasts view state after edit", async () => {
      const webSocketAdapter = aFakeWebSocketHibernationAdapter();
      const do2 = new IndividualTrackerDO(mockState, env, () => services, webSocketAdapter);
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ activeSeries: anActiveSeries() }));

      await do2.fetch(editSeriesRequest({ titleOverride: "Broadcast Test" }));

      expect(webSocketAdapter.broadcasts).toHaveLength(1);
    });
  });

  describe("handleResumeSeries()", () => {
    const aCompletedSeries = (overrides: Partial<ActiveSeries> = {}): ActiveSeries => ({
      title: "Completed Series",
      subtitle: "Best of 5",
      guildIconUrl: null,
      teams: [],
      matchIds: ["match-old-1", "match-old-2"],
      startedAt: "2024-11-26T10:00:00.000Z",
      isActive: false,
      ...overrides,
    });

    it("returns 422 when no state exists", async () => {
      storageGetSpy.mockResolvedValue(null);

      const response = await individualTrackerDO.fetch(new Request("http://do/resume-series", { method: "POST" }));

      expect(response.status).toBe(422);
    });

    it("returns 409 when an active series already exists", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          activeSeries: {
            title: "Active",
            subtitle: null,
            guildIconUrl: null,
            teams: [],
            matchIds: [],
            startedAt: new Date().toISOString(),
            isActive: true,
          },
          completedSeries: [aCompletedSeries()],
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/resume-series", { method: "POST" }));

      expect(response.status).toBe(409);
    });

    it("returns 422 when no completed series exists", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());

      const response = await individualTrackerDO.fetch(new Request("http://do/resume-series", { method: "POST" }));

      expect(response.status).toBe(422);
    });

    it("restores the last completed series as active, preserves matchIds and startedAt, removes it from completedSeries", async () => {
      const older = aCompletedSeries({ title: "Older Series", startedAt: "2024-11-26T09:00:00.000Z" });
      const latest = aCompletedSeries({ title: "Latest Series", matchIds: ["m1", "m2"] });
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith({ completedSeries: [older, latest] }));

      const response = await individualTrackerDO.fetch(new Request("http://do/resume-series", { method: "POST" }));

      expect(response.status).toBe(200);
      const result = await response.json<{ success: boolean }>();
      expect(result.success).toBe(true);

      const persisted = lastPersistedState(storagePutSpy);
      expect(persisted.activeSeries?.title).toBe("Latest Series");
      expect(persisted.activeSeries?.isActive).toBe(true);
      expect(persisted.activeSeries?.matchIds).toEqual(["m1", "m2"]);
      expect(persisted.activeSeries?.startedAt).toBe(latest.startedAt);
      expect(persisted.completedSeries).toHaveLength(1);
      expect(persisted.completedSeries?.[0]?.title).toBe("Older Series");
    });

    it("broadcasts view state after resume", async () => {
      const webSocketAdapter = aFakeWebSocketHibernationAdapter();
      const do2 = new IndividualTrackerDO(mockState, env, () => services, webSocketAdapter);
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({ completedSeries: [aCompletedSeries()] }),
      );

      await do2.fetch(new Request("http://do/resume-series", { method: "POST" }));

      expect(webSocketAdapter.broadcasts).toHaveLength(1);
    });
  });

  describe("toViewState() hasActiveSeries and hasRecentCompletedSeries", () => {
    it("hasActiveSeries is true when activeSeries is set", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          activeSeries: {
            title: "T",
            subtitle: null,
            guildIconUrl: null,
            teams: [],
            matchIds: [],
            startedAt: new Date().toISOString(),
            isActive: true,
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body = await response.json<{ state: { hasActiveSeries: boolean } }>();

      expect(body.state.hasActiveSeries).toBe(true);
    });

    it("hasActiveSeries is false when no activeSeries", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body = await response.json<{ state: { hasActiveSeries: boolean } }>();

      expect(body.state.hasActiveSeries).toBe(false);
    });

    it("hasRecentCompletedSeries is true when the last match is in the last completedSeries", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              startTime: "2024-11-26T11:00:00.000Z",
            }),
            m2: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m2",
              startTime: "2024-11-26T12:00:00.000Z",
            }),
          },
          completedSeries: [
            {
              title: "Done",
              subtitle: null,
              guildIconUrl: null,
              teams: [],
              matchIds: ["m1", "m2"],
              startedAt: "2024-11-26T11:00:00.000Z",
              isActive: false,
            },
          ],
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body = await response.json<{ state: { hasRecentCompletedSeries: boolean } }>();

      expect(body.state.hasRecentCompletedSeries).toBe(true);
    });

    it("hasRecentCompletedSeries is false when the last match is NOT in the last completedSeries", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2"],
          selectedMatchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m1",
              startTime: "2024-11-26T11:00:00.000Z",
            }),
            m2: aFakeIndividualTrackerMatchSummaryWith({
              matchId: "m2",
              startTime: "2024-11-26T12:00:00.000Z",
            }),
          },
          completedSeries: [
            {
              title: "Done",
              subtitle: null,
              guildIconUrl: null,
              teams: [],
              matchIds: ["m1"],
              startedAt: "2024-11-26T11:00:00.000Z",
              isActive: false,
            },
          ],
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body = await response.json<{ state: { hasRecentCompletedSeries: boolean } }>();

      expect(body.state.hasRecentCompletedSeries).toBe(false);
    });

    it("hasRecentCompletedSeries is false when post-series matches exist but are deselected", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          matchIds: ["m1", "m2", "m3"],
          selectedMatchIds: ["m1", "m2"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m1", startTime: "2024-11-26T11:00:00.000Z" }),
            m2: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m2", startTime: "2024-11-26T12:00:00.000Z" }),
            m3: aFakeIndividualTrackerMatchSummaryWith({ matchId: "m3", startTime: "2024-11-26T13:00:00.000Z" }),
          },
          completedSeries: [
            {
              title: "Done",
              subtitle: null,
              guildIconUrl: null,
              teams: [],
              matchIds: ["m1", "m2"],
              startedAt: "2024-11-26T11:00:00.000Z",
              isActive: false,
            },
          ],
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body = await response.json<{ state: { hasRecentCompletedSeries: boolean } }>();

      expect(body.state.hasRecentCompletedSeries).toBe(false);
    });

    it("activeSeriesContext is present with correct data when activeSeries exists", async () => {
      const teams = [
        { id: 0, name: "Eagle", players: [{ discordId: null, discordName: null, gamertag: "GT1", xboxId: null }] },
      ];
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          activeSeries: {
            title: "Active Title",
            subtitle: "Active Sub",
            guildIconUrl: null,
            teams,
            matchIds: [],
            startedAt: new Date().toISOString(),
            isActive: true,
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body = await response.json<{ state: { activeSeriesContext?: ActiveSeriesContext } }>();

      expect(body.state.activeSeriesContext).toBeDefined();
      expect(body.state.activeSeriesContext?.title).toBe("Active Title");
      expect(body.state.activeSeriesContext?.subtitle).toBe("Active Sub");
      expect(body.state.activeSeriesContext?.teams).toEqual(teams);
    });

    it("activeSeriesContext is absent when no activeSeries", async () => {
      storageGetSpy.mockResolvedValue(aFakeIndividualTrackerInternalStateWith());

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body = await response.json<{ state: { activeSeriesContext?: ActiveSeriesContext } }>();

      expect(body.state.activeSeriesContext).toBeUndefined();
    });

    it("hasRecentCompletedSeries is false when activeSeries is set even if last match is in completedSeries", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          activeSeries: {
            title: "Active",
            subtitle: null,
            guildIconUrl: null,
            teams: [],
            matchIds: ["m-active"],
            startedAt: new Date().toISOString(),
            isActive: true,
          },
          completedSeries: [
            {
              title: "Completed",
              subtitle: null,
              guildIconUrl: null,
              teams: [],
              matchIds: ["m1"],
              startedAt: "2024-11-26T10:00:00.000Z",
              isActive: false,
            },
          ],
          matchIds: ["m1"],
          discoveredMatches: {
            m1: aFakeIndividualTrackerMatchSummaryWith({ startTime: "2024-11-26T10:05:00.000Z" }),
          },
        }),
      );

      const response = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      const body = await response.json<{ state: { hasRecentCompletedSeries: boolean } }>();

      expect(body.state.hasRecentCompletedSeries).toBe(false);
    });
  });

  describe("write serialization", () => {
    it("serializes a nudge behind an in-flight alarm poll instead of racing its state write", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({ status: "active", matchIds: [], discoveredMatches: {} }),
      );

      let releasePoll!: () => void;
      const pollGate = new Promise<void>((resolve) => {
        releasePoll = resolve;
      });
      ownerClient.getPlayerMatches.mockImplementation(async () => {
        await pollGate;
        return [];
      });

      const alarmPromise = individualTrackerDO.alarm();
      const nudgePayload: SeriesStartedPayload = {
        type: "started",
        title: "Guilty Spark",
        subtitle: "Queue #1",
        guildIconUrl: null,
        teams: [],
      };
      const nudgePromise = individualTrackerDO.fetch(
        new Request("http://do/nudge", { method: "POST", body: JSON.stringify(nudgePayload) }),
      );

      // Flush pending microtasks so both calls reach their first await point (the alarm's gated
      // getPlayerMatches call; the nudge queued behind the alarm's still-unresolved write lock).
      await vi.advanceTimersByTimeAsync(0);
      expect(storagePutSpy).not.toHaveBeenCalled();

      releasePoll();
      await alarmPromise;
      const nudgeResponse = await nudgePromise;

      expect(nudgeResponse.status).toBe(200);
      expect(storagePutSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      // The nudge was queued behind the poll, so its write (carrying activeSeries) is the final
      // persisted state - if the two had raced instead, the poll's stale-state write could have
      // landed last and silently discarded the nudge's activeSeries.
      const finalState = lastPersistedState(storagePutSpy);
      expect(finalState.activeSeries).toBeDefined();
    });

    it("does not block a read-only view-state fetch behind an in-flight alarm poll", async () => {
      storageGetSpy.mockResolvedValue(
        aFakeIndividualTrackerInternalStateWith({
          status: "active",
          matchIds: [],
          discoveredMatches: {},
          // Matches getPreSeriesPlayerInfoCacheKey's result for an empty matchIds/lastSeenMatchId
          // state, so the pre-series-player-info cache is a hit and view-state genuinely does not
          // need to persist anything (a cache miss legitimately queues behind the write lock, since
          // it re-reads fresh state before writing to avoid clobbering a concurrent alarm/nudge).
          preSeriesPlayerInfoLatestMatchId: null,
        }),
      );

      let releasePoll!: () => void;
      const pollGate = new Promise<void>((resolve) => {
        releasePoll = resolve;
      });
      ownerClient.getPlayerMatches.mockImplementation(async () => {
        await pollGate;
        return [];
      });

      const alarmPromise = individualTrackerDO.alarm();
      await vi.advanceTimersByTimeAsync(0);

      const viewStateResponse = await individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));

      expect(viewStateResponse.status).toBe(200);

      releasePoll();
      await alarmPromise;
    });

    it("merges a view-state cache-miss persist into fresh state instead of clobbering a concurrent alarm write", async () => {
      const trackerState = aFakeIndividualTrackerInternalStateWith({
        status: "active",
        checkCount: 0,
        matchIds: [],
        discoveredMatches: {},
        // Deliberately a cache miss (undefined !== the computed null cache key) so view-state's
        // persist path is exercised.
      });
      storageGetSpy.mockResolvedValue(trackerState);

      let releasePoll!: () => void;
      const pollGate = new Promise<void>((resolve) => {
        releasePoll = resolve;
      });
      ownerClient.getPlayerMatches.mockImplementation(async () => {
        await pollGate;
        return [];
      });

      const alarmPromise = individualTrackerDO.alarm();
      await vi.advanceTimersByTimeAsync(0);

      const viewStatePromise = individualTrackerDO.fetch(new Request("http://do/view-state", { method: "GET" }));
      await vi.advanceTimersByTimeAsync(0);

      releasePoll();
      await alarmPromise;
      const viewStateResponse = await viewStatePromise;

      expect(viewStateResponse.status).toBe(200);
      // Both writes must be present in the final state - the view-state persist re-reads fresh
      // state before writing, so it must not have discarded the alarm's checkCount increment.
      const finalState = lastPersistedState(storagePutSpy);
      expect(finalState.checkCount).toBe(1);
      expect(finalState.preSeriesPlayerInfoLatestMatchId).toBeNull();
    });
  });
});

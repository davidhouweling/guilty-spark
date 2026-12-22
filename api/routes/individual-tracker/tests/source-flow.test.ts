import { describe, expect, it, vi } from "vitest";
import { aFakeMatchStatsWith } from "@guilty-spark/shared/halo/fakes/data";
import { activeSeriesListContract } from "@guilty-spark/shared/contracts/neatqueue/active-series";
import { individualTrackerViewStateContract } from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/management";
import { coreMatchDetailContract } from "@guilty-spark/shared/contracts/stats/detail";
import {
  followNeatQueueContract,
  trackerDirectoryContract,
} from "@guilty-spark/shared/contracts/individual-tracker/follow";
import type { TrackerDirectory } from "@guilty-spark/shared/contracts/individual-tracker/follow";
import { createApiRouter } from "../../../base/router";
import {
  aFakeDurableObjectId,
  aFakeDurableObjectStateWith,
  aFakeDurableObjectStorageWith,
} from "../../../base/fakes/do.fake";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import { IndividualTrackerDO } from "../../../durable-objects/individual-tracker/individual-tracker-do";
import {
  aFakeIndividualTrackerDOWith,
  aFakeIndividualTrackerViewStateWith,
} from "../../../durable-objects/individual-tracker/fakes/individual-tracker-do.fake";
import { UserTrackerDO } from "../../../durable-objects/user-tracker/user-tracker-do";
import { aFakeUserTrackerDOWith } from "../../../durable-objects/user-tracker/fakes/user-tracker-do.fake";
import { aFakeAuthSessionWith } from "../../../services/auth/fakes/data";
import { aFakeIndividualTrackersRow, aFakeLinkedIdentitiesRow } from "../../../services/database/fakes/database.fake";
import { installFakeServicesWith } from "../../../services/fakes/services";
import type { ActiveSeriesForObserver } from "../../../services/neatqueue/types";
import { neatQueueRoutesRegisterHandler } from "../../neatqueue/active-series";
import { matchDetailsRoute } from "../../stats/match-details";
import { userTrackerFollowRoutesRegisterHandler } from "../../user-tracker/follow";
import { individualTrackerRoutesRegisterHandler } from "../individual-tracker";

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

function persistentState(id: string): DurableObjectState {
  const values = new Map<string, unknown>();
  const storage = aFakeDurableObjectStorageWith({
    get: (async (key: string) =>
      await Promise.resolve(structuredClone(values.get(key)))) as DurableObjectStorage["get"],
    put: (async (key: string, value: unknown) => {
      values.set(key, structuredClone(value));
      await Promise.resolve();
    }) as DurableObjectStorage["put"],
    delete: (async (key: string) => await Promise.resolve(values.delete(key))) as DurableObjectStorage["delete"],
  });
  return aFakeDurableObjectStateWith({ id: aFakeDurableObjectId(id), storage });
}

function post(path: string, body: object): Request {
  return new Request(`http://localhost/api/individual-tracker/manage/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("NeatQueue source flow", () => {
  it.each(["completed", "stopped"] as const)(
    "discovers, follows, selects, retains a %s result and removes an owned source",
    async (outcome) => {
      const startedAt = "2026-08-01T10:00:00.000Z";
      const source: ActiveSeriesForObserver = {
        guildId: "123",
        queueNumber: 5,
        seriesContext: { type: "started", title: "Series", subtitle: "Queue #5", guildIconUrl: null, teams: [] },
        snapshot: {
          guildId: "123",
          queueNumber: 5,
          status: "active",
          startedAt,
          lastUpdateTime: startedAt,
          teams: [],
          matchIds: ["match-1"],
          plannedMaps: [],
        },
      };
      const sourceStub = aFakeIndividualTrackerDOWith();
      const playerStub = aFakeIndividualTrackerDOWith({
        viewStateResponse: { state: aFakeIndividualTrackerViewStateWith({ trackerId: "player", gamertag: "Owner" }) },
      });
      const ownerStub = aFakeUserTrackerDOWith();
      const otherStub = aFakeUserTrackerDOWith();
      const env = aFakeEnvWith();
      const individualNamespace = env.INDIVIDUAL_TRACKER_DO;
      const userNamespace = env.USER_TRACKER_DO;
      vi.spyOn(individualNamespace, "idFromName").mockImplementation((name) => aFakeDurableObjectId(name));
      vi.spyOn(individualNamespace, "get").mockImplementation((id) =>
        id.toString() === "owner:player" ? playerStub : sourceStub,
      );
      vi.spyOn(userNamespace, "idFromName").mockImplementation((name) => aFakeDurableObjectId(name));
      vi.spyOn(userNamespace, "get").mockImplementation((id) => (id.toString() === "owner" ? ownerStub : otherStub));
      const services = installFakeServicesWith({ env });
      const tracker = new IndividualTrackerDO(persistentState("source-do"), env, () => services);
      const owner = new UserTrackerDO(persistentState("owner-do"), env, () => services);
      const other = new UserTrackerDO(persistentState("other-do"), env, () => services);
      vi.spyOn(sourceStub, "fetch").mockImplementation(async (input, init) => tracker.fetch(new Request(input, init)));
      Object.assign(sourceStub, { removeSourceTracker: tracker.removeSourceTracker.bind(tracker) });
      for (const [stub, instance] of [
        [ownerStub, owner],
        [otherStub, other],
      ] as const) {
        vi.spyOn(stub, "fetch").mockImplementation(async (input, init) => instance.fetch(new Request(input, init)));
        Object.assign(stub, {
          initializeOwner: instance.initializeOwner.bind(instance),
          addSourceReference: instance.addSourceReference.bind(instance),
          hasSourceReference: instance.hasSourceReference.bind(instance),
          selectSourceReference: instance.selectSourceReference.bind(instance),
          removeSourceReference: instance.removeSourceReference.bind(instance),
          getExplicitSelection: instance.getExplicitSelection.bind(instance),
        });
      }
      const session = vi
        .spyOn(services.authService, "validateSession")
        .mockResolvedValue(aFakeAuthSessionWith({ userId: "owner" }));
      vi.spyOn(services.neatQueueService, "listActiveSeries").mockResolvedValue([source]);
      vi.spyOn(services.neatQueueService, "findActiveSeriesForObserver").mockResolvedValue(source);
      const follower = vi.spyOn(services.liveTrackerService, "updateObserverFollower").mockResolvedValue();
      const stopSource = vi.spyOn(services.liveTrackerService, "stopTracker");
      vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(
        aFakeLinkedIdentitiesRow({ UserId: "owner", Gamertag: "Owner" }),
      );
      vi.spyOn(services.databaseService, "findIndividualTrackersByUserId").mockImplementation(
        async (userId) =>
          await Promise.resolve(
            userId === "owner"
              ? [
                  aFakeIndividualTrackersRow({
                    UserId: "owner",
                    TrackerId: "player",
                    Gamertag: "Owner",
                    Status: "active",
                  }),
                ]
              : [],
          ),
      );
      const botMatchDetails = vi
        .spyOn(services.haloService, "getMatchDetails")
        .mockResolvedValue([aFakeMatchStatsWith({ MatchId: "match-1" })]);
      vi.spyOn(services.haloService, "getMapName").mockResolvedValue("Map");
      vi.spyOn(services.haloService, "getMapThumbnailUrlStrict").mockResolvedValue("https://example.com/map.png");
      const userClient = vi.spyOn(services.userTokenProvider, "getClientForUser");
      const withUserClient = vi.spyOn(services.haloService, "withUserClient");
      const getTracker = vi.spyOn(services.databaseService, "getIndividualTracker");
      const router = createApiRouter();
      neatQueueRoutesRegisterHandler(router, () => services);
      individualTrackerRoutesRegisterHandler(router, () => services);
      userTrackerFollowRoutesRegisterHandler(router, () => services);
      matchDetailsRoute(router, () => services);
      const directory = async (): Promise<TrackerDirectory> =>
        trackerDirectoryContract.fromResponse(await router.fetch(new Request("http://localhost/u/Owner"), env));

      session.mockResolvedValueOnce(null);
      expect((await router.fetch(new Request("http://localhost/api/neatqueue/active-series"), env)).status).toBe(401);
      const discovery = await router.fetch(new Request("http://localhost/api/neatqueue/active-series"), env);
      const [found] = (await activeSeriesListContract.fromResponse(discovery)).series;
      expect(found).toMatchObject({ guildId: "123", queueNumber: 5, trackerStartedAt: startedAt });
      const follow = await router.fetch(post("follow-neatqueue", found ?? {}), env);
      expect(follow.status).toBe(200);
      const { trackerId } = await followNeatQueueContract.fromResponse(follow);
      let view = await directory();
      expect(view.liveTrackerId).toBe("player");
      expect(view.trackers.find((entry) => entry.trackerId === trackerId)).toMatchObject({
        type: "neatqueue",
        gamertag: null,
        matches: [{ matchId: "match-1" }],
      });

      const sourceViewUrl = `http://localhost/api/individual-tracker/${encodeURIComponent(trackerId)}/view`;
      const editSource = (titleOverride: string | null): Request =>
        new Request(`http://localhost/api/individual-tracker/manage/${encodeURIComponent(trackerId)}/series`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ titleOverride }),
        });
      session.mockResolvedValue(aFakeAuthSessionWith({ userId: "other" }));
      expect((await router.fetch(new Request(sourceViewUrl), env)).status).toBe(404);
      expect((await router.fetch(editSource("Other user's title"), env)).status).toBe(404);
      expect((await router.fetch(post("select-neatqueue", { trackerId }), env)).status).toBe(404);
      expect((await router.fetch(post("remove-neatqueue", { trackerId }), env)).status).toBe(404);
      session.mockResolvedValue(aFakeAuthSessionWith({ userId: "owner" }));
      expect((await router.fetch(post("select-neatqueue", { trackerId }), env)).status).toBe(200);
      expect((await directory()).liveTrackerId).toBe(trackerId);

      expect((await router.fetch(editSource("Local title"), env)).status).toBe(200);
      const customized = await router.fetch(new Request(sourceViewUrl), env);
      expect(customized.status).toBe(200);
      expect(await customized.json()).toMatchObject({
        view: { gamertag: null, isLive: true, activeSeriesContext: { title: "Local title" } },
      });
      expect(source.seriesContext.title).toBe("Series");
      expect((await router.fetch(editSource(null), env)).status).toBe(200);
      const reset = await router.fetch(new Request(sourceViewUrl), env);
      expect(await reset.json()).toMatchObject({ view: { activeSeriesContext: { title: "Series" } } });

      botMatchDetails.mockClear();
      const statsUrl = new URL("http://localhost/api/stats/match-core");
      statsUrl.searchParams.set("matchId", "match-1");
      statsUrl.searchParams.set("trackerId", trackerId);
      const stats = await router.fetch(new Request(statsUrl), env);
      expect(stats.status).toBe(200);
      expect(await coreMatchDetailContract.fromResponse(stats)).toMatchObject({ status: "resolved" });
      expect(getTracker).toHaveBeenCalledWith(trackerId);
      expect(botMatchDetails).toHaveBeenCalledExactlyOnceWith(["match-1"]);
      expect(userClient).not.toHaveBeenCalled();
      expect(withUserClient).not.toHaveBeenCalled();

      const terminal = await tracker.fetch(
        new Request("http://do/followed-terminal", {
          method: "POST",
          body: JSON.stringify({ ...source.snapshot, status: outcome, knownResultsIncomplete: false }),
        }),
      );
      expect(await terminal.json()).toEqual({ success: true, applied: true });
      view = await directory();
      expect(view.liveTrackerId).toBe(trackerId);
      expect(view.trackers.find((entry) => entry.trackerId === trackerId)).toMatchObject({
        matches: [{ matchId: "match-1" }],
        series: [{ sourceOutcome: outcome, matchIds: ["match-1"] }],
      });
      expect((await router.fetch(post("remove-neatqueue", { trackerId }), env)).status).toBe(200);
      view = await directory();
      expect(view.liveTrackerId).toBe("player");
      expect(view.trackers.map((entry) => entry.trackerId)).toEqual(["player"]);
      const removedView = await tracker.fetch(new Request("http://do/view-state"));
      expect(await individualTrackerViewStateContract.fromResponse(removedView)).toEqual({ state: null });
      expect(follower).toHaveBeenCalledWith("123", 5, { startedAt, followerId: "source-do" }, "register");
      expect(follower).toHaveBeenCalledWith("123", 5, { startedAt, followerId: "source-do" }, "unregister");
      expect(stopSource).not.toHaveBeenCalled();
    },
  );
});

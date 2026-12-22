import type { AutoRouterType } from "itty-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { mock } from "vitest-mock-extended";
import { startTrackerContract } from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import { aDirectoryWith, aTrackerWith } from "@guilty-spark/shared/contracts/individual-tracker/fakes/follow.fake";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import type {
  DeleteTrackerResponse,
  EditSeriesResponse,
  EndSeriesResponse,
  RefreshTrackerResponse,
  ResumeSeriesResponse,
  SelectMatchesResponse,
  StopTrackerResponse,
  TrackerResponse,
  TrackersResponse,
} from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import type { ErrorResponse } from "@guilty-spark/shared/contracts/error";
import { generateMapsContract } from "@guilty-spark/shared/contracts/individual-tracker/map-generation";
import { createApiRouter } from "../../../base/router";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import { aFakeDurableObjectNamespaceWith } from "../../../base/fakes/do.fake";
import {
  aFakeIndividualTrackerDOWith,
  aFakeIndividualTrackerStateWith,
} from "../../../durable-objects/individual-tracker/fakes/individual-tracker-do.fake";
import type { FakeIndividualTrackerDO } from "../../../durable-objects/individual-tracker/fakes/individual-tracker-do.fake";
import { aFakeUserTrackerDOWith } from "../../../durable-objects/user-tracker/fakes/user-tracker-do.fake";
import type { FakeUserTrackerDO } from "../../../durable-objects/user-tracker/fakes/user-tracker-do.fake";
import { aFakeLiveTrackerStateWith } from "../../../durable-objects/live-tracker/fakes/live-tracker-do.fake";
import { aFakeIndividualTrackersRow } from "../../../services/database/fakes/database.fake";
import { MapsFormatType, MapsPlaylistType } from "../../../services/database/types/guild_config";
import { installFakeServicesWith } from "../../../services/fakes/services";
import { IndividualTrackerService } from "../../../services/individual-tracker/individual-tracker";
import { TrackerLimitReachedError, TrackerNotFoundError } from "../../../services/individual-tracker/errors";
import { individualTrackerRoutesRegisterHandler } from "../individual-tracker";
import { aFakeAuthSessionWith } from "../../../services/auth/fakes/data";

function postRequest(path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function selectedUserDO(trackerId: string): FakeUserTrackerDO {
  const stub = aFakeUserTrackerDOWith();
  vi.spyOn(stub, "getExplicitSelection").mockResolvedValue({
    type: "user",
    run: { userId: "user-123", trackerId, runId: "run" },
    [Symbol.dispose]: vi.fn(),
  });
  return stub;
}

describe("/api/individual-tracker manage routes", () => {
  let env: Env;
  let router: AutoRouterType;

  beforeEach(() => {
    const userDO = aFakeUserTrackerDOWith();
    vi.spyOn(userDO, "hasSourceReference").mockResolvedValue(false);
    env = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userDO) });
    router = createApiRouter();
  });

  it("generates maps for an owned tracker", async () => {
    const generatedMaps = [{ mode: "Slayer", map: "Live Fire" }];
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(
        aFakeIndividualTrackersRow({ TrackerId: "tracker-1", UserId: "user-123" }),
      );
      vi.spyOn(services.haloService, "generateMaps").mockResolvedValue(generatedMaps);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      postRequest("/api/individual-tracker/tracker-1/generate-maps", {
        playlist: MapsPlaylistType.HCS_CURRENT,
        format: MapsFormatType.HCS,
        count: 1,
      }),
      env,
    )) as Response;

    expect(response.status).toBe(200);
    await expect(generateMapsContract.fromResponse(response)).resolves.toEqual({ maps: generatedMaps });
  });

  it.each([
    { playlist: "invalid", format: MapsFormatType.HCS },
    { playlist: MapsPlaylistType.HCS_CURRENT, format: "invalid" },
  ])("rejects unsupported map generation values", async ({ playlist, format }) => {
    const services = installFakeServicesWith({ env });
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
    const generateMapsSpy = vi.spyOn(services.haloService, "generateMaps");
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => services);
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      postRequest("/api/individual-tracker/tracker-1/generate-maps", { playlist, format, count: 1 }),
      env,
    )) as Response;

    expect(response.status).toBe(400);
    expect(generateMapsSpy).not.toHaveBeenCalled();
  });

  it("returns 404 and does not generate maps for a tracker the user does not own", async () => {
    const services = installFakeServicesWith({ env });
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
    vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockRejectedValue(new TrackerNotFoundError());
    const generateMapsSpy = vi.spyOn(services.haloService, "generateMaps");
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => services);
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      postRequest("/api/individual-tracker/tracker-1/generate-maps", {
        playlist: MapsPlaylistType.HCS_CURRENT,
        format: MapsFormatType.HCS,
        count: 1,
      }),
      env,
    )) as Response;

    expect(response.status).toBe(404);
    expect(generateMapsSpy).not.toHaveBeenCalled();
  });

  it("returns 401 and does not generate maps when the user is unauthenticated", async () => {
    const services = installFakeServicesWith({ env });
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(null);
    const generateMapsSpy = vi.spyOn(services.haloService, "generateMaps");
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => services);
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      postRequest("/api/individual-tracker/tracker-1/generate-maps", {
        playlist: MapsPlaylistType.HCS_CURRENT,
        format: MapsFormatType.HCS,
        count: 1,
      }),
      env,
    )) as Response;

    expect(response.status).toBe(401);
    expect(generateMapsSpy).not.toHaveBeenCalled();
  });

  it("forwards selected planned maps when starting a manual series", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    const fetchSpy: MockInstance<FakeIndividualTrackerDO["fetch"]> = vi.spyOn(doStub, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });
    const row = aFakeIndividualTrackersRow({ TrackerId: "tracker-1", UserId: "user-123" });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      postRequest("/api/individual-tracker/tracker-1/start-series", {
        titleOverride: "Series",
        subtitleOverride: "Best of 3",
        teams: [],
        plannedMaps: [{ mode: "Slayer", map: "Live Fire" }],
      }),
      localEnv,
    )) as Response;

    expect(response.status).toBe(200);
    const startCall = fetchSpy.mock.calls.find(([url]) => url === "http://do/start-series");
    const rawBody = Preconditions.checkExists(startCall?.[1]?.body);
    if (typeof rawBody !== "string") {
      throw new Error("Expected start-series body to be a JSON string");
    }
    const startBody = JSON.parse(rawBody) as { plannedMaps: { mode: string; map: string }[] };
    expect(startBody.plannedMaps).toEqual([{ mode: "Slayer", map: "Live Fire" }]);
  });

  it("returns 401 on start when not authenticated", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(null);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(
      postRequest("/api/individual-tracker/manage/start", { gamertag: "Foo", xuid: "xuid-foo" }),
      env,
    )) as Response;

    expect(res.status).toBe(401);
  });

  it("returns 401 on list trackers when not authenticated", async () => {
    const ownerLookup = vi.spyOn(env.USER_TRACKER_DO, "idFromName");
    const sourceLookup = vi.spyOn(env.INDIVIDUAL_TRACKER_DO, "idFromName");
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(null);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/manage/trackers", { method: "GET" });
    const res = (await router.fetch(req, env)) as Response;

    expect(res.status).toBe(401);
    expect(ownerLookup).not.toHaveBeenCalled();
    expect(sourceLookup).not.toHaveBeenCalled();
  });

  it("starts a tracker: creates the registry row, calls the DO start, returns the tracker", async () => {
    const doStub = aFakeIndividualTrackerDOWith({
      startResponse: {
        success: true,
        state: aFakeIndividualTrackerStateWith({ trackerId: "new-tracker", gamertag: "ResolvedTag" }),
      },
    });
    const startSpy: MockInstance<FakeIndividualTrackerDO["fetch"]> = vi.spyOn(doStub, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({
      TrackerId: "new-tracker",
      Gamertag: "ResolvedTag",
      Xuid: "xuid-1",
      Status: "active",
      IsLive: 1,
    });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      vi.spyOn(services.individualTrackerService, "createTracker").mockResolvedValue(row);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(
      postRequest("/api/individual-tracker/manage/start", { gamertag: "ResolvedTag", xuid: "xuid-1" }),
      localEnv,
    )) as Response;

    expect(res.status).toBe(200);
    const body = await res.json<TrackerResponse>();
    expect(body.tracker.trackerId).toBe("new-tracker");
    expect(body.tracker).toMatchObject({ type: "user", gamertag: "ResolvedTag" });
    expect(body.tracker.status).toBe("active");
    expect(body.tracker.isLive).toBe(false);
    expect(startSpy).toHaveBeenCalledWith("http://do/start", expect.objectContaining({ method: "POST" }));
    expect(Object.keys(body)).toEqual(["tracker"]);
    const rawStartBody = startSpy.mock.calls[0]?.[1]?.body;
    if (typeof rawStartBody !== "string") {
      throw new Error("Expected start body to be a JSON string");
    }
    expect(JSON.parse(rawStartBody)).not.toHaveProperty("selection");
  });

  it.each([{ success: true }, { success: false, error: "Failed to hydrate matches: m1" }])(
    "returns the created tracker and joined import result: $success",
    async (importResult) => {
      const waitUntilSpy = vi.fn<ExecutionContext["waitUntil"]>();
      const ctx = mock<ExecutionContext>({ waitUntil: waitUntilSpy });
      const doStub = aFakeIndividualTrackerDOWith();
      const fetchSpy = vi.spyOn(doStub, "fetch").mockResolvedValue(
        Response.json({
          success: true,
          state: aFakeIndividualTrackerStateWith({ trackerId: "new-tracker" }),
          importResult,
        }),
      );
      const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      const createSpy = vi
        .spyOn(services.individualTrackerService, "createTracker")
        .mockResolvedValue(aFakeIndividualTrackersRow({ TrackerId: "new-tracker" }));
      const deleteSpy = vi.spyOn(services.individualTrackerService, "deleteTracker");
      individualTrackerRoutesRegisterHandler(router, () => services);
      const selection = {
        matchIds: ["m1", "m2"],
        seriesGroups: [{ matchIds: ["m1", "m2"], titleOverride: "Finals", subtitleOverride: null }],
      };
      const response = (await router.fetch(
        postRequest("/api/individual-tracker/manage/start", { gamertag: "Foo", xuid: "xuid-foo", selection }),
        localEnv,
        ctx,
      )) as Response;
      expect(response.status).toBe(200);
      const result = await startTrackerContract.fromResponse(response);
      expect(result.tracker.trackerId).toBe("new-tracker");
      expect(result.importResult).toEqual(importResult);
      expect(fetchSpy).toHaveBeenCalledOnce();
      const rawStartBody = fetchSpy.mock.calls[0]?.[1]?.body;
      if (typeof rawStartBody !== "string") {
        throw new Error("Expected start body to be a JSON string");
      }
      expect(JSON.parse(rawStartBody)).toMatchObject({ selection });
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(waitUntilSpy).toHaveBeenCalledOnce();
      expect(waitUntilSpy.mock.invocationCallOrder[0]).toBeLessThan(
        Preconditions.checkExists(createSpy.mock.invocationCallOrder[0]),
      );
      await expect(waitUntilSpy.mock.calls[0]?.[0]).resolves.toBeInstanceOf(Response);
    },
  );

  it("rejects invalid selection before creating a tracker", async () => {
    const services = installFakeServicesWith({ env });
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
    const createSpy = vi.spyOn(services.individualTrackerService, "createTracker");
    individualTrackerRoutesRegisterHandler(router, () => services);
    const response = (await router.fetch(
      postRequest("/api/individual-tracker/manage/start", {
        gamertag: "Foo",
        xuid: "xuid-foo",
        selection: {
          matchIds: ["m1"],
          seriesGroups: [{ matchIds: ["m1"], titleOverride: null, subtitleOverride: null }],
        },
      }),
      env,
    )) as Response;
    expect(response.status).toBe(400);
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("attaches a series seed to the DO start request when the player is in an active series", async () => {
    const doStub = aFakeIndividualTrackerDOWith({
      startResponse: {
        success: true,
        state: aFakeIndividualTrackerStateWith({ trackerId: "new-tracker", gamertag: "ResolvedTag" }),
      },
    });
    const startSpy: MockInstance<FakeIndividualTrackerDO["fetch"]> = vi.spyOn(doStub, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({
      TrackerId: "new-tracker",
      Gamertag: "ResolvedTag",
      Xuid: "xuid-1",
      Status: "active",
    });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      vi.spyOn(services.individualTrackerService, "createTracker").mockResolvedValue(row);
      vi.spyOn(services.neatQueueService, "findActiveSeriesForPlayer").mockResolvedValue({
        guildId: "guild-1",
        queueNumber: 5,
        seriesContext: {
          type: "started",
          title: "Test Server",
          subtitle: "Queue #5",
          guildIconUrl: null,
          startedAt: "2026-08-01T10:00:00.000Z",
          searchStartTime: "2026-08-01T09:30:00.000Z",
          teams: [],
        },
      });
      vi.spyOn(services.liveTrackerService, "getTrackerStatusByQueue").mockResolvedValue({
        state: aFakeLiveTrackerStateWith({ status: "active", matchIds: ["m1", "m2"] }),
      });
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(
      postRequest("/api/individual-tracker/manage/start", { gamertag: "ResolvedTag", xuid: "xuid-1" }),
      localEnv,
    )) as Response;

    expect(res.status).toBe(200);
    const startCall = startSpy.mock.calls.find(([url]) => url === "http://do/start");
    const rawStartBody = Preconditions.checkExists(startCall?.[1]?.body);
    if (typeof rawStartBody !== "string") {
      throw new Error("Expected DO start request body to be a JSON string");
    }
    const startBody = JSON.parse(rawStartBody) as Record<string, unknown>;
    expect(startBody["seriesSeed"]).toEqual({
      queue: { guildId: "guild-1", queueNumber: 5 },
      title: "Test Server",
      subtitle: "Queue #5",
      guildIconUrl: null,
      startedAt: "2026-08-01T10:00:00.000Z",
      searchStartTime: "2026-08-01T09:30:00.000Z",
      teams: [],
      matchIds: ["m1", "m2"],
    });
  });

  it("starts without a series seed when the player has no active series", async () => {
    const doStub = aFakeIndividualTrackerDOWith({
      startResponse: {
        success: true,
        state: aFakeIndividualTrackerStateWith({ trackerId: "new-tracker", gamertag: "ResolvedTag" }),
      },
    });
    const startSpy: MockInstance<FakeIndividualTrackerDO["fetch"]> = vi.spyOn(doStub, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({
      TrackerId: "new-tracker",
      Gamertag: "ResolvedTag",
      Xuid: "xuid-1",
      Status: "active",
    });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      vi.spyOn(services.individualTrackerService, "createTracker").mockResolvedValue(row);
      vi.spyOn(services.neatQueueService, "findActiveSeriesForPlayer").mockResolvedValue(null);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(
      postRequest("/api/individual-tracker/manage/start", { gamertag: "ResolvedTag", xuid: "xuid-1" }),
      localEnv,
    )) as Response;

    expect(res.status).toBe(200);
    const startCall = startSpy.mock.calls.find(([url]) => url === "http://do/start");
    const rawStartBody = Preconditions.checkExists(startCall?.[1]?.body);
    if (typeof rawStartBody !== "string") {
      throw new Error("Expected DO start request body to be a JSON string");
    }
    const startBody = JSON.parse(rawStartBody) as Record<string, unknown>;
    expect(startBody).not.toHaveProperty("seriesSeed");
  });

  it("returns 429 on start when the user is at the tracker limit", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      vi.spyOn(services.individualTrackerService, "createTracker").mockRejectedValue(new TrackerLimitReachedError());
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(
      postRequest("/api/individual-tracker/manage/start", { gamertag: "Sixth", xuid: "xuid-6" }),
      env,
    )) as Response;

    expect(res.status).toBe(429);
    const body = await res.json<ErrorResponse>();
    expect(body.error).toContain("limit");
  });

  it("returns 400 on start when the gamertag is missing", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(postRequest("/api/individual-tracker/manage/start", {}), env)) as Response;

    expect(res.status).toBe(400);
  });

  it("returns 400 on start when xuid is missing", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(
      postRequest("/api/individual-tracker/manage/start", { gamertag: "Master Chief" }),
      env,
    )) as Response;

    expect(res.status).toBe(400);
  });

  it("returns 404 on stop when the tracker is not owned", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockRejectedValue(new TrackerNotFoundError());
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(postRequest("/api/individual-tracker/not-mine/stop", {}), env)) as Response;

    expect(res.status).toBe(404);
  });

  it("stops a tracker: calls the DO stop and marks the registry row stopped", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    const stopSpy: MockInstance<FakeIndividualTrackerDO["fetch"]> = vi.spyOn(doStub, "fetch");
    const userTrackerDo = aFakeUserTrackerDOWith();
    const userTrackerNudgeSpy: MockInstance<FakeUserTrackerDO["fetch"]> = vi.spyOn(userTrackerDo, "fetch");
    const localEnv = aFakeEnvWith({
      INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub),
      USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo),
    });

    const row = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123", Status: "active" });
    let markStatusSpy: MockInstance<IndividualTrackerService["markTrackerStatus"]> | null = null;
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      markStatusSpy = vi
        .spyOn(services.individualTrackerService, "markTrackerStatus")
        .mockResolvedValue({ ...row, Status: "stopped" });
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(postRequest("/api/individual-tracker/t1/stop", {}), localEnv)) as Response;

    expect(res.status).toBe(200);
    const body = await res.json<StopTrackerResponse>();
    expect(body.success).toBe(true);
    expect(stopSpy).toHaveBeenCalledWith("http://do/stop", expect.objectContaining({ method: "POST" }));
    const requiredMarkStatusSpy = Preconditions.checkExists(markStatusSpy, "markStatus spy");
    expect(requiredMarkStatusSpy).toHaveBeenCalledWith(row, "stopped");

    expect(userTrackerNudgeSpy).toHaveBeenCalledWith("http://do/nudge", expect.objectContaining({ method: "POST" }));
  });

  it("still stops a tracker when UserTracker nudge fails", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    const localEnv = aFakeEnvWith({
      INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub),
      USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(aFakeUserTrackerDOWith({ shouldThrowError: true })),
    });

    const row = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123", Status: "active" });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      vi.spyOn(services.individualTrackerService, "markTrackerStatus").mockResolvedValue({ ...row, Status: "stopped" });
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(postRequest("/api/individual-tracker/t1/stop", {}), localEnv)) as Response;

    expect(res.status).toBe(200);
    await expect(res.json<StopTrackerResponse>()).resolves.toEqual({ success: true });
  });

  it.each(["pause", "resume"])("does not expose the tracker %s route", async (action) => {
    individualTrackerRoutesRegisterHandler(router, installFakeServicesWith);

    const response = (await router.fetch(postRequest(`/api/individual-tracker/t1/${action}`, {}), env)) as Response;

    expect(response.status).toBe(404);
  });

  it("returns 404 on select-active when the tracker is not owned", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      vi.spyOn(services.individualTrackerService, "setLiveTracker").mockRejectedValue(new TrackerNotFoundError());
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(
      postRequest("/api/individual-tracker/manage/select-active", { trackerId: "not-mine" }),
      env,
    )) as Response;

    expect(res.status).toBe(404);
  });

  it("returns 400 on select-active when the trackerId is missing", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(postRequest("/api/individual-tracker/manage/select-active", {}), env)) as Response;

    expect(res.status).toBe(400);
  });

  it("selects an owned player through the user DO and returns the selected tracker", async () => {
    const doStub = aFakeIndividualTrackerDOWith({
      statusResponse: { state: aFakeIndividualTrackerStateWith({ trackerId: "t1", status: "active" }) },
    });
    const userDO = aFakeUserTrackerDOWith();
    vi.spyOn(userDO, "selectPlayerTracker").mockResolvedValue({ status: "refreshed", [Symbol.dispose]: vi.fn() });
    vi.spyOn(userDO, "getExplicitSelection").mockResolvedValue({
      type: "user",
      run: { userId: "user-123", trackerId: "t1", runId: "run" },
      [Symbol.dispose]: vi.fn(),
    });
    const localEnv = aFakeEnvWith({
      INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub),
      USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userDO),
    });

    const liveRow = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123", Status: "active", IsLive: 0 });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.databaseService, "getIndividualTracker").mockResolvedValue(liveRow);
      services.individualTrackerService = new IndividualTrackerService({
        env: localEnv,
        databaseService: services.databaseService,
        logService: services.logService,
      });
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(
      postRequest("/api/individual-tracker/manage/select-active", { trackerId: "t1" }),
      localEnv,
    )) as Response;

    expect(res.status).toBe(200);
    const body = await res.json<TrackerResponse>();
    expect(body.tracker.trackerId).toBe("t1");
    expect(body.tracker.isLive).toBe(true);
    expect(userDO.selectPlayerTracker).toHaveBeenCalledWith("user-123", "t1");
  });

  it.each(["refresh-failed", "sync-failed", "precommit", "status", "selection"])(
    "reports select-active %s failures without exposing internal errors",
    async (failure) => {
      const userDO = aFakeUserTrackerDOWith();
      const player = aFakeIndividualTrackerDOWith();
      const select = vi.spyOn(userDO, "selectPlayerTracker");
      if (failure === "refresh-failed" || failure === "sync-failed") {
        select.mockResolvedValue({ status: failure, error: "private details", [Symbol.dispose]: vi.fn() });
      } else if (failure === "precommit") {
        select.mockRejectedValue(new Error("private details"));
      } else {
        select.mockResolvedValue({ status: "refreshed", [Symbol.dispose]: vi.fn() });
        if (failure === "status") {
          vi.spyOn(player, "fetch").mockRejectedValue(new Error("private details"));
        } else {
          vi.spyOn(userDO, "getExplicitSelection").mockRejectedValue(new Error("private details"));
        }
      }
      const localEnv = aFakeEnvWith({
        INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(player),
        USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userDO),
      });
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.databaseService, "getIndividualTracker").mockResolvedValue(
        aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123" }),
      );
      const logError = vi.spyOn(services.logService, "error");
      services.individualTrackerService = new IndividualTrackerService({
        env: localEnv,
        databaseService: services.databaseService,
        logService: services.logService,
      });
      individualTrackerRoutesRegisterHandler(router, () => services);
      const response = (await router.fetch(
        postRequest("/api/individual-tracker/manage/select-active", { trackerId: "t1" }),
        localEnv,
      )) as Response;
      const message =
        failure === "precommit"
          ? "Failed to select active tracker"
          : failure === "status" || failure === "selection"
            ? "Player selection saved, but tracker details could not be loaded. Check your trackers."
            : "Player selection saved, but the directory update failed. Check your trackers.";
      expect(response.status).toBe(500);
      expect(await response.json<ErrorResponse>()).toEqual({ error: message });
      expect(logError).toHaveBeenCalled();
    },
  );

  it("lists the user's trackers hydrated with DO status", async () => {
    const doStub = aFakeIndividualTrackerDOWith({
      statusResponse: { state: aFakeIndividualTrackerStateWith({ trackerId: "t1", status: "active" }) },
    });
    const localEnv = aFakeEnvWith({
      INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub),
      USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(selectedUserDO("t1")),
    });

    const rows = [
      aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123", Status: "active" }),
      aFakeIndividualTrackersRow({ TrackerId: "t2", UserId: "user-123", Status: "stopped" }),
    ];
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "listTrackers").mockResolvedValue(rows);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/manage/trackers", {
      method: "GET",
      headers: { Origin: localEnv.PAGES_URL },
    });
    const res = (await router.fetch(req, localEnv)) as Response;

    expect(res.status).toBe(200);
    const body = await res.json<TrackersResponse>();
    expect(body.trackers).toHaveLength(2);
    expect(body.trackers[0]?.trackerId).toBe("t1");
    expect(body.trackers[0]?.state).not.toBeNull();
    expect(body.trackers[0]?.isLive).toBe(true);
  });

  it("lists owned NeatQueue sources with their selected state and decoded session identity", async () => {
    const startedAt = "2026-08-01T10:00:00.000Z";
    const trackerId = `neatqueue-123-5-${encodeURIComponent(startedAt)}`;
    const sourceState = {
      userId: "user-123",
      trackerId,
      status: "stopped" as const,
      startTime: startedAt,
      lastUpdateTime: startedAt,
      idleTimeoutHours: 1,
      hasActiveSeries: false,
    };
    const source = aFakeIndividualTrackerDOWith();
    vi.spyOn(source, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ state: { type: "neatqueue", ...sourceState } })),
    );
    const user = aFakeUserTrackerDOWith({
      viewStateResponse: {
        state: {
          userId: "user-123",
          lastUpdateTime: startedAt,
          directory: aDirectoryWith({
            trackers: [
              aTrackerWith({
                type: "neatqueue",
                trackerId,
                displayName: "Tournament",
                gamertag: null,
                isLive: true,
                status: "stopped",
                series: [
                  {
                    id: "series",
                    title: "Tournament",
                    subtitle: "Queue #5",
                    guildIconUrl: "https://example.com/icon.png",
                    sourceStartedAt: startedAt,
                    matchIds: [],
                    score: null,
                  },
                ],
              }),
            ],
            liveTrackerId: trackerId,
          }),
        },
      },
    });
    const localEnv = aFakeEnvWith({
      USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(user),
      INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(source),
    });
    const ownerLookup = vi.spyOn(localEnv.USER_TRACKER_DO, "idFromName");
    const sourceLookup = vi.spyOn(localEnv.INDIVIDUAL_TRACKER_DO, "idFromName");
    const fetch = vi.spyOn(user, "fetch");
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
    const list = vi.spyOn(services.individualTrackerService, "listTrackers").mockResolvedValue([]);
    individualTrackerRoutesRegisterHandler(router, () => services);

    const response = (await router.fetch(
      new Request("http://localhost/api/individual-tracker/manage/trackers?userId=other"),
      localEnv,
    )) as Response;
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json<TrackersResponse>()).toEqual({
      trackers: [
        {
          type: "neatqueue",
          trackerId,
          status: "stopped",
          isLive: true,
          title: "Tournament",
          subtitle: "Queue #5",
          guildIconUrl: "https://example.com/icon.png",
          source: { guildId: "123", queueNumber: 5, startedAt },
          state: sourceState,
        },
      ],
    });
    expect(list).toHaveBeenCalledExactlyOnceWith("user-123");
    expect(ownerLookup).toHaveBeenCalledWith("user-123");
    expect(sourceLookup).toHaveBeenCalledExactlyOnceWith(`user-123:${trackerId}`);
    expect(fetch).toHaveBeenCalledWith("http://do/view-state?userId=user-123", { method: "GET" });
  });

  it.each([
    "directory",
    "source",
    "invalid-id",
    "invalid-encoding",
    "invalid-state",
    "missing-state",
    "owner",
  ] as const)("fails and logs when the %s lookup is invalid or unavailable", async (failure) => {
    const trackerId =
      failure === "invalid-id"
        ? "bad-id"
        : failure === "invalid-encoding"
          ? "neatqueue-123-5-%ZZ"
          : "neatqueue-123-5-2026-08-01T10%3A00%3A00.000Z";
    const user = aFakeUserTrackerDOWith({
      viewStateResponse: {
        state: {
          userId: failure === "owner" ? "other" : "user-123",
          lastUpdateTime: "2026-08-01T10:00:00.000Z",
          directory: aDirectoryWith({ trackers: [aTrackerWith({ type: "neatqueue", trackerId, gamertag: null })] }),
        },
      },
    });
    if (failure === "directory") {
      vi.spyOn(user, "fetch").mockResolvedValue(new Response(null, { status: 503 }));
    }
    const source = aFakeIndividualTrackerDOWith();
    if (failure === "source") {
      vi.spyOn(source, "fetch").mockRejectedValue(new Error("source unavailable"));
    } else if (failure === "missing-state") {
      vi.spyOn(source, "fetch").mockResolvedValue(new Response(JSON.stringify({ state: null })));
    }
    const localEnv = aFakeEnvWith({
      USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(user),
      INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(source),
    });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
    vi.spyOn(services.individualTrackerService, "listTrackers").mockResolvedValue([]);
    const log = vi.spyOn(services.logService, "error");
    individualTrackerRoutesRegisterHandler(router, () => services);
    const response = (await router.fetch(
      new Request("http://localhost/api/individual-tracker/manage/trackers"),
      localEnv,
    )) as Response;
    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "Failed to list trackers" });
    expect(log).toHaveBeenCalledOnce();
  });

  it("reports a stopped DO state when the registry row still says active", async () => {
    const doStub = aFakeIndividualTrackerDOWith({
      statusResponse: { state: aFakeIndividualTrackerStateWith({ trackerId: "t1", status: "stopped" }) },
    });
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });
    const row = aFakeIndividualTrackersRow({
      TrackerId: "t1",
      UserId: "user-123",
      Status: "active",
      IsLive: 1,
    });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "listTrackers").mockResolvedValue([row]);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/manage/trackers", {
      method: "GET",
      headers: { Origin: localEnv.PAGES_URL },
    });
    const res = (await router.fetch(req, localEnv)) as Response;

    expect(res.status).toBe(200);
    const body = await res.json<TrackersResponse>();
    expect(body.trackers).toMatchObject([{ trackerId: "t1", status: "stopped", isLive: false }]);
  });

  it("returns 404 on status when the tracker is not owned", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockRejectedValue(new TrackerNotFoundError());
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/not-mine/status", { method: "GET" });
    const res = (await router.fetch(req, env)) as Response;

    expect(res.status).toBe(404);
  });

  it("returns the DO sanitized status for an owned tracker", async () => {
    const doStub = aFakeIndividualTrackerDOWith({
      statusResponse: {
        state: aFakeIndividualTrackerStateWith({ trackerId: "t1", gamertag: "MyTag", status: "active" }),
      },
    });
    const localEnv = aFakeEnvWith({
      INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub),
      USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(selectedUserDO("t1")),
    });

    const row = aFakeIndividualTrackersRow({
      TrackerId: "t1",
      UserId: "user-123",
      Gamertag: "MyTag",
      Status: "active",
    });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/t1/status", { method: "GET" });
    const res = (await router.fetch(req, localEnv)) as Response;

    expect(res.status).toBe(200);
    const body = await res.json<TrackerResponse>();
    expect(body.tracker.trackerId).toBe("t1");
    expect(body.tracker.isLive).toBe(true);
    expect(body.tracker).toMatchObject({ type: "user", state: { gamertag: "MyTag" } });
  });

  it("returns 401 on select matches when not authenticated", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(null);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/manage/t1/matches", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ matchIds: ["match-1"] }),
    });
    const res = (await router.fetch(req, env)) as Response;

    expect(res.status).toBe(401);
  });

  it("returns 404 on select matches when the tracker is not owned", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockRejectedValue(new TrackerNotFoundError());
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/manage/t1/matches", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ matchIds: ["match-1"] }),
    });
    const res = (await router.fetch(req, env)) as Response;

    expect(res.status).toBe(404);
  });

  it("calls the DO select-matches endpoint and returns success", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    const fetchSpy: MockInstance<FakeIndividualTrackerDO["fetch"]> = vi.spyOn(doStub, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123" });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/manage/t1/matches", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ matchIds: ["match-1", "match-2"], mergeExisting: true }),
    });
    const res = (await router.fetch(req, localEnv)) as Response;

    expect(res.status).toBe(200);
    const body = await res.json<SelectMatchesResponse>();
    expect(body.success).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://do/select-matches",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ matchIds: ["match-1", "match-2"], seriesGroups: [], mergeExisting: true }),
      }),
    );
  });

  it("returns 404 on select matches when DO has no state (not yet started)", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    vi.spyOn(doStub, "fetch").mockResolvedValue(new Response("Not Found", { status: 404 }));
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123" });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/manage/t1/matches", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ matchIds: ["m1"] }),
    });
    const res = (await router.fetch(req, localEnv)) as Response;

    expect(res.status).toBe(404);
  });

  it("returns DO-provided 400 error message on select matches", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    vi.spyOn(doStub, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "Failed to hydrate match IDs: bad-id" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123" });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/manage/t1/matches", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ matchIds: ["bad-id"] }),
    });
    const res = (await router.fetch(req, localEnv)) as Response;

    expect(res.status).toBe(400);
    const body = await res.json<{ error: string }>();
    expect(body.error).toBe("Failed to hydrate match IDs: bad-id");
  });

  it("returns 404 on end-series when the tracker is not owned", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockRejectedValue(new TrackerNotFoundError());
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(postRequest("/api/individual-tracker/not-mine/end-series", {}), env)) as Response;

    expect(res.status).toBe(404);
  });

  it("ends a series: calls the DO end-series and returns success", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    const fetchSpy: MockInstance<FakeIndividualTrackerDO["fetch"]> = vi.spyOn(doStub, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123" });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(postRequest("/api/individual-tracker/t1/end-series", {}), localEnv)) as Response;

    expect(res.status).toBe(200);
    const body = await res.json<EndSeriesResponse>();
    expect(body.success).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith("http://do/end-series", expect.objectContaining({ method: "POST" }));
  });

  it("returns 409 on end-series when DO has no active series", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    vi.spyOn(doStub, "fetch").mockResolvedValue(new Response("No active series", { status: 409 }));
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123" });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(postRequest("/api/individual-tracker/t1/end-series", {}), localEnv)) as Response;

    expect(res.status).toBe(409);
  });

  it("returns 400 on edit-series when the body has no fields", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(
        aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123" }),
      );
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/manage/t1/series", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    const res = (await router.fetch(req, env)) as Response;

    expect(res.status).toBe(400);
  });

  it("returns 401 on edit-series when not authenticated", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(null);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/manage/t1/series", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ titleOverride: "New Title" }),
    });
    const res = (await router.fetch(req, env)) as Response;

    expect(res.status).toBe(401);
  });

  it("rejects malformed encoded tracker IDs on edit-series", async () => {
    const services = installFakeServicesWith({ env });
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
    individualTrackerRoutesRegisterHandler(router, () => services);
    const req = new Request("http://localhost/api/individual-tracker/manage/%ZZ/series", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ titleOverride: "Local title" }),
    });
    const res = (await router.fetch(req, env)) as Response;
    expect(res.status).toBe(400);
  });

  it("returns 404 on edit-series when the tracker is not owned", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockRejectedValue(new TrackerNotFoundError());
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/manage/not-mine/series", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ titleOverride: "New Title" }),
    });
    const res = (await router.fetch(req, env)) as Response;

    expect(res.status).toBe(404);
  });

  it("edits a series: forwards to DO and returns success", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    const fetchSpy: MockInstance<FakeIndividualTrackerDO["fetch"]> = vi.spyOn(doStub, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123" });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/manage/t1/series", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ titleOverride: "Updated Title" }),
    });
    const res = (await router.fetch(req, localEnv)) as Response;

    expect(res.status).toBe(200);
    const body = await res.json<EditSeriesResponse>();
    expect(body.success).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith("http://do/edit-series", expect.objectContaining({ method: "PATCH" }));
  });

  it.each([true, false])("authorizes a source series edit only for an owner reference (%s)", async (owned) => {
    const userDO = aFakeUserTrackerDOWith();
    vi.spyOn(userDO, "hasSourceReference").mockResolvedValue(owned);
    const trackerDO = aFakeIndividualTrackerDOWith();
    const fetchSpy = vi.spyOn(trackerDO, "fetch");
    const localEnv = aFakeEnvWith({
      USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userDO),
      INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDO),
    });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
    vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockRejectedValue(new TrackerNotFoundError());
    const idFromName = vi.spyOn(localEnv.INDIVIDUAL_TRACKER_DO, "idFromName");
    individualTrackerRoutesRegisterHandler(router, () => services);
    const body = { titleOverride: "Local title", teamNames: [{ id: 1, name: null }] };
    const req = new Request("http://localhost/api/individual-tracker/manage/source/series", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const res = (await router.fetch(req, localEnv)) as Response;
    expect(res.status).toBe(owned ? 200 : 404);
    expect(userDO.hasSourceReference).toHaveBeenCalledWith("user-123", "source");
    if (owned) {
      expect(idFromName).toHaveBeenCalledWith("user-123:source");
      expect(fetchSpy).toHaveBeenCalledWith(
        "http://do/edit-series",
        expect.objectContaining({ body: JSON.stringify(body) }),
      );
    } else {
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  });

  it("reports source ownership lookup failures when editing a series", async () => {
    const userDO = aFakeUserTrackerDOWith();
    vi.spyOn(userDO, "hasSourceReference").mockRejectedValue(new Error("Directory unavailable"));
    const trackerDO = aFakeIndividualTrackerDOWith();
    const fetch = vi.spyOn(trackerDO, "fetch");
    const localEnv = aFakeEnvWith({
      USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userDO),
      INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDO),
    });
    const services = installFakeServicesWith({ env: localEnv });
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
    vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockRejectedValue(new TrackerNotFoundError());
    individualTrackerRoutesRegisterHandler(router, () => services);
    const req = new Request("http://localhost/api/individual-tracker/manage/source/series", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ titleOverride: "Local title" }),
    });
    const response = (await router.fetch(req, localEnv)) as Response;
    expect(response.status).toBe(500);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns 409 on edit-series when DO has no active series", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    vi.spyOn(doStub, "fetch").mockResolvedValue(new Response("No active series", { status: 409 }));
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123" });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/manage/t1/series", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ titleOverride: "Updated Title" }),
    });
    const res = (await router.fetch(req, localEnv)) as Response;

    expect(res.status).toBe(409);
  });

  it("forwards followed team names and colors and returns a rejected edit as a client error", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    const fetchSpy = vi.spyOn(doStub, "fetch").mockResolvedValue(new Response("Unknown source team", { status: 400 }));
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(
        aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123" }),
      );
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);
    const req = new Request("http://localhost/api/individual-tracker/manage/t1/series", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ teamNames: [{ id: 1, name: null }], teamColors: [{ id: 1, color: "mint" }] }),
    });

    const res = (await router.fetch(req, localEnv)) as Response;

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Unknown source team" });
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://do/edit-series",
      expect.objectContaining({
        body: JSON.stringify({ teamNames: [{ id: 1, name: null }], teamColors: [{ id: 1, color: "mint" }] }),
      }),
    );
  });

  it("rejects invalid team colors before forwarding an edit", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    const fetchSpy = vi.spyOn(doStub, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);
    const request = new Request("http://localhost/api/individual-tracker/manage/t1/series", {
      method: "PATCH",
      body: JSON.stringify({ teamColors: [{ id: 1, color: "invalid" }] }),
    });

    expect(((await router.fetch(request, localEnv)) as Response).status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns 401 on resume-series when not authenticated", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(null);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(
      postRequest("/api/individual-tracker/manage/t1/resume-series", {}),
      env,
    )) as Response;

    expect(res.status).toBe(401);
  });

  it("returns 404 on resume-series when the tracker is not owned", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockRejectedValue(new TrackerNotFoundError());
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(
      postRequest("/api/individual-tracker/manage/not-mine/resume-series", {}),
      env,
    )) as Response;

    expect(res.status).toBe(404);
  });

  it("resumes a series: forwards to DO and returns success", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    const fetchSpy: MockInstance<FakeIndividualTrackerDO["fetch"]> = vi.spyOn(doStub, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123" });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(
      postRequest("/api/individual-tracker/manage/t1/resume-series", {}),
      localEnv,
    )) as Response;

    expect(res.status).toBe(200);
    const body = await res.json<ResumeSeriesResponse>();
    expect(body.success).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith("http://do/resume-series", expect.objectContaining({ method: "POST" }));
  });

  it("returns 409 on resume-series when DO has no completed series", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    vi.spyOn(doStub, "fetch").mockResolvedValue(new Response("No completed series to resume", { status: 422 }));
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123" });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(
      postRequest("/api/individual-tracker/manage/t1/resume-series", {}),
      localEnv,
    )) as Response;

    expect(res.status).toBe(409);
    const body = await res.json<{ error: string }>();
    expect(body.error).toBe("No completed series to resume");
  });

  it("returns 409 on resume-series when DO has an active series", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    vi.spyOn(doStub, "fetch").mockResolvedValue(new Response("Active series already exists", { status: 409 }));
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123" });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(
      postRequest("/api/individual-tracker/manage/t1/resume-series", {}),
      localEnv,
    )) as Response;

    expect(res.status).toBe(409);
    const body = await res.json<{ error: string }>();
    expect(body.error).toBe("End the current series before resuming");
  });

  it("refreshes a tracker: forwards to DO and returns success", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    const fetchSpy: MockInstance<FakeIndividualTrackerDO["fetch"]> = vi.spyOn(doStub, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123" });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const res = (await router.fetch(
      postRequest("/api/individual-tracker/manage/t1/refresh", {}),
      localEnv,
    )) as Response;

    expect(res.status).toBe(200);
    const body = await res.json<RefreshTrackerResponse>();
    expect(body.success).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith("http://do/refresh", expect.objectContaining({ method: "POST" }));
  });

  it("returns 404 on delete when the tracker is not owned", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith());
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockRejectedValue(new TrackerNotFoundError());
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/not-mine", { method: "DELETE" });
    const res = (await router.fetch(req, env)) as Response;

    expect(res.status).toBe(404);
  });

  it("deletes a tracker: verifies ownership, stops the DO, calls deleteTracker, returns success", async () => {
    const doStub = aFakeIndividualTrackerDOWith();
    const fetchSpy: MockInstance<FakeIndividualTrackerDO["fetch"]> = vi.spyOn(doStub, "fetch");
    const localEnv = aFakeEnvWith({ INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(doStub) });

    const row = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-123", Status: "active" });
    let deleteTrackerSpy: MockInstance<IndividualTrackerService["deleteTracker"]> | null = null;
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
      const services = installFakeServicesWith({ env: localEnv });
      vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "user-123" }));
      vi.spyOn(services.individualTrackerService, "getOwnedTracker").mockResolvedValue(row);
      deleteTrackerSpy = vi.spyOn(services.individualTrackerService, "deleteTracker").mockResolvedValue(undefined);
      return services;
    });
    individualTrackerRoutesRegisterHandler(router, localInstallServices);

    const req = new Request("http://localhost/api/individual-tracker/t1", { method: "DELETE" });
    const res = (await router.fetch(req, localEnv)) as Response;

    expect(res.status).toBe(200);
    const body = await res.json<DeleteTrackerResponse>();
    expect(body.success).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith("http://do/stop", expect.objectContaining({ method: "POST" }));
    expect(Preconditions.checkExists(deleteTrackerSpy, "deleteTracker spy")).toHaveBeenCalledWith("t1");
  });
});

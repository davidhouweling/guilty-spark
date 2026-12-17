import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import {
  followNeatQueueContract,
  removeNeatQueueSourceContract,
  selectNeatQueueSourceContract,
} from "@guilty-spark/shared/contracts/individual-tracker/follow";
import { individualTrackerStartRequestSchema } from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/lifecycle";
import { createApiRouter } from "../../../base/router";
import { aFakeDurableObjectNamespaceWith } from "../../../base/fakes/do.fake";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import { aFakeIndividualTrackerDOWith } from "../../../durable-objects/individual-tracker/fakes/individual-tracker-do.fake";
import { aFakeUserTrackerDOWith } from "../../../durable-objects/user-tracker/fakes/user-tracker-do.fake";
import { aFakeAuthSessionWith } from "../../../services/auth/fakes/data";
import { installFakeServicesWith } from "../../../services/fakes/services";
import type { ActiveSeriesForObserver } from "../../../services/neatqueue/types";
import { individualTrackerRoutesRegisterHandler } from "../individual-tracker";

const startedAt = "2026-08-01T10:00:00.000Z";
const requestBody = { guildId: "123", queueNumber: 5, trackerStartedAt: startedAt };
const source: ActiveSeriesForObserver = {
  guildId: "123",
  queueNumber: 5,
  seriesContext: {
    type: "started",
    title: "Server title",
    subtitle: "Queue #5",
    guildIconUrl: null,
    teams: [],
  },
  snapshot: {
    guildId: "123",
    queueNumber: 5,
    status: "active",
    startedAt,
    lastUpdateTime: startedAt,
    teams: [],
    matchIds: [],
    plannedMaps: [],
  },
};

function post(body: object): Request {
  return new Request("http://localhost/api/individual-tracker/manage/follow-neatqueue", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/individual-tracker/manage/remove-neatqueue", () => {
  let userDo: ReturnType<typeof aFakeUserTrackerDOWith>;
  let trackerDo: ReturnType<typeof aFakeIndividualTrackerDOWith>;
  let env: Env;
  let services: ReturnType<typeof installFakeServicesWith>;
  let router: ReturnType<typeof createApiRouter>;

  function remove(body: string): Request {
    return new Request("http://localhost/api/individual-tracker/manage/remove-neatqueue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
  }

  beforeEach(() => {
    userDo = aFakeUserTrackerDOWith();
    vi.spyOn(userDo, "hasSourceReference").mockResolvedValue(true);
    vi.spyOn(userDo, "removeSourceReference").mockResolvedValue({ status: "refreshed", [Symbol.dispose]: vi.fn() });
    trackerDo = aFakeIndividualTrackerDOWith();
    vi.spyOn(trackerDo, "removeSourceTracker");
    env = aFakeEnvWith({
      USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userDo),
      INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo),
    });
    services = installFakeServicesWith({ env });
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "owner" }));
    router = createApiRouter();
    individualTrackerRoutesRegisterHandler(router, () => services);
  });

  it("stops and removes an owned source using the session identity", async () => {
    const id = vi.spyOn(env.INDIVIDUAL_TRACKER_DO, "idFromName");
    const response = await router.fetch(remove(JSON.stringify({ trackerId: "source", userId: "other" })), env);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await removeNeatQueueSourceContract.fromResponse(response)).toEqual({ success: true });
    expect(id).toHaveBeenCalledWith("owner:source");
    expect(userDo.hasSourceReference).toHaveBeenCalledWith("owner", "source");
    expect(trackerDo.removeSourceTracker).toHaveBeenCalledExactlyOnceWith("owner", "source");
    expect(userDo.removeSourceReference).toHaveBeenCalledExactlyOnceWith("owner", "source");
    expect(userDo.selectPlayerTracker).not.toHaveBeenCalled();
  });

  it("requires a session and a valid tracker ID", async () => {
    vi.spyOn(services.authService, "validateSession").mockResolvedValueOnce(null);
    expect((await router.fetch(remove('{"trackerId":"source"}'), env)).status).toBe(401);
    for (const body of ["{", "{}", '{"trackerId":"  "}']) {
      expect((await router.fetch(remove(body), env)).status).toBe(400);
    }
    expect(trackerDo.removeSourceTracker).not.toHaveBeenCalled();
  });

  it("rejects unregistered sources and mismatched tracker state", async () => {
    vi.spyOn(userDo, "hasSourceReference").mockResolvedValueOnce(false);
    expect((await router.fetch(remove('{"trackerId":"source"}'), env)).status).toBe(404);
    expect(trackerDo.removeSourceTracker).not.toHaveBeenCalled();
    vi.spyOn(trackerDo, "removeSourceTracker").mockResolvedValueOnce(false);
    expect((await router.fetch(remove('{"trackerId":"source"}'), env)).status).toBe(409);
    expect(userDo.removeSourceReference).not.toHaveBeenCalled();
  });

  it("reports an uncertain stop and retains the reference", async () => {
    vi.spyOn(trackerDo, "removeSourceTracker").mockRejectedValueOnce(new Error("unavailable"));
    const response = await router.fetch(remove('{"trackerId":"source"}'), env);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "Source tracker removal failed; it may have stopped. Retry removal.",
    });
    expect(userDo.removeSourceReference).not.toHaveBeenCalled();
  });

  it("reports a stopped tracker when reference persistence fails", async () => {
    vi.spyOn(userDo, "removeSourceReference").mockRejectedValueOnce(new Error("storage unavailable"));
    const response = await router.fetch(remove('{"trackerId":"source"}'), env);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "Source tracker stopped, but reference removal failed. Retry removal.",
    });
  });

  it.each(["refresh-failed", "sync-failed"] as const)("reports a removed tracker if directory %s", async (status) => {
    vi.spyOn(userDo, "removeSourceReference").mockResolvedValueOnce({
      status,
      error: "unavailable",
      [Symbol.dispose]: vi.fn(),
    });
    const response = await router.fetch(remove('{"trackerId":"source"}'), env);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "Source tracker removed, but the directory update failed. Check your trackers.",
    });
  });
});

describe("POST /api/individual-tracker/manage/select-neatqueue", () => {
  let userDo: ReturnType<typeof aFakeUserTrackerDOWith>;
  let env: Env;
  let services: ReturnType<typeof installFakeServicesWith>;
  let router: ReturnType<typeof createApiRouter>;

  function select(body: string): Request {
    return new Request("http://localhost/api/individual-tracker/manage/select-neatqueue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
  }

  beforeEach(() => {
    userDo = aFakeUserTrackerDOWith();
    vi.spyOn(userDo, "hasSourceReference").mockResolvedValue(true);
    vi.spyOn(userDo, "selectSourceReference").mockResolvedValue({ status: "refreshed", [Symbol.dispose]: vi.fn() });
    env = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userDo) });
    services = installFakeServicesWith({ env });
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "owner" }));
    router = createApiRouter();
    individualTrackerRoutesRegisterHandler(router, () => services);
  });

  it("selects an owned registered source using the session identity", async () => {
    const ownerId = vi.spyOn(env.USER_TRACKER_DO, "idFromName");
    const response = await router.fetch(select(JSON.stringify({ trackerId: "source", userId: "other" })), env);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await selectNeatQueueSourceContract.fromResponse(response)).toEqual({ success: true });
    expect(ownerId).toHaveBeenCalledWith("owner");
    expect(userDo.initializeOwner).toHaveBeenCalledWith("owner");
    expect(userDo.hasSourceReference).toHaveBeenCalledWith("owner", "source");
    expect(userDo.selectSourceReference).toHaveBeenCalledExactlyOnceWith("owner", "source");
    expect(userDo.addSourceReference).not.toHaveBeenCalled();
    expect(userDo.selectPlayerTracker).not.toHaveBeenCalled();
  });

  it("rejects requests without a session", async () => {
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(null);
    const response = await router.fetch(select(JSON.stringify({ trackerId: "source" })), env);
    expect(response.status).toBe(401);
    expect(userDo.initializeOwner).not.toHaveBeenCalled();
  });

  it.each(["{", "{}", JSON.stringify({ trackerId: "  " })])("rejects malformed or invalid input", async (body) => {
    expect((await router.fetch(select(body), env)).status).toBe(400);
    expect(userDo.initializeOwner).not.toHaveBeenCalled();
  });

  it("rejects a source not registered to the authenticated owner", async () => {
    vi.spyOn(userDo, "hasSourceReference").mockResolvedValue(false);
    const response = await router.fetch(select(JSON.stringify({ trackerId: "other-source" })), env);
    expect(response.status).toBe(404);
    expect(userDo.selectSourceReference).not.toHaveBeenCalled();
  });

  it.each(["refresh-failed", "sync-failed"] as const)("reports a saved selection if %s", async (status) => {
    vi.spyOn(userDo, "selectSourceReference").mockResolvedValue({
      status,
      error: "unavailable",
      [Symbol.dispose]: vi.fn(),
    });
    const response = await router.fetch(select(JSON.stringify({ trackerId: "source" })), env);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "Source selection saved, but the directory update failed. Check your trackers.",
    });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("reports selection failures without claiming the selection was saved", async () => {
    vi.spyOn(userDo, "selectSourceReference").mockRejectedValue(new Error("storage unavailable"));
    const response = await router.fetch(select(JSON.stringify({ trackerId: "source" })), env);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to select source tracker" });
  });
});

describe("POST /api/individual-tracker/manage/follow-neatqueue", () => {
  let userDo: ReturnType<typeof aFakeUserTrackerDOWith>;
  let trackerDo: ReturnType<typeof aFakeIndividualTrackerDOWith>;
  let env: Env;
  let services: ReturnType<typeof installFakeServicesWith>;
  let router: ReturnType<typeof createApiRouter>;
  let lookup: MockInstance<typeof services.neatQueueService.findActiveSeriesForObserver>;
  let start: MockInstance<typeof trackerDo.fetch>;
  let ownerId: MockInstance<typeof env.USER_TRACKER_DO.idFromName>;
  let trackerIdFromName: MockInstance<typeof env.INDIVIDUAL_TRACKER_DO.idFromName>;

  beforeEach(() => {
    userDo = aFakeUserTrackerDOWith();
    vi.spyOn(userDo, "addSourceReference").mockResolvedValue({ status: "refreshed", [Symbol.dispose]: vi.fn() });
    trackerDo = aFakeIndividualTrackerDOWith();
    start = vi.spyOn(trackerDo, "fetch").mockImplementation(
      async () =>
        await Promise.resolve(
          new Response(
            JSON.stringify({
              success: true,
              state: {
                type: "neatqueue",
                userId: "owner",
                trackerId: "tracker",
                status: "active",
                startTime: startedAt,
                lastUpdateTime: startedAt,
                idleTimeoutHours: 1,
                hasActiveSeries: true,
              },
            }),
            { status: 200 },
          ),
        ),
    );
    env = aFakeEnvWith({
      USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userDo),
      INDIVIDUAL_TRACKER_DO: aFakeDurableObjectNamespaceWith(trackerDo),
    });
    ownerId = vi.spyOn(env.USER_TRACKER_DO, "idFromName");
    trackerIdFromName = vi.spyOn(env.INDIVIDUAL_TRACKER_DO, "idFromName");
    services = installFakeServicesWith({ env });
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: "owner" }));
    lookup = vi.spyOn(services.neatQueueService, "findActiveSeriesForObserver").mockResolvedValue(source);
    router = createApiRouter();
    individualTrackerRoutesRegisterHandler(router, () => services);
  });

  it("uses the authenticated owner and current source without selecting it live", async () => {
    const response = await router.fetch(post({ ...requestBody, userId: "other", title: "forged" }), env);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const { trackerId } = await followNeatQueueContract.fromResponse(response);
    expect(lookup).toHaveBeenCalledWith("123", 5);
    expect(ownerId).toHaveBeenCalledWith("owner");
    expect(trackerIdFromName).toHaveBeenCalledWith(`owner:${trackerId}`);
    expect(userDo.initializeOwner).toHaveBeenCalledWith("owner");
    expect(userDo.addSourceReference).toHaveBeenCalledWith("owner", trackerId);
    expect(userDo.selectSourceReference).not.toHaveBeenCalled();
    expect(userDo.selectPlayerTracker).not.toHaveBeenCalled();
    const body = start.mock.calls[0]?.[1]?.body;
    if (typeof body !== "string") {
      throw new Error("Missing start body");
    }
    expect(individualTrackerStartRequestSchema.parse(JSON.parse(body))).toMatchObject({
      userId: "owner",
      trackerId,
      type: "neatqueue",
      seriesSeed: { title: "Server title" },
    });
  });

  it("requires a session before source lookup or tracker creation", async () => {
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(null);
    const response = await router.fetch(post(requestBody), env);
    expect(response.status).toBe(401);
    expect(lookup).not.toHaveBeenCalled();
    expect(userDo.initializeOwner).not.toHaveBeenCalled();
  });

  it("reuses the source tracker identity for repeated requests", async () => {
    const first = await followNeatQueueContract.fromResponse(await router.fetch(post(requestBody), env));
    const second = await followNeatQueueContract.fromResponse(await router.fetch(post(requestBody), env));
    expect(second.trackerId).toBe(first.trackerId);
    expect(userDo.addSourceReference).toHaveBeenCalledTimes(2);
    expect(userDo.selectSourceReference).not.toHaveBeenCalled();
  });

  it.each([
    { ...requestBody, guildId: "" },
    { ...requestBody, queueNumber: -1 },
    { ...requestBody, trackerStartedAt: "" },
  ])("rejects invalid discovery identifiers", async (body) => {
    const response = await router.fetch(post(body), env);
    expect(response.status).toBe(400);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("rejects missing and replaced source sessions without starting", async () => {
    vi.spyOn(services.neatQueueService, "findActiveSeriesForObserver").mockResolvedValueOnce(null);
    expect((await router.fetch(post(requestBody), env)).status).toBe(404);
    expect((await router.fetch(post({ ...requestBody, trackerStartedAt: "older" }), env)).status).toBe(409);
    expect(start).not.toHaveBeenCalled();
    expect(userDo.initializeOwner).not.toHaveBeenCalled();
  });

  it("surfaces discovery errors", async () => {
    vi.spyOn(services.neatQueueService, "findActiveSeriesForObserver").mockRejectedValue(new Error("unavailable"));
    expect((await router.fetch(post(requestBody), env)).status).toBe(500);
    expect(start).not.toHaveBeenCalled();
  });

  it.each(["refresh-failed", "throws"] as const)(
    "reports a started tracker when directory update %s",
    async (failure) => {
      if (failure === "throws") {
        vi.spyOn(userDo, "addSourceReference").mockRejectedValue(new Error("unavailable"));
      } else {
        vi.spyOn(userDo, "addSourceReference").mockResolvedValue({
          status: "refresh-failed",
          error: "unavailable",
          [Symbol.dispose]: vi.fn(),
        });
      }
      const response = await router.fetch(post(requestBody), env);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: "Source tracker started, but the directory update failed. Check your trackers.",
      });
      expect(start).toHaveBeenCalledOnce();
    },
  );
});

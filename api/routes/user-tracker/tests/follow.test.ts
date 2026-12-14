import type { AutoRouterType } from "itty-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import type { TrackerDirectoryResponse } from "@guilty-spark/shared/contracts/individual-tracker/follow";
import { withStreamerViewSettingsDefaults } from "@guilty-spark/shared/individual-tracker/streamer-view-settings";
import { createApiRouter } from "../../../base/router";
import { aFakeDurableObjectNamespaceWith } from "../../../base/fakes/do.fake";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import { aFakeUserTrackerDOWith } from "../../../durable-objects/user-tracker/fakes/user-tracker-do.fake";
import { aFakeLinkedIdentitiesRow } from "../../../services/database/fakes/database.fake";
import type { DatabaseService } from "../../../services/database/database";
import { installFakeServicesWith } from "../../../services/fakes/services";
import { userTrackerRoutesRegisterHandler } from "../user-tracker";

function getRequest(path: string): Request {
  return new Request(`http://localhost${path}`, { method: "GET" });
}

function postRequest(path: string): Request {
  return new Request(`http://localhost${path}`, { method: "POST" });
}

function wsRequest(path: string): Request {
  return new Request(`http://localhost${path}`, {
    method: "GET",
    headers: {
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Key": "test-websocket-key",
      "Sec-WebSocket-Version": "13",
    },
  });
}

function getRawUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }

  if (input instanceof URL) {
    return input.toString();
  }

  return input.url;
}

describe("/u/:gamertag follow routes", () => {
  let env: Env;
  let router: AutoRouterType;

  beforeEach(() => {
    env = aFakeEnvWith();
    router = createApiRouter();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("GET /u/:gamertag", () => {
    it("returns 404 when gamertag is not found", async () => {
      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env });
        vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(null);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      const res = (await router.fetch(getRequest("/u/UnknownTag"), env)) as Response;

      expect(res.status).toBe(404);
    });

    it("returns the directory from UserTrackerDO and passes userId in the internal request", async () => {
      const identity = aFakeLinkedIdentitiesRow({ UserId: "user-1", Gamertag: "KnownTag" });
      const userTrackerDo = aFakeUserTrackerDOWith({
        viewStateResponse: {
          state: {
            userId: "user-1",
            lastUpdateTime: "2026-07-03T00:00:00.000Z",
            directory: {
              trackers: [
                {
                  type: "user",
                  trackerId: "t1",
                  displayName: "KnownTag",
                  gamertag: "KnownTag",
                  status: "active",
                  isLive: true,
                  matches: [],
                  series: [],
                  lastUpdateTime: "2026-07-03T00:00:00.000Z",
                  lastMatchDiscoveredAt: null,
                  hasActiveSeries: false,
                  hasRecentCompletedSeries: false,
                },
              ],
              liveTrackerId: "t1",
              streamerSettings: withStreamerViewSettingsDefaults({}),
            },
          },
        },
      });
      const userTrackerFetchSpy = vi.spyOn(userTrackerDo, "fetch");
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });

      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env: localEnv });
        vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(identity);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      const res = (await router.fetch(getRequest("/u/KnownTag"), localEnv)) as Response;

      expect(res.status).toBe(200);
      await expect(res.json<TrackerDirectoryResponse>()).resolves.toEqual({
        trackers: [
          {
            type: "user",
            trackerId: "t1",
            displayName: "KnownTag",
            gamertag: "KnownTag",
            status: "active",
            isLive: true,
            matches: [],
            series: [],
            lastUpdateTime: "2026-07-03T00:00:00.000Z",
            lastMatchDiscoveredAt: null,
            hasActiveSeries: false,
            hasRecentCompletedSeries: false,
          },
        ],
        liveTrackerId: "t1",
        streamerSettings: withStreamerViewSettingsDefaults({}),
      });

      const rawUrl = getRawUrl(userTrackerFetchSpy.mock.calls[0]?.[0] ?? "http://do/view-state");
      const parsedUrl = new URL(rawUrl);
      expect(parsedUrl.pathname).toBe("/view-state");
      expect(parsedUrl.searchParams.get("userId")).toBe("user-1");
    });

    it("decodes a percent-encoded gamertag containing a space before looking it up", async () => {
      const identity = aFakeLinkedIdentitiesRow({ UserId: "user-1", Gamertag: "CAP0 CRIMINI" });
      const userTrackerDo = aFakeUserTrackerDOWith({ viewStateResponse: { state: null } });
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });

      let findByGamertagSpy: MockInstance<DatabaseService["findActiveXboxIdentityByGamertag"]> | null = null;
      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env: localEnv });
        findByGamertagSpy = vi
          .spyOn(services.databaseService, "findActiveXboxIdentityByGamertag")
          .mockResolvedValue(identity);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      const res = (await router.fetch(getRequest("/u/CAP0%20CRIMINI"), localEnv)) as Response;

      expect(res.status).toBe(200);
      expect(Preconditions.checkExists(findByGamertagSpy, "findByGamertag spy")).toHaveBeenCalledWith("CAP0 CRIMINI");
    });

    it("returns 400 when the gamertag contains a malformed percent-escape", async () => {
      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env });
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      const res = (await router.fetch(getRequest("/u/Bad%"), env)) as Response;

      expect(res.status).toBe(400);
    });

    it("returns an empty directory when UserTrackerDO has not built state yet", async () => {
      const identity = aFakeLinkedIdentitiesRow({ UserId: "user-1", Gamertag: "EmptyTag" });
      const userTrackerDo = aFakeUserTrackerDOWith({ viewStateResponse: { state: null } });
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });

      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env: localEnv });
        vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(identity);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      const res = (await router.fetch(getRequest("/u/EmptyTag"), localEnv)) as Response;

      expect(res.status).toBe(200);
      await expect(res.json<TrackerDirectoryResponse>()).resolves.toEqual({
        trackers: [],
        liveTrackerId: null,
        streamerSettings: withStreamerViewSettingsDefaults({}),
      });
    });
  });

  describe("GET /u/:gamertag/ws", () => {
    it("returns 404 when gamertag is not found", async () => {
      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env });
        vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(null);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      const res = (await router.fetch(wsRequest("/u/UnknownTag/ws"), env)) as Response;

      expect(res.status).toBe(404);
    });

    it("returns 426 when the request is not a websocket upgrade", async () => {
      const identity = aFakeLinkedIdentitiesRow({ UserId: "user-1", Gamertag: "SomeTag" });
      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env });
        vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(identity);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      const res = (await router.fetch(getRequest("/u/SomeTag/ws"), env)) as Response;

      expect(res.status).toBe(426);
    });

    it("decodes a percent-encoded gamertag containing a space before looking it up (websocket route)", async () => {
      const identity = aFakeLinkedIdentitiesRow({ UserId: "user-1", Gamertag: "CAP0 CRIMINI" });
      const userTrackerDo = aFakeUserTrackerDOWith();
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });

      let findByGamertagSpy: MockInstance<DatabaseService["findActiveXboxIdentityByGamertag"]> | null = null;
      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env: localEnv });
        findByGamertagSpy = vi
          .spyOn(services.databaseService, "findActiveXboxIdentityByGamertag")
          .mockResolvedValue(identity);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      const res = (await router.fetch(wsRequest("/u/CAP0%20CRIMINI/ws"), localEnv)) as Response;

      expect(res.headers.get("x-fake-upgrade")).toBe("websocket");
      expect(Preconditions.checkExists(findByGamertagSpy, "findByGamertag spy")).toHaveBeenCalledWith("CAP0 CRIMINI");
    });

    it("forwards websocket upgrades to UserTrackerDO and passes userId in the internal request", async () => {
      const identity = aFakeLinkedIdentitiesRow({ UserId: "user-1", Gamertag: "WsTag" });
      const userTrackerDo = aFakeUserTrackerDOWith();
      const userTrackerFetchSpy = vi.spyOn(userTrackerDo, "fetch");
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });

      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env: localEnv });
        vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(identity);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      const res = (await router.fetch(wsRequest("/u/WsTag/ws"), localEnv)) as Response;

      expect(res.headers.get("x-fake-upgrade")).toBe("websocket");
      const call = userTrackerFetchSpy.mock.calls[0]?.[0];
      expect(call).toBeInstanceOf(Request);
      const request = call as Request;
      const parsedUrl = new URL(request.url);
      expect(parsedUrl.pathname).toBe("/websocket");
      expect(parsedUrl.searchParams.get("userId")).toBe("user-1");
      expect(request.headers.get("Upgrade")).toBe("websocket");
      expect(request.headers.get("Connection")).toBe("Upgrade");
      expect(request.headers.get("Sec-WebSocket-Key")).toBe("test-websocket-key");
      expect(request.headers.get("Sec-WebSocket-Version")).toBe("13");
    });
  });

  describe("POST /u/:gamertag/auto-start", () => {
    it("returns 404 when gamertag is not found", async () => {
      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env });
        vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(null);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      const res = (await router.fetch(postRequest("/u/UnknownTag/auto-start"), env)) as Response;

      expect(res.status).toBe(404);
    });

    it("passes userId, gamertag and xuid to the UserTrackerDO auto-start action", async () => {
      const identity = aFakeLinkedIdentitiesRow({ UserId: "user-1", Gamertag: "KnownTag", ProviderUserId: "xuid-1" });
      const userTrackerDo = aFakeUserTrackerDOWith();
      const userTrackerFetchSpy = vi.spyOn(userTrackerDo, "fetch");
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });

      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env: localEnv });
        vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(identity);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      const res = (await router.fetch(postRequest("/u/KnownTag/auto-start"), localEnv)) as Response;

      expect(res.status).toBe(200);
      const rawUrl = getRawUrl(Preconditions.checkExists(userTrackerFetchSpy.mock.calls[0]?.[0]));
      const parsedUrl = new URL(rawUrl);
      expect(parsedUrl.pathname).toBe("/auto-start");
      expect(parsedUrl.searchParams.get("userId")).toBe("user-1");
      expect(parsedUrl.searchParams.get("gamertag")).toBe("KnownTag");
      expect(parsedUrl.searchParams.get("xuid")).toBe("xuid-1");
    });

    it("forwards the identity's canonical gamertag rather than the raw path param", async () => {
      const identity = aFakeLinkedIdentitiesRow({
        UserId: "user-1",
        Gamertag: "CanonicalTag",
        ProviderUserId: "xuid-1",
      });
      const userTrackerDo = aFakeUserTrackerDOWith();
      const userTrackerFetchSpy = vi.spyOn(userTrackerDo, "fetch");
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });

      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env: localEnv });
        vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(identity);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      await router.fetch(postRequest("/u/RequestedTag/auto-start"), localEnv);

      const rawUrl = getRawUrl(Preconditions.checkExists(userTrackerFetchSpy.mock.calls[0]?.[0]));
      expect(new URL(rawUrl).searchParams.get("gamertag")).toBe("CanonicalTag");
    });

    it("falls back to the validated path gamertag when identity.Gamertag is null", async () => {
      const identity = aFakeLinkedIdentitiesRow({ UserId: "user-1", Gamertag: null, ProviderUserId: "xuid-1" });
      const userTrackerDo = aFakeUserTrackerDOWith();
      const userTrackerFetchSpy = vi.spyOn(userTrackerDo, "fetch");
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });

      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env: localEnv });
        vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(identity);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      const res = (await router.fetch(postRequest("/u/RequestedTag/auto-start"), localEnv)) as Response;

      expect(res.status).toBe(200);
      const rawUrl = getRawUrl(Preconditions.checkExists(userTrackerFetchSpy.mock.calls[0]?.[0]));
      expect(new URL(rawUrl).searchParams.get("gamertag")).toBe("RequestedTag");
    });

    it("returns 500 when the UserTrackerDO auto-start action fails", async () => {
      const identity = aFakeLinkedIdentitiesRow({ UserId: "user-1", Gamertag: "KnownTag", ProviderUserId: "xuid-1" });
      const userTrackerDo = aFakeUserTrackerDOWith({ shouldThrowError: true });
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });

      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env: localEnv });
        vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(identity);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      const res = (await router.fetch(postRequest("/u/KnownTag/auto-start"), localEnv)) as Response;

      expect(res.status).toBe(500);
    });
  });

  describe("read routes", () => {
    it("does not pass auto-start identity params on the directory route", async () => {
      const identity = aFakeLinkedIdentitiesRow({ UserId: "user-1", Gamertag: "KnownTag", ProviderUserId: "xuid-1" });
      const userTrackerDo = aFakeUserTrackerDOWith();
      const userTrackerFetchSpy = vi.spyOn(userTrackerDo, "fetch");
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });

      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env: localEnv });
        vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(identity);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      await router.fetch(getRequest("/u/KnownTag"), localEnv);

      const rawUrl = getRawUrl(Preconditions.checkExists(userTrackerFetchSpy.mock.calls[0]?.[0]));
      const parsedUrl = new URL(rawUrl);
      expect(parsedUrl.searchParams.get("gamertag")).toBeNull();
      expect(parsedUrl.searchParams.get("xuid")).toBeNull();
    });

    it("does not pass auto-start identity params on the websocket route", async () => {
      const identity = aFakeLinkedIdentitiesRow({ UserId: "user-1", Gamertag: "WsTag", ProviderUserId: "xuid-2" });
      const userTrackerDo = aFakeUserTrackerDOWith();
      const userTrackerFetchSpy = vi.spyOn(userTrackerDo, "fetch");
      const localEnv = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTrackerDo) });

      const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => {
        const services = installFakeServicesWith({ env: localEnv });
        vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(identity);
        return services;
      });
      userTrackerRoutesRegisterHandler(router, localInstallServices);

      await router.fetch(wsRequest("/u/WsTag/ws"), localEnv);

      const rawUrl = getRawUrl(Preconditions.checkExists(userTrackerFetchSpy.mock.calls[0]?.[0]));
      const parsedUrl = new URL(rawUrl);
      expect(parsedUrl.searchParams.get("gamertag")).toBeNull();
      expect(parsedUrl.searchParams.get("xuid")).toBeNull();
    });
  });
});

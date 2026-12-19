import { deflateSync } from "node:zlib";
import type { AutoRouterType } from "itty-router";
import { StaticXstsTicketTokenSpartanTokenProvider } from "halo-infinite-api";
import { mock } from "vitest-mock-extended";
import type { MockInstance } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LogService } from "../../../services/log/types";
import { createApiRouter } from "../../../base/router";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import { aFakeAuthSessionWith } from "../../../services/auth/fakes/data";
import { AnalyticsService } from "../../../services/analytics/analytics";
import type { AnalyticsService as AnalyticsServiceInstance } from "../../../services/analytics/analytics";
import { aFakeMatchAnalyticsWith } from "../../../services/analytics/fakes/analytics.fake";
import { aFakeIndividualTrackersRow } from "../../../services/database/fakes/database.fake";
import { installFakeServicesWith } from "../../../services/fakes/services";
import { statsRoutesRegisterHandler } from "../stats";
import { aFakeHaloInfiniteClient } from "../../../services/halo/fakes/infinite-client.fake";
import { aFakeDurableObjectNamespaceWith } from "../../../base/fakes/do.fake";
import { aFakeUserTrackerDOWith } from "../../../durable-objects/user-tracker/fakes/user-tracker-do.fake";

describe("/api/stats/match-analytics (batch)", () => {
  let env: Env;
  let router: AutoRouterType;
  let userDO: ReturnType<typeof aFakeUserTrackerDOWith>;

  beforeEach(() => {
    userDO = aFakeUserTrackerDOWith();
    env = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userDO) });
    router = createApiRouter();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("returns results keyed by matchId with no-store cache header", async () => {
    const analytics = aFakeMatchAnalyticsWith();

    const services = installFakeServicesWith({ env });
    const getBatchMatchAnalyticsSpy: MockInstance<AnalyticsServiceInstance["getBatchMatchAnalytics"]> = vi.spyOn(
      services.analyticsService,
      "getBatchMatchAnalytics",
    );
    getBatchMatchAnalyticsSpy.mockResolvedValue({ "match-1": analytics, "match-2": analytics });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => services);
    statsRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      new Request("http://localhost/api/stats/match-analytics?matchIds=match-1,match-2&modules=killMatrix"),
      env,
    )) as Response;

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");

    const body = await response.json();
    expect(body).toEqual({
      results: {
        "match-1": analytics,
        "match-2": analytics,
      },
    });
    expect(getBatchMatchAnalyticsSpy).toHaveBeenCalledOnce();
    expect(getBatchMatchAnalyticsSpy).toHaveBeenCalledWith(["match-1", "match-2"], ["killMatrix"]);
  });

  it("returns null for matchIds that fail, successful ones with data, and logs the failure count", async () => {
    const analytics = aFakeMatchAnalyticsWith();

    const services = installFakeServicesWith({ env });
    vi.spyOn(services.analyticsService, "getBatchMatchAnalytics").mockResolvedValue({
      "match-ok": analytics,
      "match-fail": null,
    });
    const logWarnSpy: MockInstance<LogService["warn"]> = vi.spyOn(services.logService, "warn");
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => services);
    statsRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      new Request("http://localhost/api/stats/match-analytics?matchIds=match-ok,match-fail"),
      env,
    )) as Response;

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      results: {
        "match-ok": analytics,
        "match-fail": null,
      },
    });
    expect(logWarnSpy).toHaveBeenCalledOnce();
    expect(logWarnSpy).toHaveBeenCalledWith(
      "1/2 match analytics fetches failed",
      new Map([
        ["route", "stats:match-analytics-batch"],
        ["credentialSource", "bot"],
      ]),
    );
  });

  it("returns 400 when matchIds param is missing", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => installFakeServicesWith({ env }));
    statsRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(new Request("http://localhost/api/stats/match-analytics"), env)) as Response;

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toEqual({ error: "Invalid query parameters" });
  });

  it("returns 400 for unsupported modules", async () => {
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => installFakeServicesWith({ env }));
    statsRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      new Request("http://localhost/api/stats/match-analytics?matchIds=match-1&modules=fooBar"),
      env,
    )) as Response;

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toEqual({ error: "Invalid query parameters" });
  });

  it("passes scoreProgression module to analytics service when requested", async () => {
    const analytics = aFakeMatchAnalyticsWith();

    const services = installFakeServicesWith({ env });
    const getBatchMatchAnalyticsSpy: MockInstance<AnalyticsServiceInstance["getBatchMatchAnalytics"]> = vi.spyOn(
      services.analyticsService,
      "getBatchMatchAnalytics",
    );
    getBatchMatchAnalyticsSpy.mockResolvedValue({ "match-1": analytics });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => services);
    statsRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      new Request("http://localhost/api/stats/match-analytics?matchIds=match-1&modules=killMatrix,scoreProgression"),
      env,
    )) as Response;

    expect(response.status).toBe(200);
    expect(getBatchMatchAnalyticsSpy).toHaveBeenCalledWith(["match-1"], ["killMatrix", "scoreProgression"]);
    const body = await response.json();
    expect(body).toEqual({ results: { "match-1": analytics } });
  });

  it("returns 400 when more than five matchIds are provided", async () => {
    const matchIds = Array.from({ length: 6 }, (_, i) => `match-${i.toString()}`).join(",");
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => installFakeServicesWith({ env }));
    statsRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      new Request(`http://localhost/api/stats/match-analytics?matchIds=${matchIds}`),
      env,
    )) as Response;

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toEqual({ error: "Invalid query parameters" });
  });

  it("treats blank trackerId as absent and skips credential resolution", async () => {
    const analytics = aFakeMatchAnalyticsWith();
    const services = installFakeServicesWith({ env });
    const getTrackerSpy = vi.spyOn(services.databaseService, "getIndividualTracker");
    const getClientForUserSpy = vi.spyOn(services.userTokenProvider, "getContextForUser");
    vi.spyOn(services.analyticsService, "getBatchMatchAnalytics").mockResolvedValue({ "match-1": analytics });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => services);
    statsRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      new Request("http://localhost/api/stats/match-analytics?matchIds=match-1&trackerId=%20%20"),
      env,
    )) as Response;

    expect(response.status).toBe(200);
    expect(getTrackerSpy).not.toHaveBeenCalled();
    expect(getClientForUserSpy).not.toHaveBeenCalled();
  });

  it("does not use legacy live flags or unavailable selection authority for credentials", async () => {
    const analytics = aFakeMatchAnalyticsWith();
    const services = installFakeServicesWith({ env });
    vi.spyOn(services.databaseService, "getIndividualTracker").mockResolvedValue(
      aFakeIndividualTrackersRow({ TrackerId: "tracker-1", UserId: "owner-user-1", IsLive: 1 }),
    );
    const getClientForUserSpy = vi.spyOn(services.userTokenProvider, "getContextForUser");
    vi.spyOn(services.analyticsService, "getBatchMatchAnalytics").mockResolvedValue({ "match-1": analytics });
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => services);
    statsRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      new Request("http://localhost/api/stats/match-analytics?matchIds=match-1&trackerId=tracker-1"),
      env,
    )) as Response;

    expect(response.status).toBe(200);
    expect(getClientForUserSpy).not.toHaveBeenCalled();
    vi.spyOn(userDO, "getExplicitSelection").mockRejectedValue(new Error("unavailable"));
    const retry = (await router.fetch(
      new Request("http://localhost/api/stats/match-analytics?matchIds=match-1&trackerId=tracker-1"),
      env,
    )) as Response;
    expect(retry.status).toBe(200);
    expect(getClientForUserSpy).not.toHaveBeenCalled();
  });

  it("falls back to bot analytics service and logs when tracker lookup throws", async () => {
    const analytics = aFakeMatchAnalyticsWith();
    const services = installFakeServicesWith({ env });
    const lookupError = new Error("db down");
    vi.spyOn(services.databaseService, "getIndividualTracker").mockRejectedValue(lookupError);
    vi.spyOn(services.analyticsService, "getBatchMatchAnalytics").mockResolvedValue({ "match-1": analytics });
    const logErrorSpy: MockInstance<LogService["error"]> = vi.spyOn(services.logService, "error");
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => services);
    statsRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      new Request("http://localhost/api/stats/match-analytics?matchIds=match-1&trackerId=tracker-1"),
      env,
    )) as Response;

    expect(response.status).toBe(200);
    expect(logErrorSpy).toHaveBeenCalledWith(
      lookupError,
      new Map([
        ["context", "Failed to resolve user credentials for batch analytics tracker"],
        ["trackerId", "tracker-1"],
      ]),
    );
  });

  it("includes credentialSource as 'bot' in failure warning when using bot credentials", async () => {
    const services = installFakeServicesWith({ env });
    vi.spyOn(services.analyticsService, "getBatchMatchAnalytics").mockResolvedValue({
      "match-ok": aFakeMatchAnalyticsWith(),
      "match-fail": null,
    });
    const logWarnSpy: MockInstance<LogService["warn"]> = vi.spyOn(services.logService, "warn");
    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => services);
    statsRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      new Request("http://localhost/api/stats/match-analytics?matchIds=match-ok,match-fail"),
      env,
    )) as Response;

    expect(response.status).toBe(200);
    expect(logWarnSpy).toHaveBeenCalledWith(
      "1/2 match analytics fetches failed",
      new Map([
        ["route", "stats:match-analytics-batch"],
        ["credentialSource", "bot"],
      ]),
    );
  });

  it("does not use selected owner credentials for a different session", async () => {
    vi.spyOn(userDO, "getExplicitSelection").mockResolvedValue({
      type: "user",
      run: { userId: "owner-user-1", trackerId: "tracker-1", runId: "run" },
      [Symbol.dispose]: vi.fn(),
    });
    const analytics = aFakeMatchAnalyticsWith();
    const services = installFakeServicesWith({ env });

    vi.spyOn(services.databaseService, "getIndividualTracker").mockResolvedValue(
      aFakeIndividualTrackersRow({ TrackerId: "tracker-1", UserId: "owner-user-1", IsLive: 1 }),
    );
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(
      aFakeAuthSessionWith({ userId: "other-user-1" }),
    );
    const getContextForUserSpy = vi.spyOn(services.userTokenProvider, "getContextForUser");
    vi.spyOn(services.analyticsService, "getBatchMatchAnalytics").mockResolvedValue({ "match-1": analytics });

    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => services);
    statsRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      new Request("http://localhost/api/stats/match-analytics?matchIds=match-1&trackerId=tracker-1"),
      env,
    )) as Response;

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ results: { "match-1": analytics } });
    expect(getContextForUserSpy).not.toHaveBeenCalled();
  });

  it("uses the same owner's SDK client for match statistics and film downloads", async () => {
    vi.spyOn(userDO, "getExplicitSelection").mockResolvedValue({
      type: "user",
      run: { userId: "owner-user-1", trackerId: "tracker-1", runId: "run" },
      [Symbol.dispose]: vi.fn(),
    });
    vi.stubGlobal("caches", { default: mock<Cache>() });
    const botClient = aFakeHaloInfiniteClient();
    const services = installFakeServicesWith({ env, haloInfiniteClient: botClient });
    const userClient = aFakeHaloInfiniteClient();
    const userGetMatchStatsSpy = vi.spyOn(userClient, "getMatchStats");
    const botGetMatchStatsSpy = vi.spyOn(services.haloInfiniteClient, "getMatchStats");
    const botSpectateMatchSpy = botClient.spectateMatch.mockRejectedValue(new Error("Unexpected bot film request"));
    const matchId = "9535b946-f30c-4a43-b852-000000slayer";
    const compressedChunk = Uint8Array.from(deflateSync(new Uint8Array(0)));
    vi.spyOn(services.databaseService, "getIndividualTracker").mockResolvedValue(
      aFakeIndividualTrackersRow({ TrackerId: "tracker-1", UserId: "owner-user-1", IsLive: 1 }),
    );
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(
      aFakeAuthSessionWith({ userId: "owner-user-1" }),
    );
    vi.spyOn(services.userTokenProvider, "getContextForUser").mockResolvedValue({
      client: userClient,
      spartanTokenProvider: new StaticXstsTicketTokenSpartanTokenProvider("owner-xsts-token"),
    });
    const userSpectateMatchSpy = userClient.spectateMatch.mockResolvedValue({
      AssetId: "film-asset",
      FilmStatusBond: 0,
      BlobStoragePathPrefix: "https://blob.example/",
      CustomData: {
        MatchId: matchId,
        FilmMajorVersion: 42,
        FilmLength: 1000,
        HasGameEnded: true,
        ManifestRefreshSeconds: 0,
        Chunks: [
          {
            Index: 7,
            ChunkType: 3,
            ChunkStartTimeOffsetMilliseconds: 0,
            DurationMilliseconds: 1000,
            ChunkSize: compressedChunk.byteLength,
            FileRelativePath: "/filmChunk7",
          },
        ],
      },
    });
    const userGetFilmChunkSpy = userClient.getFilmChunk.mockResolvedValue(compressedChunk.buffer);
    statsRoutesRegisterHandler(router, () => services);

    const response = (await router.fetch(
      new Request(`http://localhost/api/stats/match-analytics?matchIds=${matchId}&trackerId=tracker-1`),
      env,
    )) as Response;

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: { [matchId]: { requestedModules: ["killMatrix"], killMatrix: {}, scoreProgression: null } },
    });
    expect(userGetMatchStatsSpy).toHaveBeenCalledWith(matchId, expect.any(Object));
    expect(userSpectateMatchSpy).toHaveBeenCalledWith(matchId);
    expect(userGetFilmChunkSpy).toHaveBeenCalledWith("https://blob.example", "/filmChunk7");
    expect(botGetMatchStatsSpy).not.toHaveBeenCalled();
    expect(botSpectateMatchSpy).not.toHaveBeenCalled();
  });

  it("attempts user credential resolution when tracker is live", async () => {
    vi.spyOn(userDO, "getExplicitSelection").mockResolvedValue({
      type: "user",
      run: { userId: "owner-user-1", trackerId: "tracker-1", runId: "run" },
      [Symbol.dispose]: vi.fn(),
    });
    const analytics = aFakeMatchAnalyticsWith();
    const services = installFakeServicesWith({ env });
    const ownerUserId = "owner-user-1";

    vi.spyOn(services.databaseService, "getIndividualTracker").mockResolvedValue(
      aFakeIndividualTrackersRow({ TrackerId: "tracker-1", UserId: ownerUserId, IsLive: 1 }),
    );
    const getContextForUserSpy = vi.spyOn(services.userTokenProvider, "getContextForUser").mockResolvedValue({
      client: services.haloInfiniteClient,
      spartanTokenProvider: new StaticXstsTicketTokenSpartanTokenProvider("owner-xsts-token"),
    });
    vi.spyOn(services.authService, "validateSession").mockResolvedValue(aFakeAuthSessionWith({ userId: ownerUserId }));
    const botAnalyticsSpy = vi.spyOn(services.analyticsService, "getBatchMatchAnalytics");
    const logWarnSpy: MockInstance<LogService["warn"]> = vi.spyOn(services.logService, "warn");
    const analyticsServiceGetBatchMatchAnalyticsSpy: MockInstance<AnalyticsServiceInstance["getBatchMatchAnalytics"]> =
      vi.spyOn(AnalyticsService.prototype, "getBatchMatchAnalytics");
    analyticsServiceGetBatchMatchAnalyticsSpy.mockResolvedValue({
      "match-1": analytics,
      "match-2": null,
    });

    const localInstallServices = vi.fn<typeof installFakeServicesWith>(() => services);
    statsRoutesRegisterHandler(router, localInstallServices);

    const response = (await router.fetch(
      new Request(
        "http://localhost/api/stats/match-analytics?matchIds=match-1,match-2&modules=killMatrix&trackerId=tracker-1",
      ),
      env,
    )) as Response;

    expect(response.status).toBe(200);
    expect(getContextForUserSpy).toHaveBeenCalledWith(ownerUserId);
    expect(botAnalyticsSpy).not.toHaveBeenCalled();
    expect(analyticsServiceGetBatchMatchAnalyticsSpy).toHaveBeenCalledWith(["match-1", "match-2"], ["killMatrix"]);
    const body = await response.json();
    expect(body).toEqual({ results: { "match-1": analytics, "match-2": null } });
    expect(logWarnSpy).toHaveBeenCalledWith(
      "1/2 match analytics fetches failed",
      new Map([
        ["route", "stats:match-analytics-batch"],
        ["credentialSource", `user:${ownerUserId}`],
      ]),
    );
  });
});

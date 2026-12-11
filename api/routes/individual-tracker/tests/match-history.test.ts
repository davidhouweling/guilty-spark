import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import type * as HaloInfiniteApi from "halo-infinite-api";
import { AssetKind, HaloInfiniteClient, MatchType } from "halo-infinite-api";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { condensedMatchHistoryPageContract } from "@guilty-spark/shared/contracts/individual-tracker/match-history";
import { aFakeMatchStatsWith, aFakePlayerWith } from "@guilty-spark/shared/halo/fakes/data";
import { createApiRouter } from "../../../base/router";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import { installFakeServicesWith } from "../../../services/fakes/services";
import { aFakeHaloInfiniteClient } from "../../../services/halo/fakes/infinite-client.fake";
import { aFakePlayerMatchHistoryWith, getAssetVersion } from "../../../services/halo/fakes/data";
import { aFakeLinkedIdentitiesRow } from "../../../services/database/fakes/database.fake";
import { individualTrackerRoutesRegisterHandler } from "../individual-tracker";
import type { AuthService } from "../../../services/auth/auth";
import { prepareMatchHistoryPage } from "../../../services/halo/prepare-match-history";

vi.mock("halo-infinite-api", async (importOriginal) => {
  const actual = await importOriginal<typeof HaloInfiniteApi>();
  return { ...actual, HaloInfiniteClient: vi.fn(), StaticXstsTicketTokenSpartanTokenProvider: vi.fn() };
});

describe("GET arbitrary player match history", () => {
  const env = aFakeEnvWith();
  let services: ReturnType<typeof installFakeServicesWith>;
  let client: ReturnType<typeof aFakeHaloInfiniteClient>;
  let router: ReturnType<typeof createApiRouter>;
  let validateSession: MockInstance<AuthService["validateSessionWithAuthMetadata"]>;

  beforeEach(() => {
    client = aFakeHaloInfiniteClient();
    services = installFakeServicesWith({ env, haloInfiniteClient: client });
    validateSession = vi.spyOn(services.authService, "validateSessionWithAuthMetadata").mockResolvedValue(null);
    router = createApiRouter();
    individualTrackerRoutesRegisterHandler(router, () => services);
  });

  async function fetchHistory(query = ""): Promise<Response> {
    return await router.fetch(
      new Request(`http://localhost/api/individual-tracker/search/1111111111/matches${query}`),
      env,
    );
  }

  it("uses the anonymous bot with offset, count and category, and preserves empty-page semantics", async () => {
    const clientGetPlayerMatchesSpy = vi.spyOn(client, "getPlayerMatches");
    const response = await fetchHistory("?start=25&count=25&category=custom");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(clientGetPlayerMatchesSpy).toHaveBeenCalledWith("1111111111", MatchType.Custom, 25, 25);
    expect(await condensedMatchHistoryPageContract.fromResponse(response)).toEqual({
      matches: [],
      suggestedGroupings: [],
    });
  });

  it.each([
    "?start=-1",
    "?start=1.5",
    "?start=9007199254740992",
    "?start=",
    "?count=0",
    "?count=26",
    "?count=1e1",
    "?category=ranked",
    "?count=1&count=2",
  ])("rejects invalid query %s before resolving credentials", async (query) => {
    const clientGetPlayerMatchesSpy = vi.spyOn(client, "getPlayerMatches");
    const response = await fetchHistory(query);
    expect(response.status).toBe(400);
    expect(validateSession).not.toHaveBeenCalled();
    expect(clientGetPlayerMatchesSpy).not.toHaveBeenCalled();
  });

  it("returns condensed ordered results, metadata, names and explicit missing detail", async () => {
    const detail = aFakeMatchStatsWith({
      MatchId: "first",
      Players: [aFakePlayerWith({ PlayerId: "xuid(1111111111)", PlayerType: 1 })],
    });
    const matches = ["first", "missing", "mismatched"].map((MatchId) =>
      aFakePlayerMatchHistoryWith({
        MatchId,
        MatchInfo: { ...detail.MatchInfo, Playlist: detail.MatchInfo.MapVariant },
      }),
    );
    const clientGetPlayerMatchesSpy = vi.spyOn(client, "getPlayerMatches").mockResolvedValue(matches);
    vi.spyOn(client, "getMatchStats").mockImplementation(async (id) => {
      if (id === "missing") {
        throw new Error("unavailable");
      }
      if (id === "mismatched") {
        return aFakeMatchStatsWith({ MatchId: "unexpected" });
      }
      return await Promise.resolve(detail);
    });
    const asset = getAssetVersion();
    asset.PublicName = "Asset Name";
    asset.Files.Prefix = "https://example.test/";
    asset.Files.FileRelativePaths = ["hero.png", "thumbnail.png"];
    const clientGetSpecificAssetVersionSpy = vi.spyOn(client, "getSpecificAssetVersion").mockResolvedValue(asset);
    vi.spyOn(services.haloService, "getUsersByXuids").mockResolvedValue([{ xuid: "1111111111", gamertag: "Chief" }]);
    const warn = vi.spyOn(services.logService, "warn");
    const response = await fetchHistory();
    expect(response.status).toBe(200);
    expect(clientGetPlayerMatchesSpy).toHaveBeenCalledWith("1111111111", MatchType.All, 25, 0);
    const page = await condensedMatchHistoryPageContract.fromResponse(response);
    expect(page.matches.map((match) => match.matchId)).toEqual(["first", "missing", "mismatched"]);
    expect(page.matches[0]).toMatchObject({
      mapName: "Asset Name",
      modeName: "Asset Name",
      mapThumbnailUrl: "https://example.test/thumbnail.png",
      matchmakingPlaylist: "Asset Name",
      category: "matchmaking",
      teams: [["Chief"]],
    });
    expect(page.matches[0]?.teamRosterSignature).not.toBeNull();
    expect(page.matches[0]?.score).not.toBeNull();
    expect(page.matches[0]?.trackedPlayerSummary).not.toBeNull();
    expect(page.matches[1]).toMatchObject({
      teams: [],
      score: null,
      teamRosterSignature: null,
      trackedPlayerSummary: null,
      detailStatus: "unavailable",
    });
    expect(page.matches[2]).toMatchObject({ score: null, detailStatus: "mismatched" });
    expect(JSON.stringify(page)).not.toContain("rawMatchStats");
    expect(clientGetSpecificAssetVersionSpy).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("keeps all-detail failures fatal by default and returns explicit unavailable entries when opted in", async () => {
    vi.spyOn(client, "getPlayerMatches").mockResolvedValue([aFakePlayerMatchHistoryWith({ MatchId: "missing" })]);
    vi.spyOn(client, "getMatchStats").mockRejectedValue(new Error("upstream failed"));
    const error = vi.spyOn(services.logService, "error");
    const warn = vi.spyOn(services.logService, "warn");
    expect((await fetchHistory()).status).toBe(500);

    const response = await fetchHistory("?includeUnavailableDetails=true");
    expect(response.status).toBe(200);
    expect(await condensedMatchHistoryPageContract.fromResponse(response)).toMatchObject({
      matches: [
        {
          matchId: "missing",
          outcome: "Win",
          teams: [],
          score: null,
          teamCount: null,
          trackedPlayerSummary: null,
          highlightContribution: null,
          detailStatus: "unavailable",
        },
      ],
    });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledOnce();
  });

  it("awaits every history, detail, name and versioned asset response before starting the next", async () => {
    const calls: string[] = [];
    const releases: (() => void)[] = [];
    let active = 0;
    let maximum = 0;
    async function respond<T>(label: string, value: T): Promise<T> {
      calls.push(label);
      active += 1;
      maximum = Math.max(maximum, active);
      const deferred = Promise.withResolvers<undefined>();
      releases.push(() => {
        deferred.resolve(undefined);
      });
      await deferred.promise;
      active -= 1;
      return value;
    }
    const first = aFakeMatchStatsWith({ MatchId: "first" });
    const last = aFakeMatchStatsWith({ MatchId: "last" });
    last.MatchInfo.MapVariant.VersionId = "new-map";
    const matches = [first, aFakeMatchStatsWith({ MatchId: "missing" }), last].map((detail) =>
      aFakePlayerMatchHistoryWith({
        MatchId: detail.MatchId,
        MatchInfo: { ...detail.MatchInfo, Playlist: first.MatchInfo.MapVariant },
      }),
    );
    vi.spyOn(client, "getPlayerMatches").mockImplementation(async () => respond("history", matches));
    vi.spyOn(client, "getMatchStats").mockImplementation(async (id) => {
      const detail = await respond(`detail:${id}`, id === "last" ? last : first);
      if (id === "missing") {
        throw new Error("unavailable");
      }
      return detail;
    });
    vi.spyOn(services.haloService, "getUsersByXuids").mockImplementation(async () => respond("names", []));
    const clientGetSpecificAssetVersionSpy = vi
      .spyOn(client, "getSpecificAssetVersion")
      .mockImplementation(async (kind, _id, version) => respond(`asset:${String(kind)}:${version}`, getAssetVersion()));
    const expected = [
      "history",
      "detail:first",
      "detail:missing",
      "detail:last",
      "names",
      `asset:${String(AssetKind.Map)}:${first.MatchInfo.MapVariant.VersionId}`,
      `asset:${String(AssetKind.UgcGameVariant)}:${first.MatchInfo.UgcGameVariant.VersionId}`,
      `asset:${String(AssetKind.Playlist)}:${first.MatchInfo.MapVariant.VersionId}`,
      `asset:${String(AssetKind.Map)}:new-map`,
    ];
    const responsePromise = fetchHistory();
    const checkpoints: { calls: string[]; active: number }[] = [];
    for (let index = 0; index < expected.length; index += 1) {
      await vi.waitFor(() => {
        if (calls.length <= index) {
          throw new Error("Waiting for next request");
        }
      });
      checkpoints.push({ calls: [...calls], active });
      Preconditions.checkExists(releases[index])();
    }
    const page = await condensedMatchHistoryPageContract.fromResponse(await responsePromise);
    expect(checkpoints).toEqual(expected.map((_, index) => ({ calls: expected.slice(0, index + 1), active: 1 })));
    expect(maximum).toBe(1);
    expect(active).toBe(0);
    expect(calls).toEqual(expected);
    expect(page.matches.map((match) => match.matchId)).toEqual(["first", "missing", "last"]);
    expect(page.matches[1]).toMatchObject({ teams: [], score: null, trackedPlayerSummary: null });
    expect(clientGetSpecificAssetVersionSpy).toHaveBeenCalledTimes(4);
  });

  it("fails when history or required metadata cannot be fetched", async () => {
    vi.spyOn(client, "getPlayerMatches")
      .mockRejectedValueOnce(new Error("history failed"))
      .mockResolvedValueOnce([aFakePlayerMatchHistoryWith({ MatchId: "first" })]);
    vi.spyOn(client, "getMatchStats").mockResolvedValue(aFakeMatchStatsWith({ MatchId: "first" }));
    vi.spyOn(client, "getSpecificAssetVersion").mockRejectedValue(new Error("asset failed"));
    expect((await fetchHistory()).status).toBe(500);
    expect((await fetchHistory()).status).toBe(500);
  });

  it("rejects malformed player ids without resolving credentials", async () => {
    const response = await router.fetch(
      new Request("http://localhost/api/individual-tracker/search/not-a-xuid/matches"),
      env,
    );
    expect(response.status).toBe(400);
    expect(validateSession).not.toHaveBeenCalled();
  });

  it("enforces page bounds in preparation independently of the route", async () => {
    const clientGetPlayerMatchesSpy = vi.spyOn(client, "getPlayerMatches");
    await expect(
      prepareMatchHistoryPage(client, services.haloService, services.logService, "111", {
        start: 0,
        count: 26,
        category: "all",
      }),
    ).rejects.toThrow("Invalid match history page");
    expect(clientGetPlayerMatchesSpy).not.toHaveBeenCalled();
  });

  it("uses the owner client without a session and falls back to bot on lookup failure", async () => {
    const clientGetPlayerMatchesSpy = vi.spyOn(client, "getPlayerMatches");
    const owner = aFakeHaloInfiniteClient();
    const ownerGetPlayerMatchesSpy = vi.spyOn(owner, "getPlayerMatches");
    vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag")
      .mockResolvedValueOnce(
        aFakeLinkedIdentitiesRow({ UserId: "owner", Gamertag: "Owner", IsActive: 1, Provider: "xbox" }),
      )
      .mockRejectedValueOnce(new Error("database down"));
    vi.spyOn(services.userTokenProvider, "getClientForUser").mockResolvedValue(owner);
    expect((await fetchHistory("?gamertag=Owner")).status).toBe(200);
    expect(ownerGetPlayerMatchesSpy).toHaveBeenCalledOnce();
    expect(clientGetPlayerMatchesSpy).not.toHaveBeenCalled();
    expect((await fetchHistory("?gamertag=Owner")).status).toBe(200);
    expect(clientGetPlayerMatchesSpy).toHaveBeenCalledOnce();
  });

  it("uses owner credentials for history, details and assets while names use the proxy cache service", async () => {
    const clientGetMatchStatsSpy = vi.spyOn(client, "getMatchStats");
    const owner = aFakeHaloInfiniteClient();
    const ownerGetSpecificAssetVersionSpy = vi.spyOn(owner, "getSpecificAssetVersion");
    const detail = aFakeMatchStatsWith({ MatchId: "owner-match" });
    vi.spyOn(owner, "getPlayerMatches").mockResolvedValue([
      aFakePlayerMatchHistoryWith({ MatchId: detail.MatchId, MatchInfo: detail.MatchInfo }),
    ]);
    const ownerGetMatchStatsSpy = vi.spyOn(owner, "getMatchStats").mockResolvedValue(detail);
    vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag").mockResolvedValue(
      aFakeLinkedIdentitiesRow({ UserId: "owner", Gamertag: "Owner", IsActive: 1, Provider: "xbox" }),
    );
    vi.spyOn(services.userTokenProvider, "getClientForUser").mockResolvedValue(owner);
    const users = vi.spyOn(services.haloService, "getUsersByXuids").mockResolvedValue([]);
    const response = await fetchHistory("?gamertag=Owner&count=1");
    const page = await condensedMatchHistoryPageContract.fromResponse(response);
    expect(page.matches).toHaveLength(1);
    expect(page.matches[0]?.matchId).toBe("owner-match");
    expect(ownerGetMatchStatsSpy).toHaveBeenCalledWith("owner-match");
    expect(ownerGetSpecificAssetVersionSpy).toHaveBeenCalled();
    expect(clientGetMatchStatsSpy).not.toHaveBeenCalled();
    expect(users).toHaveBeenCalledOnce();
  });

  it("prefers cached session XSTS over owner credentials without returning tokens", async () => {
    const sessionClient = aFakeHaloInfiniteClient();
    const sessionClientGetPlayerMatchesSpy = vi.spyOn(sessionClient, "getPlayerMatches");
    vi.mocked(HaloInfiniteClient).mockImplementation(function () {
      return sessionClient;
    });
    validateSession.mockResolvedValue({
      session: {
        sessionId: "s",
        userId: "u",
        accessToken: "secret-access",
        refreshToken: undefined,
        expiresAt: Date.now() + 100000,
        isExpired: false,
      },
      authMetadata: {},
    });
    vi.spyOn(services.authService, "getCachedHaloXstsTokenForAuthMetadata").mockResolvedValue({
      XSTSToken: "secret-xsts",
      userHash: "hash",
      expiresOn: new Date(Date.now() + 100000),
    });
    const lookup = vi.spyOn(services.databaseService, "findActiveXboxIdentityByGamertag");
    const response = await fetchHistory("?gamertag=Owner");
    expect(response.status).toBe(200);
    expect(sessionClientGetPlayerMatchesSpy).toHaveBeenCalledOnce();
    expect(lookup).not.toHaveBeenCalled();
    expect(await response.text()).not.toContain("secret");
  });

  it("preserves unauthorized refresh behavior", async () => {
    const clientGetPlayerMatchesSpy = vi.spyOn(client, "getPlayerMatches");
    validateSession.mockResolvedValue({
      session: {
        sessionId: "s",
        userId: "u",
        accessToken: "expired",
        refreshToken: "r",
        expiresAt: Date.now() - 1,
        isExpired: true,
      },
      authMetadata: {},
    });
    vi.spyOn(services.authService, "getCachedHaloXstsTokenForAuthMetadata").mockResolvedValue(null);
    vi.spyOn(services.authService, "refreshSession").mockResolvedValue(null);
    const response = await fetchHistory();
    expect(response.status).toBe(401);
    expect(clientGetPlayerMatchesSpy).not.toHaveBeenCalled();
  });
});

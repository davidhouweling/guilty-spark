import { matchDetailContract } from "@guilty-spark/shared/contracts/stats/detail";
import {
  aFakeMatchDetailResponseWith,
  aFakeMatchDetailWith,
} from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { RealSeriesMatchesService } from "../series-matches";
import { aFakeSeriesMatchesServiceWith } from "../fakes/series-matches.fake";

describe("RealSeriesMatchesService.getMatchCore", () => {
  let fetchSpy: MockInstance<typeof globalThis.fetch>;
  let service: RealSeriesMatchesService;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
    service = new RealSeriesMatchesService({ apiHost: "https://api.example.com/gateway/" });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("requests and parses a core match with pending nullable enrichment", async () => {
    const core = await aFakeSeriesMatchesServiceWith().getMatchCore("match/1");
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ...core, extra: "ignored" }), { status: 200 }));

    const result = await service.getMatchCore(" match/1 ", " tracker 1 ");

    expect(result).toEqual(core);
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") {
      throw new Error("Expected resolved core");
    }
    expect(result.enrichment).toEqual({ playerNames: "pending", medalMetadata: "pending", assets: "pending" });
    expect(result.detail.map.name).toBeNull();
    expect(result.detail.mode.name).toBeNull();
    expect(result.detail.players[0]?.gamertag).toBeNull();
    expect(result.detail.players[0]?.teamStats[0]?.seriesTeamId).toBeNull();
    expect(result.detail.teams[0]?.medals[0]?.name).toBeNull();
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      "https://api.example.com/gateway/api/stats/match-core?matchId=match%2F1&trackerId=tracker+1",
      { credentials: "include" },
    );
  });

  it.each(["not-found", "forbidden", "fetch-failed"])("preserves unavailable reason %s", async (reason) => {
    const result = { status: "unavailable", matchId: "missing", reason };
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify(result), { status: 200 }));

    await expect(service.getMatchCore("missing", "  ")).resolves.toEqual(result);
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      "https://api.example.com/gateway/api/stats/match-core?matchId=missing",
      { credentials: "include" },
    );
  });

  it.each(["", "  ", "x".repeat(129)])("rejects invalid match IDs before fetching", async (matchId) => {
    await expect(service.getMatchCore(matchId)).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects a malformed core response", async () => {
    const core = await aFakeSeriesMatchesServiceWith().getMatchCore("match-1");
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ...core, enrichment: undefined }), { status: 200 }));

    await expect(service.getMatchCore("match-1")).rejects.toThrow();
  });

  it("rejects an HTTP error even if its body resembles an unavailable result", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: "unavailable", matchId: "match-1", reason: "fetch-failed" }), {
        status: 500,
      }),
    );

    await expect(service.getMatchCore("match-1")).rejects.toThrow("Core match request failed with status 500");
  });

  it("propagates network failures", async () => {
    const error = new Error("network failed");
    fetchSpy.mockRejectedValueOnce(error);

    await expect(service.getMatchCore("match-1")).rejects.toBe(error);
  });
});

describe("RealSeriesMatchesService.getMatchDetails", () => {
  let fetchSpy: MockInstance<typeof globalThis.fetch>;
  let service: RealSeriesMatchesService;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
    service = new RealSeriesMatchesService({ apiHost: "https://api.example.com" });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("requests and validates the ordered condensed match batch", async () => {
    const response = aFakeMatchDetailResponseWith({
      matchIds: ["match-1", "missing"],
      results: [
        { status: "resolved", matchId: "match-1", detail: aFakeMatchDetailWith({ matchId: "match-1" }) },
        { status: "unavailable", matchId: "missing", reason: "not-found" },
      ],
    });
    fetchSpy.mockResolvedValueOnce(matchDetailContract.toResponse(response));

    await expect(service.getMatchDetails(["match-1", "missing"], " tracker-1 ")).resolves.toEqual(response);
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://api.example.com/api/stats/match-details?matchIds=match-1%2Cmissing&trackerId=tracker-1",
      { credentials: "include" },
    );
  });

  it("omits a blank trackerId and rejects malformed batch responses", async () => {
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ results: [] }), { status: 200 }));

    await expect(service.getMatchDetails(["match-1"], "  ")).rejects.toThrow();
    expect(fetchSpy).toHaveBeenCalledWith("https://api.example.com/api/stats/match-details?matchIds=match-1", {
      credentials: "include",
    });
  });

  it("preserves the API host path prefix when adding match and tracker parameters", async () => {
    service = new RealSeriesMatchesService({ apiHost: "https://api.example.com/gateway/" });
    fetchSpy.mockResolvedValueOnce(matchDetailContract.toResponse(aFakeMatchDetailResponseWith()));

    await service.getMatchDetails(["match-1", "match-2"], "tracker-1");

    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      "https://api.example.com/gateway/api/stats/match-details?matchIds=match-1%2Cmatch-2&trackerId=tracker-1",
      { credentials: "include" },
    );
  });

  it("uses the shared batch limit and rejects an oversized request before fetching", async () => {
    await expect(
      service.getMatchDetails(Array.from({ length: 31 }, (_, index) => `match-${index.toString()}`)),
    ).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

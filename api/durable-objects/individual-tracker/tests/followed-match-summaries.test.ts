import { beforeEach, describe, expect, it, vi } from "vitest";
import { RequestError } from "halo-infinite-api";
import type { MatchStats } from "halo-infinite-api";
import { aFakeMatchStatsWith } from "@guilty-spark/shared/halo/fakes/data";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import { aFakeHaloServiceWith } from "../../../services/halo/fakes/halo.fake";
import { aFakeLogServiceWith } from "../../../services/log/fakes/log.fake";
import { hydrateFollowedMatchSummaries } from "../followed-match-summaries";

describe("hydrateFollowedMatchSummaries", () => {
  let env: Env;
  const halo = aFakeHaloServiceWith();
  const log = aFakeLogServiceWith();

  beforeEach(() => {
    vi.restoreAllMocks();
    env = aFakeEnvWith();
    vi.spyOn(halo, "getMapName").mockResolvedValue("Recharge");
    vi.spyOn(halo, "getMapThumbnailUrlStrict").mockResolvedValue(null);
  });

  it("hydrates a neutral summary from the live tracker cache", async () => {
    const match = aFakeMatchStatsWith({ MatchId: "match-1" });
    Object.defineProperty(env.APP_DATA, "get", {
      value: vi.fn<(key: string, type: "json") => Promise<MatchStats | null>>().mockResolvedValue(match),
    });
    const fetchMatch = vi.spyOn(halo, "getMatchDetails");

    const summaries = await hydrateFollowedMatchSummaries(["match-1"], "observer", env, halo, log);

    expect(summaries.get("match-1")).toMatchObject({ matchId: "match-1", outcome: "Unknown", mapName: "Recharge" });
    expect(fetchMatch).not.toHaveBeenCalled();
  });

  it("rejects a cached match with the wrong identity", async () => {
    Object.defineProperty(env.APP_DATA, "get", {
      value: vi
        .fn<(key: string, type: "json") => Promise<MatchStats | null>>()
        .mockResolvedValue(aFakeMatchStatsWith({ MatchId: "different" })),
    });
    await expect(hydrateFollowedMatchSummaries(["match-1"], "observer", env, halo, log)).rejects.toThrow(
      "Unexpected match identity for match-1",
    );
  });

  it("uses the tracker's own player stats when the owner participated", async () => {
    const match = aFakeMatchStatsWith({ MatchId: "match-1" });
    vi.spyOn(halo, "getMatchDetails").mockResolvedValue([match]);
    const summaries = await hydrateFollowedMatchSummaries(["match-1"], "1111111111", env, halo, log);
    expect(summaries.get("match-1")?.outcome).toBe("Win");
    expect(typeof summaries.get("match-1")?.kills).toBe("number");
  });

  it("hydrates a source match without choosing a player when no tracker XUID exists", async () => {
    const match = aFakeMatchStatsWith({ MatchId: "match-1" });
    vi.spyOn(halo, "getMatchDetails").mockResolvedValue([match]);

    const summaries = await hydrateFollowedMatchSummaries(["match-1"], null, env, halo, log);
    const summary = summaries.get("match-1");

    expect(summary).toMatchObject({ matchId: "match-1", outcome: "Unknown", mapName: "Recharge" });
    expect(summary?.kills).toBeUndefined();
    expect(summary?.teamCount).toBe(match.Teams.length);
  });

  it("propagates upstream errors other than a missing match", async () => {
    vi.spyOn(halo, "getMatchDetails").mockRejectedValue(
      new RequestError(new URL("https://example.com"), new Response("", { status: 500 })),
    );
    await expect(hydrateFollowedMatchSummaries(["match-1"], "observer", env, halo, log)).rejects.toThrow();
  });
});

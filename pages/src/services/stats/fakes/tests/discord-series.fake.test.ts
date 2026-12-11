import { seriesDetailContract } from "@guilty-spark/shared/contracts/stats/detail";
import { describe, expect, it } from "vitest";
import { aFakeDiscordSeriesStatsDetailResultWith, aFakeDiscordSeriesStatsServiceWith } from "../discord-series.fake";

describe("FakeDiscordSeriesStatsService", () => {
  it("returns a valid default detail contract", async () => {
    const service = aFakeDiscordSeriesStatsServiceWith();

    const result = await service.getDetail();

    expect(result.status).toBe(200);
    expect(result.retryAfterSeconds).toBeNull();
    expect(seriesDetailContract.safeParse(result.data).success).toBe(true);
  });

  it("returns an overrideable detail result without changing lookup", async () => {
    const detailResult = aFakeDiscordSeriesStatsDetailResultWith({
      status: 503,
      data: { status: "pending-index", guildId: "123", queueNumber: 7777, retryAfterSeconds: 3 },
      retryAfterSeconds: 7,
    });
    const service = aFakeDiscordSeriesStatsServiceWith({ detailResult });

    await expect(service.getDetail()).resolves.toEqual(detailResult);
    expect((await service.getLookup()).status).toBe(200);
  });
});

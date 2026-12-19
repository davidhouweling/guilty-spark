import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import type { SeriesStartedPayload } from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/nudge";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import type { LiveTrackerService } from "../../live-tracker/live-tracker";
import { aFakeLiveTrackerServiceWith } from "../../live-tracker/fakes/live-tracker.fake";
import type { NeatQueueService } from "../neatqueue";
import { aFakeNeatQueueServiceWith } from "../fakes/neatqueue.fake";
import { aFakeNeatQueueStateWith, aFakePlayerAssociationDataWith } from "../fakes/data";
import type { NeatQueueState } from "../types";

function aSeriesContextWith(overrides: Partial<SeriesStartedPayload> = {}): SeriesStartedPayload {
  return {
    type: "started",
    title: "Test Server",
    subtitle: "Queue #5",
    guildIconUrl: null,
    startedAt: "2026-08-01T10:00:00.000Z",
    searchStartTime: "2026-08-01T09:30:00.000Z",
    teams: [],
    ...overrides,
  };
}

describe("NeatQueueService observer discovery", () => {
  let env: Env;
  let neatQueueService: NeatQueueService;
  let liveTrackerService: LiveTrackerService;
  let listSpy: MockInstance<typeof env.APP_DATA.list>;
  let getSpy: MockInstance<(key: string, opts: { type: "json" }) => Promise<NeatQueueState | null>>;
  let snapshotSpy: MockInstance<LiveTrackerService["getObserverSnapshot"]>;

  const listResultWith = (names: string[]): Awaited<ReturnType<typeof env.APP_DATA.list>> => ({
    list_complete: true as const,
    keys: names.map((name) => ({ name })),
    cacheStatus: null,
  });

  beforeEach(() => {
    env = aFakeEnvWith();
    liveTrackerService = aFakeLiveTrackerServiceWith({ env });
    neatQueueService = aFakeNeatQueueServiceWith({ env, liveTrackerService });
    listSpy = vi.spyOn(env.APP_DATA, "list").mockResolvedValue(listResultWith([]));
    getSpy = vi.spyOn(env.APP_DATA, "get");
    snapshotSpy = vi.spyOn(liveTrackerService, "getObserverSnapshot").mockImplementation(async (guildId, queueNumber) =>
      Promise.resolve({
        guildId,
        queueNumber,
        status: "active",
        startedAt: "source-session",
        lastUpdateTime: "2026-08-01T10:00:00.000Z",
        teams: [],
        matchIds: [],
        plannedMaps: [],
      }),
    );
  });

  it("returns an empty array when no queue states exist", async () => {
    const result = await neatQueueService.listActiveSeries();

    expect(listSpy).toHaveBeenCalledWith({ prefix: "neatqueue:state:" });
    expect(result).toEqual([]);
  });

  it("excludes queue states with no series context", async () => {
    listSpy.mockResolvedValue(listResultWith(["neatqueue:state:guild-1:5"]));
    getSpy.mockResolvedValue(aFakeNeatQueueStateWith());

    const result = await neatQueueService.listActiveSeries();

    expect(result).toEqual([]);
  });

  it("returns every active series regardless of whether a specific player is in it", async () => {
    listSpy.mockResolvedValue(listResultWith(["neatqueue:state:guild-1:5", "neatqueue:state:guild-2:9"]));
    const seriesOne = aSeriesContextWith({ title: "Guild One" });
    const seriesTwo = aSeriesContextWith({ title: "Guild Two", startedAt: "2026-08-01T11:00:00.000Z" });
    getSpy.mockImplementation(async (key: string) => {
      if (key === "neatqueue:state:guild-1:5") {
        return Promise.resolve(
          aFakeNeatQueueStateWith({
            seriesContext: seriesOne,
            playersAssociationData: {
              "discord-1": aFakePlayerAssociationDataWith({ discordId: "discord-1", xboxId: "unrelated-xuid" }),
            },
          }),
        );
      }
      return Promise.resolve(aFakeNeatQueueStateWith({ seriesContext: seriesTwo, playersAssociationData: {} }));
    });

    const result = await neatQueueService.listActiveSeries();

    expect(
      result.map(({ guildId, queueNumber, seriesContext, snapshot }) => ({
        guildId,
        queueNumber,
        seriesContext,
        trackerStartedAt: snapshot.startedAt,
      })),
    ).toEqual([
      { guildId: "guild-1", queueNumber: 5, seriesContext: seriesOne, trackerStartedAt: "source-session" },
      { guildId: "guild-2", queueNumber: 9, seriesContext: seriesTwo, trackerStartedAt: "source-session" },
    ]);
  });

  it("includes paused trackers and excludes stopped or missing trackers", async () => {
    listSpy.mockResolvedValue(
      listResultWith(["neatqueue:state:guild-1:1", "neatqueue:state:guild-1:2", "neatqueue:state:guild-1:3"]),
    );
    getSpy.mockResolvedValue(aFakeNeatQueueStateWith({ seriesContext: aSeriesContextWith() }));
    snapshotSpy.mockResolvedValueOnce({
      guildId: "guild-1",
      queueNumber: 1,
      status: "paused",
      startedAt: "source-session",
      lastUpdateTime: "2026-08-01T10:00:00.000Z",
      teams: [],
      matchIds: [],
      plannedMaps: [],
    });
    snapshotSpy.mockResolvedValueOnce(null);
    snapshotSpy.mockResolvedValueOnce(null);

    const result = await neatQueueService.listActiveSeries();

    expect(result.map((series) => series.queueNumber)).toEqual([1]);
  });

  it("surfaces tracker status lookup failures", async () => {
    listSpy.mockResolvedValue(listResultWith(["neatqueue:state:guild-1:5"]));
    getSpy.mockResolvedValue(aFakeNeatQueueStateWith({ seriesContext: aSeriesContextWith() }));
    snapshotSpy.mockRejectedValue(new Error("tracker unavailable"));

    await expect(neatQueueService.listActiveSeries()).rejects.toThrow("tracker unavailable");
  });

  it("rejects a snapshot for a different queue instead of advertising it", async () => {
    listSpy.mockResolvedValue(listResultWith(["neatqueue:state:guild-1:5"]));
    getSpy.mockResolvedValue(aFakeNeatQueueStateWith({ seriesContext: aSeriesContextWith() }));
    snapshotSpy.mockResolvedValue({
      guildId: "guild-1",
      queueNumber: 6,
      status: "active",
      startedAt: "source-session",
      lastUpdateTime: "2026-08-01T10:00:00.000Z",
      teams: [],
      matchIds: [],
      plannedMaps: [],
    });

    await expect(neatQueueService.listActiveSeries()).rejects.toThrow(
      "Live tracker snapshot does not match the discovered queue",
    );
  });

  it("follows KV list pagination across multiple pages", async () => {
    listSpy.mockImplementation(async (options?: KVNamespaceListOptions): Promise<KVNamespaceListResult<unknown>> => {
      if (options?.cursor === "page-2") {
        return Promise.resolve(listResultWith(["neatqueue:state:guild-2:9"]));
      }
      return Promise.resolve({
        list_complete: false,
        cursor: "page-2",
        keys: [{ name: "neatqueue:state:guild-1:5" }],
        cacheStatus: null,
      });
    });
    getSpy.mockImplementation(async (key: string) => {
      if (key === "neatqueue:state:guild-2:9") {
        return Promise.resolve(aFakeNeatQueueStateWith({ seriesContext: aSeriesContextWith() }));
      }
      return Promise.resolve(aFakeNeatQueueStateWith());
    });

    const result = await neatQueueService.listActiveSeries();

    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(listSpy).toHaveBeenCalledWith({ prefix: "neatqueue:state:", cursor: "page-2" });
    expect(result).toHaveLength(1);
    expect(result[0]?.guildId).toBe("guild-2");
  });

  it("ignores queue state keys with a non-numeric queue number", async () => {
    listSpy.mockResolvedValue(listResultWith(["neatqueue:state:guild-1:not-a-number"]));

    const result = await neatQueueService.listActiveSeries();

    expect(result).toEqual([]);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("finds one source by queue identity without scanning the discovery directory", async () => {
    const seriesContext = aSeriesContextWith();
    getSpy.mockResolvedValue(aFakeNeatQueueStateWith({ seriesContext }));

    const result = await neatQueueService.findActiveSeriesForObserver("guild-1", 5);

    expect(listSpy).not.toHaveBeenCalled();
    expect(getSpy).toHaveBeenCalledWith("neatqueue:state:guild-1:5", { type: "json" });
    expect(snapshotSpy).toHaveBeenCalledWith("guild-1", 5);
    expect(result).toEqual({
      guildId: "guild-1",
      queueNumber: 5,
      seriesContext,
      snapshot: {
        guildId: "guild-1",
        queueNumber: 5,
        status: "active",
        startedAt: "source-session",
        lastUpdateTime: "2026-08-01T10:00:00.000Z",
        teams: [],
        matchIds: [],
        plannedMaps: [],
      },
    });
  });

  it("returns null when the queue context or live tracker snapshot is missing", async () => {
    getSpy.mockResolvedValueOnce(aFakeNeatQueueStateWith());
    await expect(neatQueueService.findActiveSeriesForObserver("guild-1", 5)).resolves.toBeNull();

    getSpy.mockResolvedValueOnce(aFakeNeatQueueStateWith({ seriesContext: aSeriesContextWith() }));
    snapshotSpy.mockResolvedValueOnce(null);
    await expect(neatQueueService.findActiveSeriesForObserver("guild-1", 5)).resolves.toBeNull();
  });

  it("surfaces queue and tracker lookup failures instead of treating them as missing", async () => {
    getSpy.mockRejectedValueOnce(new Error("queue lookup unavailable"));
    await expect(neatQueueService.findActiveSeriesForObserver("guild-1", 5)).rejects.toThrow(
      "queue lookup unavailable",
    );

    getSpy.mockResolvedValueOnce(aFakeNeatQueueStateWith({ seriesContext: aSeriesContextWith() }));
    snapshotSpy.mockRejectedValueOnce(new Error("tracker lookup unavailable"));
    await expect(neatQueueService.findActiveSeriesForObserver("guild-1", 5)).rejects.toThrow(
      "tracker lookup unavailable",
    );
  });
});

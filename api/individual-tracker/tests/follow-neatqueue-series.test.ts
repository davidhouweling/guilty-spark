import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import {
  individualTrackerStartContract,
  individualTrackerStartRequestSchema,
} from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/lifecycle";
import type { ActiveSeriesForObserver } from "../../services/neatqueue/types";
import { aFakeDurableObjectNamespaceWith } from "../../base/fakes/do.fake";
import { aFakeEnvWith } from "../../base/fakes/env.fake";
import { aFakeIndividualTrackerDOWith } from "../../durable-objects/individual-tracker/fakes/individual-tracker-do.fake";
import type { FakeIndividualTrackerDO } from "../../durable-objects/individual-tracker/fakes/individual-tracker-do.fake";
import { aFakeUserTrackerDOWith } from "../../durable-objects/user-tracker/fakes/user-tracker-do.fake";
import type { UserTrackerDO } from "../../durable-objects/user-tracker/user-tracker-do";
import type { IndividualTrackerDO } from "../../durable-objects/individual-tracker/individual-tracker-do";
import type { NeatQueueService } from "../../services/neatqueue/neatqueue";
import { aFakeNeatQueueServiceWith } from "../../services/neatqueue/fakes/neatqueue.fake";
import {
  followNeatQueueSeries,
  NeatQueueSeriesNotFoundError,
  NeatQueueSeriesSessionChangedError,
} from "../follow-neatqueue-series";

function anActiveSeriesForObserver(): ActiveSeriesForObserver {
  return {
    guildId: "guild-1",
    queueNumber: 5,
    seriesContext: {
      type: "started",
      title: "Test Server",
      subtitle: "Queue #5",
      guildIconUrl: null,
      startedAt: "2026-08-01T09:30:00.000Z",
      teams: [],
    },
    snapshot: {
      guildId: "guild-1",
      queueNumber: 5,
      status: "active",
      startedAt: "2026-08-01T10:00:00.000Z",
      lastUpdateTime: "2026-08-01T10:15:00.000Z",
      teams: [{ id: 0, name: "Team A", players: [{ gamertag: "Chief", xboxId: "xuid-1" }] }],
      matchIds: ["match-1"],
      plannedMaps: [],
    },
  };
}

describe("followNeatQueueSeries", () => {
  let env: Env;
  let neatQueueService: NeatQueueService;
  let sourceDo: FakeIndividualTrackerDO;
  let startSpy: MockInstance<FakeIndividualTrackerDO["fetch"]>;
  let userTrackerDo: ReturnType<typeof aFakeUserTrackerDOWith>;
  let addSourceReferenceSpy: MockInstance<ReturnType<typeof aFakeUserTrackerDOWith>["addSourceReference"]>;
  let userTrackerIdFromNameSpy: MockInstance<Env["USER_TRACKER_DO"]["idFromName"]>;
  let individualTrackerIdFromNameSpy: MockInstance<Env["INDIVIDUAL_TRACKER_DO"]["idFromName"]>;

  beforeEach(() => {
    const trackerId = "neatqueue-guild-1-5-2026-08-01T10%3A00%3A00.000Z";
    sourceDo = aFakeIndividualTrackerDOWith();
    startSpy = vi.spyOn(sourceDo, "fetch").mockImplementation(async () => {
      const response = await Promise.resolve(
        individualTrackerStartContract.toResponse({
          success: true,
          state: {
            type: "neatqueue",
            userId: "user-1",
            trackerId,
            status: "active",
            startTime: "2026-08-01T10:00:00.000Z",
            lastUpdateTime: "2026-08-01T10:00:00.000Z",
            searchStartTime: "2026-08-01T09:30:00.000Z",
            idleTimeoutHours: 1,
            hasActiveSeries: true,
          },
        }),
      );
      return response;
    });
    userTrackerDo = aFakeUserTrackerDOWith();
    addSourceReferenceSpy = vi.spyOn(userTrackerDo, "addSourceReference").mockResolvedValue({
      status: "refreshed",
      [Symbol.dispose]: vi.fn(),
    });
    const userNamespace = aFakeDurableObjectNamespaceWith<UserTrackerDO>(userTrackerDo);
    const individualNamespace = aFakeDurableObjectNamespaceWith<IndividualTrackerDO>(sourceDo);
    env = aFakeEnvWith({
      INDIVIDUAL_TRACKER_DO: individualNamespace,
      USER_TRACKER_DO: userNamespace,
    });
    userTrackerIdFromNameSpy = vi.spyOn(env.USER_TRACKER_DO, "idFromName");
    individualTrackerIdFromNameSpy = vi.spyOn(env.INDIVIDUAL_TRACKER_DO, "idFromName");
    neatQueueService = aFakeNeatQueueServiceWith({ env });
    vi.spyOn(neatQueueService, "findActiveSeriesForObserver").mockResolvedValue(anActiveSeriesForObserver());
  });

  it("starts an owner-scoped source tracker and registers it without making it live", async () => {
    const initializeOwnerSpy = vi.spyOn(userTrackerDo, "initializeOwner");

    const result = await followNeatQueueSeries({
      env,
      neatQueueService,
      userId: "user-1",
      guildId: "guild-1",
      queueNumber: 5,
      trackerStartedAt: "2026-08-01T10:00:00.000Z",
    });

    expect(result.trackerId).toBe("neatqueue-guild-1-5-2026-08-01T10%3A00%3A00.000Z");
    expect(result.state.type).toBe("neatqueue");
    expect(userTrackerIdFromNameSpy).toHaveBeenCalledWith("user-1");
    expect(individualTrackerIdFromNameSpy).toHaveBeenCalledWith(`user-1:${result.trackerId}`);
    expect(initializeOwnerSpy).toHaveBeenCalledWith("user-1");
    expect(startSpy).toHaveBeenCalledWith("http://do/start", expect.objectContaining({ method: "POST" }));
    expect(initializeOwnerSpy.mock.invocationCallOrder[0]).toBeLessThan(
      startSpy.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(startSpy.mock.invocationCallOrder[0]).toBeLessThan(
      addSourceReferenceSpy.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(userTrackerDo.addSourceReference).toHaveBeenCalledWith("user-1", result.trackerId);
    expect(userTrackerDo.selectSourceReference).not.toHaveBeenCalled();

    const rawStartBody = startSpy.mock.calls[0]?.[1]?.body;
    if (typeof rawStartBody !== "string") {
      throw new Error("Expected source start request body to be JSON");
    }
    const startRequest = individualTrackerStartRequestSchema.parse(JSON.parse(rawStartBody));
    expect(startRequest).toMatchObject({
      type: "neatqueue",
      userId: "user-1",
      trackerId: result.trackerId,
      searchStartTime: "2026-08-01T09:30:00.000Z",
      seriesSeed: {
        queue: { guildId: "guild-1", queueNumber: 5 },
        startedAt: "2026-08-01T10:00:00.000Z",
        matchIds: ["match-1"],
        teams: [{ id: 0, name: "Team A", players: [{ discordId: null, discordName: null, gamertag: "Chief" }] }],
      },
    });
    expect(startRequest).not.toHaveProperty("xuid");
    expect(startRequest).not.toHaveProperty("gamertag");
    expect(startRequest).not.toHaveProperty("selection");
  });

  it("reuses the same temporary tracker identity for repeated starts of the same source session", async () => {
    const options = {
      env,
      neatQueueService,
      userId: "user-1",
      guildId: "guild-1",
      queueNumber: 5,
      trackerStartedAt: "2026-08-01T10:00:00.000Z",
    };

    const first = await followNeatQueueSeries(options);
    const second = await followNeatQueueSeries(options);

    expect(second.trackerId).toBe(first.trackerId);
  });

  it("surfaces discovery failures and does not initialize an owner without a source", async () => {
    vi.spyOn(neatQueueService, "findActiveSeriesForObserver").mockRejectedValueOnce(
      new Error("source lookup unavailable"),
    );

    await expect(
      followNeatQueueSeries({
        env,
        neatQueueService,
        userId: "user-1",
        guildId: "guild-1",
        queueNumber: 5,
        trackerStartedAt: "2026-08-01T10:00:00.000Z",
      }),
    ).rejects.toThrow("source lookup unavailable");
    expect(userTrackerDo.initializeOwner).not.toHaveBeenCalled();
  });

  it("rejects a replaced source session before starting a tracker", async () => {
    await expect(
      followNeatQueueSeries({
        env,
        neatQueueService,
        userId: "user-1",
        guildId: "guild-1",
        queueNumber: 5,
        trackerStartedAt: "older-source-session",
      }),
    ).rejects.toBeInstanceOf(NeatQueueSeriesSessionChangedError);
    expect(startSpy).not.toHaveBeenCalled();
    expect(userTrackerDo.initializeOwner).not.toHaveBeenCalled();
  });

  it("reports a missing source instead of starting from stale discovery context", async () => {
    vi.spyOn(neatQueueService, "findActiveSeriesForObserver").mockResolvedValueOnce(null);

    await expect(
      followNeatQueueSeries({
        env,
        neatQueueService,
        userId: "user-1",
        guildId: "guild-1",
        queueNumber: 5,
        trackerStartedAt: "2026-08-01T10:00:00.000Z",
      }),
    ).rejects.toBeInstanceOf(NeatQueueSeriesNotFoundError);
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("rejects an invalid source-session timestamp before creating owner state", async () => {
    const source = anActiveSeriesForObserver();
    vi.spyOn(neatQueueService, "findActiveSeriesForObserver").mockResolvedValueOnce({
      ...source,
      snapshot: { ...source.snapshot, startedAt: "invalid" },
    });

    await expect(
      followNeatQueueSeries({
        env,
        neatQueueService,
        userId: "user-1",
        guildId: "guild-1",
        queueNumber: 5,
        trackerStartedAt: "invalid",
      }),
    ).rejects.toThrow("invalid session timestamp");
    expect(userTrackerDo.initializeOwner).not.toHaveBeenCalled();
  });

  it("surfaces a user-directory refresh failure after persisting the source reference", async () => {
    addSourceReferenceSpy.mockResolvedValueOnce({
      status: "refresh-failed",
      error: "directory unavailable",
      [Symbol.dispose]: vi.fn(),
    });

    await expect(
      followNeatQueueSeries({
        env,
        neatQueueService,
        userId: "user-1",
        guildId: "guild-1",
        queueNumber: 5,
        trackerStartedAt: "2026-08-01T10:00:00.000Z",
      }),
    ).rejects.toThrow("Source started but user directory refresh-failed: directory unavailable");
    expect(startSpy).toHaveBeenCalledOnce();
  });
});

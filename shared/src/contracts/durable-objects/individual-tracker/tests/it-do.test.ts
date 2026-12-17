import { describe, expect, it } from "vitest";
import {
  individualTrackerDoStateSchema,
  individualTrackerStartContract,
  individualTrackerStartRequestSchema,
  individualTrackerStateSchema,
} from "../lifecycle";
import type { IndividualTrackerStartRequest, IndividualTrackerStartResponse } from "../lifecycle";
import { individualTrackerStatusContract, individualTrackerViewStateContract } from "../management";
import { seriesStartedPayloadSchema, seriesMapsUpdatedPayloadSchema, seriesSubstitutedPayloadSchema } from "../nudge";
import type { SeriesStartedPayload } from "../nudge";
import {
  editSeriesContract,
  endSeriesContract,
  startSeriesContract,
  resumeSeriesContract,
  trackerRuntimeStateSchema,
  trackerStateSchema,
} from "../../../individual-tracker/tracker";

const validState = {
  type: "user" as const,
  userId: "u1",
  trackerId: "t1",
  xuid: "x1",
  gamertag: "MyTag",
  status: "active" as const,
  startTime: "2024-11-26T11:00:00.000Z",
  lastUpdateTime: "2024-11-26T12:00:00.000Z",
  idleTimeoutHours: 1,
};

describe("individualTrackerStateSchema", () => {
  it("separates runtime fields from required player identity", () => {
    const { xuid, gamertag, ...runtime } = { ...validState, hasActiveSeries: false };
    const neutral = trackerRuntimeStateSchema.parse(runtime);
    expect(neutral).not.toHaveProperty("xuid");
    expect(neutral).not.toHaveProperty("gamertag");
    expect(trackerStateSchema.safeParse(neutral).success).toBe(false);
    expect(trackerStateSchema.parse({ ...neutral, xuid, gamertag })).toMatchObject({
      xuid,
      gamertag,
    });
  });

  it("parses a valid state", () => {
    expect(individualTrackerStateSchema.parse(validState)).toEqual(validState);
  });

  it("parses source-only state without player identity", () => {
    const sourceState = {
      type: "neatqueue" as const,
      userId: "u1",
      trackerId: "source-t1",
      status: "active" as const,
      startTime: "2024-11-26T11:00:00.000Z",
      lastUpdateTime: "2024-11-26T12:00:00.000Z",
      idleTimeoutHours: 1,
    };
    expect(individualTrackerDoStateSchema.parse(sourceState)).toEqual(sourceState);
  });

  it("accepts optional hasActiveSeries", () => {
    expect(individualTrackerStateSchema.parse({ ...validState, hasActiveSeries: true })).toMatchObject({
      hasActiveSeries: true,
    });
  });

  it("rejects an unknown status", () => {
    expect(individualTrackerStateSchema.safeParse({ ...validState, status: "unknown" }).success).toBe(false);
  });
});

describe("individualTrackerStartRequestSchema", () => {
  const validRequest: IndividualTrackerStartRequest = {
    userId: "u1",
    trackerId: "t1",
    xuid: "x1",
    gamertag: "MyTag",
    searchStartTime: "2024-11-26T11:00:00.000Z",
  };
  const sourceRequest = {
    type: "neatqueue" as const,
    userId: "u1",
    trackerId: "source-t1",
    searchStartTime: "2024-11-26T11:00:00.000Z",
    seriesSeed: {
      queue: { guildId: "guild-1", queueNumber: 5 },
      title: "Source",
      subtitle: "Queue",
      guildIconUrl: null,
      startedAt: "2024-11-26T11:00:00.000Z",
      teams: [],
      matchIds: [],
    },
  };

  it("parses a valid start request", () => {
    expect(individualTrackerStartRequestSchema.parse(validRequest)).toEqual(validRequest);
  });

  it("keeps user and source start requirements in the exported type", () => {
    const sourceStart: IndividualTrackerStartRequest = sourceRequest;
    // @ts-expect-error User starts require a player identity.
    const incompleteUserStart: IndividualTrackerStartRequest = {
      userId: "u1",
      trackerId: "t1",
      searchStartTime: "2024-11-26T11:00:00.000Z",
    };
    // @ts-expect-error Source-only starts cannot include player identity.
    const sourceStartWithIdentity: IndividualTrackerStartRequest = { ...sourceRequest, xuid: "x1" };
    expect([sourceStart, incompleteUserStart, sourceStartWithIdentity]).toHaveLength(3);
  });

  it("preserves user start parsing that ignores additional fields", () => {
    expect(individualTrackerStartRequestSchema.parse({ ...validRequest, additionalField: "ignored" })).toEqual(
      validRequest,
    );
  });

  it("accepts an explicit user type and rejects source-only and unknown start types", () => {
    expect(individualTrackerStartRequestSchema.parse({ ...validRequest, type: "user" })).toEqual({
      ...validRequest,
      type: "user",
    });
    expect(individualTrackerStartRequestSchema.safeParse({ ...validRequest, type: "neatqueue" }).success).toBe(false);
    expect(individualTrackerStartRequestSchema.safeParse({ ...validRequest, type: "other" }).success).toBe(false);
  });

  it("rejects a missing required field", () => {
    expect(
      individualTrackerStartRequestSchema.safeParse({
        userId: "u1",
        trackerId: "t1",
        gamertag: "MyTag",
        searchStartTime: "2024-11-26T11:00:00.000Z",
      }).success,
    ).toBe(false);
  });

  it("accepts source-only start with queue seed and rejects player identity", () => {
    expect(individualTrackerStartRequestSchema.parse(sourceRequest)).toEqual(sourceRequest);
    expect(
      individualTrackerStartRequestSchema.safeParse({
        ...sourceRequest,
        xuid: "synthetic-xuid",
        gamertag: "Synthetic",
      }).success,
    ).toBe(false);
  });

  it("validates source-only startedAt boundaries", () => {
    expect(individualTrackerStartRequestSchema.safeParse(sourceRequest).success).toBe(true);
    expect(
      individualTrackerStartRequestSchema.safeParse({
        ...sourceRequest,
        seriesSeed: { ...sourceRequest.seriesSeed, startedAt: "not-a-timestamp" },
      }).success,
    ).toBe(false);
  });
});

describe("individualTrackerStartContract", () => {
  const validResponse: IndividualTrackerStartResponse = { success: true, state: validState };

  it("parses a valid start response", () => {
    expect(individualTrackerStartContract.parse(validResponse)).toEqual(validResponse);
  });

  it("round-trips through toResponse/fromResponse", async () => {
    const response = individualTrackerStartContract.toResponse(validResponse);
    await expect(individualTrackerStartContract.fromResponse(response)).resolves.toEqual(validResponse);
  });

  it("rejects success: false", () => {
    expect(individualTrackerStartContract.safeParse({ success: false, state: validState }).success).toBe(false);
  });
});

describe("individualTrackerStatusContract", () => {
  it("accepts a null state", async () => {
    const response = individualTrackerStatusContract.toResponse({ state: null });
    await expect(individualTrackerStatusContract.fromResponse(response)).resolves.toEqual({ state: null });
  });

  it("accepts a non-null state", () => {
    expect(individualTrackerStatusContract.parse({ state: validState })).toMatchObject({ state: validState });
  });
});

describe("individualTrackerViewStateContract", () => {
  it("accepts a null state", () => {
    expect(individualTrackerViewStateContract.parse({ state: null })).toEqual({ state: null });
  });

  it("accepts a valid view state", () => {
    const viewState = {
      trackerId: "t1",
      displayName: "MyTag",
      gamertag: "MyTag",
      status: "active" as const,
      matches: [],
      series: [],
      lastUpdateTime: "2024-11-26T12:00:00.000Z",
      lastMatchDiscoveredAt: null,
      hasActiveSeries: false,
      hasRecentCompletedSeries: false,
    };
    expect(individualTrackerViewStateContract.parse({ state: viewState })).toMatchObject({ state: viewState });
  });
});

describe("seriesStartedPayloadSchema", () => {
  const validPayload: SeriesStartedPayload = {
    type: "started",
    title: "Eagles vs Cobras",
    subtitle: "Best of 3",
    guildIconUrl: null,
    teams: [
      { id: 0, name: "Eagles", players: [{ discordId: "d1", discordName: "Player1", gamertag: "Tag1", xboxId: "x1" }] },
      { id: 1, name: "Cobras", players: [] },
    ],
  };

  it("parses a valid started payload", () => {
    expect(seriesStartedPayloadSchema.parse(validPayload)).toEqual(validPayload);
  });

  it("accepts confirmed maps on a started nudge", () => {
    const payload = { ...validPayload, plannedMaps: [{ mode: "FFA Slayer", map: "Live Fire" }] };
    expect(seriesStartedPayloadSchema.parse(payload)).toEqual(payload);
  });

  it("rejects a missing title", () => {
    expect(
      seriesStartedPayloadSchema.safeParse({
        subtitle: "Best of 3",
        guildIconUrl: null,
        teams: [],
      }).success,
    ).toBe(false);
  });
});

describe("seriesSubstitutedPayloadSchema", () => {
  it("rejects substitution payload when both players have no identifiers", () => {
    expect(
      seriesSubstitutedPayloadSchema.safeParse({
        type: "substituted",
        teamId: 0,
        playerOut: { discordId: null, discordName: null, gamertag: null, xboxId: null },
        playerIn: { discordId: null, discordName: null, gamertag: null, xboxId: null },
      }).success,
    ).toBe(false);
  });
});

describe("seriesMapsUpdatedPayloadSchema", () => {
  it("accepts a confirmed plan and an empty clear", () => {
    const payload = { type: "maps-updated", maps: [{ mode: "FFA Slayer", map: "Live Fire" }] };
    expect(seriesMapsUpdatedPayloadSchema.parse(payload)).toEqual(payload);
    expect(seriesMapsUpdatedPayloadSchema.parse({ type: "maps-updated", maps: [] })).toEqual({
      type: "maps-updated",
      maps: [],
    });
  });
});

describe("series response contracts", () => {
  it.each([
    ["startSeriesContract", startSeriesContract],
    ["endSeriesContract", endSeriesContract],
    ["editSeriesContract", editSeriesContract],
    ["resumeSeriesContract", resumeSeriesContract],
  ])("%s round-trips { success: true }", async (_name, contract) => {
    const response = contract.toResponse({ success: true });
    await expect(contract.fromResponse(response)).resolves.toEqual({ success: true });
  });
});

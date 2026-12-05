import { describe, expect, it } from "vitest";

import type { LiveTrackerMessage, LiveTrackerStateMessage } from "@guilty-spark/shared/live-tracker/types";
import { FakeLiveTrackerService } from "../live-tracker.fake";
import { createSampleScenario } from "../scenario";
import type { LiveTrackerConnection, SteppableLiveTrackerConnection } from "../../types";

function isSteppableLiveTrackerConnection(
  connection: LiveTrackerConnection,
): connection is SteppableLiveTrackerConnection {
  return "step" in connection && typeof connection.step === "function";
}

describe("FakeLiveTrackerService (fake mode)", () => {
  it("plays sample frames quickly", () => {
    const scenario = createSampleScenario();

    expect(scenario.intervalMs).toBe(2_000);
  });

  it("does not emit frames until stepped, and does not overwrite stopped status", async () => {
    const stateMessage: LiveTrackerStateMessage = {
      type: "state",
      timestamp: "2025-01-01T00:00:00.000Z",
      data: {
        type: "neatqueue",
        guildId: "1",
        guildIcon: null,
        guildName: "Guild 1",
        channelId: "2",
        queueNumber: 3,
        status: "active",
        lastUpdateTime: "2025-01-01T00:00:00.000Z",
        players: [],
        teams: [],
        substitutions: [],
        matchSummaries: [],
        rawMatches: {},
        seriesScore: "0:0",
        configuredScores: null,
        playersAssociationData: {},
      },
    };

    const stoppedStateMessage: LiveTrackerStateMessage = {
      type: "state",
      timestamp: "2025-01-01T00:01:00.000Z",
      data: {
        ...stateMessage.data,
        status: "stopped",
      },
    };

    const scenario = {
      intervalMs: 10,
      frames: [stateMessage, stoppedStateMessage] satisfies readonly LiveTrackerMessage[],
    };

    const service = new FakeLiveTrackerService(scenario, { mode: "manual" });

    const messages: LiveTrackerMessage[] = [];
    const statuses: string[] = [];

    const connection = await service.connect({ type: "team", guildId: "1", queueNumber: "3" });

    connection.subscribe((message: LiveTrackerMessage) => {
      messages.push(message);
    });

    connection.subscribeStatus((status: string) => {
      statuses.push(status);
    });

    await new Promise<void>((resolve) => {
      queueMicrotask(() => {
        resolve();
      });
    });

    expect(statuses).toEqual(["connecting", "connected"]);
    expect(messages).toEqual([]);

    if (!isSteppableLiveTrackerConnection(connection)) {
      throw new Error("Expected steppable fake connection in manual mode");
    }

    connection.step();
    expect(messages.length).toBe(1);

    connection.step();

    expect(statuses.includes("stopped")).toBe(true);

    const lastStatus = statuses[statuses.length - 1];
    expect(lastStatus).toBe("stopped");
  });
});

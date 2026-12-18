import { fileURLToPath } from "node:url";
import { unstable_dev } from "wrangler";
import { expect, it, vi } from "vitest";
import { z } from "zod";

const scriptPath = fileURLToPath(new URL("./individual-tracker-rpc.worker.ts", import.meta.url).href);
const configPath = fileURLToPath(new URL("./individual-tracker-rpc.wrangler.jsonc", import.meta.url).href);
const runSchema = z.object({ userId: z.string(), trackerId: z.string(), runId: z.string().min(1) });
const runsSchema = z.looseObject({ first: runSchema, second: runSchema });
const boundarySchema = z.object({ status: z.number(), denials: z.record(z.string(), z.string()) });
const selectionSchema = z.looseObject({
  first: runSchema,
  other: runSchema,
  second: runSchema,
  foreignOwnerError: z.string(),
  missingTrackerError: z.string(),
});

it("supports player run RPC and preserves the Workers lifecycle boundary", async () => {
  vi.useRealTimers();
  const worker = await unstable_dev(scriptPath, { config: configPath, logLevel: "error", persist: false });
  try {
    const runs = runsSchema.parse(await (await worker.fetch("http://localhost/runs")).json());
    expect(runs).toMatchObject({
      missing: null,
      missingValid: false,
      startStatus: 200,
      valid: true,
      foreignOwner: null,
      foreignTracker: null,
      foreignOwnerValid: false,
      foreignTrackerValid: false,
      emptyValid: false,
      restartStatus: 200,
      oldValid: false,
      replacementValid: true,
      stopStatus: 200,
      stopped: null,
      stoppedValid: false,
      first: { userId: "rpc-owner", trackerId: "rpc-tracker" },
      second: { userId: "rpc-owner", trackerId: "rpc-tracker" },
    });
    expect(runs.first.runId).not.toBe(runs.second.runId);

    const boundary = boundarySchema.parse(await (await worker.fetch("http://localhost/boundary")).json());
    expect(boundary.status).toBe(200);
    for (const method of ["getState", "setState", "withStateLock", "handleStop", "runAlarm"]) {
      expect(boundary.denials[method]).toBe(`TypeError: The RPC receiver does not implement the method "${method}".`);
    }
    for (const method of ["alarm", "webSocketMessage", "webSocketClose", "webSocketError"]) {
      expect(boundary.denials[method]).toBe(
        `TypeError: '${method}' is a reserved method and cannot be called over RPC.`,
      );
    }
    expect(boundary.denials["haloService"]).toMatch(/^TypeError: .*haloService/);
    await expect((await worker.fetch("http://localhost/lifecycle")).json()).resolves.toEqual({
      alarmRan: true,
      status: 101,
      messageRan: true,
      closeRan: true,
    });
  } finally {
    await worker.stop();
  }
}, 30_000);

it("binds a user selection to the actual owned player run across restarts", async () => {
  vi.useRealTimers();
  const worker = await unstable_dev(scriptPath, { config: configPath, logLevel: "error", persist: false });
  try {
    const result = selectionSchema.parse(await (await worker.fetch("http://localhost/selection")).json());
    expect(result).toMatchObject({
      startStatus: 200,
      otherStartStatus: 200,
      first: { userId: "rpc-owner", trackerId: "rpc-tracker" },
      other: { userId: "other", trackerId: "rpc-tracker" },
      selected: { status: "refreshed" },
      firstSelection: { type: "user", run: result.first },
      afterRejected: { type: "user", run: result.first },
      restartStatus: 200,
      afterRestart: null,
      reselected: { status: "refreshed" },
      secondSelection: { type: "user", run: result.second },
    });
    expect(result.foreignOwnerError).toContain("owner mismatch");
    expect(result.missingTrackerError).toContain("run is unavailable");
    expect(result.first.runId).not.toBe(result.other.runId);
    expect(result.first.runId).not.toBe(result.second.runId);
    expect(result.second).toMatchObject({ userId: "rpc-owner", trackerId: "rpc-tracker" });
  } finally {
    await worker.stop();
  }
}, 30_000);

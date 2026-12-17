import { fileURLToPath } from "node:url";
import { unstable_dev } from "wrangler";
import { expect, it, vi } from "vitest";

const scriptPath = fileURLToPath(new URL("./rpc-test-worker.ts", import.meta.url).href);
const wranglerConfigPath = fileURLToPath(new URL("./rpc-test.wrangler.jsonc", import.meta.url).href);

it("supports coordination RPC and keeps internals private in a real Workers binding", async () => {
  vi.useRealTimers();
  const worker = await unstable_dev(scriptPath, {
    config: wranglerConfigPath,
    logLevel: "error",
    persist: false,
  });

  try {
    const coordinationResponse = await worker.fetch("http://localhost/coordination");
    await expect(coordinationResponse.json()).resolves.toEqual({
      added: { status: "refreshed" },
      selected: { status: "refreshed" },
      coordination: {
        sourceTrackerIds: ["source-1"],
        selection: { type: "neatqueue", trackerId: "source-1" },
      },
      status: { state: { userId: "rpc-test-user", lastUpdateTime: expect.any(String) } },
      statusCode: 200,
    });

    const privateMethodResponse = await worker.fetch("http://localhost/private-method");
    await expect(privateMethodResponse.json()).resolves.toEqual({
      internalMethodDenial: 'TypeError: The RPC receiver does not implement the method "loadState".',
      projectionMethodDenial: 'TypeError: The RPC receiver does not implement the method "includeSourceTrackers".',
      webSocketMessageDenial: "TypeError: 'webSocketMessage' is a reserved method and cannot be called over RPC.",
      webSocketCloseDenial: "TypeError: 'webSocketClose' is a reserved method and cannot be called over RPC.",
      webSocketErrorDenial: "TypeError: 'webSocketError' is a reserved method and cannot be called over RPC.",
    });

    const alarmResponse = await worker.fetch("http://localhost/alarm");
    await expect(alarmResponse.json()).resolves.toEqual({ ran: true });

    const webSocketResponse = await worker.fetch("http://localhost/websocket");
    await expect(webSocketResponse.json()).resolves.toEqual({
      status: 101,
      messageReceived: true,
      closeReceived: true,
    });
  } finally {
    await worker.stop();
  }
}, 30_000);

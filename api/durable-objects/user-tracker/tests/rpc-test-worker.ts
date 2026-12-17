import { UserTrackerDO } from "../user-tracker-do";
import type { UserTrackerInternalState } from "../types";

const USER_TRACKER_STATE_KEY = "userTrackerState";
const TEST_ALARM_RAN_KEY = "rpcTestAlarmRan";
const TEST_WEBSOCKET_MESSAGE_RAN_KEY = "rpcTestWebSocketMessageRan";
const TEST_WEBSOCKET_CLOSE_RAN_KEY = "rpcTestWebSocketCloseRan";
const TEST_USER_ID = "rpc-test-user";

export class TestSourceTrackerDO {
  async fetch(): Promise<Response> {
    return Response.json({
      state: {
        trackerId: "source-1",
        displayName: "Source",
        gamertag: null,
        status: "stopped",
        matches: [],
        series: [],
        lastUpdateTime: "2026-01-01T00:00:00.000Z",
        lastMatchDiscoveredAt: null,
        hasActiveSeries: false,
        hasRecentCompletedSeries: false,
      },
    });
  }
}

export class TestUserTrackerDO extends UserTrackerDO {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const runUserTrackerAlarm = this.alarm;
    this.alarm = async (): Promise<void> => {
      await runUserTrackerAlarm();
      await this.ctx.storage.put(TEST_ALARM_RAN_KEY, true);
    };
    const runWebSocketMessage = this.webSocketMessage;
    this.webSocketMessage = async (socket, message): Promise<void> => {
      await runWebSocketMessage(socket, message);
      await this.ctx.storage.put(TEST_WEBSOCKET_MESSAGE_RAN_KEY, true);
    };
    const runWebSocketClose = this.webSocketClose;
    this.webSocketClose = async (socket, code, reason, wasClean): Promise<void> => {
      await runWebSocketClose(socket, code, reason, wasClean);
      await this.ctx.storage.put(TEST_WEBSOCKET_CLOSE_RAN_KEY, true);
    };
    void ctx.blockConcurrencyWhile(async () =>
      ctx.storage.put(USER_TRACKER_STATE_KEY, {
        state: { userId: TEST_USER_ID, lastUpdateTime: "2026-01-01T00:00:00.000Z" },
        viewState: null,
      } satisfies UserTrackerInternalState),
    );
  }

  async scheduleTestAlarm(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + 1);
  }

  async didTestFlagRun(key: string): Promise<boolean> {
    return (await this.ctx.storage.get<boolean>(key)) ?? false;
  }
}

type RpcTestArguments = [] | [null, string] | [null, number, string, boolean];

async function getRpcMethodDenial(
  stub: DurableObjectStub<UserTrackerDO>,
  name: string,
  args: RpcTestArguments = [],
): Promise<string> {
  const method: unknown = Reflect.get(stub, name);
  if (typeof method !== "function") {
    return "Not callable";
  }

  try {
    await Reflect.apply(method, stub, args);
    return "Callable";
  } catch (error) {
    if (
      error instanceof TypeError &&
      (error.message.includes("reserved method and cannot be called over RPC") ||
        error.message.startsWith("The RPC receiver does not implement the method"))
    ) {
      return `${error.name}: ${error.message}`;
    }
    return "Unexpected exception";
  }
}

async function waitForTestFlag(stub: DurableObjectStub<UserTrackerDO>, name: string): Promise<boolean> {
  const method: unknown = Reflect.get(stub, "didTestFlagRun");
  if (typeof method !== "function") {
    return false;
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await Reflect.apply(method, stub, [name])) === true) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const stub = env.USER_TRACKER_DO.getByName("rpc-test");
    const { pathname } = new URL(request.url);

    switch (pathname) {
      case "/coordination": {
        await env.DB.exec("CREATE TABLE IF NOT EXISTS IndividualTrackers (UserId TEXT, CreatedAt TEXT)");
        await env.DB.exec("CREATE TABLE IF NOT EXISTS IndividualTrackerProfiles (UserId TEXT, CreatedAt TEXT)");
        const added = await stub.addSourceReference(TEST_USER_ID, "source-1");
        const selected = await stub.selectSourceReference(TEST_USER_ID, "source-1");
        const status = await stub.fetch(new Request("http://do/status"));
        return Response.json({
          added,
          selected,
          coordination: await stub.getSourceCoordination(TEST_USER_ID),
          status: await status.json(),
          statusCode: status.status,
        });
      }
      case "/private-method": {
        return Response.json({
          internalMethodDenial: await getRpcMethodDenial(stub, "loadState"),
          projectionMethodDenial: await getRpcMethodDenial(stub, "includeSourceTrackers"),
          webSocketMessageDenial: await getRpcMethodDenial(stub, "webSocketMessage", [null, "test"]),
          webSocketCloseDenial: await getRpcMethodDenial(stub, "webSocketClose", [null, 1000, "test", true]),
          webSocketErrorDenial: await getRpcMethodDenial(stub, "webSocketError", [null, "test"]),
        });
      }
      case "/alarm": {
        const scheduleAlarm: unknown = Reflect.get(stub, "scheduleTestAlarm");
        if (typeof scheduleAlarm !== "function") {
          return new Response("Test alarm controls unavailable", { status: 500 });
        }

        await Reflect.apply(scheduleAlarm, stub, []);
        return Response.json({ ran: await waitForTestFlag(stub, TEST_ALARM_RAN_KEY) });
      }
      case "/websocket": {
        await env.DB.exec("CREATE TABLE IF NOT EXISTS IndividualTrackers (UserId TEXT, CreatedAt TEXT)");
        await env.DB.exec("CREATE TABLE IF NOT EXISTS IndividualTrackerProfiles (UserId TEXT, CreatedAt TEXT)");
        const response = await stub.fetch(
          new Request(`http://do/websocket?userId=${TEST_USER_ID}`, { headers: { Upgrade: "websocket" } }),
        );
        const socket = response.webSocket;
        if (socket == null) {
          return new Response("WebSocket upgrade failed", { status: 500 });
        }

        socket.accept();
        socket.send("test");
        const messageReceived = await waitForTestFlag(stub, TEST_WEBSOCKET_MESSAGE_RAN_KEY);
        socket.close(1000, "test complete");
        const closeReceived = await waitForTestFlag(stub, TEST_WEBSOCKET_CLOSE_RAN_KEY);
        return Response.json({ status: response.status, messageReceived, closeReceived });
      }
      default: {
        return new Response("Not Found", { status: 404 });
      }
    }
  },
};

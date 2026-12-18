import { IndividualTrackerDO } from "../individual-tracker-do";

export { IndividualTrackerDO };

export class TestUserTrackerDO {
  fetch(): Response {
    return new Response();
  }
}

export class TestLifecycleTrackerDO extends IndividualTrackerDO {
  public override async alarm(): Promise<void> {
    await super.alarm();
    await this.ctx.storage.put("alarmRan", true);
  }

  public override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    super.webSocketMessage(socket, message);
    this.ctx.waitUntil(this.ctx.storage.put("messageRan", true));
  }

  public override webSocketClose(socket: WebSocket, code: number, reason: string, wasClean: boolean): void {
    super.webSocketClose(socket, code, reason, wasClean);
    this.ctx.waitUntil(this.ctx.storage.put("closeRan", true));
  }

  public async scheduleTestAlarm(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + 1);
  }

  public async didRun(key: string): Promise<boolean> {
    return (await this.ctx.storage.get<boolean>(key)) === true;
  }
}

interface TestEnv extends Env {
  LIFECYCLE_TRACKER_DO: DurableObjectNamespace<TestLifecycleTrackerDO>;
}

const userId = "rpc-owner";
const trackerId = "rpc-tracker";

async function start(stub: DurableObjectStub<IndividualTrackerDO>): Promise<Response> {
  return await stub.fetch("http://do/start", {
    method: "POST",
    body: JSON.stringify({
      userId,
      trackerId,
      xuid: "123",
      gamertag: "Player",
      searchStartTime: new Date().toISOString(),
    }),
  });
}

async function runIdentity(stub: DurableObjectStub<IndividualTrackerDO>): Promise<Response> {
  const missing = await stub.getPlayerRun(userId, trackerId);
  const missingValid = await stub.validatePlayerRun({ userId, trackerId, runId: "missing" });
  const startStatus = (await start(stub)).status;
  const first = await stub.getPlayerRun(userId, trackerId);
  if (first == null) {
    throw new Error("Expected an active run");
  }
  const valid = await stub.validatePlayerRun(first);
  const foreignOwner = await stub.getPlayerRun("other", trackerId);
  const foreignTracker = await stub.getPlayerRun(userId, "other");
  const foreignOwnerValid = await stub.validatePlayerRun({ ...first, userId: "other" });
  const foreignTrackerValid = await stub.validatePlayerRun({ ...first, trackerId: "other" });
  const emptyValid = await stub.validatePlayerRun({ ...first, runId: "" });
  const restartStatus = (await start(stub)).status;
  const second = await stub.getPlayerRun(userId, trackerId);
  if (second == null) {
    throw new Error("Expected a replacement run");
  }
  const oldValid = await stub.validatePlayerRun(first);
  const replacementValid = await stub.validatePlayerRun(second);
  const stopStatus = (await stub.fetch("http://do/stop", { method: "POST" })).status;
  return Response.json({
    missing,
    missingValid,
    startStatus,
    first,
    valid,
    foreignOwner,
    foreignTracker,
    foreignOwnerValid,
    foreignTrackerValid,
    emptyValid,
    restartStatus,
    second,
    oldValid,
    replacementValid,
    stopStatus,
    stopped: await stub.getPlayerRun(userId, trackerId),
    stoppedValid: await stub.validatePlayerRun(second),
  });
}

async function rpcDenial(
  stub: DurableObjectStub<IndividualTrackerDO>,
  name: string,
  property = false,
): Promise<string> {
  try {
    const value: unknown = Reflect.get(stub, name);
    if (property) {
      await value;
    } else {
      if (typeof value !== "function") {
        return "Not callable";
      }
      await Reflect.apply(value, stub, []);
    }
    return "Callable";
  } catch (error) {
    return String(error);
  }
}

async function boundary(env: TestEnv): Promise<Response> {
  const methods = [
    "getState",
    "setState",
    "withStateLock",
    "handleStop",
    "runAlarm",
    "alarm",
    "webSocketMessage",
    "webSocketClose",
    "webSocketError",
  ];
  const denials: Record<string, string> = {};
  for (const method of methods) {
    denials[method] = await rpcDenial(env.INDIVIDUAL_TRACKER_DO.getByName(`${userId}:${trackerId}`), method);
  }
  denials["haloService"] = await rpcDenial(
    env.INDIVIDUAL_TRACKER_DO.getByName(`${userId}:${trackerId}`),
    "haloService",
    true,
  );
  const status = await env.INDIVIDUAL_TRACKER_DO.getByName(`${userId}:${trackerId}`).fetch("http://do/status");
  return Response.json({ denials, status: status.status });
}

async function waitForFlag(stub: DurableObjectStub<TestLifecycleTrackerDO>, flag: string): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await stub.didRun(flag)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

async function lifecycle(stub: DurableObjectStub<TestLifecycleTrackerDO>): Promise<Response> {
  await stub.scheduleTestAlarm();
  const alarmRan = await waitForFlag(stub, "alarmRan");
  const response = await stub.fetch("http://do/websocket", { headers: { Upgrade: "websocket" } });
  const socket = response.webSocket;
  if (socket == null) {
    throw new Error("Expected a WebSocket");
  }
  socket.accept();
  socket.send("ignored");
  const messageRan = await waitForFlag(stub, "messageRan");
  socket.close(1000, "test complete");
  return Response.json({
    alarmRan,
    status: response.status,
    messageRan,
    closeRan: await waitForFlag(stub, "closeRan"),
  });
}

export default {
  async fetch(request: Request, env: TestEnv): Promise<Response> {
    const stub = env.INDIVIDUAL_TRACKER_DO.getByName(`${userId}:${trackerId}`);
    switch (new URL(request.url).pathname) {
      case "/runs": {
        return await runIdentity(stub);
      }
      case "/boundary": {
        return await boundary(env);
      }
      case "/lifecycle": {
        return await lifecycle(env.LIFECYCLE_TRACKER_DO.getByName("lifecycle"));
      }
      default: {
        return new Response("Not Found", { status: 404 });
      }
    }
  },
};

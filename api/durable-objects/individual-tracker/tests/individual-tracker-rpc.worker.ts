import { IndividualTrackerDO } from "../individual-tracker-do";
import { UserTrackerDO } from "../../user-tracker/user-tracker-do";
import type { UserTrackerInternalState } from "../../user-tracker/types";

export { IndividualTrackerDO };

const userId = "rpc-owner";
const trackerId = "rpc-tracker";

export class TestUserTrackerDO {
  fetch(): Response {
    return new Response();
  }
}

export class SelectionUserTrackerDO extends UserTrackerDO {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () =>
      ctx.storage.put("userTrackerState", {
        state: { userId, lastUpdateTime: "2026-01-01T00:00:00.000Z" },
        viewState: null,
      } satisfies UserTrackerInternalState),
    );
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
  SELECTION_USER_TRACKER_DO: DurableObjectNamespace<SelectionUserTrackerDO>;
}

async function start(stub: DurableObjectStub<IndividualTrackerDO>, owner = userId): Promise<Response> {
  return await stub.fetch("http://do/start", {
    method: "POST",
    body: JSON.stringify({
      userId: owner,
      trackerId,
      xuid: "123",
      gamertag: "Player",
      searchStartTime: new Date().toISOString(),
    }),
  });
}

async function selection(env: TestEnv): Promise<Response> {
  await env.DB.exec("CREATE TABLE IF NOT EXISTS IndividualTrackers (UserId TEXT, CreatedAt TEXT)");
  await env.DB.exec("CREATE TABLE IF NOT EXISTS IndividualTrackerProfiles (UserId TEXT, CreatedAt TEXT)");
  const player = env.INDIVIDUAL_TRACKER_DO.getByName(`${userId}:${trackerId}`);
  const otherPlayer = env.INDIVIDUAL_TRACKER_DO.getByName(`other:${trackerId}`);
  const user = env.SELECTION_USER_TRACKER_DO.getByName(userId);
  const startStatus = (await start(player)).status;
  const otherStartStatus = (await start(otherPlayer, "other")).status;
  const first = await player.getPlayerRun(userId, trackerId);
  const other = await otherPlayer.getPlayerRun("other", trackerId);
  const selected = await user.selectPlayerTracker(userId, trackerId);
  const firstSelection = await user.getExplicitSelection(userId);
  let foreignOwnerError = "";
  let missingTrackerError = "";
  try {
    await user.selectPlayerTracker("other", trackerId);
  } catch (error) {
    foreignOwnerError = String(error);
  }
  try {
    await user.selectPlayerTracker(userId, "missing");
  } catch (error) {
    missingTrackerError = String(error);
  }
  const afterRejected = await user.getExplicitSelection(userId);
  const restartStatus = (await start(player)).status;
  const second = await player.getPlayerRun(userId, trackerId);
  const afterRestart = await user.getExplicitSelection(userId);
  const reselected = await user.selectPlayerTracker(userId, trackerId);
  const secondSelection = await user.getExplicitSelection(userId);
  return Response.json({
    startStatus,
    otherStartStatus,
    first,
    other,
    selected,
    firstSelection,
    foreignOwnerError,
    missingTrackerError,
    afterRejected,
    restartStatus,
    second,
    afterRestart,
    reselected,
    secondSelection,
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
      case "/selection": {
        return await selection(env);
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

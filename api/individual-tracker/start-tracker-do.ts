import { individualTrackerStartContract } from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/lifecycle";
import type {
  IndividualTrackerDoState,
  IndividualTrackerStartRequest,
  IndividualTrackerStartResponse,
} from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/lifecycle";

export function trackerDoStub(env: Env, userId: string, trackerId: string): DurableObjectStub {
  const doId = env.INDIVIDUAL_TRACKER_DO.idFromName(`${userId}:${trackerId}`);
  return env.INDIVIDUAL_TRACKER_DO.get(doId);
}

export function assertDoOk(response: Response): void {
  if (!response.ok) {
    throw new Error(`DO request failed with status ${response.status.toString()}`);
  }
}

export async function startTrackerDoWithImport(
  env: Env,
  startRequest: IndividualTrackerStartRequest,
): Promise<IndividualTrackerStartResponse> {
  const stub = trackerDoStub(env, startRequest.userId, startRequest.trackerId);
  const response = await stub.fetch("http://do/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(startRequest),
  });
  assertDoOk(response);
  return await individualTrackerStartContract.fromResponse(response);
}

export async function startTrackerDo(
  env: Env,
  startRequest: IndividualTrackerStartRequest,
): Promise<IndividualTrackerDoState> {
  return (await startTrackerDoWithImport(env, startRequest)).state;
}

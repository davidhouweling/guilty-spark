import { addMinutes } from "date-fns";
import { liveTrackerStoppedObserverSnapshotContract } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-snapshot";
import type { LiveTrackerStoppedObserverSnapshot } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-snapshot";

const SNAPSHOT_PREFIX = "observerTerminal:";
const TRACKER_ALARM_KEY = "observerTrackerAlarm";

export function terminalSnapshotKey(startedAt: string): string {
  return `${SNAPSHOT_PREFIX}${startedAt}`;
}

function snapshotExpiry(snapshot: LiveTrackerStoppedObserverSnapshot): number {
  const expiry = liveTrackerStoppedObserverSnapshotContract.schema.shape.expiresAt.parse(snapshot.expiresAt);
  return new Date(expiry).getTime();
}

function nextExpiry(snapshots: Map<string, LiveTrackerStoppedObserverSnapshot>): number {
  return Math.min(...[...snapshots.values()].map(snapshotExpiry));
}

export async function retainStoppedSnapshot(
  transaction: DurableObjectTransaction,
  snapshot: Omit<LiveTrackerStoppedObserverSnapshot, "status" | "expiresAt">,
): Promise<void> {
  const stopped: LiveTrackerStoppedObserverSnapshot = {
    ...snapshot,
    status: "stopped",
    expiresAt: addMinutes(new Date(), 10).toISOString(),
  };
  await transaction.put(terminalSnapshotKey(stopped.startedAt), stopped);
  const snapshots = await transaction.list<LiveTrackerStoppedObserverSnapshot>({ prefix: SNAPSHOT_PREFIX });
  await transaction.delete(TRACKER_ALARM_KEY);
  const expiry = new Date(stopped.expiresAt).getTime();
  await transaction.setAlarm(snapshots.size > 0 ? Math.min(expiry, nextExpiry(snapshots)) : expiry);
}

export async function scheduleTrackerAlarm(storage: DurableObjectStorage, time: number): Promise<void> {
  await storage.transaction(async (transaction) => {
    const snapshots = await transaction.list<LiveTrackerStoppedObserverSnapshot>({ prefix: SNAPSHOT_PREFIX });
    if (snapshots.size === 0) {
      await transaction.setAlarm(time);
      return;
    }
    await transaction.put(TRACKER_ALARM_KEY, time);
    await transaction.setAlarm(Math.min(time, nextExpiry(snapshots)));
  });
}

export async function processTerminalAlarms(storage: DurableObjectStorage): Promise<boolean> {
  return await storage.transaction(async (transaction) => {
    const snapshots = await transaction.list<LiveTrackerStoppedObserverSnapshot>({ prefix: SNAPSHOT_PREFIX });
    if (snapshots.size === 0) {
      return true;
    }
    const now = Date.now();
    const expired: string[] = [];
    for (const [key, snapshot] of snapshots) {
      if (snapshotExpiry(snapshot) <= now) {
        expired.push(key);
        snapshots.delete(key);
      }
    }
    if (expired.length > 0) {
      await transaction.delete(expired);
    }
    const trackerAlarm = await transaction.get<number>(TRACKER_ALARM_KEY);
    if (trackerAlarm == null || trackerAlarm <= now || snapshots.size === 0) {
      await transaction.delete(TRACKER_ALARM_KEY);
    }
    const expiry = snapshots.size > 0 ? nextExpiry(snapshots) : Infinity;
    const next = trackerAlarm != null && trackerAlarm > now ? Math.min(trackerAlarm, expiry) : expiry;
    if (Number.isFinite(next)) {
      await transaction.setAlarm(next);
    }
    return trackerAlarm == null || trackerAlarm <= now;
  });
}

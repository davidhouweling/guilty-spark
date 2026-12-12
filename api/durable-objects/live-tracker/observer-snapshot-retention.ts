import { addMinutes } from "date-fns";
import { liveTrackerTerminalObserverSnapshotContract } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-snapshot";
import type { LiveTrackerTerminalObserverSnapshot } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-snapshot";
import type { LiveTrackerCompleteRequest } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/lifecycle";
import type { LiveTrackerState } from "./types";

const SNAPSHOT_PREFIX = "observerTerminal:";
const COMPLETION_PREFIX = "observerCompletion:";
const TRACKER_ALARM_KEY = "observerTrackerAlarm";
const COMPLETION_RETRY_INTERVAL_MS = 60 * 1000;
const FOLLOWER_WINDOW_MS = 60 * 1000;

export interface ObserverCompletionWork {
  state: LiveTrackerState;
  completedAt: string;
  nextAttemptAt: number;
}

function completionKey(startedAt: string): string {
  return `${COMPLETION_PREFIX}${startedAt}`;
}

export function terminalSnapshotKey(startedAt: string): string {
  return `${SNAPSHOT_PREFIX}${startedAt}`;
}

function snapshotExpiry(snapshot: LiveTrackerTerminalObserverSnapshot): number {
  const expiry = liveTrackerTerminalObserverSnapshotContract.schema.shape.expiresAt.parse(snapshot.expiresAt);
  return new Date(expiry).getTime();
}

function nextExpiry(snapshots: Map<string, LiveTrackerTerminalObserverSnapshot>): number {
  return Math.min(...[...snapshots.values()].map(snapshotExpiry));
}

function nextCompletion(works: Map<string, ObserverCompletionWork>): number {
  return Math.min(...[...works.values()].map((work) => work.nextAttemptAt));
}

export async function retainTerminalSnapshot(
  transaction: DurableObjectTransaction,
  snapshot: Omit<LiveTrackerTerminalObserverSnapshot, "status" | "expiresAt" | "matchDiscoveryPending">,
  state: LiveTrackerState,
  completion?: LiveTrackerCompleteRequest,
): Promise<void> {
  const completed = completion != null && !completion.cancelled;
  const terminal: LiveTrackerTerminalObserverSnapshot = {
    ...snapshot,
    matchIds: [...new Set([...snapshot.matchIds, ...(completion?.matchIds ?? [])])],
    status: completed ? "completed" : "stopped",
    matchDiscoveryPending: completed,
    expiresAt: addMinutes(new Date(), 10).toISOString(),
  };
  await transaction.put(terminalSnapshotKey(terminal.startedAt), terminal);
  if (completed) {
    const work: ObserverCompletionWork = {
      state,
      completedAt: completion.completedAt,
      nextAttemptAt: Date.now() + COMPLETION_RETRY_INTERVAL_MS,
    };
    await transaction.put(completionKey(terminal.startedAt), work);
  }
  const snapshots = await transaction.list<LiveTrackerTerminalObserverSnapshot>({ prefix: SNAPSHOT_PREFIX });
  const works = await transaction.list<ObserverCompletionWork>({ prefix: COMPLETION_PREFIX });
  await transaction.delete(TRACKER_ALARM_KEY);
  const expiry = new Date(terminal.expiresAt).getTime();
  await transaction.setAlarm(Math.min(expiry, nextExpiry(snapshots), nextCompletion(works)));
}

export async function scheduleTrackerAlarm(storage: DurableObjectStorage, time: number): Promise<void> {
  await storage.transaction(async (transaction) => {
    const snapshots = await transaction.list<LiveTrackerTerminalObserverSnapshot>({ prefix: SNAPSHOT_PREFIX });
    if (snapshots.size === 0) {
      await transaction.setAlarm(time);
      return;
    }
    await transaction.put(TRACKER_ALARM_KEY, time);
    const works = await transaction.list<ObserverCompletionWork>({ prefix: COMPLETION_PREFIX });
    await transaction.setAlarm(Math.min(time, nextExpiry(snapshots), nextCompletion(works)));
  });
}

export async function processTerminalAlarms(
  storage: DurableObjectStorage,
): Promise<{ runTracker: boolean; due: ObserverCompletionWork[] }> {
  return await storage.transaction(async (transaction) => {
    const snapshots = await transaction.list<LiveTrackerTerminalObserverSnapshot>({ prefix: SNAPSHOT_PREFIX });
    if (snapshots.size === 0) {
      return { runTracker: true, due: [] };
    }
    const works = await transaction.list<ObserverCompletionWork>({ prefix: COMPLETION_PREFIX });
    const now = Date.now();
    const expired: string[] = [];
    const due: ObserverCompletionWork[] = [];
    for (const [key, snapshot] of snapshots) {
      const workKey = completionKey(snapshot.startedAt);
      const work = works.get(workKey);
      if (snapshotExpiry(snapshot) <= now) {
        expired.push(key);
        expired.push(workKey);
        snapshots.delete(key);
        works.delete(workKey);
      } else if (work != null && snapshotExpiry(snapshot) - FOLLOWER_WINDOW_MS <= now) {
        await transaction.put(key, { ...snapshot, matchDiscoveryPending: false });
        expired.push(workKey);
        works.delete(workKey);
      } else if (work != null && work.nextAttemptAt <= now) {
        due.push(work);
        const nextAttemptAt = Math.min(
          now + COMPLETION_RETRY_INTERVAL_MS,
          snapshotExpiry(snapshot) - FOLLOWER_WINDOW_MS,
        );
        const next = { ...work, nextAttemptAt };
        await transaction.put(workKey, next);
        works.set(workKey, next);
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
    const trackerTime = trackerAlarm != null && trackerAlarm > now ? trackerAlarm : Infinity;
    const next = Math.min(trackerTime, expiry, nextCompletion(works));
    if (Number.isFinite(next)) {
      await transaction.setAlarm(next);
    }
    return { runTracker: trackerAlarm == null || trackerAlarm <= now, due };
  });
}

export async function mergeDiscoveredMatches(
  storage: DurableObjectStorage,
  startedAt: string,
  matchIds: string[],
): Promise<void> {
  await storage.transaction(async (transaction) => {
    const key = terminalSnapshotKey(startedAt);
    const snapshot = await transaction.get<LiveTrackerTerminalObserverSnapshot>(key);
    if (
      snapshot == null ||
      !snapshot.matchDiscoveryPending ||
      Date.now() >= snapshotExpiry(snapshot) - FOLLOWER_WINDOW_MS
    ) {
      return;
    }
    await transaction.put(key, { ...snapshot, matchIds: [...new Set([...snapshot.matchIds, ...matchIds])] });
  });
}

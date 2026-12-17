import { Preconditions } from "@guilty-spark/shared/base/preconditions";

export interface PlayerSelectionCandidate {
  trackerId: string;
  lifetimeToken: string;
}

// Superseded includes duplicate generations; the caller must not infer the original outcome.
export type TrackerSelectionFenceResult = "applied" | "ineligible" | "superseded";

// Dormant until every player lifecycle write atomically rotates or removes its lifetime token.
// An ineligible candidate consumes its generation without changing the existing player flag.
export async function applyTrackerSelectionFence(
  db: D1Database,
  userId: string,
  generation: number,
  player: PlayerSelectionCandidate | null,
): Promise<TrackerSelectionFenceResult> {
  if (!Number.isSafeInteger(generation) || generation <= 0) {
    throw new Error("Selection generation must be a positive safe integer");
  }
  const trackerId = player?.trackerId ?? null;
  const token = player?.lifetimeToken ?? null;
  const advance = db
    .prepare(
      `INSERT INTO IndividualTrackerSelectionFence (UserId, Generation, Pending) VALUES (?, ?, 1)
       ON CONFLICT(UserId) DO UPDATE SET Generation = excluded.Generation, Pending = 1
       WHERE excluded.Generation > IndividualTrackerSelectionFence.Generation`,
    )
    .bind(userId, generation);
  const clear = db
    .prepare(
      `UPDATE IndividualTrackers SET IsLive = 0 WHERE UserId = ? AND IsLive = 1
       AND EXISTS (SELECT 1 FROM IndividualTrackerSelectionFence WHERE UserId = ? AND Generation = ? AND Pending = 1)
       AND (? IS NULL OR EXISTS (
         SELECT 1 FROM IndividualTrackers AS candidate
         JOIN IndividualTrackerLifetimes AS lifetime ON lifetime.TrackerId = candidate.TrackerId
         WHERE candidate.TrackerId = ? AND candidate.UserId = ? AND candidate.Status != 'stopped' AND lifetime.Token = ?
       ))`,
    )
    .bind(userId, userId, generation, trackerId, trackerId, userId, token);
  const set = db
    .prepare(
      `UPDATE IndividualTrackers SET IsLive = 1 WHERE TrackerId = ? AND UserId = ? AND Status != 'stopped'
       AND EXISTS (SELECT 1 FROM IndividualTrackerLifetimes WHERE TrackerId = ? AND Token = ?)
       AND EXISTS (SELECT 1 FROM IndividualTrackerSelectionFence WHERE UserId = ? AND Generation = ? AND Pending = 1)`,
    )
    .bind(trackerId, userId, trackerId, token, userId, generation);
  const finish = db
    .prepare(
      "UPDATE IndividualTrackerSelectionFence SET Pending = 0 WHERE UserId = ? AND Generation = ? AND Pending = 1",
    )
    .bind(userId, generation);
  const results = await db.batch([advance, clear, set, finish]);
  if (Preconditions.checkExists(results[0]).meta.changes === 0) {
    return "superseded";
  }
  return player != null && Preconditions.checkExists(results[2]).meta.changes === 0 ? "ineligible" : "applied";
}

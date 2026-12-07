import type { MatchDetailResult } from "@guilty-spark/shared/contracts/stats/detail";
import type { LiveMatchCoreState } from "./live-tracker-store";
import type { LiveFullMatchState, LiveReconciledMatch } from "./types";

export function beginFullMatches(
  matchIds: readonly string[],
  previous: ReadonlyMap<string, LiveFullMatchState>,
): ReadonlyMap<string, LiveFullMatchState> {
  return new Map(
    matchIds.map((id) => [id, { detail: previous.get(id)?.detail ?? null, request: { status: "pending" } }]),
  );
}

export function settleFullMatches(
  previous: ReadonlyMap<string, LiveFullMatchState>,
  results: readonly MatchDetailResult[],
): ReadonlyMap<string, LiveFullMatchState> {
  const next = new Map(previous);
  for (const result of results) {
    const current = next.get(result.matchId);
    if (current == null) {
      continue;
    }
    next.set(
      result.matchId,
      result.status === "resolved"
        ? { detail: result.detail, request: { status: "resolved" } }
        : { detail: current.detail, request: { status: "unavailable", reason: result.reason } },
    );
  }
  return next;
}

export function failFullMatches(
  previous: ReadonlyMap<string, LiveFullMatchState>,
  message: string,
): ReadonlyMap<string, LiveFullMatchState> {
  return new Map([...previous].map(([id, state]) => [id, { ...state, request: { status: "error", message } }]));
}

export function reconcileLiveMatches(
  fullById: ReadonlyMap<string, LiveFullMatchState>,
  coreById: ReadonlyMap<string, LiveMatchCoreState>,
): readonly LiveReconciledMatch[] {
  return [...fullById].map(([matchId, full]) => {
    const fullRequest = full.request;
    if (full.detail != null) {
      return { matchId, fullRequest, status: "full", detail: full.detail };
    }
    const core = coreById.get(matchId);
    if (core?.status === "resolved") {
      return { matchId, fullRequest, status: "core", core };
    }
    if (core?.status === "unavailable") {
      return { matchId, fullRequest, status: "unavailable", reason: core.reason };
    }
    if (core?.status === "error") {
      return { matchId, fullRequest, status: "error", message: core.message };
    }
    return { matchId, fullRequest, status: "pending" };
  });
}

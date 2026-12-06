import type { SeriesDetailResponse } from "@guilty-spark/shared/contracts/stats/detail";
import type { LiveTrackerStateMessage } from "@guilty-spark/shared/live-tracker/types";
import { unwrapXuid } from "@guilty-spark/shared/halo/match-stats";
import type { LiveTrackerSubstitutionRenderModel } from "./types";

type Interval = Extract<
  Extract<NonNullable<SeriesDetailResponse["rosterChanges"]>, { status: "available" }>["intervals"][number],
  { status: "available" }
>;

function playerXuid(message: LiveTrackerStateMessage, playerId: string): string | null {
  const associations = message.data.playersAssociationData;
  const xboxId = associations?.[playerId]?.xboxId;
  if (xboxId == null) {
    return null;
  }
  const xuid = unwrapXuid(xboxId);
  if (!/^\d+$/.test(xuid)) {
    return null;
  }
  const matches = Object.values(associations ?? {}).filter(
    (player) => player.xboxId != null && unwrapXuid(player.xboxId) === xuid,
  );
  return matches.length === 1 ? xuid : null;
}

function mappedTeamId(
  message: LiveTrackerStateMessage,
  detail: SeriesDetailResponse,
  teamIndex: number,
): number | null {
  if (detail.aggregation.status !== "resolved") {
    return null;
  }
  const name = message.data.teams.at(teamIndex)?.name;
  if (
    name == null ||
    name.trim().length === 0 ||
    message.data.teams.filter((team) => team.name === name).length !== 1
  ) {
    return null;
  }
  const matches = detail.aggregation.teams.filter((team) => team.name === name);
  return matches.length === 1 ? (matches[0]?.seriesTeamId ?? null) : null;
}

function coveredByEvidence(
  out: string,
  incoming: string,
  timestamp: string,
  teamId: number,
  intervals: readonly Interval[],
): boolean {
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) {
    return false;
  }
  const candidates = intervals.flatMap((interval) =>
    interval.changes.flatMap((change) => {
      if (
        teamId !== change.seriesTeamId ||
        time < Date.parse(interval.afterEndTime) ||
        (!change.removedXuids.includes(out) && !change.addedXuids.includes(incoming))
      ) {
        return [];
      }
      return [{ interval, change }];
    }),
  );
  if (candidates.length !== 1) {
    return false;
  }
  const candidate = candidates.at(0);
  if (candidate == null) {
    return false;
  }
  const observedOut = candidate.change.removedXuids.includes(out);
  const observedIn = candidate.change.addedXuids.includes(incoming);
  return !intervals.some((interval) => {
    const laterTime = Date.parse(interval.beforeStartTime);
    if (laterTime < Date.parse(candidate.interval.beforeStartTime) || laterTime > time) {
      return false;
    }
    return interval.changes.some(
      (change) =>
        (observedOut && change.addedXuids.includes(out)) || (observedIn && change.removedXuids.includes(incoming)),
    );
  });
}

export function reconcileRosterNotices(
  message: LiveTrackerStateMessage | null,
  detail: SeriesDetailResponse | null,
  substitutions: readonly LiveTrackerSubstitutionRenderModel[],
): readonly LiveTrackerSubstitutionRenderModel[] {
  if (
    message == null ||
    detail?.rosterChanges?.status !== "available" ||
    detail.rosterChanges.intervals.some((interval) => interval.status === "unavailable")
  ) {
    return substitutions;
  }
  const intervals = detail.rosterChanges.intervals.filter(
    (interval): interval is Interval =>
      interval.status === "available" &&
      detail.matches.matchIds.includes(interval.beforeMatchId) &&
      detail.matches.matchIds.includes(interval.afterMatchId),
  );
  return substitutions.filter((_substitution, index) => {
    const recorded = message.data.substitutions.at(index);
    if (recorded == null) {
      return true;
    }
    const out = playerXuid(message, recorded.playerOutId);
    const incoming = playerXuid(message, recorded.playerInId);
    const teamId = mappedTeamId(message, detail, recorded.teamIndex);
    return (
      out == null ||
      incoming == null ||
      teamId == null ||
      !coveredByEvidence(out, incoming, recorded.timestamp, teamId, intervals)
    );
  });
}

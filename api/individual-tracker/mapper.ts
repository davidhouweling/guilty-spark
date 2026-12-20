import type { TrackerProfile } from "@guilty-spark/shared/contracts/individual-tracker/profile";
import { INDIVIDUAL_TRACKER_IDLE_TIMEOUT_HOURS } from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import type { UserTracker, TrackerState } from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import type {
  TrackerActiveSeriesContext,
  TrackerSeriesGroup,
  TrackerSeriesPlayer,
  TrackerSeriesTeam,
  TrackerViewState,
} from "@guilty-spark/shared/contracts/individual-tracker/view";
import type { StreamerViewSettings } from "@guilty-spark/shared/individual-tracker/streamer-view-settings";
import type { IndividualTrackerDoState } from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/lifecycle";
import { individualTrackerViewStateContract } from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/management";
import type { IndividualTrackerViewState } from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/management";
import type { IndividualTrackerProfilesRow } from "../services/database/types/individual_tracker_profiles";
import type { IndividualTrackersRow } from "../services/database/types/individual_trackers";

export async function fetchTrackerDoViewState(
  env: Env,
  userId: string,
  trackerId: string,
  statsHighlightSlots?: readonly string[],
): Promise<IndividualTrackerViewState | null> {
  const doId = env.INDIVIDUAL_TRACKER_DO.idFromName(`${userId}:${trackerId}`);
  const stub = env.INDIVIDUAL_TRACKER_DO.get(doId);
  const url = new URL("http://do/view-state");
  if (statsHighlightSlots != null && statsHighlightSlots.length > 0) {
    url.searchParams.set("statsHighlightSlots", JSON.stringify(statsHighlightSlots));
  }
  const response = await stub.fetch(url.toString(), { method: "GET" });
  if (!response.ok) {
    throw new Error(`DO view-state request failed with status ${response.status.toString()}`);
  }
  const result = await individualTrackerViewStateContract.fromResponse(response);
  return result.state;
}

export function computeAccumulated(matches: readonly { outcome: string }[]): {
  total: number;
  wins: number;
  losses: number;
  ties: number;
} {
  let wins = 0;
  let losses = 0;
  let ties = 0;
  for (const match of matches) {
    if (match.outcome === "Win") {
      wins++;
    } else if (match.outcome === "Loss") {
      losses++;
    } else if (match.outcome === "Tie") {
      ties++;
    }
  }
  return { total: matches.length, wins, losses, ties };
}

export function toTrackerProfile(row: IndividualTrackerProfilesRow): TrackerProfile {
  return {
    profileId: row.ProfileId,
    activeIdentityId: row.ActiveIdentityId,
    name: row.Name,
  };
}

function toTrackerState(state: IndividualTrackerDoState): TrackerState | null {
  if (state.type === "neatqueue") {
    return null;
  }
  return {
    userId: state.userId,
    trackerId: state.trackerId,
    xuid: state.xuid,
    gamertag: state.gamertag,
    status: state.status,
    startTime: state.startTime,
    lastUpdateTime: state.lastUpdateTime,
    searchStartTime: state.searchStartTime,
    idleTimeoutHours: INDIVIDUAL_TRACKER_IDLE_TIMEOUT_HOURS,
    hasActiveSeries: state.hasActiveSeries ?? false,
  };
}

function toTrackerSeriesPlayer(player: TrackerSeriesPlayer): TrackerSeriesPlayer {
  return {
    discordId: player.discordId,
    discordName: player.discordName,
    gamertag: player.gamertag,
    xboxId: player.xboxId,
    currentRank: player.currentRank,
    currentRankTier: player.currentRankTier,
    currentRankSubTier: player.currentRankSubTier,
    currentRankMeasurementMatchesRemaining: player.currentRankMeasurementMatchesRemaining,
    currentRankInitialMeasurementMatches: player.currentRankInitialMeasurementMatches,
    allTimePeakRank: player.allTimePeakRank,
    esra: player.esra,
    lastRankedGamePlayed: player.lastRankedGamePlayed,
  };
}

function toTrackerSeriesTeam(team: TrackerSeriesTeam): TrackerSeriesTeam {
  return {
    id: team.id,
    name: team.name,
    ...(team.color !== undefined ? { color: team.color } : {}),
    players: team.players.map(toTrackerSeriesPlayer),
  };
}

function toTrackerSeriesGroup(group: TrackerSeriesGroup): TrackerSeriesGroup {
  return {
    id: group.id,
    matchIds: group.matchIds,
    matchBackgroundUrls: group.matchBackgroundUrls,
    score: group.score,
    killsDeathsAssistsKda: group.killsDeathsAssistsKda,
    damageDealtTakenRatio: group.damageDealtTakenRatio,
    title: group.title,
    subtitle: group.subtitle,
    guildIconUrl: group.guildIconUrl,
    ...(group.teams != null ? { teams: group.teams.map(toTrackerSeriesTeam) } : {}),
    ...(group.plannedMaps !== undefined ? { plannedMaps: group.plannedMaps } : {}),
    ...(group.sourceOutcome !== undefined ? { sourceOutcome: group.sourceOutcome } : {}),
    ...(group.sourceStartedAt !== undefined ? { sourceStartedAt: group.sourceStartedAt } : {}),
    ...(group.knownResultsIncomplete !== undefined ? { knownResultsIncomplete: group.knownResultsIncomplete } : {}),
  };
}

function toTrackerActiveSeriesContext(context: TrackerActiveSeriesContext): TrackerActiveSeriesContext {
  return {
    title: context.title,
    subtitle: context.subtitle,
    guildIconUrl: context.guildIconUrl,
    startedAt: context.startedAt,
    teams: context.teams.map(toTrackerSeriesTeam),
    ...(context.plannedMaps !== undefined ? { plannedMaps: context.plannedMaps } : {}),
  };
}

export async function selectedPlayerTrackerId(env: Env, userId: string): Promise<string | null> {
  const stub = env.USER_TRACKER_DO.get(env.USER_TRACKER_DO.idFromName(userId));
  await stub.initializeOwner(userId);
  const selection = await stub.getExplicitSelection(userId);
  return selection?.type === "user" ? selection.run.trackerId : null;
}

export function toTracker(
  row: IndividualTrackersRow,
  state: IndividualTrackerDoState | null,
  selectedTrackerId: string | null = null,
): UserTracker {
  const status = state?.status ?? row.Status;
  return {
    type: "user",
    trackerId: row.TrackerId,
    gamertag: row.Gamertag,
    xuid: row.Xuid,
    status,
    isLive: row.TrackerId === selectedTrackerId && status !== "stopped",
    state: state == null ? null : toTrackerState(state),
  };
}

export function toTrackerView(
  row: IndividualTrackersRow,
  doState: IndividualTrackerViewState | null,
  streamerSettings?: StreamerViewSettings,
  selectedTrackerId: string | null = null,
): TrackerViewState {
  const status = doState?.status ?? row.Status;
  return {
    trackerId: row.TrackerId,
    displayName: row.Gamertag,
    gamertag: row.Gamertag,
    status,
    isLive: row.TrackerId === selectedTrackerId && status !== "stopped",
    ...(streamerSettings !== undefined ? { streamerSettings } : {}),
    matches:
      doState == null
        ? []
        : doState.matches.map((match) => ({
            matchId: match.matchId,
            startTime: match.startTime,
            endTime: match.endTime,
            mapAssetId: match.mapAssetId,
            mapVersionId: match.mapVersionId,
            mapName: match.mapName,
            mapBackgroundUrl: match.mapBackgroundUrl,
            modeAssetId: match.modeAssetId,
            gameVariantCategory: match.gameVariantCategory,
            outcome: match.outcome,
            score: match.score,
            teamCount: match.teamCount,
            killsDeathsAssistsKda: match.killsDeathsAssistsKda,
            damageDealtTakenRatio: match.damageDealtTakenRatio,
            isMatchmaking: match.isMatchmaking,
            ...(match.matchmakingPlaylist != null ? { matchmakingPlaylist: match.matchmakingPlaylist } : {}),
          })),
    series: doState == null ? [] : doState.series.map(toTrackerSeriesGroup),
    lastUpdateTime: doState == null ? "" : doState.lastUpdateTime,
    lastMatchDiscoveredAt: doState == null ? null : doState.lastMatchDiscoveredAt,
    hasActiveSeries: doState?.hasActiveSeries ?? false,
    hasRecentCompletedSeries: doState?.hasRecentCompletedSeries ?? false,
    ...(doState?.activeSeriesContext !== undefined
      ? { activeSeriesContext: toTrackerActiveSeriesContext(doState.activeSeriesContext) }
      : {}),
    ...(doState?.statsHighlights != null ? { statsHighlights: [...doState.statsHighlights] } : {}),
    ...(doState?.preSeriesPlayerInfo != null ? { preSeriesPlayerInfo: doState.preSeriesPlayerInfo } : {}),
  };
}

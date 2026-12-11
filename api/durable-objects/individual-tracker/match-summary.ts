import type { MatchStats } from "halo-infinite-api";
import {
  buildMatchScore,
  buildTeamRosterSignature,
  computeTrackedPlayerSummaryStats,
  getMatchOutcomeLabel,
  UNKNOWN_DAMAGE_RATIO_DISPLAY,
  UNKNOWN_KDA_DISPLAY,
} from "@guilty-spark/shared/halo/match-enrichment";
import { getPlayerXuid } from "@guilty-spark/shared/halo/match-stats";
import type { IndividualTrackerMatchSummary } from "./types";

interface MatchSummaryInput {
  matchId: string;
  match: MatchStats;
  player: MatchStats["Players"][0] | null;
  mapName: string;
  mapBackgroundUrl: string;
  matchmakingPlaylist: string | null;
}

export function buildTrackerMatchSummary(input: MatchSummaryInput): IndividualTrackerMatchSummary {
  const { matchId, match, player, mapName, mapBackgroundUrl, matchmakingPlaylist } = input;
  const playerStats =
    player == null
      ? { killsDeathsAssistsKda: UNKNOWN_KDA_DISPLAY, damageDealtTakenRatio: UNKNOWN_DAMAGE_RATIO_DISPLAY }
      : computeTrackedPlayerSummaryStats(match, getPlayerXuid(player));
  return {
    matchId,
    startTime: match.MatchInfo.StartTime,
    endTime: match.MatchInfo.EndTime,
    mapAssetId: match.MatchInfo.MapVariant.AssetId,
    mapVersionId: match.MatchInfo.MapVariant.VersionId,
    mapName,
    mapBackgroundUrl,
    modeAssetId: match.MatchInfo.UgcGameVariant.AssetId,
    gameVariantCategory: match.MatchInfo.GameVariantCategory,
    outcome: getMatchOutcomeLabel(player?.Outcome ?? null),
    score: buildMatchScore(match),
    teamCount: match.Teams.length,
    ...playerStats,
    isMatchmaking: match.MatchInfo.Playlist != null,
    ...(matchmakingPlaylist != null ? { matchmakingPlaylist } : {}),
    teamRosterSignature: buildTeamRosterSignature(match),
    teamOutcomes: match.Teams.map((team) => team.Outcome),
  };
}

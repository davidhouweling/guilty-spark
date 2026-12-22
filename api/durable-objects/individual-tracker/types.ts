import type { NormalizedMatchOutcome } from "@guilty-spark/shared/halo/match-enrichment";
import type { IndividualStatsHighlightOption } from "@guilty-spark/shared/individual-tracker/streamer-view-settings";
import type {
  StatsHighlightAccumulatedTotals,
  StatsHighlightItem,
} from "@guilty-spark/shared/individual-tracker/stats-highlights-compute";
import type { LiveTrackerMap } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/maps";
import type { LiveTrackerTerminalObserverSnapshot } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-snapshot";
import type { SeriesQueueIdentity } from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/nudge";
import type { SeriesTeamColor, TrackerImportResult } from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import type { IndividualTrackerDoState } from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/lifecycle";
import type { IndividualTrackerStatus } from "../../services/database/types/individual_trackers";

export interface IndividualTrackerState extends Omit<IndividualTrackerDoState, "type" | "xuid" | "gamertag"> {
  type: "user" | "neatqueue";
  xuid: string | null;
  gamertag: string | null;
}

export interface IndividualTrackerMatchSummary {
  matchId: string;
  startTime: string;
  endTime: string;
  mapAssetId: string;
  mapVersionId: string;
  mapName: string;
  mapBackgroundUrl: string;
  modeAssetId: string;
  gameVariantCategory: number;
  outcome: NormalizedMatchOutcome;
  score: string;
  teamCount?: number;
  killsDeathsAssistsKda?: string;
  damageDealtTakenRatio?: string;
  kills?: number;
  deaths?: number;
  assists?: number;
  damageDealt?: number;
  damageTaken?: number;
  isMatchmaking: boolean;
  matchmakingPlaylist?: string;
  teamRosterSignature: string | null;
  teamOutcomes: number[] | null;
}

export interface FollowedMatchHydration {
  missingIds: string[];
  incompleteIds: string[];
  summaries: Map<string, IndividualTrackerMatchSummary>;
}

export interface IndividualTrackerViewMatch {
  matchId: string;
  startTime: string;
  endTime: string;
  mapAssetId: string;
  mapVersionId: string;
  mapName: string;
  mapBackgroundUrl: string;
  modeAssetId: string;
  gameVariantCategory: number;
  outcome: NormalizedMatchOutcome;
  score: string;
  teamCount: number;
  killsDeathsAssistsKda: string;
  damageDealtTakenRatio: string;
  isMatchmaking: boolean;
  matchmakingPlaylist?: string;
}

export interface SeriesPlayer {
  discordId: string | null;
  discordName: string | null;
  gamertag: string | null;
  xboxId: string | null;
  currentRank?: number | null | undefined;
  currentRankTier?: string | null | undefined;
  currentRankSubTier?: number | null | undefined;
  currentRankMeasurementMatchesRemaining?: number | null | undefined;
  currentRankInitialMeasurementMatches?: number | null | undefined;
  allTimePeakRank?: number | null | undefined;
  esra?: number | null | undefined;
  lastRankedGamePlayed?: string | null | undefined;
}

export interface SeriesTeam {
  id: number;
  name: string;
  players: SeriesPlayer[];
  color?: SeriesTeamColor | undefined;
}

export interface ActiveSeries {
  queue?: SeriesQueueIdentity | undefined;
  followedSource?:
    | {
        matchIds: string[];
        sourceTitle: string;
        sourceSubtitle: string | null;
        sourceTeamNames: { id: number; name: string }[];
        teamNameOverrides: { id: number; name: string }[];
        teamColorOverrides?: { id: number; color: SeriesTeamColor }[] | undefined;
        // Session-scoped lookup failures exclude match hydration and personal polling.
        consecutiveLookupFailures?: number | undefined;
        terminalSnapshot?: LiveTrackerTerminalObserverSnapshot | undefined;
      }
    | undefined;
  endReason?: "completed" | "stopped" | undefined;
  title: string;
  subtitle: string | null;
  guildIconUrl: string | null;
  teams: SeriesTeam[];
  matchIds: string[];
  startedAt: string;
  isActive: boolean;
  plannedMaps?: LiveTrackerMap[] | undefined;
}

export interface IndividualTrackerSeriesGroup {
  id: string;
  matchIds: string[];
  matchBackgroundUrls: string[];
  score: string | null;
  killsDeathsAssistsKda: string;
  damageDealtTakenRatio: string;
  title: string;
  subtitle: string;
  guildIconUrl?: string | null;
  teams?: SeriesTeam[];
  plannedMaps?: LiveTrackerMap[] | undefined;
  sourceOutcome?: "completed" | "stopped" | undefined;
  sourceStartedAt?: string | undefined;
  knownResultsIncomplete?: boolean | undefined;
}

export interface PreSeriesPlayerInfo {
  currentRank: number | null;
  currentRankTier: string | null;
  currentRankSubTier: number | null;
  currentRankMeasurementMatchesRemaining: number | null;
  currentRankInitialMeasurementMatches: number | null;
  allTimePeakRank: number | null;
  esra: number | null;
  lastRankedGamePlayed: string | null;
}

export interface IndividualTrackerInternalState extends IndividualTrackerState {
  // Absent on legacy/source state; never synthesize an identity when reading it.
  playerRunId?: string | undefined;
  searchStartTime: string;
  lastMatchDiscoveredAt: string | undefined;
  lastSuccessfulFetch?: string;
  lastSeenMatchId?: string;
  checkCount: number;
  matchIds: string[];
  discoveredMatches: Record<string, IndividualTrackerMatchSummary>;
  selectedMatchIds: string[];
  accumulatedPlayerTotals?: StatsHighlightAccumulatedTotals;
  accumulatedMatchIds?: string[];
  preSeriesPlayerInfo?: PreSeriesPlayerInfo;
  preSeriesPlayerInfoLatestMatchId?: string | null;
  activeSeries?: ActiveSeries;
  completedSeries?: ActiveSeries[];
  seriesGroupOverrides?: IndividualTrackerSeriesGroupOverride[];
  websocketStatsHighlightSlots?: readonly IndividualStatsHighlightOption[];
  errorState: {
    consecutiveErrors: number;
    backoffMinutes: number;
    lastSuccessTime: string;
    lastErrorMessage?: string | undefined;
  };
}

export interface PlayerTrackerRun {
  userId: string;
  trackerId: string;
  runId: string;
}

export interface IndividualTrackerSeriesTeam {
  name: string;
  members: string[];
}

export interface IndividualTrackerStartSeriesRequest {
  titleOverride: string | null;
  subtitleOverride: string | null;
  teams: IndividualTrackerSeriesTeam[];
  matchIds?: string[];
  plannedMaps?: LiveTrackerMap[] | undefined;
}

export interface IndividualTrackerEditSeriesRequest {
  titleOverride?: string | null;
  subtitleOverride?: string | null;
  teams?: IndividualTrackerSeriesTeam[];
}

export interface IndividualTrackerStartSeriesResponse {
  success: true;
}

export interface IndividualTrackerSeriesGroupOverride {
  matchIds: string[];
  titleOverride: string | null;
  subtitleOverride: string | null;
}

export interface IndividualTrackerSelectMatchesRequest {
  matchIds: string[];
  seriesGroups?: IndividualTrackerSeriesGroupOverride[];
}

export interface IndividualTrackerSelectMatchesResponse {
  success: true;
}

export interface IndividualTrackerNudgeResponse {
  success: true;
}

export interface IndividualTrackerEditSeriesResponse {
  success: true;
}

export interface IndividualTrackerResumeSeriesResponse {
  success: true;
}

export interface IndividualTrackerStartResponse {
  success: true;
  state: IndividualTrackerState;
  importResult?: TrackerImportResult | undefined;
}

export interface IndividualTrackerStopResponse {
  success: true;
}

export interface IndividualTrackerRefreshResponse {
  success: true;
}

export interface IndividualTrackerStatusResponse {
  state: IndividualTrackerState | null;
}

export interface ActiveSeriesContext {
  title: string;
  subtitle: string | null;
  guildIconUrl: string | null;
  startedAt?: string;
  teams: SeriesTeam[];
  plannedMaps?: LiveTrackerMap[] | undefined;
}

export interface IndividualTrackerViewState {
  trackerId: string;
  displayName: string;
  gamertag: string | null;
  status: IndividualTrackerStatus;
  matches: IndividualTrackerViewMatch[];
  series: IndividualTrackerSeriesGroup[];
  lastUpdateTime: string;
  lastMatchDiscoveredAt: string | null;
  lastSuccessfulFetch?: string;
  hasActiveSeries: boolean;
  hasRecentCompletedSeries: boolean;
  activeSeriesContext?: ActiveSeriesContext;
  statsHighlights?: StatsHighlightItem[];
  preSeriesPlayerInfo?: PreSeriesPlayerInfo;
}

export interface IndividualTrackerViewStateResponse {
  state: IndividualTrackerViewState | null;
}

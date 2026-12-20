import type {
  TrackerProfileResponse,
  UpdateTrackerProfileRequest,
} from "@guilty-spark/shared/contracts/individual-tracker/profile";
import type {
  StartTrackerRequest,
  StartTrackerResponse,
  Tracker,
  TrackerResponse,
  TrackerRuntimeState,
  TrackerState,
  TrackerStatus,
  TrackersResponse,
} from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import type { TrackerLiveView } from "@guilty-spark/shared/contracts/individual-tracker/view";
import type { LiveTrackerMap } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/maps";
import type { GenerateMapsRequest as GenerateMapsOptions } from "@guilty-spark/shared/contracts/individual-tracker/map-generation";
import type { SearchEsra } from "@guilty-spark/shared/contracts/individual-tracker/search-esra";
import type { PlaylistCsrContainer } from "halo-infinite-api";
import type { CondensedMatchHistoryEntry } from "@guilty-spark/shared/contracts/individual-tracker/match-history";
import type { FollowNeatQueueRequest } from "@guilty-spark/shared/contracts/individual-tracker/follow";
import type { ActiveSeriesSummary } from "@guilty-spark/shared/contracts/neatqueue/active-series";

export interface PreparedMatchHistoryEntry extends CondensedMatchHistoryEntry {
  readonly startTime: string;
  readonly endTime: string;
  readonly duration: string;
  readonly resultString: string;
  readonly scoreDisplay: string | null;
}

export interface PreparedMatchHistoryPage {
  readonly matches: readonly PreparedMatchHistoryEntry[];
  readonly suggestedGroupings: readonly (readonly string[])[];
}

export interface CondensedMatchHistoryRequest {
  readonly xuid: string;
  readonly start: number;
  readonly count: number;
  readonly category?: "all" | "custom" | undefined;
  readonly gamertag?: string | undefined;
  readonly includeUnavailableDetails?: boolean | undefined;
}

export interface TrackerSearchResult {
  readonly gamertag: string;
  readonly xuid: string;
  readonly rankLabel: string | null;
  readonly csrLabel: string | null;
  readonly currentRankTier: string | null;
  readonly currentRankSubTier: number | null;
  readonly currentRankMeasurementMatchesRemaining: number | null;
  readonly currentRankInitialMeasurementMatches: number | null;
  readonly allTimePeakRankLabel: string | null;
  readonly allTimePeakCsrLabel: string | null;
  readonly allTimePeakRankTier: string | null;
  readonly allTimePeakRankSubTier: number | null;
  readonly seasonPeakCsrLabel: string | null;
  readonly seasonPeakRankTier: string | null;
  readonly seasonPeakRankSubTier: number | null;
  readonly matchmadeMatchCount: number | null;
  readonly customMatchCount: number | null;
  // Raw CSR container behind the labels above — reused directly by computeStatsHighlightItems
  // (rank-based highlight slots) so callers don't need to re-fetch or reparse the labels.
  readonly rawCsrContainer?: PlaylistCsrContainer | null;
}

export interface TrackerMatchHistoryEntry {
  readonly matchId: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly mapAssetId: string;
  readonly mapVersionId: string;
  readonly modeAssetId: string;
  readonly modeVersionId: string;
  readonly gameVariantCategory: number;
  readonly startTimeIso?: string | undefined;
  readonly endTimeIso?: string | undefined;
  readonly duration: string;
  readonly mapName: string;
  readonly modeName: string;
  readonly gameType?: string | undefined;
  readonly gameMap?: string | undefined;
  readonly gameTypeAndMap?: string | undefined;
  readonly outcome: "Win" | "Loss" | "Tie" | "DNF" | "Unknown";
  readonly resultString: string;
  readonly isMatchmaking: boolean;
  readonly matchmakingPlaylist?: string | undefined;
  readonly category: "matchmaking" | "custom" | "local" | "unknown";
  readonly teams: readonly (readonly string[])[];
  readonly playerXuidToGametag?: Readonly<Record<string, string>> | undefined;
  readonly mapThumbnailUrl: string;
}

export type MatchHistoryDisplayEntry = Pick<
  TrackerMatchHistoryEntry,
  | "matchId"
  | "startTime"
  | "endTime"
  | "startTimeIso"
  | "endTimeIso"
  | "mapAssetId"
  | "mapVersionId"
  | "gameVariantCategory"
  | "duration"
  | "mapName"
  | "modeName"
  | "outcome"
  | "resultString"
  | "category"
  | "teams"
  | "mapThumbnailUrl"
> & { readonly matchmakingPlaylist?: string | null | undefined };

export interface TrackerSyncSeriesGroup {
  readonly matchIds: readonly string[];
  readonly titleOverride: string | null;
  readonly subtitleOverride: string | null;
}

export interface TrackerSyncMatchesRequest {
  readonly trackerId: string;
  readonly selectedMatchIds: readonly string[];
  readonly seriesGroups?: readonly TrackerSyncSeriesGroup[];
  readonly mergeExisting?: boolean;
  readonly matchGroupings?: readonly (readonly string[])[];
  readonly matches?: readonly MatchHistoryDisplayEntry[];
}

export interface ManualSeriesTeamForm {
  readonly name: string;
  readonly members: readonly string[];
}

export interface EditSeriesRequest {
  readonly titleOverride?: string | null;
  readonly subtitleOverride?: string | null;
  readonly teamNames?: readonly { readonly id: number; readonly name: string | null }[];
  readonly teamColors?: readonly { readonly id: number; readonly color: string | null }[];
  readonly teams?: readonly ManualSeriesTeamForm[];
}

export interface StartSeriesRequest {
  readonly trackerId: string;
  readonly titleOverride: string | null;
  readonly subtitleOverride: string | null;
  readonly teams: readonly ManualSeriesTeamForm[];
  readonly matchIds?: readonly string[];
  readonly plannedMaps?: readonly LiveTrackerMap[] | undefined;
}

export type GenerateMapsRequest = GenerateMapsOptions & { readonly trackerId: string };

export interface StartSeriesResponse {
  readonly success: true;
}

export type { TrackerState, TrackerStatus };

export type IndividualTrackerConnectionStatus =
  "connecting" | "connected" | "stopped" | "error" | "disconnected" | "not_found";

export interface IndividualTrackerSubscription {
  unsubscribe(): void;
}

export type { TrackerLiveView };

export interface IndividualTrackerConnection {
  subscribe(listener: (view: TrackerLiveView) => void): IndividualTrackerSubscription;
  subscribeStatus(listener: (status: IndividualTrackerConnectionStatus) => void): IndividualTrackerSubscription;
  disconnect(): void;
}

export type TrackerReference = Tracker;

export interface TrackerListResponse {
  readonly trackers: readonly Tracker[];
  readonly statuses: Readonly<Record<string, TrackerRuntimeState | null>>;
}

export interface TrackerStatusResponse {
  readonly activeTracker: TrackerRuntimeState | null;
}

export interface IndividualTrackerService {
  getProfile(): Promise<TrackerProfileResponse>;
  updateProfile(req: UpdateTrackerProfileRequest): Promise<TrackerProfileResponse>;
  listTrackers(): Promise<TrackersResponse>;
  listActiveNeatQueueSeries(): Promise<readonly ActiveSeriesSummary[]>;
  followNeatQueueSeries(request: FollowNeatQueueRequest): Promise<string>;
  selectNeatQueueSource(trackerId: string): Promise<void>;
  removeNeatQueueSource(trackerId: string): Promise<void>;
  startTracker(req: StartTrackerRequest): Promise<StartTrackerResponse>;
  stopTracker(trackerId: string): Promise<void>;
  selectActive(trackerId: string): Promise<TrackerResponse>;
  getTrackerStatus(trackerId: string): Promise<TrackerResponse>;
  searchGamertag(query: string): Promise<TrackerSearchResult | null>;
  getSearchEsra(xuid: string): Promise<SearchEsra>;
  getCondensedMatchHistory(request: CondensedMatchHistoryRequest): Promise<PreparedMatchHistoryPage>;
  syncMatchesToTracker(request: TrackerSyncMatchesRequest): Promise<void>;
  generateMaps(request: GenerateMapsRequest): Promise<readonly LiveTrackerMap[]>;
  startSeries(request: StartSeriesRequest): Promise<StartSeriesResponse>;
  getTrackers(): Promise<TrackerListResponse>;
  getActiveTrackerState(xuid: string): Promise<TrackerStatusResponse>;
  deleteTracker(trackerId: string): Promise<void>;
  endSeries(trackerId: string): Promise<void>;
  editSeries(trackerId: string, request: EditSeriesRequest): Promise<void>;
  resumeSeries(trackerId: string): Promise<void>;
  refreshTracker(trackerId: string): Promise<void>;
  connectToTracker(userId: string, trackerId: string): IndividualTrackerConnection;
}

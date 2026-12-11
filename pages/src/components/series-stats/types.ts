import type { SeriesDetailResponse } from "@guilty-spark/shared/contracts/stats/detail";
import type { AnalyticsModule, MatchAnalytics } from "@guilty-spark/shared/contracts/stats/match-analytics";
import type { ReactNode } from "react";
import type { ComponentLoaderStatus } from "../component-loader/component-loader";
import type { KillMatrixCrossTeamData, KillMatrixPivotData } from "../../controllers/stats/kill-matrix/types";
import type { MatchStatsData } from "../../controllers/stats/types";
import type { TeamColor } from "../team-colors/team-colors";
import type { ScoreProgressionViewData } from "../stats/score-progression/types";

export interface SeriesMatchSummary {
  readonly matchId: string;
  readonly gameMapThumbnailUrl: string;
  readonly gameModeIconUrl: string;
  readonly gameModeAlt: string;
  readonly gameScore: string;
  readonly gameSubScore: string | null;
  readonly gameMap: string;
  readonly winningTeamColorHex: string | null;
}

export interface SeriesTeamCard {
  // Null or absent when a stable series identity is unavailable; never a match-local fallback.
  readonly seriesTeamId?: number | null | undefined;
  readonly name: string;
  readonly players: readonly string[];
  readonly teamColorHex: string;
}

export interface SeriesMatchDetail {
  readonly matchId: string;
  readonly data: MatchStatsData[] | null;
  readonly gameMapThumbnailUrl: string;
  readonly gameModeIconUrl: string;
  readonly gameModeAlt: string;
  readonly matchNumber: number;
  readonly gameTypeAndMap: string;
  readonly duration: string;
  readonly score: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly teamColors: readonly TeamColor[];
  readonly killMatrixPivotData: KillMatrixPivotData;
  readonly transposedKillMatrixPivotData: KillMatrixPivotData;
  readonly crossTeamKillMatrixData: KillMatrixCrossTeamData | null;
  readonly swappedCrossTeamKillMatrixData: KillMatrixCrossTeamData | null;
  readonly killMatrixStatus: ComponentLoaderStatus;
  readonly scoreProgressionStatus: ComponentLoaderStatus;
  readonly scoreProgressionViewData: ScoreProgressionViewData | null;
  readonly rosterNotices?: readonly string[] | undefined;
  readonly pendingCore?: boolean | undefined;
}

export interface SeriesStatsSummary {
  readonly teamData: MatchStatsData[];
  readonly playerData: MatchStatsData[];
  readonly metadata: {
    readonly score: string;
    readonly duration: string;
    readonly startTime: string;
    readonly endTime: string;
  } | null;
  readonly teamColors: readonly TeamColor[];
  readonly killMatrixPivotData: KillMatrixPivotData;
  readonly transposedKillMatrixPivotData: KillMatrixPivotData;
  readonly crossTeamKillMatrixData: KillMatrixCrossTeamData | null;
  readonly swappedCrossTeamKillMatrixData: KillMatrixCrossTeamData | null;
  readonly killMatrixStatus: ComponentLoaderStatus;
  readonly scoreProgressionStatus: ComponentLoaderStatus;
}

export interface SeriesStatsViewModel {
  readonly title: string;
  readonly subtitle: string;
  readonly seriesScore: string;
  readonly seriesStatsWarning?: string | null | undefined;
  readonly matchSummaries: readonly SeriesMatchSummary[];
  readonly teams: readonly SeriesTeamCard[];
  readonly seriesStats: SeriesStatsSummary | null;
  readonly matchDetails: readonly SeriesMatchDetail[];
}

export interface SeriesAnalyticsModuleState<TData> {
  readonly status: ComponentLoaderStatus;
  readonly data: TData | null;
}

export interface SeriesMatchAnalyticsState {
  readonly killMatrix?: SeriesAnalyticsModuleState<MatchAnalytics["killMatrix"]> | undefined;
  readonly scoreProgression?: SeriesAnalyticsModuleState<MatchAnalytics["scoreProgression"]> | undefined;
}

export type SeriesMatchAnalyticsById = ReadonlyMap<string, SeriesMatchAnalyticsState>;

export interface SeriesStatsPresentationOptions {
  readonly teamColors?: readonly TeamColor[] | undefined;
  readonly teamNameOverrides?: readonly (string | null)[] | undefined;
  readonly teamColorTeamNames?: readonly string[] | undefined;
}

export interface SeriesStatsContentProps {
  readonly data: SeriesDetailResponse;
  readonly analyticsByMatchId: SeriesMatchAnalyticsById;
  readonly showSeriesTitle: boolean;
  readonly showSeriesOverview: boolean;
  readonly noGutter: boolean;
  readonly wide: boolean;
  readonly teamColors?: readonly TeamColor[] | undefined;
  readonly showRosterNotices?: boolean | undefined;
  readonly beforeMatchContent?: ReadonlyMap<string, ReactNode> | undefined;
  readonly afterMatchesContent?: ReactNode;
  readonly onAnalyticsTabSelected: (module: AnalyticsModule, matchId?: string) => void;
}

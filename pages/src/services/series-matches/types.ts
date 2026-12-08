import type { SeriesMatchesResponse } from "@guilty-spark/shared/contracts/stats/series-matches";
import type {
  MatchDetailResponse,
  SeriesDetailResponse,
  SeriesTeamMappingMode,
  ConfiguredTeamContext,
  CoreMatchDetail,
} from "@guilty-spark/shared/contracts/stats/detail";

export interface SeriesMatchesService {
  getSeriesMatches(
    matchIds: readonly string[],
    trackerId?: string,
    anchorMatchId?: string,
  ): Promise<SeriesMatchesResponse>;
  getMatchCore(matchId: string, trackerId?: string): Promise<CoreMatchDetail>;
  getMatchDetails(matchIds: readonly string[], trackerId?: string): Promise<MatchDetailResponse>;
  getSeriesDetail(
    seriesId: string,
    matchIds: readonly string[],
    trackerId?: string,
    teamMappingMode?: SeriesTeamMappingMode,
    configuredTeamContext?: ConfiguredTeamContext,
  ): Promise<SeriesDetailResponse>;
}

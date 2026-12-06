import { aFakeMatchDetailWith } from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import { StatsDetailController } from "../../../../controllers/stats/stats-detail-controller";
import { EMPTY_KILL_MATRIX_PIVOT_DATA } from "../../../../controllers/stats/kill-matrix/types";
import { ComponentLoaderStatus } from "../../../component-loader/component-loader";
import { projectStandaloneMatchStats } from "../standalone-match-stats";
import type { MatchStatsState } from "../individual-tracker-overlay-presenter";

export function aFakeCondensedMatchStatsWith(matchId: string): Extract<MatchStatsState, { status: "condensed" }> {
  const detail = aFakeMatchDetailWith({ matchId });
  const tickerData = projectStandaloneMatchStats(detail, new StatsDetailController()).teams;

  return {
    status: "condensed",
    detail,
    tickerData,
    panel: {
      status: "loaded",
      matchId,
      gameVariantCategory: detail.mode.gameVariantCategory,
      gameMapThumbnailUrl: detail.map.thumbnailUrl ?? "",
      duration: "10m",
      startTime: detail.startTime,
      endTime: detail.endTime,
      data: tickerData,
      killMatrixPivotData: EMPTY_KILL_MATRIX_PIVOT_DATA,
      transposedKillMatrixPivotData: EMPTY_KILL_MATRIX_PIVOT_DATA,
      crossTeamKillMatrixData: null,
      swappedCrossTeamKillMatrixData: null,
      killMatrixStatus: ComponentLoaderStatus.PENDING,
      scoreProgressionStatus: ComponentLoaderStatus.PENDING,
      scoreProgressionViewData: null,
    },
  };
}

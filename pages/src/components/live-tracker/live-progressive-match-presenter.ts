import type { MatchDetailResult, SeriesDetailResponse } from "@guilty-spark/shared/contracts/stats/detail";
import { ComponentLoaderStatus } from "../component-loader/component-loader";
import { CoreMatchStatsPresenter, presentCoreMatchTable } from "../../controllers/stats/core-match-stats-presenter";
import { StatsDetailController } from "../../controllers/stats/stats-detail-controller";
import { SeriesDetailStatsViewModelPresenter } from "../series-stats/series-detail-stats-view-model-presenter";
import type { SeriesMatchAnalyticsById, SeriesStatsViewModel } from "../series-stats/types";
import type { TeamColor } from "../team-colors/team-colors";
import type {
  LiveProgressiveMatch,
  LiveReconciledMatch,
  LiveTrackerMatchRenderModel,
  LiveTrackerPendingMatchHeaderViewModel,
} from "./types";

export class LiveProgressiveMatchPresenter {
  private readonly controller = new StatsDetailController();
  private readonly corePresenter = new CoreMatchStatsPresenter(this.controller);
  private readonly detailPresenter = new SeriesDetailStatsViewModelPresenter(this.controller);

  present(
    matches: readonly LiveTrackerMatchRenderModel[],
    headers: readonly LiveTrackerPendingMatchHeaderViewModel[],
    reconciled: readonly LiveReconciledMatch[],
    response: SeriesDetailResponse | null,
    original: SeriesStatsViewModel | null,
    analytics: SeriesMatchAnalyticsById,
    teamColors: readonly TeamColor[],
    teamNames: readonly string[],
  ): readonly LiveProgressiveMatch[] {
    const byId = new Map(reconciled.map((match) => [match.matchId, match]));
    const headerById = new Map(headers.map((header) => [header.matchId, header]));
    const fullResults: MatchDetailResult[] = [];
    for (const match of reconciled) {
      if (match.status === "full") {
        fullResults.push({ status: "resolved", matchId: match.matchId, detail: match.detail });
      }
    }
    const fullModel =
      response == null
        ? null
        : this.detailPresenter.present(
            { ...response, matches: { matchIds: matches.map((match) => match.matchId), results: fullResults } },
            analytics,
            { teamColors, teamColorTeamNames: teamNames },
          );
    const fullById = new Map(fullModel?.matchDetails.map((detail) => [detail.matchId, detail]));
    const originalById = new Map(original?.matchDetails.map((detail) => [detail.matchId, detail]));

    return matches.flatMap<LiveProgressiveMatch>((match, index) => {
      const header = headerById.get(match.matchId);
      if (header == null) {
        return [];
      }
      const result = byId.get(match.matchId);
      const full = fullById.get(match.matchId);
      if (result?.status === "full" && full != null) {
        return [
          {
            header,
            detail: { ...full, matchNumber: index + 1, rosterNotices: originalById.get(match.matchId)?.rosterNotices },
            statusMessage:
              result.fullRequest.status === "error" || result.fullRequest.status === "unavailable"
                ? "Latest match refresh was unavailable; showing previously loaded stats."
                : null,
          },
        ];
      }
      if (result?.status === "core") {
        const core = this.corePresenter.present(result.core);
        if (core.status === "resolved") {
          return [
            {
              header,
              detail: {
                matchId: match.matchId,
                ...presentCoreMatchTable(core.data),
                gameMapThumbnailUrl: match.gameMapThumbnailUrl,
                gameModeIconUrl: header.gameModeIconUrl ?? "data:,",
                gameModeAlt: header.gameModeAlt,
                matchNumber: index + 1,
                gameTypeAndMap: match.gameTypeAndMap,
                duration: match.duration,
                score: match.gameSubScore == null ? match.gameScore : `${match.gameScore} (${match.gameSubScore})`,
                startTime: match.startTime,
                endTime: match.endTime,
                teamColors: [],
                ...this.controller.mapMatchDetailToAnalytics(result.core.detail, {
                  killMatrix: analytics.get(match.matchId)?.killMatrix?.data ?? null,
                  scoreProgression: analytics.get(match.matchId)?.scoreProgression?.data ?? null,
                  teamColors: [],
                  teamSize: core.data[0]?.players.length ?? null,
                  pendingCore: true,
                }),
                killMatrixStatus: analytics.get(match.matchId)?.killMatrix?.status ?? ComponentLoaderStatus.PENDING,
                scoreProgressionStatus:
                  analytics.get(match.matchId)?.scoreProgression?.status ?? ComponentLoaderStatus.PENDING,
              },
              statusMessage: this.fullStatus(result),
            },
          ];
        }
      }
      return [{ header, detail: null, statusMessage: this.matchStatus(result) }];
    });
  }

  private fullStatus(match: LiveReconciledMatch): string {
    if (match.fullRequest.status === "error") {
      return "Detailed stats failed to load.";
    }
    if (match.fullRequest.status === "unavailable") {
      return "Detailed stats are unavailable for this match.";
    }
    return "Detailed stats are loading for this match.";
  }

  private matchStatus(match: LiveReconciledMatch | undefined): string {
    if (match?.status === "error") {
      return match.fullRequest.status === "pending"
        ? "Core stats failed to load; detailed stats are loading."
        : "Match stats failed to load.";
    }
    if (match?.status === "unavailable" && match.fullRequest.status === "pending") {
      return "Core stats are unavailable; detailed stats are loading.";
    }
    if (match?.status === "unavailable" || match?.fullRequest.status === "unavailable") {
      return "Match stats are unavailable.";
    }
    if (match?.fullRequest.status === "error") {
      return "Match stats failed to load.";
    }
    return "Detailed stats are loading for this match.";
  }
}

import { ComponentLoaderStatus } from "../component-loader/component-loader";
import { presentCoreMatchTable } from "../../controllers/stats/core-match-stats-presenter";
import type { CoreMatchStats } from "../../controllers/stats/types";
import type { StatsDetailController } from "../../controllers/stats/stats-detail-controller";
import type { SeriesMatchAnalyticsById, SeriesMatchDetail } from "../series-stats/types";
import type {
  LiveProgressiveMatch,
  LiveReconciledMatch,
  LiveTrackerMatchRenderModel,
  LiveTrackerPendingMatchHeaderViewModel,
} from "./types";

export class LiveProgressiveMatchPresenter {
  constructor(private readonly controller: StatsDetailController) {}

  present(
    matches: readonly LiveTrackerMatchRenderModel[],
    headers: readonly LiveTrackerPendingMatchHeaderViewModel[],
    reconciled: readonly LiveReconciledMatch[],
    fullDetails: readonly SeriesMatchDetail[],
    originalDetails: readonly SeriesMatchDetail[],
    coreMatches: ReadonlyMap<string, CoreMatchStats>,
    analytics: SeriesMatchAnalyticsById,
  ): readonly LiveProgressiveMatch[] {
    const byId = new Map(reconciled.map((match) => [match.matchId, match]));
    const headerById = new Map(headers.map((header) => [header.matchId, header]));
    const fullById = new Map(fullDetails.map((detail) => [detail.matchId, detail]));
    const originalById = new Map(originalDetails.map((detail) => [detail.matchId, detail]));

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
        const core = coreMatches.get(match.matchId);
        if (core?.status === "resolved") {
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
    if (match?.status === "pending") {
      return match.fullRequest.status === "pending"
        ? "Detailed stats are loading for this match."
        : "Core stats are loading for this match.";
    }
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

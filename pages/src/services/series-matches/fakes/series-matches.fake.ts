import { sampleLiveTrackerStateMessage } from "@guilty-spark/shared/live-tracker/fakes/data";
import type { SeriesMatchesResponse } from "@guilty-spark/shared/contracts/stats/series-matches";
import {
  coreMatchDetailContract,
  coreMatchDetailQuerySchema,
  matchDetailContract,
  seriesDetailContract,
  seriesDetailRequestSchema,
} from "@guilty-spark/shared/contracts/stats/detail";
import type {
  ConfiguredTeamContext,
  CoreMatchDetail,
  MatchDetailResponse,
  SeriesDetailResponse,
} from "@guilty-spark/shared/contracts/stats/detail";
import type { Medal } from "@guilty-spark/shared/contracts/stats/detail-primitives";
import {
  aFakeMatchDetailWith,
  aFakeSeriesDetailResponseWith,
} from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import { isMatchStats } from "../../../controllers/stats/is-match-stats";
import type { SeriesMatchesService } from "../types";

function getGameVariantCategory(matchId: string): number {
  const rawMatch = sampleLiveTrackerStateMessage.data.rawMatches[matchId];
  return isMatchStats(rawMatch) ? rawMatch.MatchInfo.GameVariantCategory : 0;
}

// Matches requested ids against the shared live-tracker sample so expanding a fake match/series
// resolves to real MatchStats data instead of an empty response. Unknown ids are skipped, matching
// how the real API only returns matches it can find.
function buildSampleResponse(matchIds: readonly string[]): SeriesMatchesResponse {
  const { matchSummaries, rawMatches } = sampleLiveTrackerStateMessage.data;
  const matchesById = new Map(matchSummaries.map((match) => [match.matchId, match]));
  const playerXuidToGametag: Record<string, string> = {};
  const matches: SeriesMatchesResponse["matches"] = [];

  for (const matchId of matchIds) {
    const match = matchesById.get(matchId);
    if (match == null) {
      continue;
    }

    Object.assign(playerXuidToGametag, match.playerXuidToGametag);
    matches.push({
      matchId: match.matchId,
      gameTypeAndMap: match.gameTypeAndMap,
      gameVariantCategory: getGameVariantCategory(matchId),
      gameType: match.gameType,
      gameMap: match.gameMap,
      gameMapThumbnailUrl: match.gameMapThumbnailUrl,
      duration: match.duration,
      gameScore: match.gameScore,
      gameSubScore: match.gameSubScore,
      startTime: match.startTime,
      endTime: match.endTime,
      rawMatch: rawMatches[matchId] ?? {},
    });
  }

  return { playerXuidToGametag, matches };
}

function buildMatchDetails(matchIds: readonly string[]): MatchDetailResponse {
  return {
    matchIds: [...matchIds],
    results: matchIds.map((matchId) => ({
      status: "resolved",
      matchId,
      detail: aFakeMatchDetailWith({ matchId }),
    })),
  };
}

function pendingMedals(medals: Medal[]): Medal[] {
  return medals.map((medal) => ({
    ...medal,
    name: null,
    sortingWeight: null,
    difficultyIndex: null,
    difficulty: null,
  }));
}

function buildMatchCore(matchId: string): CoreMatchDetail {
  const detail = aFakeMatchDetailWith({ matchId });
  const { primary } = detail.score;
  return coreMatchDetailContract.parse({
    status: "resolved",
    matchId,
    enrichment: { playerNames: "pending", medalMetadata: "pending", assets: "pending" },
    detail: {
      ...detail,
      map: { ...detail.map, name: null, thumbnailUrl: null },
      mode: { ...detail.mode, name: null },
      score: {
        primary:
          primary == null
            ? null
            : { ...primary, teams: primary.teams.map((team) => ({ ...team, seriesTeamId: null })) },
        secondary: null,
      },
      teams: detail.teams.map((team) => ({ ...team, seriesTeamId: null, medals: pendingMedals(team.medals) })),
      players: detail.players.map((player) => ({
        ...player,
        gamertag: null,
        teamStats: player.teamStats.map((stats) => ({
          ...stats,
          seriesTeamId: null,
          medals: pendingMedals(stats.medals),
        })),
      })),
    },
  });
}

export function aFakeSeriesMatchesServiceWith(response?: Partial<SeriesMatchesResponse>): SeriesMatchesService {
  return {
    getSeriesMatches: async (matchIds): Promise<SeriesMatchesResponse> => {
      if (response != null) {
        return Promise.resolve({ playerXuidToGametag: {}, matches: [], ...response });
      }

      return Promise.resolve(buildSampleResponse(matchIds));
    },
    getMatchCore: async (matchId): Promise<CoreMatchDetail> =>
      Promise.resolve(buildMatchCore(coreMatchDetailQuerySchema.parse({ matchId }).matchId)),
    getMatchDetails: async (matchIds): Promise<MatchDetailResponse> =>
      Promise.resolve(matchDetailContract.parse(buildMatchDetails(matchIds))),
    getSeriesDetail: async (
      seriesId,
      matchIds,
      _trackerId,
      teamMappingMode,
      configuredTeamContext,
    ): Promise<SeriesDetailResponse> => {
      const request = seriesDetailRequestSchema.parse({ matchIds, teamMappingMode, configuredTeamContext });
      return Promise.resolve(
        seriesDetailContract.parse(
          aFakeSeriesDetailResponseWith({ seriesId, matches: buildMatchDetails(request.matchIds) }),
        ),
      );
    },
  };
}

export function aFakeConfiguredTeamContextWith(overrides: Partial<ConfiguredTeamContext> = {}): ConfiguredTeamContext {
  return {
    teams: [
      { name: "Configured one", playerIds: ["player-one"] },
      { name: "Configured two", playerIds: ["player-two"] },
    ],
    playersAssociationData: {
      "player-one": { xboxId: "111" },
      "player-two": { xboxId: "222" },
    },
    substitutions: [],
    ...overrides,
  };
}

import { RequestError } from "halo-infinite-api";
import type { MatchStats } from "halo-infinite-api";
import { getPlayerXuid } from "@guilty-spark/shared/halo/match-stats";
import type { HaloService } from "../../services/halo/halo";
import type { LogService } from "../../services/log/types";
import { buildTrackerMatchSummary } from "./match-summary";
import type { IndividualTrackerMatchSummary } from "./types";

export async function getSourceMatch(
  matchId: string,
  env: Env,
  haloService: HaloService,
  logService: LogService,
): Promise<MatchStats | null> {
  const cached = await env.APP_DATA.get<MatchStats>(`live-tracker-match:${matchId}`, "json");
  if (cached != null) {
    return cached;
  }
  try {
    const [match] = await haloService.getMatchDetails([matchId], undefined, { bypassCache: true });
    if (match != null) {
      return match;
    }
    throw new Error(`Halo returned no match for ${matchId}`);
  } catch (error) {
    if (!(error instanceof RequestError) || error.response.status !== 404) {
      throw error;
    }
  }
  logService.warn("IndividualTracker: followed match is not yet available", new Map([["matchId", matchId]]));
  return null;
}

async function getFollowedMapThumbnail(
  assetId: string,
  versionId: string,
  haloService: HaloService,
  logService: LogService,
  retry: boolean,
): Promise<string> {
  try {
    return (await haloService.getMapThumbnailUrlStrict(assetId, versionId, { bypassCache: retry })) ?? "data:,";
  } catch (error) {
    logService.warn(
      error,
      new Map([
        ["context", "IndividualTracker: followed map thumbnail lookup failed"],
        ["assetId", assetId],
        ["versionId", versionId],
      ]),
    );
    return "";
  }
}

async function getFollowedMapName(
  assetId: string,
  versionId: string,
  haloService: HaloService,
  logService: LogService,
): Promise<string> {
  try {
    return await haloService.getMapName(assetId, versionId);
  } catch (error) {
    logService.warn(
      error,
      new Map([
        ["context", "IndividualTracker: followed map name lookup failed"],
        ["assetId", assetId],
        ["versionId", versionId],
      ]),
    );
    return "";
  }
}

export async function hydrateFollowedMatchSummaries(
  matchIds: readonly string[],
  trackerXuid: string | null,
  env: Env,
  haloService: HaloService,
  logService: LogService,
  thumbnailRetries: ReadonlySet<string> = new Set(),
): Promise<Map<string, IndividualTrackerMatchSummary>> {
  const summaries = new Map<string, IndividualTrackerMatchSummary>();
  for (const matchId of matchIds) {
    const match = await getSourceMatch(matchId, env, haloService, logService);
    if (match == null) {
      continue;
    }
    if (match.MatchId !== matchId) {
      throw new Error(`Unexpected match identity for ${matchId}`);
    }
    const { AssetId, VersionId } = match.MatchInfo.MapVariant;
    const mapName = await getFollowedMapName(AssetId, VersionId, haloService, logService);
    const mapBackgroundUrl = await getFollowedMapThumbnail(
      AssetId,
      VersionId,
      haloService,
      logService,
      thumbnailRetries.has(matchId),
    );
    summaries.set(
      matchId,
      buildTrackerMatchSummary({
        matchId,
        match,
        player:
          trackerXuid == null ? null : (match.Players.find((player) => getPlayerXuid(player) === trackerXuid) ?? null),
        mapName,
        mapBackgroundUrl,
        matchmakingPlaylist: null,
      }),
    );
  }
  return summaries;
}

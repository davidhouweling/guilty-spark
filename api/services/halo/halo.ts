import * as tinyduration from "tinyduration";
import type {
  HaloInfiniteClient,
  MapModePairAsset,
  MatchCount,
  MatchInfo,
  MatchSkill,
  MatchStats,
  PlayerMatchHistory,
  PlaylistCsrContainer,
  ResultContainer,
  ServiceRecord,
} from "halo-infinite-api";
import { MatchOutcome, AssetKind, GameVariantCategory, MatchType, RequestError } from "halo-infinite-api";
import { differenceInDays, differenceInHours, differenceInMinutes, isAfter, isBefore } from "date-fns";
import { getReadableDuration } from "@guilty-spark/shared/halo/duration";
import { getPlayerXuid, wrapXuid } from "@guilty-spark/shared/halo/match-stats";
import type { SeriesScoreEntry } from "@guilty-spark/shared/halo/series-score";
import { computeSeriesTeamWins } from "@guilty-spark/shared/halo/series-score";
import type { MatchTeamRoster } from "@guilty-spark/shared/halo/series-team-identity";
import {
  buildPresentAtBeginningTeamRosters,
  resolveSeriesTeamMapping,
} from "@guilty-spark/shared/halo/series-team-identity";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { UnreachableError } from "@guilty-spark/shared/base/unreachable-error";
import { CURRENT_HCS_MAPS, getMapModeFormatSequence, HISTORICAL_HCS_MAPS } from "@guilty-spark/shared/halo/hcs";
import type { generateRoundRobinMapsFn } from "@guilty-spark/shared/halo/round-robin";
import { generateRoundRobinMaps } from "@guilty-spark/shared/halo/round-robin";
import type { MapGenerationFormat, MapMode } from "@guilty-spark/shared/halo/hcs";
import type { DiscordAssociationsRow } from "../database/types/discord_associations";
import { AssociationReason, GamesRetrievable } from "../database/types/discord_associations";
import type { DatabaseService } from "../database/database";
import type { LogService } from "../log/types";
import { EndUserError, EndUserErrorType } from "../../base/end-user-error";
import { MapsFormatType, MapsPlaylistType } from "../database/types/guild_config";
import type { XboxService } from "../xbox/xbox";
import { resolveMatchDerivedSeriesTeams } from "./match-derived-series-team-mapping";
import { resolveMatchDerivedSeriesScore } from "./match-derived-series-score";
import type { IPlayerMatchesRateLimiter } from "./player-matches-rate-limiter";
import { skillRankCombined } from "./skill-helpers";
import type {
  SeriesData,
  EsraMatchData,
  EsraCacheValue,
  PlayerEsraData,
  Medal,
  MatchPlayer,
  UserInfo,
  CachedUserInfo,
  MatchHistoryEntry,
  EnrichedMatchHistory,
} from "./types";
import { noMatchError, noMatchesInDateRangeError, TimeInSeconds, FetchablePlaylist } from "./types";

const XBOX_FALLBACK_STATUSES = new Set([500, 502, 503, 504]);

function isResolvedGamertag(gamertag: string | undefined): gamertag is string {
  return gamertag != null && gamertag !== "Unknown" && gamertag !== "*Unknown*";
}

export interface HaloServiceOpts {
  env: Env;
  logService: LogService;
  databaseService: DatabaseService;
  xboxService: XboxService;
  infiniteClient: HaloInfiniteClient;
  playerMatchesRateLimiter: IPlayerMatchesRateLimiter;
  roundRobinFn?: generateRoundRobinMapsFn;
}

export class HaloService {
  private static readonly HISTORICAL_MATCH_BOOST = 0.4;

  private readonly env: Env;
  private readonly logService: LogService;
  private readonly databaseService: DatabaseService;
  private readonly xboxService: XboxService;
  private readonly infiniteClient: HaloInfiniteClient;
  private readonly roundRobinFn: generateRoundRobinMapsFn;
  private readonly playerMatchesRateLimiter: IPlayerMatchesRateLimiter;
  private readonly mapNameCache = new Map<string, string>();
  private readonly playlistNameCache = new Map<string, string>();
  private readonly gameTypeCache = new Map<string, string>();
  private readonly userCache = new Map<DiscordAssociationsRow["DiscordId"], DiscordAssociationsRow>();
  private readonly xuidToGamerTagCache = new Map<string, string>();
  private readonly refreshingXuids = new Set<string>();
  private readonly playerMatchesCache = new Map<string, PlayerMatchHistory[]>();
  private metadataJsonCache: ReturnType<HaloInfiniteClient["getMedalsMetadataFile"]> | undefined;

  constructor({
    env,
    logService,
    databaseService,
    xboxService,
    infiniteClient,
    playerMatchesRateLimiter,
    roundRobinFn = generateRoundRobinMaps,
  }: HaloServiceOpts) {
    this.env = env;
    this.logService = logService;
    this.databaseService = databaseService;
    this.xboxService = xboxService;
    this.infiniteClient = infiniteClient;
    this.roundRobinFn = roundRobinFn;
    this.playerMatchesRateLimiter = playerMatchesRateLimiter;
  }

  // Returns a new HaloService instance that routes all Halo Infinite API calls through
  // the supplied per-user client instead of the shared service credential. Internal caches
  // (map names, player matches, etc.) start empty on the returned instance.
  withUserClient(client: HaloInfiniteClient): HaloService {
    return new HaloService({
      env: this.env,
      logService: this.logService,
      databaseService: this.databaseService,
      xboxService: this.xboxService,
      infiniteClient: client,
      playerMatchesRateLimiter: this.playerMatchesRateLimiter,
      roundRobinFn: this.roundRobinFn,
    });
  }

  async getSeriesFromDiscordQueue(
    queueData: SeriesData,
    doNotUpdateDiscordAssociations = false,
    options?: { bypassHistoryCache?: boolean | undefined },
  ): Promise<MatchStats[]> {
    const shouldUpdateDiscordAssociations =
      !doNotUpdateDiscordAssociations && differenceInMinutes(queueData.endDateTime, queueData.startDateTime) > 10;
    const users = queueData.teams.flat();
    const refreshedHistoryUserIds = await this.populateUserCache(
      users,
      queueData.startDateTime,
      queueData.endDateTime,
      options?.bypassHistoryCache,
    );

    const usersToSearch = Array.from(this.userCache.values()).filter(
      (user) => user.GamesRetrievable === GamesRetrievable.YES && !refreshedHistoryUserIds.has(user.DiscordId),
    );
    const fallbackUsersToSearch = Array.from(this.userCache.values()).filter((user) =>
      refreshedHistoryUserIds.has(user.DiscordId),
    );
    this.logService.debug(
      `Found ${(usersToSearch.length + fallbackUsersToSearch.length).toString()} users to search for matches in the series: ${[...usersToSearch, ...fallbackUsersToSearch].map((user) => user.DiscordId).join(", ")}`,
    );

    if (!usersToSearch.length && !fallbackUsersToSearch.length) {
      if (shouldUpdateDiscordAssociations) {
        await this.updateDiscordAssociations();
      }

      throw noMatchError;
    }

    const matchesForUsers = await this.getMatchesForUsersWithFallback(
      usersToSearch,
      fallbackUsersToSearch,
      queueData.startDateTime,
      queueData.endDateTime,
      options?.bypassHistoryCache,
    );
    if (!matchesForUsers.length) {
      if (shouldUpdateDiscordAssociations) {
        await this.updateDiscordAssociations();
      }

      throw noMatchError;
    }

    const matchDetails = await this.getMatchDetails(matchesForUsers, (match) => {
      const parsedDuration = tinyduration.parse(match.MatchInfo.Duration);
      // we want at least 2 minutes of game play, otherwise assume that the match was chalked
      return (parsedDuration.days ?? 0) > 0 || (parsedDuration.hours ?? 0) > 0 || (parsedDuration.minutes ?? 0) >= 2;
    });
    const eligibleMatches = matchDetails.filter((match) => this.hasTwoHumanTeams(match));
    const seriesMatches = this.filterMatchesToMatchingTeams(eligibleMatches);

    // Attempt fuzzy matching for unassociated users
    await this.fuzzyMatchUnassociatedUsers(queueData.teams, seriesMatches);

    return seriesMatches;
  }

  async getMatchDetails(
    matchIDs: string[],
    filter?: (match: MatchStats, index: number) => boolean,
    options?: { bypassCache?: boolean | undefined },
  ): Promise<MatchStats[]> {
    const matchStats = await Promise.all(
      matchIDs.map(async (matchID) =>
        this.infiniteClient.getMatchStats(
          matchID,
          options?.bypassCache === true
            ? { cache: "no-store" }
            : {
                cf: {
                  cacheTtlByStatus: { "200-299": TimeInSeconds["1_WEEK"], 404: TimeInSeconds["1_WEEK"], "500-599": 0 },
                },
              },
        ),
      ),
    );
    const filteredMatches = filter ? matchStats.filter((match, index) => filter(match, index)) : matchStats;

    return filteredMatches.sort(
      (a, b) => new Date(a.MatchInfo.StartTime).getTime() - new Date(b.MatchInfo.StartTime).getTime(),
    );
  }

  async getGameTypeAndMapParts(matchInfo: MatchInfo): Promise<{ gameType: string; gameMap: string }> {
    const [mapNameResult, gameTypeResult] = await Promise.allSettled([
      this.getMapName(matchInfo.MapVariant.AssetId, matchInfo.MapVariant.VersionId),
      this.getGameType(matchInfo.UgcGameVariant.AssetId, matchInfo.UgcGameVariant.VersionId),
    ]);
    const gameMap = mapNameResult.status === "fulfilled" ? mapNameResult.value : "*Unknown Map*";
    const gameType = gameTypeResult.status === "fulfilled" ? gameTypeResult.value : "*Unknown Game Type*";

    return { gameType, gameMap };
  }

  async getGameTypeAndMap(matchInfo: MatchInfo): Promise<string> {
    const { gameType, gameMap } = await this.getGameTypeAndMapParts(matchInfo);
    return `${gameType}: ${gameMap}`;
  }

  getMatchOutcome(outcome: MatchOutcome): "Win" | "Loss" | "Tie" | "DNF" {
    switch (outcome) {
      case MatchOutcome.Tie:
        return "Tie";
      case MatchOutcome.Win:
        return "Win";
      case MatchOutcome.Loss:
        return "Loss";
      case MatchOutcome.DidNotFinish:
        return "DNF";
      default:
        throw new UnreachableError(outcome);
    }
  }

  // Match-local raw fallback keeps a usable score when stable series ordering is unavailable;
  // it does not guarantee that raw columns represent the same teams across matches.
  getMatchScore(
    match: MatchStats,
    locale: string,
    seriesMatches: MatchStats[] = [match],
  ): { gameScore: string; gameSubScore: string | null } {
    const teams = this.getMatchDerivedTeams(seriesMatches, match);
    return this.formatMatchScore(match, locale, teams);
  }

  getMatchScores(matches: MatchStats[], locale: string): { gameScore: string; gameSubScore: string | null }[] {
    const teamResolutions = matches.length < 2 ? [] : resolveMatchDerivedSeriesTeams(matches);
    const matchIndexById = new Map<string, number>();
    for (const [index, match] of matches.entries()) {
      if (!matchIndexById.has(match.MatchId)) {
        matchIndexById.set(match.MatchId, index);
      }
    }

    return matches.map((match) =>
      this.formatMatchScore(
        match,
        locale,
        this.getMatchDerivedTeams(matches, match, matchIndexById.get(match.MatchId), teamResolutions),
      ),
    );
  }

  private formatMatchScore(
    match: MatchStats,
    locale: string,
    teams: MatchStats["Teams"],
  ): { gameScore: string; gameSubScore: string | null } {
    const scoreCompare = teams.map((team) => team.Stats.CoreStats.Score);
    const scoreString = scoreCompare.map((value) => value.toLocaleString(locale)).join(":");

    if (match.MatchInfo.GameVariantCategory === GameVariantCategory.MultiplayerOddball) {
      const roundsCompare = teams
        .map((team) => team.Stats.CoreStats.RoundsWon)
        .map((value) => value.toLocaleString(locale));
      const roundsString = roundsCompare.join(":");

      return { gameScore: roundsString, gameSubScore: scoreString };
    }

    return { gameScore: scoreString, gameSubScore: null };
  }

  private getMatchDerivedTeams(
    matches: MatchStats[],
    match: MatchStats,
    matchIndex?: number,
    teamResolutions?: ReturnType<typeof resolveMatchDerivedSeriesTeams>,
  ): MatchStats["Teams"] {
    if (matches.length < 2 || match.Teams.length !== 2) {
      return match.Teams;
    }
    const resolvedMatchIndex = matchIndex ?? matches.findIndex((seriesMatch) => seriesMatch.MatchId === match.MatchId);
    if (resolvedMatchIndex < 0) {
      return match.Teams;
    }
    const result = (teamResolutions ?? resolveMatchDerivedSeriesTeams(matches))[resolvedMatchIndex];
    if (result?.status !== "resolved") {
      return match.Teams;
    }

    const teamsByTeamId = new Map(match.Teams.map((team) => [team.TeamId, team]));
    const orderedTeams = [...result.matchTeamIdToSeriesTeamId.entries()]
      .sort(([, leftId], [, rightId]) => leftId - rightId)
      .map(([teamId]) => teamsByTeamId.get(teamId));
    return orderedTeams.length === 2 && orderedTeams.every((team) => team != null) ? orderedTeams : match.Teams;
  }

  getSeriesScore(matches: MatchStats[], locale: string, includeEmojis = false): string | null {
    if (matches.some((match) => match.Teams.length === 2)) {
      const result = resolveMatchDerivedSeriesScore(matches);
      if (result.status === "unavailable") {
        return null;
      }
      const [first, second] = result.teams;
      const score = `${first.wins.toLocaleString(locale)}:${second.wins.toLocaleString(locale)}`;
      return includeEmojis && first.seriesTeamId === 0 && second.seriesTeamId === 1 ? `🦅 ${score} 🐍` : score;
    }

    const entries: SeriesScoreEntry[] = matches.map((match) => ({
      startTime: match.MatchInfo.StartTime,
      mapAssetId: match.MatchInfo.MapVariant.AssetId,
      mapVersionId: match.MatchInfo.MapVariant.VersionId,
      gameVariantCategory: match.MatchInfo.GameVariantCategory,
      teamOutcomes: match.Teams.map((team) => team.Outcome),
    }));
    const wins = computeSeriesTeamWins(entries);
    const score = wins.map((value) => value.toLocaleString(locale)).join(":") || (includeEmojis ? "🦅 0:0 🐍" : "0:0");

    if (!includeEmojis) {
      return score;
    }

    return wins.length === 2 ? `🦅 ${score} 🐍` : score;
  }

  async getPlayerXuidsToGametags(
    matches: MatchStats | MatchStats[],
    opts: { presentAtBeginningOnly?: boolean; propagateFailures?: boolean | undefined } = {},
  ): Promise<Map<string, string>> {
    const xuidsToResolve = (Array.isArray(matches) ? matches : [matches])
      .flatMap((match) => match.Players)
      .filter(
        (player) =>
          player.PlayerType === 1 &&
          (opts.presentAtBeginningOnly != true || player.ParticipationInfo.PresentAtBeginning),
      )
      .map((player) => getPlayerXuid(player))
      .filter((xuid) => !this.xuidToGamerTagCache.has(xuid));

    const uniqueXuids = new Set(xuidsToResolve);

    if (uniqueXuids.size) {
      const usersArray = Array.from(uniqueXuids);

      const users = await this.getUsersByXuids(usersArray, opts);
      for (const user of usersArray) {
        const userInfo = users.find((u) => u.xuid === user);
        this.xuidToGamerTagCache.set(user, isResolvedGamertag(userInfo?.gamertag) ? userInfo.gamertag : "*Unknown*");
      }
    }

    return this.xuidToGamerTagCache;
  }

  async getUserByGamertag(gamertag: string): Promise<UserInfo> {
    if (!gamertag) {
      throw new Error("No user ID provided");
    }

    const kvCachedUser = await this.getUserByGamertagFromKVCache(gamertag);
    if (kvCachedUser?.fetchedAt != null && differenceInDays(new Date(), new Date(kvCachedUser.fetchedAt)) < 1) {
      return kvCachedUser;
    }

    const user = await this.fetchWithResilientFallback(
      async () =>
        this.infiniteClient.getUser(gamertag, {
          cf: {
            cacheTtlByStatus: { "200-299": TimeInSeconds["1_DAY"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 },
          },
        }),
      async () => {
        const xboxUser = await this.xboxService.getUserByGamertag(gamertag);
        return { xuid: xboxUser.xuid, gamertag: xboxUser.gamertag };
      },
      kvCachedUser,
      `gamertag ${gamertag}`,
    );

    await this.updateUserKVCache(user);
    return user;
  }

  async getUsersByXuids(xuids: string[], opts: { propagateFailures?: boolean | undefined } = {}): Promise<UserInfo[]> {
    if (xuids.length === 0) {
      return [];
    }

    const { cachedUsers, staleXuids, missingXuids } = await this.partitionUsersByKVCache(xuids);
    this.refreshStaleUsersInBackground(staleXuids);

    if (missingXuids.length === 0) {
      return cachedUsers;
    }

    this.logService.debug(
      `HaloService: Fetching ${missingXuids.length.toString()} users by xuid`,
      new Map([
        ["missingXuids", missingXuids.join(", ")],
        ["cachedCount", cachedUsers.length.toString()],
        ["staleCount", staleXuids.length.toString()],
      ]),
    );
    const fetchedUsers = await this.fetchAndCacheUsersByXuids(missingXuids, opts);
    const snapshotUsers = await this.getLeaderboardSnapshotUsers(missingXuids, fetchedUsers, opts);
    return [...cachedUsers, ...fetchedUsers, ...snapshotUsers];
  }

  private async partitionUsersByKVCache(
    xuids: string[],
  ): Promise<{ cachedUsers: CachedUserInfo[]; staleXuids: string[]; missingXuids: string[] }> {
    const kvCachedUsers = await Promise.all(xuids.map(async (xuid) => this.getUserByXuidFromKVCache(xuid)));
    const cachedUsers: CachedUserInfo[] = [];
    const staleXuids: string[] = [];
    const missingXuids: string[] = [];

    for (const [index, cachedUser] of kvCachedUsers.entries()) {
      const xuid = Preconditions.checkExists(xuids[index]);
      if (cachedUser == null || !isResolvedGamertag(cachedUser.gamertag)) {
        missingXuids.push(xuid);
        continue;
      }
      cachedUsers.push(cachedUser);
      if (differenceInHours(new Date(), new Date(cachedUser.fetchedAt)) >= 1) {
        staleXuids.push(xuid);
      }
    }

    return { cachedUsers, staleXuids, missingXuids };
  }

  private refreshStaleUsersInBackground(staleXuids: string[]): void {
    const xuidsToRefresh = staleXuids.filter((xuid) => !this.refreshingXuids.has(xuid));
    if (xuidsToRefresh.length === 0) {
      return;
    }

    for (const xuid of xuidsToRefresh) {
      this.refreshingXuids.add(xuid);
    }
    void this.refreshStaleUsersAsync(xuidsToRefresh);
  }

  private async refreshStaleUsersAsync(xuids: string[]): Promise<void> {
    try {
      await this.fetchAndCacheUsersByXuids(xuids);
    } catch (error) {
      this.logService.info(
        error,
        new Map([["context", `Background refresh of ${xuids.length.toString()} stale cached users failed`]]),
      );
    } finally {
      for (const xuid of xuids) {
        this.refreshingXuids.delete(xuid);
      }
    }
  }

  private async fetchAndCacheUsersByXuids(
    xuids: string[],
    opts: { propagateFailures?: boolean | undefined } = {},
  ): Promise<UserInfo[]> {
    const fetchedUsers = await this.fetchWithResilientFallback(
      async () =>
        this.infiniteClient.getUsers(xuids, {
          cf: {
            cacheTtlByStatus: { "200-299": TimeInSeconds["1_HOUR"], 404: TimeInSeconds["1_HOUR"], "500-599": 0 },
          },
        }),
      async () => {
        const xboxUsers = await this.xboxService.getUsersByXuids(xuids);
        return xboxUsers.map((xboxUser) => ({ xuid: xboxUser.xuid, gamertag: xboxUser.gamertag }));
      },
      opts.propagateFailures === true ? null : [],
      `${xuids.length.toString()} xuids`,
      true,
    );

    const resolvedUsers = fetchedUsers.filter((user) => isResolvedGamertag(user.gamertag));
    await Promise.all(resolvedUsers.map(async (user) => this.updateUserKVCache(user)));
    return resolvedUsers;
  }

  private async getLeaderboardSnapshotUsers(
    missingXuids: string[],
    resolvedUsers: UserInfo[],
    opts: { propagateFailures?: boolean | undefined } = {},
  ): Promise<UserInfo[]> {
    const resolvedXuids = new Set(resolvedUsers.map((user) => user.xuid));
    const unresolvedXuids = missingXuids.filter((xuid) => !resolvedXuids.has(xuid));
    if (unresolvedXuids.length === 0) {
      return [];
    }

    try {
      const snapshots = await this.databaseService.getLatestGamertagSnapshotsByXuids(unresolvedXuids);
      if (snapshots.size > 0) {
        this.logService.info(
          `HaloService: Using ${snapshots.size.toString()} leaderboard gamertag snapshot(s) as fallback`,
          new Map([["xuids", Array.from(snapshots.keys()).join(", ")]]),
        );
      }

      return Array.from(snapshots, ([xuid, gamertag]) => ({ xuid, gamertag }));
    } catch (error) {
      if (opts.propagateFailures === true) {
        throw error;
      }
      this.logService.warn(error, new Map([["context", "Failed to load leaderboard gamertag snapshots"]]));
      return [];
    }
  }

  async getServiceRecord(xuid: string): Promise<ServiceRecord> {
    const serviceRecord = await this.infiniteClient.getUserServiceRecord(
      wrapXuid(xuid),
      {},
      {
        cf: {
          cacheTtlByStatus: { "200-299": TimeInSeconds["1_MINUTE"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 },
        },
      },
    );
    return serviceRecord;
  }

  async getMatchCount(xuid: string): Promise<MatchCount> {
    const matchCount = await this.infiniteClient.getPlayerMatchCount(wrapXuid(xuid), {
      cf: {
        cacheTtlByStatus: { "200-299": TimeInSeconds["1_MINUTE"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 },
      },
    });
    return matchCount;
  }

  async getPlayersEsras(
    xuids: string[],
    playlistId: FetchablePlaylist = FetchablePlaylist.RANKED_ARENA,
  ): Promise<Map<string, PlayerEsraData>> {
    const esraMap = new Map<string, PlayerEsraData>();

    for (const xuid of xuids) {
      const esraData = await this.getPlayerEsra(xuid, playlistId);
      esraMap.set(xuid, esraData);
    }

    return esraMap;
  }

  async getPlayerEsra(
    xuid: string,
    playlistId: FetchablePlaylist = FetchablePlaylist.RANKED_ARENA,
  ): Promise<PlayerEsraData> {
    try {
      const cacheKey = this.getEsraKVCacheKey(xuid, playlistId);
      const cachedEsra = await this.getEsraFromKVCache(cacheKey);
      if (cachedEsra && differenceInMinutes(new Date(), new Date(cachedEsra.computedAt)) < 5) {
        // Extract the most recent match end time from cached data
        const esraValues = Object.values(cachedEsra.matchData);
        const lastRankedGamePlayed =
          esraValues.length === 0
            ? null
            : esraValues.reduce(
                (latest, data) => (isAfter(data.matchEndTime, latest) ? data.matchEndTime : latest),
                esraValues[0]?.matchEndTime ?? "",
              );
        return { esra: cachedEsra.esra, lastRankedGamePlayed };
      }

      const playlistGameVariantKeys = await this.getPlaylistGameVariantKeys(playlistId);
      const expectedVariantKeys = new Set(playlistGameVariantKeys);
      const matchesByVariant = new Map<string, PlayerMatchHistory>();
      const remainingVariants = new Set(expectedVariantKeys);
      const esraByVariant: Record<string, EsraMatchData> = {};

      if (cachedEsra?.matchData) {
        for (const [variantKey, matchData] of Object.entries(cachedEsra.matchData)) {
          if (expectedVariantKeys.has(variantKey)) {
            esraByVariant[variantKey] = matchData;
          }
        }
      }

      let totalMatchesFetched = 0;
      const maxTotalMatches = 500;
      const batchSize = 25;
      const cachedLastMatchId = cachedEsra?.lastMatchId;
      let lastMatchId = "";
      let searchEnded = false;

      while (remainingVariants.size > 0 && totalMatchesFetched < maxTotalMatches && !searchEnded) {
        const matches = await this.getPlayerMatches(xuid, MatchType.Matchmaking, batchSize, totalMatchesFetched);

        if (matches.length === 0) {
          break;
        }

        if (totalMatchesFetched === 0 && matches[0]) {
          lastMatchId = matches[0].MatchId;
        }

        totalMatchesFetched += matches.length;

        for (const match of matches) {
          if (cachedLastMatchId === match.MatchId) {
            searchEnded = true;
            break;
          }

          if (match.MatchInfo.Playlist?.AssetId !== playlistId) {
            continue;
          }

          const variantKey = `${match.MatchInfo.UgcGameVariant.AssetId}:${match.MatchInfo.UgcGameVariant.VersionId}`;

          if (expectedVariantKeys.has(variantKey) && !matchesByVariant.has(variantKey)) {
            matchesByVariant.set(variantKey, match);
            remainingVariants.delete(variantKey);
          }

          if (remainingVariants.size === 0) {
            break;
          }
        }
      }

      for (const [variantKey, match] of matchesByVariant.entries()) {
        try {
          const skillResults: ResultContainer<MatchSkill>[] = await this.infiniteClient.getMatchSkill(
            match.MatchId,
            [xuid],
            {
              cf: {
                cacheTtlByStatus: { "200-299": TimeInSeconds["1_WEEK"], 404: TimeInSeconds["1_HOUR"], "500-599": 0 },
              },
            },
          );

          const playerSkill = skillResults.find((r) => r.Id === wrapXuid(xuid));
          if (playerSkill?.ResultCode === 0) {
            const esra = skillRankCombined(playerSkill.Result, "Expected");

            if (esra !== undefined) {
              esraByVariant[variantKey] = {
                matchId: match.MatchId,
                esra,
                gameMode: variantKey,
                matchEndTime: match.MatchInfo.EndTime,
              };
            }
          }
        } catch (error) {
          this.logService.debug(
            `[getPlayerEsra] Failed to fetch skill for variant ${variantKey}, match ${match.MatchId}: ${String(error)}`,
          );
        }
      }

      const computedAt = new Date().toISOString();
      const esraValues = Object.values(esraByVariant);
      const averageEsra =
        esraValues.length === 0 ? 0 : esraValues.reduce((sum, data) => sum + data.esra, 0) / esraValues.length;

      // Find the most recent match end time across all variants
      const lastRankedGamePlayed =
        esraValues.length === 0
          ? null
          : esraValues.reduce(
              (latest, data) => (isAfter(data.matchEndTime, latest) ? data.matchEndTime : latest),
              esraValues[0]?.matchEndTime ?? "",
            );

      const cacheValue: EsraCacheValue = {
        xuid,
        playlistId,
        computedAt,
        esra: averageEsra,
        lastMatchId,
        matchData: esraByVariant,
      };

      await this.updateEsraKVCache(cacheKey, cacheValue);

      return { esra: averageEsra, lastRankedGamePlayed };
    } catch (error) {
      this.logService.error(error, new Map([["context", `Failed to fetch ESRA for xuid ${xuid}`]]));
      throw error;
    }
  }

  async getMedalsMetadata(): ReturnType<HaloInfiniteClient["getMedalsMetadataFile"]> {
    this.metadataJsonCache ??= this.infiniteClient.getMedalsMetadataFile({
      cf: {
        cacheTtlByStatus: { "200-299": TimeInSeconds["1_WEEK"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 },
      },
    });
    return this.metadataJsonCache;
  }

  async getMedal(medalId: number): Promise<Medal | undefined> {
    const metadata = await this.getMedalsMetadata();
    const medal = metadata.medals.find(({ nameId }) => nameId === medalId);

    if (medal == null) {
      // TODO: work out the medals that are currently unknown, such as the VIP ones
      return undefined;
    }

    return {
      name: medal.name.value,
      personalScore: medal.personalScore,
      sortingWeight: medal.sortingWeight,
      difficulty: Preconditions.checkExists(metadata.difficulties[medal.difficultyIndex]),
      type: Preconditions.checkExists(metadata.types[medal.typeIndex]),
    };
  }

  async getRecentMatchHistory(
    gamertag: string,
    matchType: MatchType = MatchType.All,
    count = 10,
  ): Promise<PlayerMatchHistory[]> {
    let user: UserInfo;

    try {
      user = await this.getUserByGamertag(gamertag);
    } catch (error) {
      if (error instanceof RequestError && error.response.status === 400) {
        this.logService.warn(error);

        throw new EndUserError(`No user found with gamertag "${gamertag}"`, {
          title: "User not found",
          handled: true,
          errorType: EndUserErrorType.WARNING,
          data: {
            gamertag,
          },
        });
      }

      throw error;
    }

    return this.getRecentMatchHistoryByXuid(user.xuid, matchType, count);
  }

  private async getRecentMatchHistoryByXuid(
    xuid: string,
    matchType: MatchType,
    count: number,
  ): Promise<PlayerMatchHistory[]> {
    try {
      return await this.getPlayerMatches(xuid, matchType, count, 0);
    } catch (error) {
      this.logService.error(error);

      throw new EndUserError("Unable to retrieve match history");
    }
  }

  async getEnrichedMatchHistory(
    gamertag: string,
    locale: string,
    matchType: MatchType = MatchType.All,
    count = 25,
  ): Promise<EnrichedMatchHistory> {
    const user = await this.getUserByGamertag(gamertag);
    const matches = await this.getRecentMatchHistory(gamertag, matchType, count);

    return this.enrichMatchHistory(user, matches, locale);
  }

  /**
   * Looks up history by the already-known xuid, so a stale cached gamertag is only used for display.
   */
  async getEnrichedMatchHistoryForUser(
    user: UserInfo,
    locale: string,
    matchType: MatchType = MatchType.All,
    count = 25,
  ): Promise<EnrichedMatchHistory> {
    const matches = await this.getRecentMatchHistoryByXuid(user.xuid, matchType, count);

    return this.enrichMatchHistory(user, matches, locale);
  }

  private async enrichMatchHistory(
    user: UserInfo,
    matches: PlayerMatchHistory[],
    locale: string,
  ): Promise<EnrichedMatchHistory> {
    const matchIds = matches.map((match) => match.MatchId);
    const matchDetails = await this.getMatchDetails(matchIds);
    const matchDetailsById = new Map(matchDetails.map((match) => [match.MatchId, match]));

    const xuidToGamertagMap = await this.getPlayerXuidsToGametags(matchDetails);

    const matchesWithNames: MatchHistoryEntry[] = [];
    for (const match of matches) {
      const matchDetail = matchDetailsById.get(match.MatchId);

      const [mapNameResult, modeNameResult, mapThumbnailResult] = await Promise.allSettled([
        this.getMapName(match.MatchInfo.MapVariant.AssetId, match.MatchInfo.MapVariant.VersionId),
        this.getGameType(match.MatchInfo.UgcGameVariant.AssetId, match.MatchInfo.UgcGameVariant.VersionId),
        this.getMapThumbnailUrl(match.MatchInfo.MapVariant.AssetId, match.MatchInfo.MapVariant.VersionId),
      ]);

      const mapName = mapNameResult.status === "fulfilled" ? mapNameResult.value : "Unknown Map";
      const modeName = modeNameResult.status === "fulfilled" ? modeNameResult.value : "Unknown Mode";
      const mapThumbnailUrl =
        mapThumbnailResult.status === "fulfilled" ? (mapThumbnailResult.value ?? "data:,") : "data:,";
      const outcome = this.getMatchOutcome(match.Outcome);

      let resultString: string = outcome;
      if (matchDetail) {
        const { gameScore, gameSubScore } = this.getMatchScore(matchDetail, locale);
        resultString = `${outcome} - ${gameScore}${gameSubScore != null ? ` (${gameSubScore})` : ""}`;
      }

      const teams: string[][] = [];
      if (matchDetail) {
        const playersByTeam = new Map<number, string[]>();
        for (const player of matchDetail.Players) {
          if (player.PlayerType === 1) {
            const xuid = getPlayerXuid(player);
            const playerGamertag = xuidToGamertagMap.get(xuid) ?? "*Unknown*";
            const teamId = player.LastTeamId;

            if (!playersByTeam.has(teamId)) {
              playersByTeam.set(teamId, []);
            }
            playersByTeam.get(teamId)?.push(playerGamertag);
          }
        }

        const sortedTeamIds = Array.from(playersByTeam.keys()).sort((a, b) => a - b);
        for (const teamId of sortedTeamIds) {
          const teamPlayers = playersByTeam.get(teamId);
          if (teamPlayers) {
            teams.push(teamPlayers);
          }
        }
      }

      const startDate = new Date(match.MatchInfo.StartTime);
      const endDate = new Date(match.MatchInfo.EndTime);
      const dateTimeFormat = new Intl.DateTimeFormat(locale, {
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
        hour12: true,
      });

      matchesWithNames.push({
        matchId: match.MatchId,
        startTime: dateTimeFormat.format(startDate),
        endTime: dateTimeFormat.format(endDate),
        endTimeIso: match.MatchInfo.EndTime,
        duration: getReadableDuration(match.MatchInfo.Duration, locale),
        mapName,
        modeName,
        outcome,
        resultString,
        isMatchmaking: match.MatchInfo.Playlist != null,
        teams,
        mapThumbnailUrl,
      });
    }

    const suggestedGroupings = this.analyzeMatchGroupings(matchesWithNames, matchDetailsById);

    return {
      gamertag: user.gamertag,
      xuid: user.xuid,
      matches: matchesWithNames,
      suggestedGroupings,
    };
  }

  private analyzeMatchGroupings(matches: MatchHistoryEntry[], matchDetailsById: Map<string, MatchStats>): string[][] {
    const groupings: string[][] = [];
    let currentGroup: string[] = [];

    for (let i = 0; i < matches.length; i++) {
      const currentMatch = matches[i];
      if (!currentMatch) {
        continue;
      }

      if (currentMatch.isMatchmaking) {
        if (currentGroup.length > 1) {
          groupings.push([...currentGroup]);
        }
        currentGroup = [];
        continue;
      }

      const currentMatchDetail = matchDetailsById.get(currentMatch.matchId);

      if (!currentMatchDetail) {
        if (currentGroup.length > 0) {
          groupings.push([...currentGroup]);
          currentGroup = [];
        }
        continue;
      }

      currentGroup.push(currentMatch.matchId);

      if (i < matches.length - 1) {
        const nextMatch = matches[i + 1];
        if (!nextMatch) {
          continue;
        }

        if (nextMatch.isMatchmaking) {
          if (currentGroup.length > 1) {
            groupings.push([...currentGroup]);
          }
          currentGroup = [];
          continue;
        }

        const nextMatchDetail = matchDetailsById.get(nextMatch.matchId);

        if (!nextMatchDetail || !this.haveSameTeamRosters(currentMatchDetail, nextMatchDetail)) {
          if (currentGroup.length > 1) {
            groupings.push([...currentGroup]);
          }
          currentGroup = [];
        }
      }
    }

    if (currentGroup.length > 1) {
      groupings.push([...currentGroup]);
    }

    return groupings;
  }

  private haveSameTeamRosters(match1: MatchStats, match2: MatchStats): boolean {
    const getTeamRosters = (match: MatchStats): Set<string>[] => {
      const rosters = new Map<number, Set<string>>();

      for (const player of match.Players) {
        if (player.PlayerType === 1 && player.ParticipationInfo.PresentAtBeginning) {
          const xuid = getPlayerXuid(player);
          const teamId = player.LastTeamId;

          if (!rosters.has(teamId)) {
            rosters.set(teamId, new Set<string>());
          }
          rosters.get(teamId)?.add(xuid);
        }
      }

      return Array.from(rosters.values());
    };

    const rosters1 = getTeamRosters(match1);
    const rosters2 = getTeamRosters(match2);

    if (rosters1.length !== rosters2.length) {
      return false;
    }

    // Match rosters by their player content rather than raw TeamId, so a team swapping sides
    // between matches (e.g. Eagle <-> Cobra) isn't mistaken for an entirely different roster.
    const unmatchedRosters2 = [...rosters2];
    for (const roster1 of rosters1) {
      const matchIndex = unmatchedRosters2.findIndex(
        (roster2) => roster1.size === roster2.size && Array.from(roster1).every((xuid) => roster2.has(xuid)),
      );

      if (matchIndex === -1) {
        return false;
      }

      unmatchedRosters2.splice(matchIndex, 1);
    }

    return true;
  }

  async getRankedArenaCsrs(xuids: string[]): Promise<Map<string, PlaylistCsrContainer>> {
    if (xuids.length === 0) {
      this.logService.info("HaloService: No xuids provided for ranked arena CSRs");
      return new Map();
    }

    const wrappedXuidsMap = new Map(xuids.map((xuid) => [xuid, wrapXuid(xuid)]));
    const playlistCsr = await this.infiniteClient.getPlaylistCsr(
      FetchablePlaylist.RANKED_ARENA,
      wrappedXuidsMap.values().toArray(),
      undefined,
      {
        cf: { cacheTtlByStatus: { "200-299": TimeInSeconds["1_DAY"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 } },
      },
    );

    const rankedArenaCsrs = new Map<string, PlaylistCsrContainer>();
    for (const [xuid, wrappedXuid] of wrappedXuidsMap.entries()) {
      const csr = playlistCsr.find((container) => container.Id === wrappedXuid)?.Result;
      if (csr != null) {
        rankedArenaCsrs.set(xuid, csr);
      } else {
        this.logService.warn(`HaloService: No CSR found for xuid ${xuid}`);
      }
    }

    return rankedArenaCsrs;
  }

  async getMapModesForPlaylist(playlist: MapsPlaylistType): Promise<MapMode[]> {
    const mapSet = await this.getMapSet(playlist);

    return Object.entries(mapSet)
      .filter(([, maps]) => maps.length > 0)
      .map(([mode]) => mode);
  }

  async generateMaps({
    playlist,
    format,
    count,
  }: {
    playlist: MapsPlaylistType;
    format: MapsFormatType;
    count: number;
  }): Promise<{ mode: MapMode; map: string }[]> {
    const mapSet = await this.getMapSet(playlist);
    const validMapModes = await this.getMapModesForPlaylist(playlist);
    const formatSequence = getMapModeFormatSequence(
      validMapModes.length > 1 ? this.toMapGenerationFormat(format) : "slayer",
      count,
    );
    const allPairs = Object.entries(mapSet).flatMap(([mode, maps]) => maps.map((map) => ({ mode, map })));

    return this.roundRobinFn({ count, pool: allPairs, formatSequence });
  }

  async getMapThumbnailUrl(assetId: string, versionId: string): Promise<string | null> {
    try {
      return await this.getMapThumbnailUrlStrict(assetId, versionId);
    } catch (error) {
      this.logService.warn(
        error,
        new Map([["context", `Failed to fetch map thumbnail for assetId ${assetId}, versionId ${versionId}`]]),
      );
      return null;
    }
  }

  /** Returns null only for a valid asset without files; lookup and extraction errors propagate. */
  async getMapThumbnailUrlStrict(
    assetId: string,
    versionId: string,
    options?: { bypassCache?: boolean | undefined },
  ): Promise<string | null> {
    const asset = await this.infiniteClient.getSpecificAssetVersion(
      AssetKind.Map,
      assetId,
      versionId,
      options?.bypassCache === true
        ? { cache: "no-store" }
        : {
            cf: {
              cacheTtlByStatus: { "200-299": TimeInSeconds["1_WEEK"], 404: TimeInSeconds["1_DAY"], "500-599": 0 },
            },
          },
    );
    const { Prefix, FileRelativePaths } = asset.Files;
    const file =
      FileRelativePaths.find((path) => path.includes("thumbnail")) ??
      FileRelativePaths.find((path) => path.includes("hero")) ??
      (FileRelativePaths.length > 0 ? Preconditions.checkExists(FileRelativePaths[0]) : null);
    return file == null ? null : `${Prefix}${file}`;
  }

  async validateDiscordAssociationsFromMatches(
    players: MatchPlayer[][],
    matches: MatchStats[],
    playerXuidToGametag: Map<string, string>,
  ): Promise<void> {
    this.logService.debug(
      "HaloService: Validating discord associations from matches",
      new Map([
        ["player", JSON.stringify(players)],
        ["matches", JSON.stringify(matches.map((match) => match.MatchId))],
      ]),
    );
    const allPlayers = players.flat();
    const discordAssociations = await this.databaseService.getDiscordAssociations(
      allPlayers.map((player) => player.id),
    );
    const xuidsFromMatches = new Set(
      matches.flatMap((match) =>
        match.Players.filter((player) => player.PlayerType === 1 && player.ParticipationInfo.PresentAtBeginning).map(
          (player) => getPlayerXuid(player),
        ),
      ),
    );

    for (const association of discordAssociations) {
      this.logService.debug(
        `HaloService: Validating association for Discord ID ${association.DiscordId} with Xbox ID ${association.XboxId}`,
      );
      if (xuidsFromMatches.has(association.XboxId)) {
        const playerHistory = await this.getPlayerMatches(association.XboxId, MatchType.All);
        const hasMatchInSeries = playerHistory.some((match) =>
          matches.some((seriesMatch) => seriesMatch.MatchId === match.MatchId),
        );

        association.GamesRetrievable = hasMatchInSeries ? GamesRetrievable.YES : GamesRetrievable.NO;
      } else {
        association.GamesRetrievable = GamesRetrievable.NO;
      }
      this.logService.debug(
        `HaloService: Association for Discord ID ${association.DiscordId} with Xbox ID ${association.XboxId} is ${
          association.GamesRetrievable === GamesRetrievable.YES ? "valid" : "invalid"
        }`,
      );

      this.userCache.set(association.DiscordId, association);
    }

    const unassociatedPlayers = allPlayers.filter((player) => {
      const association = this.userCache.get(player.id);
      return association == null || association.GamesRetrievable === GamesRetrievable.UNKNOWN;
    });
    this.logService.debug(
      `HaloService: Found ${unassociatedPlayers.length.toString()} unassociated players after validating existing associations: ${unassociatedPlayers
        .map((player) => player.username)
        .join(", ")}`,
    );

    const gametagToXuidMap = new Map(
      Array.from(playerXuidToGametag.entries()).map(([xuid, gamertag]) => [gamertag.toLowerCase(), xuid]),
    );
    for (const player of unassociatedPlayers) {
      const computeSearch = async (xuid: string, associationReason: AssociationReason): Promise<void> => {
        const playerHistory = await this.getPlayerMatches(xuid, MatchType.All);
        const hasMatchInSeries = playerHistory.some((match) =>
          matches.some((seriesMatch) => seriesMatch.MatchId === match.MatchId),
        );
        this.logService.debug(
          `HaloService: Searched for matches for unassociated player ${player.username} (associationReason: ${associationReason}) with Xbox ID ${xuid}. Found ${playerHistory.length.toString()} matches, ${hasMatchInSeries ? "at least one match in series" : "no matches in series"}`,
        );

        const association: DiscordAssociationsRow = {
          DiscordId: player.id,
          XboxId: xuid,
          AssociationReason: associationReason,
          AssociationDate: Date.now(),
          GamesRetrievable: hasMatchInSeries ? GamesRetrievable.YES : GamesRetrievable.NO,
          DiscordDisplayNameSearched: player.username,
        };
        this.userCache.set(player.id, association);
        this.logService.debug(
          `HaloService: Association for Discord ID ${association.DiscordId} with Xbox ID ${association.XboxId} is ${
            association.GamesRetrievable === GamesRetrievable.YES ? "valid" : "invalid"
          }`,
        );
      };

      const usernameToXuid = gametagToXuidMap.get(player.username.toLowerCase());
      const globalNameToXuid =
        player.globalName != null ? gametagToXuidMap.get(player.globalName.toLowerCase()) : undefined;
      const nicknameToXuid =
        player.guildNickname != null ? gametagToXuidMap.get(player.guildNickname.toLowerCase()) : undefined;
      if (usernameToXuid != null) {
        await computeSearch(usernameToXuid, AssociationReason.USERNAME_SEARCH);
      } else if (globalNameToXuid != null) {
        await computeSearch(globalNameToXuid, AssociationReason.DISPLAY_NAME_SEARCH);
      } else if (nicknameToXuid != null) {
        await computeSearch(nicknameToXuid, AssociationReason.DISPLAY_NAME_SEARCH);
      }
    }

    const lastMatch = Preconditions.checkExists(matches[matches.length - 1]);
    await this.fuzzyMatchUnassociatedUsers(players, [lastMatch]);
  }

  async updateDiscordAssociations(): Promise<void> {
    this.logService.debug(
      "HaloService: Updating discord associations",
      new Map(Array.from(this.userCache.entries()).map(([key, value]) => [key, { ...value }])),
    );
    await this.databaseService.upsertDiscordAssociations(Array.from(this.userCache.values()));
  }

  clearUserCache(): void {
    this.userCache.clear();
  }

  clearPlayerMatchesCache(): void {
    this.playerMatchesCache.clear();
  }

  private async populateUserCache(
    users: MatchPlayer[],
    startDate: Date,
    endDate: Date,
    bypassHistoryCache = false,
  ): Promise<Set<string>> {
    const processResult = async (
      processedUsers: MatchPlayer[],
      associationReason: AssociationReason,
      index: number,
      result: PromiseSettledResult<UserInfo>,
    ): Promise<void> => {
      const { id: discordId, globalName } = Preconditions.checkExists(processedUsers[index]);
      const gamertag =
        associationReason === AssociationReason.DISPLAY_NAME_SEARCH
          ? globalName
          : associationReason === AssociationReason.GAME_SIMILARITY
            ? Preconditions.checkExists(this.userCache.get(discordId)).DiscordDisplayNameSearched
            : null;
      const cachedUser = this.userCache.get(discordId);
      const hasResolvedGamertag =
        associationReason === AssociationReason.GAME_SIMILARITY ||
        (result.status === "fulfilled" && isResolvedGamertag(result.value.gamertag));
      const resolvedXboxId =
        result.status === "fulfilled" && result.value.xuid !== "" && hasResolvedGamertag ? result.value.xuid : null;
      const preserveCachedLink =
        associationReason === AssociationReason.DISPLAY_NAME_SEARCH &&
        resolvedXboxId == null &&
        cachedUser != null &&
        cachedUser.XboxId !== "";
      if (preserveCachedLink) {
        this.userCache.set(discordId, { ...cachedUser, DiscordDisplayNameSearched: gamertag });
        return;
      }

      const xboxId = resolvedXboxId ?? "";
      const playerMatches =
        xboxId != "" ? await this.getPlayerMatchesByRange(xboxId, startDate, endDate, bypassHistoryCache) : [];

      this.userCache.set(discordId, {
        DiscordId: discordId,
        XboxId: xboxId,
        AssociationReason: associationReason,
        AssociationDate: Date.now(),
        GamesRetrievable: playerMatches.length ? GamesRetrievable.YES : GamesRetrievable.NO,
        DiscordDisplayNameSearched: gamertag,
      });
    };

    const discordAssociations = await this.databaseService.getDiscordAssociations(users.map((user) => user.id));
    for (const association of discordAssociations) {
      this.userCache.set(association.DiscordId, association);
    }
    this.logService.debug(
      `HaloService: Found ${discordAssociations.length.toString()} associations in the database for ${users.length.toString()} users`,
    );
    this.logService.debug(
      "HaloService: userCache",
      new Map(Array.from(this.userCache.entries()).map(([key, value]) => [key, { ...value }])),
    );

    const unknownGameSimilarityUsers = users.filter((user) => {
      const cachedUser = this.userCache.get(user.id);
      return (
        cachedUser?.AssociationReason === AssociationReason.GAME_SIMILARITY &&
        cachedUser.GamesRetrievable === GamesRetrievable.UNKNOWN
      );
    });
    const unknownGameSimilarityXuids = unknownGameSimilarityUsers.map(
      (user) => Preconditions.checkExists(this.userCache.get(user.id)).XboxId,
    );
    const unknownGameSimilarityUsersByXuid = new Map(
      (await this.getUsersByXuids(unknownGameSimilarityXuids)).map((result) => [result.xuid, result]),
    );
    await Promise.all(
      unknownGameSimilarityXuids.map(async (xuid, index) => {
        const result = unknownGameSimilarityUsersByXuid.get(xuid);
        if (result == null) {
          return;
        }
        await processResult(unknownGameSimilarityUsers, AssociationReason.GAME_SIMILARITY, index, {
          status: "fulfilled",
          value: result,
        });
      }),
    );
    this.logService.debug(
      `HaloService: Searched for ${unknownGameSimilarityUsers.length.toString()} previously unknown game similarities to put into user cache: ${unknownGameSimilarityUsers.map((user) => user.id).join(", ")}`,
    );

    const unresolvedUsersByDiscordUsername = users.filter((user) => !this.userCache.has(user.id));
    // we can assume that xbox has already been searched for before
    const xboxUsersByDiscordUsernameResult = await Promise.allSettled(
      unresolvedUsersByDiscordUsername.map(async (user) => this.getUserByGamertag(user.username)),
    );
    await Promise.all(
      xboxUsersByDiscordUsernameResult.map(async (result, index) =>
        processResult(unresolvedUsersByDiscordUsername, AssociationReason.USERNAME_SEARCH, index, result),
      ),
    );
    this.logService.debug(
      `HaloService: Searched for ${xboxUsersByDiscordUsernameResult.length.toString()} discord usernames to put into user cache: ${unresolvedUsersByDiscordUsername.map((user) => user.id).join(", ")}`,
    );

    const refreshedHistoryUserIds = await this.refreshConfirmedAssociationHistory(
      users,
      startDate,
      endDate,
      bypassHistoryCache,
    );

    const unresolvedUsersByDiscordGlobalName = users.filter((user) => {
      const cachedUser = this.userCache.get(user.id);
      return (
        cachedUser == null ||
        (!this.hasConfirmedXboxId(cachedUser) &&
          cachedUser.AssociationReason !== AssociationReason.GAME_SIMILARITY &&
          cachedUser.GamesRetrievable !== GamesRetrievable.YES &&
          this.hasUnsearchedGlobalName(user, cachedUser))
      );
    });
    const unresolvedUsersByDiscordGlobalNameResult = await Promise.allSettled(
      unresolvedUsersByDiscordGlobalName.map(async (user) =>
        user.globalName != null && user.globalName !== ""
          ? this.getUserByGamertag(user.globalName)
          : Promise.reject(new Error("No global name")),
      ),
    );
    await Promise.all(
      unresolvedUsersByDiscordGlobalNameResult.map(async (result, index) =>
        processResult(unresolvedUsersByDiscordGlobalName, AssociationReason.DISPLAY_NAME_SEARCH, index, result),
      ),
    );

    this.logService.debug(
      `HaloService: Searched for ${unresolvedUsersByDiscordGlobalNameResult.length.toString()} discord global names to put into user cache: ${unresolvedUsersByDiscordGlobalName.map((user) => user.id).join(", ")}`,
    );
    return refreshedHistoryUserIds;
  }

  private hasConfirmedXboxId(cachedUser: DiscordAssociationsRow | undefined): boolean {
    return (
      cachedUser != null &&
      (cachedUser.AssociationReason === AssociationReason.MANUAL ||
        cachedUser.AssociationReason === AssociationReason.CONNECTED) &&
      cachedUser.XboxId !== ""
    );
  }

  private hasUnsearchedGlobalName(user: MatchPlayer, cachedUser: DiscordAssociationsRow): boolean {
    return (
      user.globalName != null &&
      user.globalName !== "" &&
      user.username.toLowerCase() !== user.globalName.toLowerCase() &&
      user.globalName.toLowerCase() !== cachedUser.DiscordDisplayNameSearched?.toLowerCase()
    );
  }

  private async refreshConfirmedAssociationHistory(
    users: MatchPlayer[],
    startDate: Date,
    endDate: Date,
    bypassHistoryCache: boolean,
  ): Promise<Set<string>> {
    const usersToRefresh = users.filter((user) => {
      const cachedUser = this.userCache.get(user.id);
      return (
        cachedUser != null &&
        this.hasConfirmedXboxId(cachedUser) &&
        cachedUser.GamesRetrievable !== GamesRetrievable.YES &&
        this.hasUnsearchedGlobalName(user, cachedUser)
      );
    });
    const refreshedXboxIds = await Promise.all(
      Array.from(
        new Set(usersToRefresh.map((user) => Preconditions.checkExists(this.userCache.get(user.id)).XboxId)),
      ).map(async (xboxId) => ({
        xboxId,
        matches: await this.getPlayerMatchesByRange(xboxId, startDate, endDate, bypassHistoryCache),
      })),
    );
    const xboxIdsWithMatches = new Set(
      refreshedXboxIds.filter(({ matches }) => matches.length > 0).map(({ xboxId }) => xboxId),
    );
    return new Set(
      usersToRefresh
        .filter((user) => xboxIdsWithMatches.has(Preconditions.checkExists(this.userCache.get(user.id)).XboxId))
        .map((user) => user.id),
    );
  }

  private getGamertagKVCacheKey(gamertag: string): string {
    return `cache.halo.gamertag.${gamertag}`;
  }

  private getXuidKVCacheKey(xuid: string): string {
    return `cache.halo.xuid.${xuid}`;
  }

  private async getUserByGamertagFromKVCache(gamertag: string): Promise<CachedUserInfo | null> {
    const cachedUser = await this.env.APP_DATA.get<CachedUserInfo>(this.getGamertagKVCacheKey(gamertag), "json");
    return cachedUser != null && isResolvedGamertag(cachedUser.gamertag) ? cachedUser : null;
  }

  private async getUserByXuidFromKVCache(xuid: string): Promise<CachedUserInfo | null> {
    return this.env.APP_DATA.get<CachedUserInfo>(this.getXuidKVCacheKey(xuid), "json");
  }

  private async fetchWithResilientFallback<T extends UserInfo | UserInfo[]>(
    primaryFetch: () => Promise<T>,
    fallbackFetch: () => Promise<T>,
    staleCache: CachedUserInfo | CachedUserInfo[] | null,
    identifier: string,
    allowPartialFailure = false,
  ): Promise<T> {
    let result: T | undefined = undefined;
    let haloError: Error | RequestError | null = null;

    try {
      result = await primaryFetch();
    } catch (error) {
      haloError = error as Error | RequestError;
      const fallbackReason = this.getXboxFallbackReason(error);
      if (fallbackReason != null) {
        this.logService.info(
          error,
          new Map([
            ["context", `Halo Infinite API ${fallbackReason} for ${identifier}, falling back to Xbox Live API`],
          ]),
        );
        try {
          result = await fallbackFetch();
        } catch (xboxError) {
          this.logService.info(xboxError, new Map([["context", `Xbox Live API also failed for ${identifier}`]]));
        }
      }
    }

    // Handle complete failure - use stale cache if available
    if (result == null || (Array.isArray(result) && result.length === 0 && !allowPartialFailure)) {
      if (staleCache != null) {
        const cacheArray = Array.isArray(staleCache) ? staleCache : [staleCache];
        this.logService.info(
          `HaloService: Using ${cacheArray.length.toString()} stale KV cached user(s) for ${identifier}`,
          new Map([["identifier", identifier]]),
        );
        return staleCache as unknown as T;
      }

      throw haloError ?? new Error(`Failed to fetch user(s) for ${identifier}`);
    }

    return result;
  }

  private getXboxFallbackReason(error: unknown): string | null {
    if (error instanceof RequestError && XBOX_FALLBACK_STATUSES.has(error.response.status)) {
      return `returned ${error.response.status.toString()}`;
    }
    if (error instanceof Error && error.name === "TimeoutError") {
      return "timed out";
    }
    return null;
  }

  private async updateUserKVCache(user: UserInfo): Promise<void> {
    if (!isResolvedGamertag(user.gamertag)) {
      return;
    }

    const cachedUserInfo: CachedUserInfo = { xuid: user.xuid, gamertag: user.gamertag, fetchedAt: Date.now() };
    const serializedUser = JSON.stringify(cachedUserInfo);
    const opts = {
      expirationTtl: TimeInSeconds["30_DAYS"],
    };
    await Promise.all([
      this.env.APP_DATA.put(this.getGamertagKVCacheKey(user.gamertag), serializedUser, opts),
      this.env.APP_DATA.put(this.getXuidKVCacheKey(user.xuid), serializedUser, opts),
    ]);
  }

  private getEsraKVCacheKey(xuid: string, playlistId: string): string {
    return `esra:${playlistId}:${xuid}`;
  }

  private async getEsraFromKVCache(cacheKey: string): Promise<EsraCacheValue | null> {
    return this.env.APP_DATA.get<EsraCacheValue>(cacheKey, "json");
  }

  private async updateEsraKVCache(cacheKey: string, value: EsraCacheValue): Promise<void> {
    await this.env.APP_DATA.put(cacheKey, JSON.stringify(value), {
      expirationTtl: TimeInSeconds["30_DAYS"],
    });
  }

  /**
   *
   * @param playerXuid the xbox xuid (not wrapped)
   * @param type Match type
   * @param count how many matches to get back, maximum of 25
   * @param start starting index (allows us to page through results)
   * @returns
   */
  async getPlayerMatches(
    playerXuid: string,
    type?: MatchType,
    count?: number,
    start?: number,
    options?: { bypassCache?: boolean | undefined },
  ): Promise<PlayerMatchHistory[]> {
    const matches = await this.playerMatchesRateLimiter.execute(async () =>
      this.infiniteClient.getPlayerMatches(
        playerXuid,
        type,
        count,
        start,
        options?.bypassCache === true
          ? { cache: "no-store" }
          : {
              cf: {
                cacheTtlByStatus: {
                  "200-299": TimeInSeconds["1_MINUTE"],
                  404: TimeInSeconds["1_MINUTE"],
                  "500-599": 0,
                },
              },
            },
      ),
    );

    return matches;
  }

  private async getPlayerMatchesByRange(
    xboxUserId: string,
    startDate: Date,
    endDate: Date,
    bypassHistoryCache = false,
  ): Promise<PlayerMatchHistory[]> {
    const history = this.playerMatchesCache.get(xboxUserId) ?? [];

    while (
      history.length === 0 ||
      isAfter(new Date(Preconditions.checkExists(history[history.length - 1]).MatchInfo.StartTime), startDate)
    ) {
      const matches = await this.getPlayerMatches(xboxUserId, MatchType.Custom, 25, history.length, {
        bypassCache: bypassHistoryCache,
      });
      history.push(...matches);

      if (matches.length === 0) {
        break;
      }
    }

    this.playerMatchesCache.set(xboxUserId, history);

    const playerMatches = Preconditions.checkExists(this.playerMatchesCache.get(xboxUserId));
    const matchesCloseToDate = playerMatches.filter((match) => {
      const matchStartTime = new Date(match.MatchInfo.StartTime);
      // comparing start time rather than end time in the event that the match somehow completes after the end date
      return isAfter(matchStartTime, startDate) && isBefore(matchStartTime, endDate);
    });

    return matchesCloseToDate;
  }

  private async getMatchesForUsers(
    users: DiscordAssociationsRow[],
    startDate: Date,
    endDate: Date,
    bypassHistoryCache = false,
  ): Promise<string[]> {
    const userMatches = new Map<string, PlayerMatchHistory[]>();

    for (const user of users) {
      const playerMatches = user.XboxId
        ? await this.getPlayerMatchesByRange(user.XboxId, startDate, endDate, bypassHistoryCache)
        : [];

      if (playerMatches.length) {
        userMatches.set(user.DiscordId, playerMatches);
      } else {
        const cachedUser = this.userCache.get(user.DiscordId);
        if (cachedUser != null && cachedUser.AssociationReason !== AssociationReason.CONNECTED) {
          cachedUser.GamesRetrievable = GamesRetrievable.NO;
          this.userCache.set(user.DiscordId, cachedUser);
        }
      }
    }

    this.logService.debug(
      `Found ${userMatches.size.toString()} users with matches in the series: ${JSON.stringify(userMatches.entries().map(([key, value]) => [key, value.map((match) => match.MatchId)]))}`,
    );

    if (!userMatches.size) {
      if (users.some((user) => user.XboxId !== "" && this.playerMatchesCache.has(user.XboxId))) {
        throw noMatchesInDateRangeError;
      } else {
        throw noMatchError;
      }
    }

    // Get first player's matches as initial set
    const [firstPlayerMatches, ...remainingMatches] = Array.from(userMatches.values());
    const seriesMatches = new Set(Preconditions.checkExists(firstPlayerMatches).map((match) => match.MatchId));

    // Intersect with remaining players' matches
    for (const playerMatches of remainingMatches) {
      // Remove matches not in this player's set
      for (const matchId of seriesMatches) {
        if (!playerMatches.some((match) => match.MatchId === matchId)) {
          seriesMatches.delete(matchId);
        }
      }
    }

    return Array.from(seriesMatches);
  }

  private async getMatchesForUsersWithFallback(
    users: DiscordAssociationsRow[],
    fallbackUsers: DiscordAssociationsRow[],
    startDate: Date,
    endDate: Date,
    bypassHistoryCache = false,
  ): Promise<string[]> {
    if (users.length === 0) {
      return await this.getMatchesForUsers(fallbackUsers, startDate, endDate, bypassHistoryCache);
    }

    try {
      return await this.getMatchesForUsers(users, startDate, endDate, bypassHistoryCache);
    } catch (error) {
      if (fallbackUsers.length === 0 || (error !== noMatchError && error !== noMatchesInDateRangeError)) {
        throw error;
      }
    }

    return await this.getMatchesForUsers(fallbackUsers, startDate, endDate, bypassHistoryCache);
  }

  private hasTwoHumanTeams(match: MatchStats): boolean {
    if (!match.MatchInfo.TeamsEnabled || match.Teams.length !== 2) {
      return false;
    }

    return match.Teams.every((team) =>
      match.Players.some(
        (player) =>
          player.PlayerType === 1 && player.ParticipationInfo.PresentAtBeginning && player.LastTeamId === team.TeamId,
      ),
    );
  }

  private filterMatchesToMatchingTeams(matches: MatchStats[]): MatchStats[] {
    if (matches.length < 2) {
      return matches;
    }

    // we only care about players who were present at the beginning, as people can join mid way, throwing off the match
    const lastMatch = Preconditions.checkExists(matches[matches.length - 1]);
    const lastMatchPresentAtBeginningPlayers = lastMatch.Players.filter(
      (player) => player.ParticipationInfo.PresentAtBeginning,
    );
    // 2-team roster resolution permits the same two exact rosters to swap sides; anything that
    // can't be split into exactly two present-at-beginning teams falls back to player+side comparison.
    const lastMatchRosters: MatchTeamRoster[] | null = buildPresentAtBeginningTeamRosters(lastMatch);

    return matches
      .filter((match) => {
        const presentAtBeginningPlayers = match.Players.filter((player) => player.ParticipationInfo.PresentAtBeginning);
        if (lastMatchPresentAtBeginningPlayers.length !== presentAtBeginningPlayers.length) {
          return false;
        }

        if (lastMatchRosters != null) {
          return (
            resolveSeriesTeamMapping(
              lastMatchRosters.map((roster) => ({ seriesTeamId: roster.matchTeamId, xuids: roster.xuids })),
              buildPresentAtBeginningTeamRosters(match) ?? [],
            ) != null
          );
        }

        return presentAtBeginningPlayers.every((player) =>
          lastMatchPresentAtBeginningPlayers.some(
            (lastPlayer) => lastPlayer.PlayerId === player.PlayerId && lastPlayer.LastTeamId === player.LastTeamId,
          ),
        );
      })
      .sort((a, b) => (isBefore(a.MatchInfo.StartTime, b.MatchInfo.StartTime) ? -1 : 1));
  }

  async getMapName(assetId: string, versionId: string): Promise<string> {
    const cacheKey = `${assetId}:${versionId}`;

    if (!this.mapNameCache.has(cacheKey)) {
      const mapData = await this.infiniteClient.getSpecificAssetVersion(AssetKind.Map, assetId, versionId, {
        cf: { cacheTtlByStatus: { "200-299": TimeInSeconds["1_DAY"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 } },
      });
      this.mapNameCache.set(cacheKey, this.sanitizeMapName(mapData.PublicName));
    }

    return Preconditions.checkExists(this.mapNameCache.get(cacheKey));
  }

  async getPlaylistName(assetId: string, versionId: string): Promise<string> {
    const cacheKey = `${assetId}:${versionId}`;
    const cachedName = this.playlistNameCache.get(cacheKey);
    if (cachedName != null) {
      return cachedName;
    }

    const kvCacheKey = this.getPlaylistNameKVCacheKey(assetId, versionId);
    const cachedFromKv = await this.env.APP_DATA.get(kvCacheKey);
    if (cachedFromKv != null) {
      this.playlistNameCache.set(cacheKey, cachedFromKv);
      return cachedFromKv;
    }

    const playlistData = await this.infiniteClient.getSpecificAssetVersion(AssetKind.Playlist, assetId, versionId, {
      cf: { cacheTtlByStatus: { "200-299": TimeInSeconds["1_DAY"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 } },
    });

    const playlistName = playlistData.PublicName.trim();
    this.playlistNameCache.set(cacheKey, playlistName);
    await this.env.APP_DATA.put(kvCacheKey, playlistName, {
      expirationTtl: TimeInSeconds["1_DAY"],
    });

    return playlistName;
  }

  async getGameType(ugcGameVariantAssetId: string, ucgGameVariantVersionId: string): Promise<string> {
    const cacheKey = `${ugcGameVariantAssetId}:${ucgGameVariantVersionId}`;
    if (!this.gameTypeCache.has(cacheKey)) {
      const mapModeData = await this.infiniteClient.getSpecificAssetVersion(
        AssetKind.UgcGameVariant,
        ugcGameVariantAssetId,
        ucgGameVariantVersionId,
        {
          cf: { cacheTtlByStatus: { "200-299": TimeInSeconds["1_DAY"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 } },
        },
      );
      this.gameTypeCache.set(cacheKey, this.ucgMapNameToMapMode(mapModeData.PublicName));
    }
    return Preconditions.checkExists(this.gameTypeCache.get(cacheKey));
  }

  private async fuzzyMatchUnassociatedUsers(teams: MatchPlayer[][], seriesMatches: MatchStats[]): Promise<void> {
    if (seriesMatches.length === 0) {
      return;
    }

    // Get Xbox players from the first match (all matches should have same players due to filterMatchesToMatchingTeams)
    const firstMatch = Preconditions.checkExists(seriesMatches[0]);
    const xboxPlayersByTeam = this.groupXboxPlayersByTeam(firstMatch);

    for (const [teamIndex, discordTeam] of teams.entries()) {
      const xboxTeam = xboxPlayersByTeam.get(teamIndex);
      if (!xboxTeam) {
        continue;
      }

      await this.fuzzyMatchTeam(discordTeam, xboxTeam);
    }
  }

  private groupXboxPlayersByTeam(match: MatchStats): Map<number, string[]> {
    const xboxPlayersByTeam = new Map<number, string[]>();

    for (const player of match.Players) {
      if (player.PlayerType === 1 && player.ParticipationInfo.PresentAtBeginning) {
        const teamId = player.LastTeamId;
        const xuid = getPlayerXuid(player);

        if (!xboxPlayersByTeam.has(teamId)) {
          xboxPlayersByTeam.set(teamId, []);
        }
        Preconditions.checkExists(xboxPlayersByTeam.get(teamId)).push(xuid);
      }
    }

    return xboxPlayersByTeam;
  }

  private async fuzzyMatchTeam(discordTeam: MatchPlayer[], xboxXuids: string[]): Promise<void> {
    this.logService.debug(
      `HaloService: Fuzzy matching for team with Discord users ${discordTeam.map((user) => user.username).join(", ")} and Xbox xuids ${xboxXuids.join(", ")}`,
    );
    // Get unassociated Discord users (those with NO or UNKNOWN games retrievable)
    const unassociatedUsers = discordTeam.filter((player) => {
      const cachedUser = this.userCache.get(player.id);
      return (
        !this.hasConfirmedXboxId(cachedUser) &&
        (cachedUser == null ||
          cachedUser.GamesRetrievable === GamesRetrievable.NO ||
          cachedUser.GamesRetrievable === GamesRetrievable.UNKNOWN)
      );
    });

    if (unassociatedUsers.length === 0) {
      this.logService.debug("HaloService: No unassociated Discord users found for this team, skipping fuzzy matching");
      return;
    }

    const unassociatedXboxXuids = this.getUnassociatedXboxXuids(discordTeam, unassociatedUsers, xboxXuids);
    if (unassociatedXboxXuids.length === 0) {
      this.logService.debug("HaloService: No unassociated Xbox users found for this team, skipping fuzzy matching");
      return;
    }

    const { xboxGamertags, xboxGamertagMap } = await this.getXboxGamertagMap(unassociatedXboxXuids);
    const teamRosterSizesMatch = discordTeam.length === xboxXuids.length;
    this.logService.debug(
      `HaloService: Resolved ${xboxGamertags.length.toString()} Xbox gamertags for ${unassociatedUsers.length.toString()} unassociated Discord users`,
    );

    if (xboxGamertags.length === 0) {
      this.logService.debug("HaloService: No Xbox gamertags found for fuzzy matching, skipping");
      return;
    }

    // If only one unassociated user and one Xbox player, directly assign
    if (
      teamRosterSizesMatch &&
      unassociatedUsers.length === 1 &&
      unassociatedXboxXuids.length === 1 &&
      xboxGamertags.length === 1
    ) {
      const discordUser = Preconditions.checkExists(unassociatedUsers[0]);
      const xboxGamertag = Preconditions.checkExists(xboxGamertags[0]);
      const xuid = this.getXuidFromGamertag(xboxGamertag, xboxGamertagMap);

      if (this.canAssignWithoutNameMatch(discordUser.id, xuid)) {
        const { bestScore, bestMatchingDiscordName, nameScores } = this.findBestMatchingDiscordName(
          discordUser,
          xboxGamertag,
        );

        this.updateUserCacheWithFuzzyMatch(discordUser.id, xuid, bestMatchingDiscordName);
        this.logService.debug(
          `HaloService: Direct assignment: Discord user ${discordUser.username} (${discordUser.globalName ?? "N/A"} | ${discordUser.guildNickname ?? "N/A"}) → Xbox ${xboxGamertag} (${xuid}) with score ${bestScore.toFixed(2)} | Name scores: ${nameScores.join(", ")}`,
        );
        return;
      }
    }

    // Perform fuzzy matching for multiple candidates
    const matchScores = this.calculateFuzzyMatchScores(unassociatedUsers, xboxGamertags, xboxGamertagMap);
    const assignments = this.selectBestMatches(matchScores);

    // Log detailed assignment information
    for (const { discordUserId, xuid, score, bestMatchingDiscordName, discordNameScores } of assignments) {
      const discordUser = unassociatedUsers.find((user) => user.id === discordUserId);
      this.updateUserCacheWithFuzzyMatch(discordUserId, xuid, bestMatchingDiscordName);
      const gamertag = xboxGamertagMap.get(xuid);

      this.logService.debug(
        `HaloService: Fuzzy match - Discord user ${discordUser?.username ?? discordUserId} (${discordUser?.globalName ?? "N/A"} | ${discordUser?.guildNickname ?? "N/A"}) → Xbox ${gamertag ?? "Unknown"} (${xuid}) with score ${score.toFixed(2)} | Name scores: ${discordNameScores}`,
      );
    }

    // Handle low confidence assignments - if only 1 unassociated user remains, assign to remaining Xbox player
    if (teamRosterSizesMatch) {
      this.handleLowConfidenceAssignments(unassociatedUsers, unassociatedXboxXuids, assignments, xboxGamertagMap);
    }
  }

  private getUnassociatedXboxXuids(
    discordTeam: MatchPlayer[],
    unassociatedUsers: MatchPlayer[],
    xboxXuids: string[],
  ): string[] {
    const unassociatedUserIds = new Set(unassociatedUsers.map((user) => user.id));
    const associatedXuids = new Set(
      discordTeam
        .filter((user) => !unassociatedUserIds.has(user.id))
        .map((user) => this.userCache.get(user.id)?.XboxId)
        .filter((xuid): xuid is string => xuid != null && xuid !== ""),
    );
    return xboxXuids.filter((xuid) => !associatedXuids.has(xuid));
  }

  /**
   * Gets Xbox gamertag map for the given xuids, using cache first then fetching if needed
   */
  private async getXboxGamertagMap(xboxXuids: string[]): Promise<{
    xboxGamertags: string[];
    xboxGamertagMap: Map<string, string>;
  }> {
    // Create a map of xuid to gamertag
    const xboxGamertagMap = new Map<string, string>();
    const xboxGamertags: string[] = [];
    const xuidsToFetch: string[] = [];
    for (const xuid of xboxXuids) {
      const gamertag = this.xuidToGamerTagCache.get(xuid);
      if (isResolvedGamertag(gamertag)) {
        xboxGamertags.push(gamertag);
        xboxGamertagMap.set(xuid, gamertag);
      } else {
        xuidsToFetch.push(xuid);
      }
    }

    if (xuidsToFetch.length > 0) {
      try {
        const users = await this.getUsersByXuids(xuidsToFetch);
        for (const { xuid, gamertag } of users) {
          this.xuidToGamerTagCache.set(xuid, isResolvedGamertag(gamertag) ? gamertag : "*Unknown*");
          if (isResolvedGamertag(gamertag)) {
            xboxGamertags.push(gamertag);
            xboxGamertagMap.set(xuid, gamertag);
          }
        }
      } catch (error) {
        this.logService.warn(error, new Map([["context", "Failed to fetch Xbox gamertags for fuzzy matching"]]));
      }
    }

    return { xboxGamertags, xboxGamertagMap };
  }

  /**
   * Gets xuid from gamertag using the provided map
   */
  private getXuidFromGamertag(xboxGamertag: string, xboxGamertagMap: Map<string, string>): string {
    return Preconditions.checkExists(
      Array.from(xboxGamertagMap.entries()).find(([, gamertag]) => gamertag === xboxGamertag)?.[0],
    );
  }

  /**
   * Finds the best matching Discord name for a user against an Xbox gamertag
   */
  private findBestMatchingDiscordName(
    discordUser: MatchPlayer,
    xboxGamertag: string,
  ): {
    bestScore: number;
    bestMatchingDiscordName: string;
    nameScores: string[];
  } {
    const discordNames = [discordUser.username, discordUser.globalName, discordUser.guildNickname].filter(
      (name): name is string => name != null && name !== "",
    );

    let bestScore = 0;
    let bestMatchingDiscordName = discordNames[0] ?? discordUser.username;
    const nameScores: string[] = [];

    for (const discordName of discordNames) {
      const score = this.calculateStringMatchScore(xboxGamertag, discordName);
      nameScores.push(`${discordName}:${score.toFixed(2)}`);
      if (score > bestScore) {
        bestScore = score;
        bestMatchingDiscordName = discordName;
      }
    }

    return { bestScore, bestMatchingDiscordName, nameScores };
  }

  /**
   * Handles low confidence assignments when only one Discord user and one Xbox player remain
   */
  private handleLowConfidenceAssignments(
    unassociatedUsers: MatchPlayer[],
    xboxXuids: string[],
    assignments: {
      discordUserId: string;
      xuid: string;
      score: number;
      bestMatchingDiscordName: string;
      discordNameScores: string;
    }[],
    xboxGamertagMap: Map<string, string>,
  ): void {
    const assignedDiscordUsers = new Set(assignments.map((a) => a.discordUserId));
    const assignedXuids = new Set(assignments.map((a) => a.xuid));
    const remainingDiscordUsers = unassociatedUsers.filter((user) => !assignedDiscordUsers.has(user.id));
    const remainingXuids = xboxXuids.filter((xuid) => !assignedXuids.has(xuid));

    if (remainingDiscordUsers.length === 1 && remainingXuids.length === 1) {
      const discordUser = Preconditions.checkExists(remainingDiscordUsers[0]);
      const xuid = Preconditions.checkExists(remainingXuids[0]);
      if (!this.canAssignWithoutNameMatch(discordUser.id, xuid)) {
        return;
      }

      const gamertag = xboxGamertagMap.get(xuid);
      if (gamertag == null) {
        return;
      }

      const { bestScore, bestMatchingDiscordName, nameScores } = this.findBestMatchingDiscordName(
        discordUser,
        gamertag,
      );

      this.updateUserCacheWithFuzzyMatch(discordUser.id, xuid, bestMatchingDiscordName);
      this.logService.debug(
        `HaloService: Fuzzy match - Low confidence assignment: Discord user ${discordUser.username} (${discordUser.globalName ?? "N/A"} | ${discordUser.guildNickname ?? "N/A"}) → Xbox ${gamertag} (${xuid}) with score ${bestScore.toFixed(2)} | Name scores: ${nameScores.join(", ")} | Reason: Only remaining player`,
      );
    }
  }

  private canAssignWithoutNameMatch(discordUserId: string, xuid: string): boolean {
    const savedXboxId = this.userCache.get(discordUserId)?.XboxId;
    return savedXboxId == null || savedXboxId === "" || savedXboxId === xuid;
  }

  private calculateFuzzyMatchScores(
    discordUsers: MatchPlayer[],
    xboxGamertags: string[],
    xboxGamertagMap: Map<string, string>,
  ): {
    discordUserId: string;
    xuid: string;
    score: number;
    bestMatchingDiscordName: string;
    discordNameScores: string;
  }[] {
    const scores: {
      discordUserId: string;
      xuid: string;
      score: number;
      bestMatchingDiscordName: string;
      discordNameScores: string;
    }[] = [];

    for (const discordUser of discordUsers) {
      // Check if this Discord user has a previous association
      const cachedUser = this.userCache.get(discordUser.id);
      const previousXuid = cachedUser?.XboxId != null && cachedUser.XboxId !== "" ? cachedUser.XboxId : null;

      for (const xboxGamertag of xboxGamertags) {
        const xuid = this.getXuidFromGamertag(xboxGamertag, xboxGamertagMap);

        // Calculate scores for each Discord name and find the best one
        const { bestScore, bestMatchingDiscordName, nameScores } = this.findBestMatchingDiscordName(
          discordUser,
          xboxGamertag,
        );

        // Apply historical match boost if this xuid matches a previous association
        let finalScore = bestScore;
        if (previousXuid === xuid) {
          finalScore = Math.min(1.0, bestScore + HaloService.HISTORICAL_MATCH_BOOST);
          this.logService.debug(
            `Historical match boost applied: Discord user ${discordUser.id} previously matched to ${xuid}. Score: ${bestScore.toFixed(2)} → ${finalScore.toFixed(2)}`,
          );
        }

        scores.push({
          discordUserId: discordUser.id,
          xuid,
          score: finalScore,
          bestMatchingDiscordName,
          discordNameScores: nameScores.join(", "),
        });
      }
    }

    return scores;
  }

  private calculateStringMatchScore(xboxGamertag: string, discordName: string): number {
    const normalizedXbox = this.normalizeString(xboxGamertag);
    const normalizedDiscord = this.normalizeString(discordName);

    // Exact match
    if (normalizedXbox === normalizedDiscord) {
      return 1.0;
    }

    // Calculate similarity scores
    const substringScore = this.calculateSubstringScore(normalizedXbox, normalizedDiscord);
    const levenshteinScore = this.calculateLevenshteinScore(normalizedXbox, normalizedDiscord);
    const tokenScore = this.calculateTokenScore(normalizedXbox, normalizedDiscord);

    // Weighted combination of scores
    return Math.max(substringScore * 0.4 + levenshteinScore * 0.4 + tokenScore * 0.2, 0);
  }

  private normalizeString(str: string): string {
    return str
      .toLowerCase()
      .normalize("NFD") // Decompose accented characters
      .replace(/[\u0300-\u036f]/g, "") // Remove diacritics
      .replace(/[^a-z0-9]/g, ""); // Remove non-alphanumeric characters
  }

  private calculateSubstringScore(str1: string, str2: string): number {
    const longer = str1.length > str2.length ? str1 : str2;
    const shorter = str1.length > str2.length ? str2 : str1;

    if (longer.length === 0) {
      return 1.0;
    }

    // Check if shorter string is contained in longer string
    if (longer.includes(shorter)) {
      return shorter.length / longer.length;
    }

    // Check for longest common substring
    let longestMatch = 0;
    for (let i = 0; i < shorter.length; i++) {
      for (let j = i + 1; j <= shorter.length; j++) {
        const substring = shorter.substring(i, j);
        if (longer.includes(substring) && substring.length > longestMatch) {
          longestMatch = substring.length;
        }
      }
    }

    return longestMatch / longer.length;
  }

  private calculateLevenshteinScore(str1: string, str2: string): number {
    const maxLength = Math.max(str1.length, str2.length);
    if (maxLength === 0) {
      return 1.0;
    }

    const distance = this.levenshteinDistance(str1, str2);
    return 1 - distance / maxLength;
  }

  private levenshteinDistance(str1: string, str2: string): number {
    // Create properly typed matrix
    const matrix: number[][] = [];
    for (let i = 0; i <= str2.length; i++) {
      matrix[i] = [];
      for (let j = 0; j <= str1.length; j++) {
        Preconditions.checkExists(matrix[i])[j] = 0;
      }
    }

    // Initialize first row and column
    for (let i = 0; i <= str1.length; i++) {
      Preconditions.checkExists(matrix[0])[i] = i;
    }

    for (let j = 0; j <= str2.length; j++) {
      Preconditions.checkExists(matrix[j])[0] = j;
    }

    // Fill matrix
    for (let j = 1; j <= str2.length; j++) {
      for (let i = 1; i <= str1.length; i++) {
        const indicator = str1[i - 1] === str2[j - 1] ? 0 : 1;
        const currentRow = Preconditions.checkExists(matrix[j]);
        const prevRow = Preconditions.checkExists(matrix[j - 1]);

        const deletion = Preconditions.checkExists(currentRow[i - 1]) + 1;
        const insertion = Preconditions.checkExists(prevRow[i]) + 1;
        const substitution = Preconditions.checkExists(prevRow[i - 1]) + indicator;

        currentRow[i] = Math.min(deletion, insertion, substitution);
      }
    }

    return Preconditions.checkExists(Preconditions.checkExists(matrix[str2.length])[str1.length]);
  }

  private calculateTokenScore(str1: string, str2: string): number {
    // Split strings into tokens and compare
    const tokens1 = this.extractTokens(str1);
    const tokens2 = this.extractTokens(str2);

    if (tokens1.length === 0 && tokens2.length === 0) {
      return 1.0;
    }

    if (tokens1.length === 0 || tokens2.length === 0) {
      return 0.0;
    }

    let matchingTokens = 0;
    const used = new Set<number>();

    for (const token1 of tokens1) {
      for (const [index, token2] of tokens2.entries()) {
        if (!used.has(index) && (token1 === token2 || token1.includes(token2) || token2.includes(token1))) {
          matchingTokens++;
          used.add(index);
          break;
        }
      }
    }

    return matchingTokens / Math.max(tokens1.length, tokens2.length);
  }

  private extractTokens(str: string): string[] {
    // Extract meaningful tokens (words, numbers)
    const tokens: string[] = [];
    let currentToken = "";

    for (const char of str) {
      if (/[a-z0-9]/.test(char)) {
        currentToken += char;
      } else if (currentToken) {
        tokens.push(currentToken);
        currentToken = "";
      }
    }

    if (currentToken) {
      tokens.push(currentToken);
    }

    return tokens.filter((token) => token.length > 1); // Filter out single characters
  }

  private selectBestMatches(
    scores: {
      discordUserId: string;
      xuid: string;
      score: number;
      bestMatchingDiscordName: string;
      discordNameScores: string;
    }[],
  ): {
    discordUserId: string;
    xuid: string;
    score: number;
    bestMatchingDiscordName: string;
    discordNameScores: string;
  }[] {
    // Minimum confidence threshold
    const MIN_CONFIDENCE = 0.3;

    // Filter out low-confidence matches
    const viableScores = scores.filter((score) => score.score >= MIN_CONFIDENCE);

    if (viableScores.length === 0) {
      return [];
    }

    // Sort by score descending
    viableScores.sort((a, b) => b.score - a.score);

    const assignments: {
      discordUserId: string;
      xuid: string;
      score: number;
      bestMatchingDiscordName: string;
      discordNameScores: string;
    }[] = [];
    const usedDiscordUsers = new Set<string>();
    const usedXuids = new Set<string>();

    // Greedy assignment - pick highest scoring matches that don't conflict
    for (const scoreEntry of viableScores) {
      if (!usedDiscordUsers.has(scoreEntry.discordUserId) && !usedXuids.has(scoreEntry.xuid)) {
        assignments.push(scoreEntry);
        usedDiscordUsers.add(scoreEntry.discordUserId);
        usedXuids.add(scoreEntry.xuid);
      }
    }

    return assignments;
  }

  private updateUserCacheWithFuzzyMatch(discordUserId: string, xuid: string, bestMatchingDiscordName: string): void {
    const currentEntry = this.userCache.get(discordUserId);
    this.userCache.set(discordUserId, {
      DiscordId: discordUserId,
      XboxId: xuid,
      AssociationReason: AssociationReason.GAME_SIMILARITY,
      AssociationDate: Date.now(),
      GamesRetrievable:
        currentEntry?.AssociationReason === AssociationReason.GAME_SIMILARITY
          ? currentEntry.GamesRetrievable
          : GamesRetrievable.UNKNOWN,
      DiscordDisplayNameSearched: bestMatchingDiscordName,
    });
  }

  private async getPlaylistRotationEntries(playlistId: FetchablePlaylist): Promise<MapModePairAsset[]> {
    const playlist = await this.infiniteClient.getPlaylist(playlistId, {
      cf: { cacheTtlByStatus: { "200-299": TimeInSeconds["1_DAY"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 } },
    });
    const specificAssetVersion = await this.infiniteClient.getSpecificAssetVersion(
      AssetKind.Playlist,
      playlistId,
      playlist.UgcPlaylistVersion,
      {
        cf: { cacheTtlByStatus: { "200-299": TimeInSeconds["1_DAY"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 } },
      },
    );
    const rotationEntries = await Promise.allSettled(
      specificAssetVersion.RotationEntries.map(async (entry) =>
        this.infiniteClient.getSpecificAssetVersion(AssetKind.MapModePair, entry.AssetId, entry.VersionId, {
          cf: { cacheTtlByStatus: { "200-299": TimeInSeconds["1_DAY"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 } },
        }),
      ),
    );

    const resolvedEntries = rotationEntries
      .filter((result) => result.status === "fulfilled")
      .map((result) => result.value);
    return resolvedEntries;
  }

  private async getPlaylistMapModes(playlistId: FetchablePlaylist): Promise<Record<MapMode, string[]>> {
    const cacheKey = `halo-playlist-map-modes-${playlistId}`;
    const cache = await this.env.APP_DATA.get<Record<MapMode, string[]>>(cacheKey, {
      type: "json",
    });
    if (cache != null) {
      return cache;
    }

    const rotationEntries = await this.getPlaylistRotationEntries(playlistId);

    const playlistMapModes = rotationEntries.reduce<Record<MapMode, string[]>>(
      (accumulator, entry) => {
        const mapMode = this.ucgMapNameToMapMode(entry.UgcGameVariantLink.PublicName);

        if (accumulator[mapMode] == null) {
          this.logService.warn(`Unknown map mode encountered: ${mapMode}`, new Map([["data", JSON.stringify(entry)]]));
          accumulator[mapMode] = [];
        }

        accumulator[mapMode].push(this.sanitizeMapName(entry.MapLink.PublicName));
        return accumulator;
      },
      {
        Slayer: [],
        "Capture the Flag": [],
        Strongholds: [],
        Oddball: [],
        "King of the Hill": [],
        "Neutral Bomb": [],
      } satisfies Record<MapMode, string[]>,
    );

    await this.env.APP_DATA.put(cacheKey, JSON.stringify(playlistMapModes), {
      expirationTtl: TimeInSeconds["1_DAY"],
    });

    return playlistMapModes;
  }

  private sanitizeMapName(mapName: string): string {
    return mapName.replace("- Ranked", "").trim();
  }

  private getPlaylistNameKVCacheKey(assetId: string, versionId: string): string {
    return `halo-playlist-name:${assetId}:${versionId}`;
  }

  private async getPlaylistGameVariantKeys(playlistId: FetchablePlaylist): Promise<string[]> {
    const cacheKey = `halo-playlist-game-variant-keys-${playlistId}`;
    const cache = await this.env.APP_DATA.get<string[]>(cacheKey, {
      type: "json",
    });
    if (cache != null) {
      return cache;
    }
    const rotationEntries = await this.getPlaylistRotationEntries(playlistId);
    const modeKeys = rotationEntries.map(
      (entry) => `${entry.UgcGameVariantLink.AssetId}:${entry.UgcGameVariantLink.VersionId}`,
    );

    await this.env.APP_DATA.put(cacheKey, JSON.stringify(modeKeys), {
      expirationTtl: TimeInSeconds["1_DAY"],
    });

    return modeKeys;
  }

  private async getMapSet(playlist: MapsPlaylistType): Promise<Record<MapMode, string[]>> {
    switch (playlist) {
      case MapsPlaylistType.HCS_CURRENT: {
        return CURRENT_HCS_MAPS;
      }
      case MapsPlaylistType.HCS_HISTORICAL: {
        return HISTORICAL_HCS_MAPS;
      }
      case MapsPlaylistType.RANKED_ARENA: {
        return await this.getPlaylistMapModes(FetchablePlaylist.RANKED_ARENA);
      }
      case MapsPlaylistType.RANKED_DOUBLES: {
        return await this.getPlaylistMapModes(FetchablePlaylist.RANKED_DOUBLES);
      }
      case MapsPlaylistType.RANKED_FFA: {
        return await this.getPlaylistMapModes(FetchablePlaylist.RANKED_FFA);
      }
      case MapsPlaylistType.RANKED_SLAYER: {
        return await this.getPlaylistMapModes(FetchablePlaylist.RANKED_SLAYER);
      }
      case MapsPlaylistType.RANKED_SNIPERS: {
        return await this.getPlaylistMapModes(FetchablePlaylist.RANKED_SNIPERS);
      }
      case MapsPlaylistType.RANKED_SQUAD_BATTLE: {
        return await this.getPlaylistMapModes(FetchablePlaylist.RANKED_SQUAD_BATTLE);
      }
      case MapsPlaylistType.RANKED_TACTICAL: {
        return await this.getPlaylistMapModes(FetchablePlaylist.RANKED_TACTICAL);
      }
      default: {
        throw new UnreachableError(playlist);
      }
    }
  }

  private toMapGenerationFormat(format: MapsFormatType): MapGenerationFormat {
    switch (format) {
      case MapsFormatType.HCS: {
        return "HCS";
      }
      case MapsFormatType.RANDOM: {
        return "random";
      }
      case MapsFormatType.OBJECTIVE: {
        return "objective";
      }
      case MapsFormatType.SLAYER: {
        return "slayer";
      }
      default: {
        throw new UnreachableError(format);
      }
    }
  }

  private ucgMapNameToMapMode(ucgMapName: string): MapMode {
    const trimmedName = ucgMapName.replace("Ranked:", "").replace("Squad Ranked", "").replace("Squad ", "").trim();
    switch (trimmedName) {
      case "CTF 3 Captures":
      case "CTF 5 Captures":
      case "Squad Multi-Flag CTF": {
        return "Capture the Flag";
      }
      case "Assault:Neutral Bomb Ranked":
      case "Assault:Neutral Bomb Squad Ranked": {
        return "Neutral Bomb";
      }
      case "Team Snipers":
      case "Tactical Slayer":
      case "Doubles Slayer":
      case "FFA Slayer":
      case "Squad Slayer": {
        return "Slayer";
      }
      default: {
        return trimmedName;
      }
    }
  }
}

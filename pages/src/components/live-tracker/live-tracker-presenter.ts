import type {
  LiveTrackerIdentity,
  LiveTrackerMessage,
  LiveTrackerStateMessage,
  PlayerAssociationData,
} from "@guilty-spark/shared/live-tracker/types";
import type { LiveTrackerConfiguredScores } from "@guilty-spark/shared/live-tracker/configured-scores";
import type { AnalyticsModule } from "@guilty-spark/shared/contracts/stats/match-analytics";
import type { ConfiguredTeamContext, SeriesDetailResponse } from "@guilty-spark/shared/contracts/stats/detail";
import type { LivePreSeriesResponse } from "@guilty-spark/shared/contracts/stats/pre-series";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import type { MedalMetadata } from "@guilty-spark/shared/halo/medals";
import { isBefore, parseISO } from "date-fns";
import type {
  LiveTrackerConnection,
  LiveTrackerConnectionStatus,
  LiveTrackerService,
  LiveTrackerSubscription,
} from "../../services/live-tracker/types";
import { getReconnectDelayMs } from "../../services/base/reconnect-policy";
import type { SeriesAnalyticsController } from "../../controllers/series-analytics/series-analytics-controller";
import type { SeriesMatchAnalyticsById, SeriesStatsViewModel } from "../series-stats/types";
import type { SeriesMatchesService } from "../../services/series-matches/types";
import type { LivePreSeriesCache } from "../../services/live-pre-series/cache";
import type { LivePreSeriesScope } from "../../services/live-pre-series/types";
import { ComponentLoaderStatus } from "../component-loader/component-loader";
import { gameModeIconSrc, gameModeIconSrcForModeName } from "../individual-tracker/game-mode-icon";
import { DEFAULT_TEAM_COLORS } from "../team-colors/team-colors";
import type { GlobalStreamerSettings } from "./settings/types";
import type {
  LiveMatchCoreState,
  LiveTrackerParams,
  LiveTrackerSnapshot,
  LiveTrackerStoreApi,
} from "./live-tracker-store";
import type {
  LiveTrackerViewModel,
  LiveTrackerMatchRenderModel,
  LiveTrackerPendingMatchHeaderViewModel,
  LiveTrackerMatchSubstitutions,
  LiveTrackerSubstitutionRenderModel,
  LiveTrackerStateRenderModel,
  LiveFullMatchState,
  LiveProgressiveMatch,
  LiveReconciledMatch,
} from "./types";
import { getMatchGameInfo, toLiveTrackerStateRenderModel } from "./state-render-model";
import { reconcileRosterNotices } from "./reconcile-roster-notices";
import {
  beginFullMatches,
  failFullMatches,
  reconcileLiveMatches,
  settleFullMatches,
} from "./live-match-reconciliation";

interface Config {
  readonly liveTrackerService: LiveTrackerService;
  readonly getUrl: () => URL;
  readonly identity?: LiveTrackerIdentity | undefined;
  readonly store: LiveTrackerStoreApi;
  readonly seriesMatchesService: SeriesMatchesService;
  readonly livePreSeriesCache: LivePreSeriesCache;
  readonly analyticsController: SeriesAnalyticsController;
  readonly enableMatchCore?: boolean | undefined;
}

interface SeriesDetailRequest {
  readonly identityKey: string;
  readonly sourceKey: string;
  readonly seriesId: string;
  readonly matchIds: readonly string[];
  readonly teamContext: ConfiguredTeamContext;
}

const UNAVAILABLE_SCORE = "Unavailable";

function createSeriesDetailRequest(message: LiveTrackerStateMessage): SeriesDetailRequest {
  const { data } = message;
  const matchIds = [...data.matchSummaries]
    .sort((left, right) => left.endTime.localeCompare(right.endTime))
    .map((match) => match.matchId);
  const teamContext: ConfiguredTeamContext = {
    teams: data.teams.map((team) => ({ name: team.name, playerIds: [...team.playerIds] })),
    playersAssociationData: Object.fromEntries(
      Object.entries(data.playersAssociationData ?? {}).map(([playerId, association]) => [
        playerId,
        { xboxId: association.xboxId === "" ? null : association.xboxId },
      ]),
    ),
    substitutions: data.substitutions.map(({ playerOutId, playerInId, teamIndex, timestamp }) => ({
      playerOutId,
      playerInId,
      teamIndex,
      timestamp,
    })),
  };
  const identityKey = `${data.guildId}:${data.queueNumber.toString()}`;
  const sourceKey = JSON.stringify([identityKey, matchIds, teamContext]);

  return {
    identityKey,
    sourceKey,
    seriesId: `guild:${data.guildId}/queue/${data.queueNumber.toString()}`,
    matchIds,
    teamContext,
  };
}

function getMedalMetadata(detail: SeriesDetailResponse | null): MedalMetadata {
  const metadata: MedalMetadata = {};
  for (const result of detail?.matches.results ?? []) {
    if (result.status !== "resolved") {
      continue;
    }
    const medals = result.detail.teams.flatMap((team) => [
      ...team.medals,
      ...result.detail.players.flatMap((player) =>
        player.teamStats.filter((stats) => stats.matchTeamId === team.matchTeamId).flatMap((stats) => stats.medals),
      ),
    ]);
    for (const medal of medals) {
      metadata[medal.id] = {
        name: medal.name ?? medal.id.toString(),
        sortingWeight: medal.sortingWeight ?? 0,
      };
    }
  }
  return metadata;
}

function areScorePairsEqual(left: readonly [number, number], right: readonly [number, number]): boolean {
  return left[0] === right[0] && left[1] === right[1];
}

function areConfiguredScoresEqual(
  left: LiveTrackerConfiguredScores | null,
  right: LiveTrackerConfiguredScores | null,
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  if (!areScorePairsEqual(left.seriesScore, right.seriesScore)) {
    return false;
  }
  const matchIds = Object.keys(left.matches);
  if (matchIds.length !== Object.keys(right.matches).length) {
    return false;
  }
  return matchIds.every((matchId) => {
    if (!Object.hasOwn(right.matches, matchId)) {
      return false;
    }
    const previous = left.matches[matchId];
    const current = right.matches[matchId];
    if (!areScorePairsEqual(previous.gameScore, current.gameScore)) {
      return false;
    }
    return previous.gameSubScore === null || current.gameSubScore === null
      ? previous.gameSubScore === current.gameSubScore
      : areScorePairsEqual(previous.gameSubScore, current.gameSubScore);
  });
}

function withConfiguredScores(
  state: LiveTrackerStateRenderModel | null,
  configuredScores: LiveTrackerConfiguredScores | null,
): LiveTrackerStateRenderModel | null {
  if (state == null || state.matches.length === 0) {
    return state;
  }
  if (
    configuredScores != null &&
    Object.keys(configuredScores.matches).length === state.matches.length &&
    state.matches.every((match) => Object.hasOwn(configuredScores.matches, match.matchId))
  ) {
    const format = (score: readonly [number, number]): string =>
      `${score[0].toLocaleString()}:${score[1].toLocaleString()}`;
    return {
      ...state,
      seriesScore: format(configuredScores.seriesScore),
      matches: state.matches.map((match) => {
        const score = Preconditions.checkExists(configuredScores.matches[match.matchId]);
        return {
          ...match,
          gameScore: format(score.gameScore),
          gameSubScore: score.gameSubScore == null ? null : format(score.gameSubScore),
        };
      }),
    };
  }
  return {
    ...state,
    seriesScore: UNAVAILABLE_SCORE,
    matches: state.matches.map((match) => ({
      ...match,
      gameScore: UNAVAILABLE_SCORE,
      gameSubScore: null,
    })),
  };
}

function toCapturedPreSeriesPlayers(
  message: LiveTrackerStateMessage,
  response: LivePreSeriesResponse | null,
): Record<string, PlayerAssociationData> | null {
  const { data } = message;
  if (
    response?.status !== "resolved" ||
    response.guildId !== data.guildId ||
    response.queueNumber !== data.queueNumber ||
    response.seriesStartedAt !== data.seriesStartedAt
  ) {
    return null;
  }

  const capturedPlayers = new Map(response.players.map((player) => [player.playerId, player] as const));
  const playersAssociationData: Record<string, PlayerAssociationData> = {};
  for (const [teamIndex, team] of data.teams.entries()) {
    for (const playerId of team.playerIds) {
      const currentPlayer = Preconditions.checkExists(
        data.players.find((player) => player.id === playerId),
        `Missing player '${playerId}' from state players list`,
      );
      const player = capturedPlayers.get(playerId);
      const rosterJoinedAt =
        data.substitutions.findLast((entry) => entry.playerInId === playerId)?.timestamp ?? data.seriesStartedAt;
      const captured =
        player?.teamIndex === teamIndex && player.rosterJoinedAt === rosterJoinedAt ? player.captured : null;
      if (captured != null) {
        playersAssociationData[playerId] = captured;
      } else {
        playersAssociationData[playerId] = {
          discordId: data.playersAssociationData?.[playerId]?.discordId ?? "",
          discordName: currentPlayer.discordUsername,
          xboxId: null,
          gamertag: null,
          currentRank: null,
          currentRankTier: null,
          currentRankSubTier: null,
          currentRankMeasurementMatchesRemaining: null,
          currentRankInitialMeasurementMatches: null,
          allTimePeakRank: null,
          esra: null,
          lastRankedGamePlayed: null,
        };
      }
    }
  }
  return playersAssociationData;
}

function createLivePreSeriesScope(message: LiveTrackerStateMessage): LivePreSeriesScope | null {
  const { data } = message;
  if (data.seriesStartedAt == null) {
    return null;
  }
  const rosterIdentity = {
    players: data.players.map(({ id, discordUsername }) => [id, discordUsername]),
    teams: data.teams.map(({ name, playerIds }) => [name, playerIds]),
    substitutions: data.substitutions,
    associations: Object.entries(data.playersAssociationData ?? {})
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([playerId, association]) => [playerId, association.discordId, association.xboxId]),
  };
  return {
    guildId: data.guildId,
    queueNumber: data.queueNumber.toString(),
    seriesStartedAt: data.seriesStartedAt,
    rosterRevision: JSON.stringify(rosterIdentity),
  };
}

export class LiveTrackerPresenter {
  public static readonly usageText = "Usage: /tracker?server=123&queue=1";

  private readonly config: Config;

  private isDisposed = false;
  private connection: LiveTrackerConnection | null = null;
  private messageSubscription: LiveTrackerSubscription | null = null;
  private statusSubscription: LiveTrackerSubscription | null = null;

  private reconnectionTimer: NodeJS.Timeout | null = null;
  private firstReconnectionTimestamp: number | null = null;
  private reconnectionAttempt = 0;
  private connectionGeneration = 0;
  private readonly maxReconnectionAttempts = 10;
  private readonly maxReconnectionDurationMs = 3 * 60 * 1000;

  private stateMessageVersion = 0;
  private detailRequestGeneration = 0;
  private detailSourceKey: string | null = null;
  private detailIdentityKey: string | null = null;
  private coreRequestGeneration = 0;
  private pendingCoreMatchIds: string[] = [];
  private coreLoading = false;
  private coreRequestsEnabled = true;
  private activeCoreRequest: { readonly matchId: string; readonly generation: number } | null = null;
  private livePreSeriesSourceKey: string | null = null;
  private livePreSeriesSubstitutionsKey: string | null = null;
  private livePreSeriesRequestGeneration = 0;

  public constructor(config: Config) {
    this.config = config;
  }

  public static presentInitialMatchAnchor(
    matches: readonly LiveProgressiveMatch[],
    reconciled: readonly LiveReconciledMatch[],
    seriesStatus: ComponentLoaderStatus,
    hash: string,
    timedOut: boolean,
  ): string | null {
    const targetIndex = matches.findIndex(({ header }) => hash === `#${encodeURIComponent(header.matchId)}`);
    if (targetIndex === -1) {
      return null;
    }
    if (timedOut) {
      return matches[targetIndex].header.matchId;
    }
    if (seriesStatus !== ComponentLoaderStatus.LOADED && seriesStatus !== ComponentLoaderStatus.ERROR) {
      return null;
    }
    const byId = new Map(reconciled.map((match) => [match.matchId, match]));
    const settled = matches.slice(0, targetIndex).every(({ header }) => {
      const match = byId.get(header.matchId);
      return match != null && match.status !== "pending" && match.fullRequest.status !== "pending";
    });
    return settled ? matches[targetIndex].header.matchId : null;
  }

  public static presentTeamColors(
    message: LiveTrackerMessage | null,
    colors: GlobalStreamerSettings["colors"],
  ): readonly [string, string] {
    if (message?.type !== "state") {
      return [DEFAULT_TEAM_COLORS[0], DEFAULT_TEAM_COLORS[1]];
    }
    const { selectedPlayerId, teamColor, enemyColor } = colors.playerView;
    if (colors.mode === "player" && selectedPlayerId != null && selectedPlayerId !== "") {
      const teamIndex = message.data.teams.findIndex((team) => team.playerIds.includes(selectedPlayerId));
      if (teamIndex === 0) {
        return [teamColor, enemyColor];
      }
      if (teamIndex === 1) {
        return [enemyColor, teamColor];
      }
    }
    return [colors.observerView.eagleColor, colors.observerView.cobraColor];
  }

  public static present(snapshot: LiveTrackerSnapshot, detailModel: SeriesStatsViewModel | null): LiveTrackerViewModel {
    const { connectionState, lastStateMessage, params, statusText: initialStatusText } = snapshot;

    const title =
      lastStateMessage?.type === "state"
        ? lastStateMessage.data.guildName
        : params.server.length > 0
          ? `Guild ${params.server}`
          : "";
    const subtitle = params.queue.length > 0 ? `Queue #${params.queue}` : "";
    const iconUrl = lastStateMessage?.type === "state" ? lastStateMessage.data.guildIcon : null;

    let statusClassName = "";
    if (connectionState === "connected") {
      statusClassName = "connected";
    } else if (
      connectionState === "error" ||
      connectionState === "stopped" ||
      connectionState === "connecting" ||
      connectionState === "not_found"
    ) {
      statusClassName = "error";
    }

    let statusText: string;

    if (connectionState === "connected" && lastStateMessage?.type === "state") {
      statusText = lastStateMessage.data.status;
    } else {
      statusText = initialStatusText;
    }

    const medalMetadata = getMedalMetadata(snapshot.seriesDetail);
    const state = withConfiguredScores(
      lastStateMessage?.type === "state" ? toLiveTrackerStateRenderModel(lastStateMessage, medalMetadata) : null,
      lastStateMessage?.type === "state" ? lastStateMessage.data.configuredScores : null,
    );
    const substitutions = state?.type === "neatqueue" ? state.substitutions : [];
    const renderedMatchIds = new Set(detailModel?.matchDetails.map((match) => match.matchId));
    const matchesAreCurrent =
      state?.matches.length === snapshot.seriesDetail?.matches.matchIds.length &&
      state?.matches.every((match, index) => snapshot.seriesDetail?.matches.matchIds[index] === match.matchId) === true;
    const sortedSubstitutions = [
      ...reconcileRosterNotices(
        lastStateMessage,
        detailModel == null || !matchesAreCurrent ? null : snapshot.seriesDetail,
        substitutions,
      ),
    ].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const availablePlayers =
      state?.type === "neatqueue"
        ? state.teams.flatMap((team) => team.players.map((player) => ({ id: player.id, name: player.displayName })))
        : [];
    const allMatchStats = detailModel?.matchDetails.map(({ matchId, data }) => ({ matchId, data })) ?? [];
    const seriesStats =
      detailModel?.seriesStats == null
        ? null
        : {
            teamData: detailModel.seriesStats.teamData,
            playerData: detailModel.seriesStats.playerData,
            metadata: detailModel.seriesStats.metadata,
          };
    const allMatchKillMatrix =
      detailModel?.matchDetails.map((detail) => ({
        matchId: detail.matchId,
        pivotData: detail.killMatrixPivotData,
        transposedPivotData: detail.transposedKillMatrixPivotData,
        crossTeamData: detail.crossTeamKillMatrixData,
        swappedCrossTeamData: detail.swappedCrossTeamKillMatrixData,
      })) ?? [];
    const seriesKillMatrix =
      detailModel?.seriesStats == null
        ? null
        : {
            pivotData: detailModel.seriesStats.killMatrixPivotData,
            transposedPivotData: detailModel.seriesStats.transposedKillMatrixPivotData,
            crossTeamData: detailModel.seriesStats.crossTeamKillMatrixData,
            swappedCrossTeamData: detailModel.seriesStats.swappedCrossTeamKillMatrixData,
          };
    const analyticsStatus = detailModel?.seriesStats?.killMatrixStatus ?? ComponentLoaderStatus.PENDING;

    return {
      title,
      subtitle,
      statusText,
      statusClassName,
      iconUrl,
      state,
      pendingMatchHeaders: LiveTrackerPresenter.presentPendingMatchHeaders(state?.matches ?? []),
      sortedSubstitutions,
      matchSubstitutions: LiveTrackerPresenter.groupMatchSubstitutions(
        state?.matches.filter((match) => renderedMatchIds.has(match.matchId)) ?? [],
        sortedSubstitutions,
      ),
      availablePlayers,
      params,
      seriesDetail:
        detailModel == null || snapshot.seriesDetail == null
          ? null
          : matchesAreCurrent
            ? snapshot.seriesDetail
            : { ...snapshot.seriesDetail, rosterChanges: undefined },
      seriesDetailStatus: snapshot.seriesDetailStatus,
      seriesDetailError: snapshot.seriesDetailError,
      matchCoreById: snapshot.matchCoreById,
      reconciledMatches: reconcileLiveMatches(snapshot.fullMatchById, snapshot.matchCoreById),
      seriesAnalyticsByMatchId: snapshot.seriesAnalyticsByMatchId,
      detailViewModel:
        detailModel == null || matchesAreCurrent
          ? detailModel
          : {
              ...detailModel,
              matchDetails: detailModel.matchDetails.map((match) => ({ ...match, rosterNotices: [] })),
            },
      allMatchStats,
      seriesStats,
      analyticsStatus,
      allMatchKillMatrix,
      seriesKillMatrix,
      livePreSeriesPlayersAssociationData:
        lastStateMessage?.type === "state"
          ? toCapturedPreSeriesPlayers(lastStateMessage, snapshot.livePreSeriesResponse)
          : null,
      livePreSeriesStatus: snapshot.livePreSeriesStatus,
      livePreSeriesError: snapshot.livePreSeriesError,
    };
  }

  private static groupMatchSubstitutions(
    matches: readonly LiveTrackerMatchRenderModel[],
    substitutions: readonly LiveTrackerSubstitutionRenderModel[],
  ): LiveTrackerMatchSubstitutions {
    const byMatchId = new Map<string, readonly LiveTrackerSubstitutionRenderModel[]>();
    let next = 0;
    for (const match of matches) {
      const before: LiveTrackerSubstitutionRenderModel[] = [];
      while (next < substitutions.length) {
        const substitution = substitutions[next];
        if (isBefore(parseISO(match.endTime), parseISO(substitution.timestamp))) {
          break;
        }
        before.push(substitution);
        next += 1;
      }
      byMatchId.set(match.matchId, before);
    }
    return { byMatchId, trailing: substitutions.slice(next) };
  }

  private static presentPendingMatchHeaders(
    matches: readonly LiveTrackerMatchRenderModel[],
  ): LiveTrackerPendingMatchHeaderViewModel[] {
    return matches.map((match, index) => {
      const gameModeIconUrl =
        match.gameInfo == null
          ? gameModeIconSrcForModeName(match.gameType)
          : gameModeIconSrc(match.gameInfo.gameVariantCategory);
      return {
        matchId: match.matchId,
        title: `Match ${String(index + 1)}: ${match.gameTypeAndMap}`,
        metadata: [
          {
            label: "Score",
            value: match.gameSubScore == null ? match.gameScore : `${match.gameScore} (${match.gameSubScore})`,
          },
          { label: "Duration", value: match.duration },
          { label: "Start time", value: new Date(match.startTime).toLocaleString() },
          { label: "End time", value: new Date(match.endTime).toLocaleString() },
        ],
        backgroundStyle: { "--match-bg": `url(${match.gameMapThumbnailUrl})` },
        ...(gameModeIconUrl == null ? {} : { gameModeIconUrl }),
        gameModeAlt: match.gameType,
      };
    });
  }

  // Helper function to compare params
  public static areParamsEqual(prev: LiveTrackerParams, curr: LiveTrackerParams): boolean {
    return prev.server === curr.server && prev.queue === curr.queue;
  }

  // Helper function to deeply compare state messages, ignoring timestamps
  public static isStateMessageEqual(prev: LiveTrackerMessage | null, curr: LiveTrackerMessage | null): boolean {
    if (prev === curr) {
      return true;
    }

    if (prev === null || curr === null) {
      return false;
    }

    // Compare meaningful data, excluding timestamps that change every broadcast
    const prevData = prev.data;
    const currData = curr.data;

    // Common fields
    if (prevData.status !== currData.status) {
      return false;
    }
    if (prevData.seriesStartedAt !== currData.seriesStartedAt) {
      return false;
    }

    // Compare playersAssociationData if present
    if ((prevData.playersAssociationData == null) !== (currData.playersAssociationData == null)) {
      return false;
    }

    if (prevData.playersAssociationData != null && currData.playersAssociationData != null) {
      const prevPlayerIds = Object.keys(prevData.playersAssociationData).sort();
      const currPlayerIds = Object.keys(currData.playersAssociationData).sort();
      if (
        prevPlayerIds.length !== currPlayerIds.length ||
        !prevPlayerIds.every((id, idx) => id === currPlayerIds[idx])
      ) {
        return false;
      }

      // Check if any player data changed
      for (const playerId of prevPlayerIds) {
        const prevPlayer = prevData.playersAssociationData[playerId];
        const currPlayer = currData.playersAssociationData[playerId];

        // Compare all player fields except lastRankedGamePlayed timestamp
        if (
          prevPlayer.discordId !== currPlayer.discordId ||
          prevPlayer.discordName !== currPlayer.discordName ||
          prevPlayer.xboxId !== currPlayer.xboxId ||
          prevPlayer.gamertag !== currPlayer.gamertag ||
          prevPlayer.currentRank !== currPlayer.currentRank ||
          prevPlayer.currentRankTier !== currPlayer.currentRankTier ||
          prevPlayer.currentRankSubTier !== currPlayer.currentRankSubTier ||
          prevPlayer.allTimePeakRank !== currPlayer.allTimePeakRank ||
          prevPlayer.esra !== currPlayer.esra ||
          prevPlayer.lastRankedGamePlayed !== currPlayer.lastRankedGamePlayed
        ) {
          return false;
        }
      }
    }

    if (
      prevData.queueNumber !== currData.queueNumber ||
      prevData.guildId !== currData.guildId ||
      prevData.channelId !== currData.channelId ||
      prevData.guildName !== currData.guildName ||
      prevData.seriesScore !== currData.seriesScore ||
      !areConfiguredScoresEqual(prevData.configuredScores, currData.configuredScores) ||
      prevData.players.length !== currData.players.length ||
      prevData.teams.length !== currData.teams.length ||
      prevData.substitutions.length !== currData.substitutions.length ||
      prevData.matchSummaries.length !== currData.matchSummaries.length
    ) {
      return false;
    }

    // Compare players by ID (order matters)
    for (let i = 0; i < prevData.players.length; i++) {
      if (
        prevData.players[i].id !== currData.players[i].id ||
        prevData.players[i].discordUsername !== currData.players[i].discordUsername
      ) {
        return false;
      }
    }

    // Compare teams structure
    for (let i = 0; i < prevData.teams.length; i++) {
      const prevTeam = prevData.teams[i];
      const currTeam = currData.teams[i];
      if (
        prevTeam.name !== currTeam.name ||
        prevTeam.playerIds.length !== currTeam.playerIds.length ||
        !prevTeam.playerIds.every((id: string, idx: number) => id === currTeam.playerIds[idx])
      ) {
        return false;
      }
    }

    // Compare substitutions (excluding timestamps if they're the same event)
    for (let i = 0; i < prevData.substitutions.length; i++) {
      const prevSub = prevData.substitutions[i];
      const currSub = currData.substitutions[i];
      if (
        prevSub.playerOutId !== currSub.playerOutId ||
        prevSub.playerInId !== currSub.playerInId ||
        prevSub.teamIndex !== currSub.teamIndex ||
        prevSub.timestamp !== currSub.timestamp
      ) {
        return false;
      }
    }

    // Compare match summaries by matchId and key properties
    for (let i = 0; i < prevData.matchSummaries.length; i++) {
      const prevMatch = prevData.matchSummaries[i];
      const currMatch = currData.matchSummaries[i];
      const prevGameInfo = getMatchGameInfo(prevMatch, prevData.rawMatches);
      const currGameInfo = getMatchGameInfo(currMatch, currData.rawMatches);
      if (
        prevMatch.matchId !== currMatch.matchId ||
        prevMatch.gameTypeAndMap !== currMatch.gameTypeAndMap ||
        prevMatch.gameType !== currMatch.gameType ||
        prevMatch.gameMap !== currMatch.gameMap ||
        prevMatch.gameMapThumbnailUrl !== currMatch.gameMapThumbnailUrl ||
        prevMatch.gameScore !== currMatch.gameScore ||
        prevMatch.duration !== currMatch.duration ||
        prevMatch.startTime !== currMatch.startTime ||
        prevMatch.endTime !== currMatch.endTime ||
        prevGameInfo?.mapAssetId !== currGameInfo?.mapAssetId ||
        prevGameInfo?.mapVersionId !== currGameInfo?.mapVersionId ||
        prevGameInfo?.gameVariantCategory !== currGameInfo?.gameVariantCategory
      ) {
        return false;
      }
    }

    if (
      JSON.stringify(prevData.matchSummaries.map((match) => match.playerXuidToGametag)) !==
      JSON.stringify(currData.matchSummaries.map((match) => match.playerXuidToGametag))
    ) {
      return false;
    }

    return true;
  }

  private static parseParamsFromUrl(url: URL): LiveTrackerParams {
    return {
      type: "team",
      server: url.searchParams.get("server") ?? "",
      queue: url.searchParams.get("queue") ?? "",
    };
  }

  private static canConnect(params: LiveTrackerParams): boolean {
    return params.server.length > 0 && params.queue.length > 0;
  }

  private static toIdentity(params: LiveTrackerParams): LiveTrackerIdentity {
    return {
      type: "team",
      guildId: params.server,
      queueNumber: params.queue,
    };
  }

  public start(): void {
    const { identity } = this.config;
    const params: LiveTrackerParams =
      identity == null
        ? LiveTrackerPresenter.parseParamsFromUrl(this.config.getUrl())
        : { type: "team", server: identity.guildId, queue: identity.queueNumber };

    if (!LiveTrackerPresenter.canConnect(params)) {
      this.connectionGeneration += 1;
      this.cleanupConnection();
      this.config.analyticsController.reset();
      this.detailRequestGeneration += 1;
      this.detailSourceKey = null;
      this.detailIdentityKey = null;
      this.resetCoreRequests();
      this.livePreSeriesRequestGeneration += 1;
      this.livePreSeriesSourceKey = null;
      this.livePreSeriesSubstitutionsKey = null;
      this.config.livePreSeriesCache.invalidateRoster();
      this.config.store.setSnapshot({
        params,
        connectionState: "idle",
        statusText: LiveTrackerPresenter.usageText,
        lastStateMessage: null,
        hasConnection: false,
        hasReceivedInitialData: false,
        seriesDetail: null,
        seriesDetailStatus: ComponentLoaderStatus.PENDING,
        seriesDetailError: null,
        matchCoreById: new Map(),
        fullMatchById: new Map(),
        livePreSeriesResponse: null,
        livePreSeriesStatus: ComponentLoaderStatus.PENDING,
        livePreSeriesError: null,
        seriesAnalyticsByMatchId: new Map(),
      });
      return;
    }

    const previous = this.config.store.getSnapshot();
    const changedIdentity = !LiveTrackerPresenter.areParamsEqual(previous.params, params);
    this.connectionGeneration += 1;
    this.cleanupConnection();
    this.stopReconnection();
    if (changedIdentity) {
      this.detailRequestGeneration += 1;
      this.detailSourceKey = null;
      this.detailIdentityKey = null;
      this.resetCoreRequests();
      this.livePreSeriesRequestGeneration += 1;
      this.livePreSeriesSourceKey = null;
      this.livePreSeriesSubstitutionsKey = null;
      this.config.livePreSeriesCache.invalidateRoster();
      this.config.analyticsController.reset();
    }
    const current = this.config.store.getSnapshot();
    this.config.store.setSnapshot({
      ...current,
      params,
      connectionState: "connecting",
      statusText: "Connecting...",
      hasConnection: false,
      ...(changedIdentity
        ? {
            lastStateMessage: null,
            hasReceivedInitialData: false,
            seriesDetail: null,
            seriesDetailStatus: ComponentLoaderStatus.PENDING,
            seriesDetailError: null,
            matchCoreById: new Map(),
            fullMatchById: new Map(),
            livePreSeriesResponse: null,
            livePreSeriesStatus: ComponentLoaderStatus.PENDING,
            livePreSeriesError: null,
          }
        : {}),
    });

    void this.connectInternal(LiveTrackerPresenter.toIdentity(params), this.connectionGeneration);
  }

  public dispose(): void {
    this.isDisposed = true;
    this.connectionGeneration += 1;
    this.detailRequestGeneration += 1;
    this.resetCoreRequests();
    this.livePreSeriesRequestGeneration += 1;
    this.stopReconnection();
    this.cleanupConnection();
    this.config.analyticsController.dispose();
  }

  public loadAnalytics(module: AnalyticsModule, matchId?: string): void {
    this.config.analyticsController.load(module, matchId);
  }

  public setCoreRequestsEnabled(enabled: boolean): void {
    if (this.coreRequestsEnabled === enabled || this.isDisposed) {
      return;
    }
    this.coreRequestsEnabled = enabled;
    if (!enabled) {
      this.pendingCoreMatchIds = [];
      return;
    }
    const snapshot = this.config.store.getSnapshot();
    if (snapshot.lastStateMessage == null) {
      return;
    }
    const { matchIds } = createSeriesDetailRequest(snapshot.lastStateMessage);
    const matchCoreById = this.updateCoreMatches(matchIds, snapshot.seriesDetail, false, snapshot.fullMatchById);
    this.config.store.setSnapshot({ ...snapshot, matchCoreById });
    this.beginCoreRequests();
  }

  public setAnalytics(analyticsByMatchId: SeriesMatchAnalyticsById): void {
    if (this.isDisposed) {
      return;
    }
    const current = this.config.store.getSnapshot();
    this.config.store.setSnapshot({ ...current, seriesAnalyticsByMatchId: analyticsByMatchId });
  }

  public retrySeriesDetails(): void {
    const message = this.config.store.getSnapshot().lastStateMessage;
    if (message?.type !== "state" || this.isDisposed) {
      return;
    }
    const request = createSeriesDetailRequest(message);
    this.detailSourceKey = request.sourceKey;
    this.config.analyticsController.updateMatchIds(request.matchIds);
    this.detailRequestGeneration += 1;
    this.beginSeriesDetailRequest(request, this.config.store.getSnapshot().seriesDetail != null);
  }

  public retryLivePreSeries(): void {
    const message = this.config.store.getSnapshot().lastStateMessage;
    const scope = message?.type === "state" ? createLivePreSeriesScope(message) : null;
    if (scope == null || this.isDisposed) {
      return;
    }
    const key = JSON.stringify([scope.guildId, scope.queueNumber, scope.seriesStartedAt, scope.rosterRevision]);
    this.livePreSeriesSourceKey = key;
    this.config.livePreSeriesCache.invalidateRoster();
    this.loadLivePreSeries(scope, key);
  }

  private updateLivePreSeries(message: LiveTrackerStateMessage): void {
    const scope = createLivePreSeriesScope(message);
    if (scope == null) {
      if (this.livePreSeriesSourceKey != null) {
        this.livePreSeriesRequestGeneration += 1;
        this.livePreSeriesSourceKey = null;
        this.livePreSeriesSubstitutionsKey = null;
        const current = this.config.store.getSnapshot();
        this.config.store.setSnapshot({
          ...current,
          livePreSeriesResponse: null,
          livePreSeriesStatus: ComponentLoaderStatus.PENDING,
          livePreSeriesError: null,
        });
      }
      return;
    }

    const key = JSON.stringify([scope.guildId, scope.queueNumber, scope.seriesStartedAt, scope.rosterRevision]);
    const substitutionsKey = JSON.stringify(message.data.substitutions);
    if (key === this.livePreSeriesSourceKey && substitutionsKey === this.livePreSeriesSubstitutionsKey) {
      return;
    }

    const substitutionsChanged =
      this.livePreSeriesSubstitutionsKey != null && substitutionsKey !== this.livePreSeriesSubstitutionsKey;
    this.livePreSeriesSourceKey = key;
    this.livePreSeriesSubstitutionsKey = substitutionsKey;
    if (substitutionsChanged && message.data.status !== "stopped") {
      this.config.livePreSeriesCache.invalidateRoster();
    }

    if (message.data.status === "stopped") {
      this.livePreSeriesRequestGeneration += 1;
      const current = this.config.store.getSnapshot();
      const retainedResponse = this.getRetainedPreSeriesResponse(current.livePreSeriesResponse, scope);
      const hasRetainedResponse = retainedResponse != null;
      this.config.store.setSnapshot({
        ...current,
        livePreSeriesResponse: retainedResponse,
        livePreSeriesStatus: hasRetainedResponse ? ComponentLoaderStatus.LOADED : ComponentLoaderStatus.ERROR,
        livePreSeriesError: hasRetainedResponse
          ? null
          : "Captured player info was not loaded before the series stopped.",
      });
      return;
    }

    this.loadLivePreSeries(scope, key);
  }

  private getRetainedPreSeriesResponse(
    response: LivePreSeriesResponse | null,
    scope: LivePreSeriesScope,
  ): LivePreSeriesResponse | null {
    if (
      response?.status === "resolved" &&
      response.guildId === scope.guildId &&
      response.queueNumber.toString() === scope.queueNumber &&
      response.seriesStartedAt === scope.seriesStartedAt
    ) {
      return response;
    }
    return null;
  }

  private loadLivePreSeries(scope: LivePreSeriesScope, key: string): void {
    this.livePreSeriesRequestGeneration += 1;
    const generation = this.livePreSeriesRequestGeneration;
    const current = this.config.store.getSnapshot();
    this.config.store.setSnapshot({
      ...current,
      livePreSeriesResponse: this.getRetainedPreSeriesResponse(current.livePreSeriesResponse, scope),
      livePreSeriesStatus: ComponentLoaderStatus.LOADING,
      livePreSeriesError: null,
    });
    void this.fetchLivePreSeriesAsync(scope, key, generation);
  }

  private async fetchLivePreSeriesAsync(scope: LivePreSeriesScope, key: string, generation: number): Promise<void> {
    try {
      const response = await this.config.livePreSeriesCache.load(scope);
      if (response.status !== "resolved") {
        throw new Error("Captured player info is not available for this live series.");
      }
      if (
        response.guildId !== scope.guildId ||
        response.queueNumber.toString() !== scope.queueNumber ||
        response.seriesStartedAt !== scope.seriesStartedAt
      ) {
        throw new Error("Captured player info belongs to a different live series.");
      }
      if (!this.isLivePreSeriesRequestCurrent(key, generation)) {
        return;
      }
      const current = this.config.store.getSnapshot();
      this.config.store.setSnapshot({
        ...current,
        livePreSeriesResponse: response,
        livePreSeriesStatus: ComponentLoaderStatus.LOADED,
        livePreSeriesError: null,
      });
    } catch (error) {
      if (!this.isLivePreSeriesRequestCurrent(key, generation)) {
        return;
      }
      const current = this.config.store.getSnapshot();
      this.config.store.setSnapshot({
        ...current,
        livePreSeriesStatus: ComponentLoaderStatus.ERROR,
        livePreSeriesError: error instanceof Error ? error.message : "Unable to load captured player info",
      });
    }
  }

  private isLivePreSeriesRequestCurrent(key: string, generation: number): boolean {
    return (
      !this.isDisposed && generation === this.livePreSeriesRequestGeneration && key === this.livePreSeriesSourceKey
    );
  }

  private stopReconnection(): void {
    if (this.reconnectionTimer) {
      clearTimeout(this.reconnectionTimer);
      this.reconnectionTimer = null;
    }
    this.firstReconnectionTimestamp = null;
    this.reconnectionAttempt = 0;
  }

  private cleanupConnection(): void {
    this.messageSubscription?.unsubscribe();
    this.statusSubscription?.unsubscribe();
    this.messageSubscription = null;
    this.statusSubscription = null;

    if (this.connection) {
      this.connection.disconnect();
      this.connection = null;
    }
  }

  private async connectInternal(identity: LiveTrackerIdentity, generation: number): Promise<void> {
    if (!this.isConnectionGenerationCurrent(generation)) {
      return;
    }

    this.cleanupConnection();

    let nextConnection: LiveTrackerConnection;
    try {
      nextConnection = await this.config.liveTrackerService.connect(identity);
    } catch (error) {
      console.error("Failed to connect to live tracker:", error);
      if (this.isConnectionGenerationCurrent(generation)) {
        this.handleConnectionLost(identity);
      }
      return;
    }
    if (!this.isConnectionGenerationCurrent(generation)) {
      nextConnection.disconnect();
      return;
    }
    this.connection = nextConnection;

    const current = this.config.store.getSnapshot();
    this.config.store.setSnapshot({
      ...current,
      hasConnection: true,
    });

    this.statusSubscription = nextConnection.subscribeStatus(
      (status: LiveTrackerConnectionStatus, detail?: string): void => {
        if (!this.isConnectionGenerationCurrent(generation)) {
          return;
        }

        const snapshot = this.config.store.getSnapshot();

        if (status === "connected") {
          this.stopReconnection();
          this.config.store.setSnapshot({
            ...snapshot,
            connectionState: status,
            statusText: "Connected",
          });
          return;
        }

        if (status === "connecting") {
          this.config.store.setSnapshot({
            ...snapshot,
            connectionState: status,
            statusText: "Connecting...",
          });
          return;
        }

        if (status === "stopped") {
          this.stopReconnection();
          this.config.store.setSnapshot({
            ...snapshot,
            connectionState: status,
            statusText: "Tracker Stopped",
          });
          return;
        }

        if (status === "not_found") {
          this.stopReconnection();
          this.config.store.setSnapshot({
            ...snapshot,
            connectionState: status,
            statusText: "No active tracker found for this queue. Start a tracker first.",
          });
          return;
        }

        this.handleConnectionLost(identity, detail);
      },
    );

    this.messageSubscription = nextConnection.subscribe((message: LiveTrackerMessage): void => {
      if (!this.isConnectionGenerationCurrent(generation)) {
        return;
      }

      const snapshot = this.config.store.getSnapshot();

      if (LiveTrackerPresenter.isStateMessageEqual(snapshot.lastStateMessage, message)) {
        return;
      }

      this.stateMessageVersion += 1;
      const version = this.stateMessageVersion;
      this.handleStateMessage(message, version);
    });
  }

  private handleStateMessage(message: LiveTrackerStateMessage, version: number): void {
    if (this.isDisposed || version !== this.stateMessageVersion) {
      return;
    }

    const request = createSeriesDetailRequest(message);
    const currentSnapshot = this.config.store.getSnapshot();
    const previousMessage = currentSnapshot.lastStateMessage;
    const previousRequest = previousMessage == null ? null : createSeriesDetailRequest(previousMessage);
    const retainDetail =
      currentSnapshot.seriesDetail != null &&
      previousRequest?.identityKey === request.identityKey &&
      JSON.stringify(previousRequest.teamContext) === JSON.stringify(request.teamContext) &&
      previousRequest.matchIds.every((matchId, index) => request.matchIds[index] === matchId);
    const invalidateDetail = request.sourceKey !== this.detailSourceKey && !retainDetail;
    const sourceChanged = request.sourceKey !== this.detailSourceKey;
    const identityChanged = this.detailIdentityKey !== request.identityKey;
    const seriesDetail = invalidateDetail ? null : currentSnapshot.seriesDetail;
    const matchCoreById = sourceChanged
      ? this.updateCoreMatches(
          request.matchIds,
          seriesDetail,
          identityChanged,
          invalidateDetail ? new Map() : currentSnapshot.fullMatchById,
        )
      : currentSnapshot.matchCoreById;
    this.config.store.setSnapshot({
      ...currentSnapshot,
      lastStateMessage: message,
      hasReceivedInitialData: true,
      seriesDetail,
      seriesDetailStatus: invalidateDetail
        ? request.matchIds.length === 0
          ? ComponentLoaderStatus.PENDING
          : ComponentLoaderStatus.LOADING
        : currentSnapshot.seriesDetailStatus,
      seriesDetailError: invalidateDetail ? null : currentSnapshot.seriesDetailError,
      matchCoreById,
      fullMatchById: invalidateDetail ? new Map() : currentSnapshot.fullMatchById,
    });
    this.updateLivePreSeries(message);

    if (request.sourceKey === this.detailSourceKey) {
      return;
    }

    this.detailIdentityKey = request.identityKey;
    this.detailSourceKey = request.sourceKey;
    this.detailRequestGeneration += 1;
    if (identityChanged) {
      this.config.analyticsController.reset(request.matchIds);
    } else {
      this.config.analyticsController.updateMatchIds(request.matchIds);
    }

    if (request.matchIds.length === 0) {
      const current = this.config.store.getSnapshot();
      this.config.store.setSnapshot({
        ...current,
        seriesDetail: null,
        seriesDetailStatus: ComponentLoaderStatus.PENDING,
        seriesDetailError: null,
        matchCoreById: new Map(),
        fullMatchById: new Map(),
      });
      return;
    }

    this.beginSeriesDetailRequest(request, retainDetail);
    this.beginCoreRequests();
  }

  private resetCoreRequests(): void {
    this.coreRequestGeneration += 1;
    this.pendingCoreMatchIds = [];
  }

  private updateCoreMatches(
    matchIds: readonly string[],
    detail: SeriesDetailResponse | null,
    identityChanged: boolean,
    fullById: ReadonlyMap<string, LiveFullMatchState> = new Map(),
  ): ReadonlyMap<string, LiveMatchCoreState> {
    if (this.config.enableMatchCore !== true) {
      return new Map();
    }
    const ids = new Set(matchIds);
    if (identityChanged || (this.activeCoreRequest != null && !ids.has(this.activeCoreRequest.matchId))) {
      this.resetCoreRequests();
    }
    const resolved = new Set(
      detail?.matches.results.filter((result) => result.status === "resolved").map((result) => result.matchId),
    );
    for (const [id, full] of fullById) {
      if (full.detail != null) {
        resolved.add(id);
      }
    }
    const previous = identityChanged
      ? new Map<string, LiveMatchCoreState>()
      : this.config.store.getSnapshot().matchCoreById;
    const next = new Map<string, LiveMatchCoreState>();
    for (const id of ids) {
      const state = previous.get(id);
      next.set(
        id,
        state?.status === "pending" || state == null || state.status === "covered"
          ? resolved.has(id)
            ? { status: "covered" }
            : { status: "pending" }
          : state,
      );
    }
    this.pendingCoreMatchIds = [...next]
      .filter(
        ([id, state]) =>
          this.coreRequestsEnabled &&
          state.status === "pending" &&
          !(this.activeCoreRequest?.matchId === id && this.activeCoreRequest.generation === this.coreRequestGeneration),
      )
      .map(([id]) => id);
    return next;
  }

  private beginCoreRequests(): void {
    if (this.coreRequestsEnabled && !this.coreLoading && this.pendingCoreMatchIds.length > 0) {
      void this.fetchCoreMatchesAsync();
    }
  }

  private async fetchCoreMatchesAsync(): Promise<void> {
    this.coreLoading = true;
    while (!this.isDisposed && this.coreRequestsEnabled && this.pendingCoreMatchIds.length > 0) {
      const matchId = this.pendingCoreMatchIds.shift();
      if (matchId == null) {
        break;
      }
      const generation = this.coreRequestGeneration;
      this.activeCoreRequest = { matchId, generation };
      try {
        const result = await this.config.seriesMatchesService.getMatchCore(matchId);
        if (result.matchId !== matchId) {
          throw new Error("Core match response identity does not match request");
        }
        if (this.isCoreRequestCurrent(matchId, generation, result.status === "resolved")) {
          const current = this.config.store.getSnapshot();
          this.config.store.setSnapshot({
            ...current,
            matchCoreById: new Map(current.matchCoreById).set(matchId, result),
          });
        }
      } catch (error) {
        if (this.isCoreRequestCurrent(matchId, generation)) {
          const current = this.config.store.getSnapshot();
          this.config.store.setSnapshot({
            ...current,
            matchCoreById: new Map(current.matchCoreById).set(matchId, {
              status: "error",
              message: error instanceof Error ? error.message : "Unable to load match core",
            }),
          });
        }
      }
      this.activeCoreRequest = null;
    }
    this.coreLoading = false;
  }

  private isCoreRequestCurrent(matchId: string, generation: number, allowCovered = false): boolean {
    const status = this.config.store.getSnapshot().matchCoreById.get(matchId)?.status;
    return (
      !this.isDisposed &&
      generation === this.coreRequestGeneration &&
      (status === "pending" || (allowCovered && status === "covered"))
    );
  }

  private isConnectionGenerationCurrent(generation: number): boolean {
    return !this.isDisposed && generation === this.connectionGeneration;
  }

  private beginSeriesDetailRequest(request: SeriesDetailRequest, retainDetail = false): void {
    const generation = this.detailRequestGeneration;
    const current = this.config.store.getSnapshot();
    this.config.store.setSnapshot({
      ...current,
      seriesDetail: retainDetail ? current.seriesDetail : null,
      seriesDetailStatus: ComponentLoaderStatus.LOADING,
      seriesDetailError: null,
      fullMatchById:
        this.config.enableMatchCore === true ? beginFullMatches(request.matchIds, current.fullMatchById) : new Map(),
    });
    void this.fetchSeriesDetailAsync(request, generation);
  }

  private async fetchSeriesDetailAsync(request: SeriesDetailRequest, generation: number): Promise<void> {
    try {
      const response = await this.config.seriesMatchesService.getSeriesDetail(
        request.seriesId,
        request.matchIds,
        undefined,
        undefined,
        request.teamContext,
      );
      if (this.isDisposed || generation !== this.detailRequestGeneration) {
        return;
      }
      this.setSeriesDetail(response);
    } catch (error) {
      if (this.isDisposed || generation !== this.detailRequestGeneration) {
        return;
      }
      const current = this.config.store.getSnapshot();
      const message = error instanceof Error ? error.message : "Unable to load series stats";
      this.config.store.setSnapshot({
        ...current,
        seriesDetailStatus: ComponentLoaderStatus.ERROR,
        seriesDetailError: message,
        fullMatchById: failFullMatches(current.fullMatchById, message),
      });
    }
  }

  private setSeriesDetail(response: SeriesDetailResponse): void {
    const current = this.config.store.getSnapshot();
    const hasFetchFailures = response.matches.results.some(
      (result) => result.status === "unavailable" && result.reason === "fetch-failed",
    );
    const seriesDetail = hasFetchFailures ? (current.seriesDetail ?? response) : response;
    const matchIds =
      current.lastStateMessage == null ? [] : createSeriesDetailRequest(current.lastStateMessage).matchIds;
    const fullMatchById = settleFullMatches(current.fullMatchById, response.matches.results);
    const matchCoreById = this.updateCoreMatches(matchIds, seriesDetail, false, fullMatchById);
    this.config.store.setSnapshot({
      ...current,
      seriesDetail,
      matchCoreById,
      fullMatchById,
      seriesDetailStatus: hasFetchFailures ? ComponentLoaderStatus.ERROR : ComponentLoaderStatus.LOADED,
      seriesDetailError: hasFetchFailures ? "Unable to load some match details" : null,
    });
  }

  private handleConnectionLost(identity: LiveTrackerIdentity, detail?: string): void {
    const snapshot = this.config.store.getSnapshot();

    // A failed connection without initial data is not evidence that the tracker is absent.
    if (!snapshot.hasReceivedInitialData && this.reconnectionAttempt === 0) {
      this.config.store.setSnapshot({
        ...snapshot,
        connectionState: "error",
        statusText: detail ?? "Unable to connect to tracker",
      });
      this.stopReconnection();
      return;
    }

    if (this.reconnectionTimer != null) {
      return;
    }

    const now = Date.now();
    this.firstReconnectionTimestamp ??= now;

    const limitReason = this.getReconnectionLimitReason(now);
    if (limitReason != null) {
      this.setReconnectionError(snapshot, detail, limitReason);
      return;
    }

    const totalDelay = getReconnectDelayMs(this.reconnectionAttempt);

    this.config.store.setSnapshot({
      ...snapshot,
      connectionState: "connecting",
      statusText: `Lost connection, reconnecting... (Attempt ${String(this.reconnectionAttempt + 1)}/${String(this.maxReconnectionAttempts)})`,
    });

    this.reconnectionTimer = setTimeout(() => {
      const retryNow = Date.now();
      const retryLimitReason = this.getReconnectionLimitReason(retryNow);
      if (retryLimitReason != null) {
        const currentSnapshot = this.config.store.getSnapshot();
        this.setReconnectionError(currentSnapshot, detail, retryLimitReason);
        return;
      }

      this.reconnectionTimer = null;
      void this.connectInternal(identity, this.connectionGeneration);
      this.reconnectionAttempt++;
    }, totalDelay);
  }

  private getReconnectionLimitReason(now: number): string | null {
    const elapsed = now - (this.firstReconnectionTimestamp ?? now);
    if (elapsed > this.maxReconnectionDurationMs) {
      return "Gave up after 3m";
    }

    if (this.reconnectionAttempt >= this.maxReconnectionAttempts) {
      return `Max retries reached (${String(this.maxReconnectionAttempts)})`;
    }

    return null;
  }

  private setReconnectionError(snapshot: LiveTrackerSnapshot, detail: string | undefined, reason: string): void {
    const hasDetail = (detail?.length ?? 0) > 0;
    const errorText = hasDetail ? `Connection error: ${detail ?? ""}` : "Connection lost";
    this.config.store.setSnapshot({
      ...snapshot,
      connectionState: "error",
      statusText: `${errorText} (${reason})`,
    });
    this.stopReconnection();
  }
}

import { createHmac } from "crypto";
import { inspect } from "util";
import type { MatchStats, GameVariantCategory, PlaylistCsrContainer } from "halo-infinite-api";
import type {
  RESTPostAPIChannelThreadsResult,
  APIMessage,
  RESTPostAPIChannelMessageJSONBody,
  APIGuildMember,
  APIApplicationCommandInteraction,
  APIMessageComponentButtonInteraction,
} from "discord-api-types/v10";
import { ButtonStyle, ChannelType, ComponentType, PermissionFlagsBits } from "discord-api-types/v10";
import { sub, isAfter } from "date-fns";
import type { TeamMapping } from "@guilty-spark/shared/live-tracker/series-types";
import type { LiveTrackerMatchSummary } from "@guilty-spark/shared/live-tracker/types";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { UnreachableError } from "@guilty-spark/shared/base/unreachable-error";
import { getConfiguredTeamName, getTeamName } from "@guilty-spark/shared/halo/team";
import type { SeriesStartedPayload } from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/nudge";
import type { LiveTrackerCompletion } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/lifecycle";
import type {
  LiveTrackerRefreshResponse,
  LiveTrackerStatusResponse,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/management";
import type { DatabaseService } from "../database/database";
import type { NeatQueueConfigRow } from "../database/types/neat_queue_config";
import { NeatQueuePostSeriesDisplayMode } from "../database/types/neat_queue_config";
import { noMatchesInDateRangeError } from "../halo/types";
import { NEAT_QUEUE_BOT_USER_ID } from "../discord/discord";
import type { DiscordService } from "../discord/discord";
import type { HaloService } from "../halo/halo";
import type { MatchPlayer, UserInfo, PlayerEsraData } from "../halo/types";
import type { LiveTrackerService } from "../live-tracker/live-tracker";
import type { LeaderboardService } from "../leaderboard/leaderboard";
import type { FilmAnalyticsMessage } from "../analytics/film-analytics-queue-consumer";
import type {
  SeriesOverviewEmbedSubstitution,
  SeriesOverviewEmbedOutput,
} from "../../embeds/stats/series-overview-embed";
import { SeriesOverviewEmbed } from "../../embeds/stats/series-overview-embed";
import { SeriesTeamsEmbed } from "../../embeds/stats/series-teams-embed";
import { SeriesPlayersEmbed } from "../../embeds/stats/series-players-embed";
import type { GuildConfigRow } from "../database/types/guild_config";
import { MapsPostType, StatsReturnType } from "../database/types/guild_config";
import { InteractionButton as StatsInteractionButton } from "../../commands/stats/stats-interaction-button";
import type { BaseMatchEmbed } from "../../embeds/stats/base-match-embed";
import type { JsonAny, LogService } from "../log/types";
import { JobProgressLogger } from "../log/job-progress-logger";
import { EndUserError } from "../../base/end-user-error";
import { toMissingPermissionsError } from "../../base/missing-permissions-error";
import { applyRosterSubstitution } from "../../base/roster-substitution";
import { create } from "../../embeds/stats/create";
import { AssociationReason, GamesRetrievable } from "../database/types/discord_associations";
import { DiscordError } from "../discord/discord-error";
import { MapsEmbed } from "../../embeds/maps-embed";
import { normalizeMapsFormat } from "../../commands/maps/maps-draft";
import { isSuccessResponse } from "../../durable-objects/live-tracker/types";
import { getSeriesStatsThreadName } from "../discord/series-stats-thread-name";
import { getDiscordSeriesScore } from "../discord/discord-series-score";
import { NeatQueuePlayersEmbed } from "../../embeds/neatqueue/neatqueue-players-embed";
import { buildDiscordSeriesRenderDataFromMatches } from "../discord/discord-series-stats";
import type { SeriesPlayer, SeriesTeam } from "../../durable-objects/individual-tracker/types";
import type { IndividualTrackerService } from "../individual-tracker/individual-tracker";
import type {
  ActiveSeriesForPlayer,
  ActiveSeriesForObserver,
  VerifyNeatQueueResponse,
  NeatQueueRequest,
  NeatQueueMatchCompletedRequest,
  NeatQueueTeamsCreatedRequest,
  NeatQueueTimelineEvent,
  NeatQueueTimelineRequest,
  NeatQueueSubstitutionRequest,
  NeatQueuePlayer,
  NeatQueueMatchStartedRequest,
  NeatQueueState,
  PlayerAssociationData,
  FetchedPlayersData,
  PlayersEmbedData,
} from "./types";

export interface NeatQueueServiceOpts {
  env: Env;
  logService: LogService;
  databaseService: DatabaseService;
  discordService: DiscordService;
  haloService: HaloService;
  leaderboardService: LeaderboardService;
  liveTrackerService: LiveTrackerService;
  individualTrackerService: IndividualTrackerService;
}

const DISCORD_MAX_EMBEDS = 10;

export class NeatQueueService {
  private readonly env: Env;
  private readonly logService: LogService;
  private readonly databaseService: DatabaseService;
  private readonly discordService: DiscordService;
  private readonly haloService: HaloService;
  private readonly leaderboardService: LeaderboardService;
  private readonly liveTrackerService: LiveTrackerService;
  private readonly individualTrackerService: IndividualTrackerService;
  private readonly queueStateCache = new Map<string, NeatQueueState>();

  constructor({
    env,
    logService,
    databaseService,
    discordService,
    haloService,
    leaderboardService,
    liveTrackerService,
    individualTrackerService,
  }: NeatQueueServiceOpts) {
    this.env = env;
    this.logService = logService;
    this.databaseService = databaseService;
    this.discordService = discordService;
    this.haloService = haloService;
    this.leaderboardService = leaderboardService;
    this.liveTrackerService = liveTrackerService;
    this.individualTrackerService = individualTrackerService;
  }

  hashAuthorizationKey(key: string, guildId: string): string {
    const hmac = createHmac("sha256", guildId);
    hmac.update(key);
    return hmac.digest("hex");
  }

  async verifyRequest(request: Request): Promise<VerifyNeatQueueResponse> {
    const authorization = request.headers.get("authorization");
    let rawBody = "";
    try {
      rawBody = await request.text();

      if (authorization == null) {
        return { isValid: false, rawBody, error: "Missing Authorization header" };
      }

      const body = JSON.parse(rawBody) as NeatQueueRequest;

      const neatQueueConfig = await this.findNeatQueueConfig(body, authorization);
      if (neatQueueConfig == null) {
        return { isValid: false, rawBody };
      }

      return { isValid: true, rawBody, interaction: body, neatQueueConfig };
    } catch (error) {
      this.logService.error(error);

      return { isValid: false, rawBody, error: "Invalid JSON" };
    }
  }

  private async enqueueFilmAnalytics(series: MatchStats[]): Promise<void> {
    const messages = series.map((match) => ({ body: { matchId: match.MatchId } satisfies FilmAnalyticsMessage }));
    try {
      await this.env.FILM_ANALYTICS_QUEUE.sendBatch(messages);
    } catch (error) {
      this.logService.warn(
        error,
        new Map([
          ["context", "Failed to enqueue film analytics"],
          ["matchIds", series.map((match) => match.MatchId).join(", ")],
        ]),
      );
    }
  }

  handleRequest(
    request: NeatQueueRequest,
    neatQueueConfig: NeatQueueConfigRow,
  ): { response: Response; jobToComplete?: () => Promise<void> } {
    this.logService.info(
      inspect(request, {
        depth: null,
        colors: this.env.MODE === "development",
        compact: this.env.MODE !== "development",
      }),
    );

    switch (request.action) {
      case "JOIN_QUEUE":
      case "LEAVE_QUEUE":
      case "MATCH_CANCELLED": {
        return { response: new Response("OK") };
      }
      case "MATCH_STARTED": {
        return {
          response: new Response("OK"),
          jobToComplete: async (): Promise<void> => {
            await this.extendTimeline(request, neatQueueConfig);
            await this.matchStartedJob(request, neatQueueConfig);
            await this.saveQueueState(request, neatQueueConfig);
          },
        };
      }
      case "TEAMS_CREATED": {
        return {
          response: new Response("OK"),
          jobToComplete: async (): Promise<void> => {
            await this.extendTimeline(request, neatQueueConfig);
            await this.teamsCreatedJob(request, neatQueueConfig);
            await this.saveQueueState(request, neatQueueConfig);
          },
        };
      }
      case "SUBSTITUTION": {
        return {
          response: new Response("OK"),
          jobToComplete: async (): Promise<void> => {
            await this.extendTimeline(request, neatQueueConfig);
            await this.substitutionJob(request, neatQueueConfig);
            await this.saveQueueState(request, neatQueueConfig);
          },
        };
      }
      case "MATCH_COMPLETED": {
        return {
          response: new Response("OK"),
          jobToComplete: async () => this.matchCompletedJob(request, neatQueueConfig),
        };
      }
      default: {
        this.logService.warn("Unknown action", new Map([["request", request]]));

        // whilst we could return proper status here, NeatQueue isn't concerned with it
        return { response: new Response("OK") };
      }
    }
  }

  async handleRetry({
    errorEmbed,
    guildId,
    message,
    interaction,
  }: {
    errorEmbed: EndUserError;
    guildId: string;
  } & (
    | {
        message: APIMessage;
        interaction?: never;
      }
    | {
        interaction: APIApplicationCommandInteraction | APIMessageComponentButtonInteraction;
        message?: never;
      }
  )): Promise<void> {
    const { discordService, haloService, logService } = this;
    const channelId = message != null ? message.channel_id : interaction.channel.id;
    const messageId = message != null ? message.id : "message" in interaction ? interaction.message.id : interaction.id;
    let postedSeriesOverviewEmbed: SeriesOverviewEmbedOutput | undefined;

    try {
      const channel = await discordService.getChannel(channelId);

      if (
        channel.type !== ChannelType.GuildText &&
        channel.type !== ChannelType.PublicThread &&
        channel.type !== ChannelType.GuildAnnouncement &&
        channel.type !== ChannelType.AnnouncementThread
      ) {
        logService.warn("Expected channel for retry", new Map([["channel", channel.id]]));
        return;
      }

      const queueChannel = Preconditions.checkExists(
        errorEmbed.data["Channel"]?.substring(2, errorEmbed.data["Channel"].length - 1),
        "expected queue channel",
      );
      const queue = parseInt(Preconditions.checkExists(errorEmbed.data["Queue"], "expected queue number"), 10);
      const startedTimestamp =
        errorEmbed.data["Started"] != null
          ? discordService.getDateFromTimestamp(errorEmbed.data["Started"])
          : sub(new Date(), { hours: 6 });
      const completedTimestamp = discordService.getDateFromTimestamp(
        Preconditions.checkExists(errorEmbed.data["Completed"], "expected Completed timestamp"),
      );
      const substitutions =
        errorEmbed.data["Substitutions"]
          ?.split(", ")
          .map((substitution) => {
            const match = /<@(\d+)> subbed in for <@(\d+)> on (.+)/.exec(substitution);
            if (match == null) {
              logService.warn("Failed to parse substitution", new Map([["substitution", substitution]]));
              return null;
            }
            const [, playerInId, playerOutId, date] = match;
            return {
              playerInId: Preconditions.checkExists(playerInId, "expected playerInId for substitution"),
              playerOutId: Preconditions.checkExists(playerOutId, "expected playerOutId for substitution"),
              date: discordService.getDateFromTimestamp(
                Preconditions.checkExists(date, "expected date for substitution"),
              ),
            };
          })
          .filter((substitution) => substitution !== null)
          .reverse() ?? [];

      const queueMessage = await discordService.getTeamsFromQueueResult(guildId, queueChannel, queue);
      const series: MatchStats[] = [];
      const teams: MatchPlayer[][] = queueMessage.teams.map((team) =>
        team.players.map((player) => ({
          id: player.user.id,
          username: player.user.username,
          globalName: player.user.global_name,
          guildNickname: player.nick ?? null,
        })),
      );
      let endDateTime = completedTimestamp;
      const substitutionsEmbed: SeriesOverviewEmbedSubstitution[] = [];
      for (const substitution of substitutions) {
        const { playerInId, playerOutId, date: startDateTime } = substitution;
        try {
          const data = await haloService.getSeriesFromDiscordQueue({
            teams,
            startDateTime,
            endDateTime,
          });
          series.unshift(...data);
          endDateTime = startDateTime;

          for (const team of teams) {
            const playerIndex = team.findIndex((player) => player.id === playerOutId);
            const users = await discordService.getUsers(guildId, [playerInId]);
            const member = Preconditions.checkExists(users[0], "expected user for substitution");

            if (playerIndex !== -1) {
              team[playerIndex] = {
                id: playerInId,
                username: member.user.username,
                globalName: member.user.global_name,
                guildNickname: member.nick ?? null,
              };
              const teamIndex = queueMessage.teams.findIndex((t) => t.players.some((p) => p.user.id === playerOutId));
              substitutionsEmbed.push({
                playerIn: playerInId,
                playerOut: playerOutId,
                team: queueMessage.teams[teamIndex]?.name ?? getTeamName(teamIndex),
                date: startDateTime,
              });
              break;
            }
          }
        } catch (error) {
          this.logService.error(error, new Map([["reason", "Failed to process substitution"]]));
          if (series.length === 0) {
            throw error;
          }
        }
      }

      try {
        const startData = await haloService.getSeriesFromDiscordQueue({
          teams,
          startDateTime: startedTimestamp,
          endDateTime,
        });
        series.unshift(...startData);
      } catch (error) {
        this.logService.error(error, new Map([["reason", "Failed to get series data from Discord queue"]]));
        if (series.length === 0) {
          throw error;
        }
      }

      const locale = await discordService.getGuildPreferredLocale(guildId);

      const seriesOverviewEmbed = await this.getSeriesOverviewEmbed({
        guildId,
        channelId: queueMessage.message.channel_id,
        messageId: queueMessage.message.id,
        queue,
        series,
        finalTeams: queueMessage.teams.map((team) => ({
          name: team.name,
          playerIds: team.players.map((player) => player.user.id),
        })),
        substitutions: substitutionsEmbed,
        locale,
      });
      postedSeriesOverviewEmbed = seriesOverviewEmbed;

      let threadId = channelId;
      const data: RESTPostAPIChannelMessageJSONBody = {
        content: "",
        embeds: seriesOverviewEmbed.embeds,
        components: seriesOverviewEmbed.components,
      };
      if (message != null) {
        await discordService.editMessage(channelId, message.id, data);
      } else {
        await discordService.updateDeferredReply(interaction.token, data);
      }

      await this.cacheDiscordSeriesStats(guildId, queue, series, locale);

      if (channel.type !== ChannelType.PublicThread && channel.type !== ChannelType.AnnouncementThread) {
        threadId = await this.startSeriesStatsThread(channelId, messageId, queue, series, locale);
      } else {
        await discordService.trySetThreadName(
          channelId,
          getSeriesStatsThreadName(queue, getDiscordSeriesScore(series, haloService, locale, true)),
          channel.name,
        );
      }

      await this.postSeriesDetailsToChannelWithPermissionCheck(threadId, guildId, series, locale);
    } catch (error) {
      if (error instanceof EndUserError) {
        if (error.handled) {
          this.logService.info("Handled end user error during retry", new Map([["error", error.message]]));
        } else {
          this.logService.error(error, new Map([["reason", "Unhandled end user error during retry"]]));
        }

        error.appendData({
          ...errorEmbed.data,
        });
        const data = this.getRetryFailureMessage(error, postedSeriesOverviewEmbed);
        if (message != null) {
          await discordService.editMessage(channelId, messageId, data);
        } else {
          await discordService.updateDeferredReply(interaction.token, data);
        }
        return;
      }

      this.logService.error(error, new Map([["reason", "Unhandled error during retry"]]));
      const endUserError = new EndUserError("An unexpected error occurred while retrying the neat queue job", {
        actions: ["retry"],
      });
      endUserError.appendData({
        ...errorEmbed.data,
      });

      const data = this.getRetryFailureMessage(endUserError, postedSeriesOverviewEmbed);
      if (message != null) {
        await discordService.editMessage(channelId, messageId, data);
      } else {
        await discordService.updateDeferredReply(interaction.token, data);
      }
    }
  }

  private getRetryFailureMessage(
    error: EndUserError,
    seriesOverviewEmbed: SeriesOverviewEmbedOutput | undefined,
  ): RESTPostAPIChannelMessageJSONBody {
    return {
      embeds: [...(seriesOverviewEmbed?.embeds ?? []).slice(-(DISCORD_MAX_EMBEDS - 1)), error.discordEmbed],
      components: [...(seriesOverviewEmbed?.components ?? []), ...error.discordActions],
    };
  }

  private async startSeriesStatsThread(
    channelId: string,
    messageId: string,
    queue: number,
    series: MatchStats[],
    locale: string,
  ): Promise<string> {
    const { discordService, haloService } = this;

    try {
      const thread = await discordService.startThreadFromMessage(
        channelId,
        messageId,
        getSeriesStatsThreadName(queue, getDiscordSeriesScore(series, haloService, locale, true)),
      );
      return thread.id;
    } catch (error) {
      throw (
        toMissingPermissionsError(error, {
          action: "create a thread for the series stats",
          permissions: [discordService.permissionToString(PermissionFlagsBits.CreatePublicThreads)],
        }) ?? error
      );
    }
  }

  private async postSeriesDetailsToChannelWithPermissionCheck(
    channelId: string,
    guildId: string,
    series: MatchStats[],
    locale: string,
  ): Promise<void> {
    const { discordService } = this;

    try {
      await this.postSeriesDetailsToChannel(channelId, guildId, series, locale);
    } catch (error) {
      throw (
        toMissingPermissionsError(error, {
          action: "post the series stats",
          permissions: [
            discordService.permissionToString(PermissionFlagsBits.SendMessages),
            discordService.permissionToString(PermissionFlagsBits.SendMessagesInThreads),
          ],
        }) ?? error
      );
    }
  }

  async updatePlayersEmbed(guildId: string, channelId: string, messageId: string): Promise<void> {
    try {
      const [config, kvList] = await Promise.all([
        this.databaseService.getGuildConfig(guildId),
        this.env.APP_DATA.list<null>({
          prefix: `neatqueue:${guildId}:`,
        }),
      ]);
      const key = kvList.keys.find((kv) => kv.name.endsWith(`:${channelId}`));
      if (!key) {
        throw new Error("Unable to update players embed, no key found for channel");
      }

      const timeline = await this.env.APP_DATA.get<NeatQueueTimelineEvent[]>(key.name, {
        type: "json",
      });
      if (!Array.isArray(timeline)) {
        throw new Error("Unable to update players embed, timeline is not an array");
      }

      const matchStartedEvent = timeline.find((event) => event.event.action === "MATCH_STARTED");
      if (!matchStartedEvent) {
        throw new Error("Unable to update players embed, no match started event found in timeline");
      }

      const request = matchStartedEvent.event as NeatQueueMatchStartedRequest;
      const playersPostMessage = await this.getPlayersPostMessage(config, request.players);
      if (!playersPostMessage) {
        throw new Error("Unable to update players embed, no players found in match started event");
      }

      await this.discordService.editMessage(channelId, messageId, playersPostMessage);
    } catch (error) {
      this.logService.error(error, new Map([["reason", "Failed to update players embed"]]));
    }
  }

  private async findNeatQueueConfig(
    body: NeatQueueRequest,
    authorization: string,
  ): Promise<NeatQueueConfigRow | undefined> {
    const hashedKey = this.hashAuthorizationKey(authorization, body.guild);
    const [neatQueueConfig] = await this.databaseService.findNeatQueueConfig({
      GuildId: body.guild,
      WebhookSecret: hashedKey,
    });

    return neatQueueConfig;
  }

  private async matchStartedJob(
    request: NeatQueueMatchStartedRequest,
    neatQueueConfig: NeatQueueConfigRow,
  ): Promise<void> {
    const { databaseService, discordService, logService } = this;
    const insufficientPermissionsError = new Error("Insufficient permissions to post in the channel");

    try {
      const guildConfig = await databaseService.getGuildConfig(request.guild);
      if (
        guildConfig.NeatQueueInformerPlayerConnections !== "Y" &&
        guildConfig.NeatQueueInformerMapsPost === MapsPostType.OFF
      ) {
        logService.debug("Player connections are disabled and map posts are turned off, skipping players post message");
        return;
      }

      const [guild, channel] = await Promise.all([
        discordService.getGuild(request.guild),
        discordService.getChannel(request.channel),
      ]);
      const appInGuild = await discordService.getGuildMember(request.guild, this.env.DISCORD_APP_ID);
      const permissions = discordService.hasPermissions(guild, channel, appInGuild, [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
      ]);
      if (!permissions.hasAll) {
        throw insufficientPermissionsError;
      }

      const { associationData, embedData } = await this.fetchPlayersAssociationData(request.players);
      await this.storePlayersAssociationData(request, neatQueueConfig, associationData);

      if (guildConfig.NeatQueueInformerPlayerConnections === "Y") {
        const playersPostMessage = await this.getPlayersPostMessage(guildConfig, request.players, embedData);
        if (playersPostMessage) {
          const message = await discordService.createMessage(request.channel, playersPostMessage);
          await this.storePlayersMessageId(request, neatQueueConfig, message.id);
        }
      }

      if (guildConfig.NeatQueueInformerMapsPost === MapsPostType.AUTO) {
        const configuredMapOpts = {
          playlist: guildConfig.NeatQueueInformerMapsPlaylist,
          format: guildConfig.NeatQueueInformerMapsFormat,
          count: guildConfig.NeatQueueInformerMapsCount,
        };
        const availableModes = await this.haloService.getMapModesForPlaylist(configuredMapOpts.playlist);
        const mapOpts = {
          ...configuredMapOpts,
          format: normalizeMapsFormat(configuredMapOpts.format, availableModes),
        };
        const maps = await this.haloService.generateMaps(mapOpts);
        const autoQueueNumber = await this.getAutoQueueNumberForMaps(request.guild, request.channel);
        const embed = new MapsEmbed(
          { discordService },
          {
            userId: NEAT_QUEUE_BOT_USER_ID,
            maps,
            availableModes,
            ...mapOpts,
            autoQueueNumber: autoQueueNumber ?? undefined,
          },
        );
        await discordService.createMessage(request.channel, embed.toMessageData());
      } else if (
        guildConfig.NeatQueueInformerMapsPost === MapsPostType.BUTTON &&
        guildConfig.NeatQueueInformerPlayerConnections !== "Y"
      ) {
        await discordService.createMessage(request.channel, {
          components: [
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.Button,
                  style: ButtonStyle.Secondary,
                  label: "Maps",
                  custom_id: "btn_maps_initiate", // TODO: work out how to share with connect command that doesn't create circular dependency
                  emoji: {
                    name: "🗺️",
                  },
                },
              ],
            },
          ],
        });
      }
    } catch (error) {
      logService.warn(error, new Map([["reason", "Failed to post players message or maps button"]]));

      if ((error instanceof DiscordError && error.restError.code === 50001) || error === insufficientPermissionsError) {
        await databaseService.updateGuildConfig(request.guild, {
          NeatQueueInformerPlayerConnections: "N",
          NeatQueueInformerMapsPost: MapsPostType.OFF,
        });
      }
    }
  }

  private async getAutoQueueNumberForMaps(guildId: string, channelId: string): Promise<number | undefined> {
    try {
      const teams = await this.discordService.getTeamsFromQueueChannel(guildId, channelId);
      return teams?.queue;
    } catch (error) {
      this.logService.warn(
        error,
        new Map([
          ["guildId", guildId],
          ["channelId", channelId],
          ["reason", "Failed to resolve queue number for AUTO maps message"],
        ]),
      );
      return undefined;
    }
  }

  private async teamsCreatedJob(
    request: NeatQueueTeamsCreatedRequest,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _neatQueueConfig: NeatQueueConfigRow,
  ): Promise<void> {
    await Promise.all([this.autoStartLiveTracking(request), this.buildAndNudgeSeriesContext(request)]);
  }

  private async autoStartLiveTracking(request: NeatQueueTeamsCreatedRequest): Promise<void> {
    const { databaseService, discordService, logService } = this;
    try {
      const guildConfig = await databaseService.getGuildConfig(request.guild);
      if (guildConfig.NeatQueueInformerLiveTracking !== "Y") {
        logService.debug("Live tracking is disabled for this guild, skipping auto-start");
        return;
      }

      const [guild, channel] = await Promise.all([
        discordService.getGuild(request.guild),
        discordService.getChannel(request.channel),
      ]);

      const appInGuild = await discordService.getGuildMember(request.guild, this.env.DISCORD_APP_ID);
      const permissions = discordService.hasPermissions(guild, channel, appInGuild, [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
      ]);
      if (!permissions.hasAll) {
        logService.warn(
          "Insufficient permissions to start live tracking, disabling auto-start",
          new Map([
            ["guildId", request.guild],
            ["channelId", request.channel],
            ["missingPermissions", permissions.missing.join(", ")],
          ]),
        );
        await databaseService.updateGuildConfig(request.guild, { NeatQueueInformerLiveTracking: "N" });
        return;
      }

      const playerIds = request.teams.flatMap((players) => players.map((p) => p.id));
      const players = await discordService.getUsers(request.guild, playerIds);
      const teams = request.teams.map((team) => ({
        name: team[0]?.team_name ?? "",
        playerIds: team.map((player) => player.id),
      }));
      const playersRecord = players.reduce<Record<string, APIGuildMember>>((acc, player) => {
        acc[player.user.id] = player;
        return acc;
      }, {});

      const queueState = await this.getQueueState(request.guild, request.match_number);

      const result = await this.liveTrackerService.startTracker({
        userId: this.env.DISCORD_APP_ID,
        guildId: request.guild,
        channelId: request.channel,
        queueNumber: request.match_number,
        players: playersRecord,
        teams,
        queueStartTime: new Date().toISOString(),
        playersAssociationData: queueState.playersAssociationData,
      });

      if (isSuccessResponse(result)) {
        logService.info(
          `Auto-started live tracker for queue ${request.match_number.toString()}`,
          new Map([
            ["guildId", request.guild],
            ["channelId", request.channel],
            ["queueNumber", result.state.queueNumber.toString()],
          ]),
        );
      } else {
        logService.warn(
          `Failed to start live tracker for queue ${request.match_number.toString()}`,
          new Map([
            ["guildId", request.guild],
            ["channelId", request.channel],
            ["queueNumber", request.match_number.toString()],
          ]),
        );
      }
    } catch (error) {
      logService.warn(
        "Failed to auto-start live tracking",
        new Map([
          ["guildId", request.guild],
          ["channelId", request.channel],
          ["queueNumber", request.match_number.toString()],
          ["error", String(error)],
        ]),
      );
    }
  }

  private async buildAndNudgeSeriesContext(request: NeatQueueTeamsCreatedRequest): Promise<void> {
    try {
      const queueState = await this.getQueueState(request.guild, request.match_number);

      try {
        const { associationData } = await this.fetchPlayersAssociationData(request.teams.flat());
        queueState.playersAssociationData = { ...associationData, ...queueState.playersAssociationData };
      } catch (fetchError) {
        this.logService.warn(
          "Failed to fetch player association data for series context, proceeding with existing data",
          new Map([
            ["guildId", request.guild],
            ["queueNumber", request.match_number.toString()],
            ["error", String(fetchError)],
          ]),
        );
      }

      const { title, guildIconUrl } = await this.fetchGuildDisplayInfo(request.guild);

      const seriesTeams: SeriesTeam[] = request.teams.map((team, teamIndex) => ({
        id: teamIndex,
        name: getConfiguredTeamName(team[0]?.team_name, teamIndex),
        players: team.map((player) =>
          this.buildSeriesPlayer(queueState.playersAssociationData[player.id], player.id, player.name),
        ),
      }));
      const searchStartTime = this.resolveSeriesSearchStartTime(request);
      let plannedMaps: SeriesStartedPayload["plannedMaps"];
      try {
        plannedMaps = await this.liveTrackerService.getPlannedMapsForQueue(request.guild, request.match_number);
      } catch (error) {
        this.logService.warn("Failed to load planned maps for series start nudge", new Map([["error", String(error)]]));
      }
      const seriesContext: SeriesStartedPayload = {
        type: "started",
        queue: { guildId: request.guild, queueNumber: request.match_number },
        title,
        subtitle: `Queue #${request.match_number.toString()}`,
        guildIconUrl,
        startedAt: new Date().toISOString(),
        ...(searchStartTime != null ? { searchStartTime } : {}),
        teams: seriesTeams,
        ...(plannedMaps != null ? { plannedMaps } : {}),
      };
      queueState.seriesContext = seriesContext;
      this.setQueueState(request.guild, request.match_number, queueState);
      const allPlayerXuids = await this.extractXuidsWithFallback(queueState.playersAssociationData);
      const expectedPlayerCount = request.teams.flat().length;
      this.logService.debug(
        "buildAndNudgeSeriesContext: resolved player xuids for series start nudge",
        new Map([
          ["guildId", request.guild],
          ["queueNumber", request.match_number.toString()],
          ["expectedPlayerCount", expectedPlayerCount.toString()],
          ["resolvedXuidCount", allPlayerXuids.length.toString()],
        ]),
      );
      if (allPlayerXuids.length === 0 && expectedPlayerCount > 0) {
        this.logService.warn(
          "buildAndNudgeSeriesContext: resolved zero player xuids, no individual trackers will be nudged for series start",
          new Map([
            ["guildId", request.guild],
            ["queueNumber", request.match_number.toString()],
          ]),
        );
      }
      await this.individualTrackerService.nudgeTrackers(allPlayerXuids, seriesContext);
    } catch (error) {
      this.logService.warn(
        "Failed to nudge individual trackers for queue start",
        new Map([
          ["guildId", request.guild],
          ["queueNumber", request.match_number.toString()],
          ["error", String(error)],
        ]),
      );
    }
  }

  async nudgePlannedMaps(
    guildId: string,
    queueNumber: number,
    maps: SeriesStartedPayload["plannedMaps"],
  ): Promise<void> {
    try {
      const state = await this.getQueueState(guildId, queueNumber);
      if (state.seriesContext == null) {
        return;
      }
      const xuids = new Set<string>();
      const discordIdsMissingXuids = new Set<string>();
      for (const team of state.seriesContext.teams) {
        for (const player of team.players) {
          const xuid =
            player.xboxId ?? (player.discordId != null ? state.playersAssociationData[player.discordId]?.xboxId : null);
          if (xuid != null) {
            xuids.add(xuid);
          } else if (player.discordId != null) {
            discordIdsMissingXuids.add(player.discordId);
          }
        }
      }
      const fallbackXuids = await Promise.all(
        [...discordIdsMissingXuids].map(async (discordId) => this.findActiveXboxIdentityXuid(discordId)),
      );
      for (const fallbackXuid of fallbackXuids) {
        if (fallbackXuid != null) {
          xuids.add(fallbackXuid);
        }
      }
      await this.individualTrackerService.nudgeTrackers([...xuids], { type: "maps-updated", maps: maps ?? [] });
    } catch (error) {
      this.logService.warn("Failed to nudge individual trackers for planned maps", new Map([["error", String(error)]]));
    }
  }

  async findActiveSeriesForPlayer(xuid: string, gamertag: string): Promise<ActiveSeriesForPlayer | null> {
    const stateKeys = await this.listQueueStateKeys();
    let latest: ActiveSeriesForPlayer | null = null;

    for (const stateKey of stateKeys) {
      const candidate = await this.getActiveSeriesCandidate(stateKey, xuid, gamertag);
      if (candidate == null) {
        continue;
      }

      if (latest == null || (candidate.seriesContext.startedAt ?? "") > (latest.seriesContext.startedAt ?? "")) {
        latest = candidate;
      }
    }

    return latest;
  }

  async listActiveSeries(): Promise<ActiveSeriesForObserver[]> {
    const stateKeys = await this.listQueueStateKeys();
    const candidates: ActiveSeriesForObserver[] = [];

    for (const stateKey of stateKeys) {
      const candidate = await this.getActiveSeriesFromKey(stateKey);
      if (candidate == null) {
        continue;
      }

      const snapshot = await this.liveTrackerService.getObserverSnapshot(candidate.guildId, candidate.queueNumber);
      if (snapshot != null) {
        if (snapshot.guildId !== candidate.guildId || snapshot.queueNumber !== candidate.queueNumber) {
          throw new Error("Live tracker snapshot does not match the discovered queue");
        }
        candidates.push({ ...candidate, snapshot });
      }
    }

    return candidates;
  }

  async findActiveSeriesForObserver(guildId: string, queueNumber: number): Promise<ActiveSeriesForObserver | null> {
    const parsed = await this.getActiveSeriesStateFromKey(this.getQueueStateKey(guildId, queueNumber));
    if (parsed == null) {
      return null;
    }

    const snapshot = await this.liveTrackerService.getObserverSnapshot(guildId, queueNumber);
    if (snapshot == null) {
      return null;
    }
    if (snapshot.guildId !== guildId || snapshot.queueNumber !== queueNumber) {
      throw new Error("Live tracker snapshot does not match the discovered queue");
    }
    return { ...parsed.candidate, snapshot };
  }

  private async listQueueStateKeys(): Promise<string[]> {
    const names: string[] = [];
    let cursor: string | undefined;

    do {
      const result = await this.env.APP_DATA.list({
        prefix: "neatqueue:state:",
        ...(cursor !== undefined ? { cursor } : {}),
      });
      names.push(...result.keys.map((key) => key.name));
      cursor = result.list_complete ? undefined : result.cursor;
    } while (cursor !== undefined);

    return names;
  }

  private async getActiveSeriesCandidate(
    stateKey: string,
    xuid: string,
    gamertag: string,
  ): Promise<ActiveSeriesForPlayer | null> {
    const parsed = await this.getActiveSeriesStateFromKey(stateKey);
    if (parsed == null || !this.isPlayerInAssociationData(parsed.state.playersAssociationData, xuid, gamertag)) {
      return null;
    }

    return parsed.candidate;
  }

  private async getActiveSeriesFromKey(stateKey: string): Promise<ActiveSeriesForPlayer | null> {
    const parsed = await this.getActiveSeriesStateFromKey(stateKey);
    return parsed?.candidate ?? null;
  }

  private async getActiveSeriesStateFromKey(
    stateKey: string,
  ): Promise<{ candidate: ActiveSeriesForPlayer; state: NeatQueueState } | null> {
    const [, , guildId, queueNumber] = stateKey.split(":");
    if (guildId == null || guildId === "" || queueNumber == null || !/^\d+$/.test(queueNumber)) {
      return null;
    }

    const state = await this.env.APP_DATA.get<NeatQueueState>(stateKey, { type: "json" });
    if (state?.seriesContext == null) {
      return null;
    }

    return { candidate: { guildId, queueNumber: Number(queueNumber), seriesContext: state.seriesContext }, state };
  }

  private isPlayerInAssociationData(
    playersAssociationData: Record<string, PlayerAssociationData>,
    xuid: string,
    gamertag: string,
  ): boolean {
    const normalizedGamertag = gamertag.toLowerCase();
    return Object.values(playersAssociationData).some(
      (player) => player.xboxId === xuid || player.gamertag?.toLowerCase() === normalizedGamertag,
    );
  }

  private resolveSeriesSearchStartTime(request: NeatQueueTeamsCreatedRequest): string | undefined {
    const validTimestamps = request.teams
      .flatMap((team) => team.map((player) => player.timestamp))
      .map((value) => value.trim())
      .filter((value) => value !== "")
      .map((value) => Date.parse(value))
      .filter((value) => !Number.isNaN(value));

    if (validTimestamps.length > 0) {
      return new Date(Math.min(...validTimestamps)).toISOString();
    }

    return undefined;
  }

  private async fetchGuildDisplayInfo(guildId: string): Promise<{ title: string; guildIconUrl: string | null }> {
    try {
      const guild = await this.discordService.getGuild(guildId);
      return { title: guild.name, guildIconUrl: this.discordService.getGuildIconUrl(guild.id, guild.icon ?? null) };
    } catch (error) {
      this.logService.warn(
        "Failed to fetch guild info for series context, using fallback title",
        new Map([
          ["guildId", guildId],
          ["error", String(error)],
        ]),
      );
      return { title: guildId, guildIconUrl: null };
    }
  }

  private async substitutionJob(
    request: NeatQueueSubstitutionRequest,
    neatQueueConfig: NeatQueueConfigRow,
  ): Promise<void> {
    const matchNumber = request.match_number;
    if (matchNumber == null) {
      this.logService.debug("No match number in substitution request, skipping live tracker update");
      return;
    }

    const state = await this.loadSubstitutionState(request, neatQueueConfig, matchNumber);
    if (state == null) {
      await this.updatePlayersEmbedForSubstitution(request, neatQueueConfig);
      return;
    }

    await Promise.all([
      this.updateLiveTrackerForSubstitution(request, matchNumber, state),
      this.nudgeIndividualTrackersForSubstitution(request, neatQueueConfig, matchNumber, state),
    ]);

    await this.updatePlayersEmbedForSubstitution(request, neatQueueConfig);
  }

  private async loadSubstitutionState(
    request: NeatQueueSubstitutionRequest,
    neatQueueConfig: NeatQueueConfigRow,
    matchNumber: number,
  ): Promise<NeatQueueState | null> {
    try {
      const state = await this.getQueueState(neatQueueConfig.GuildId, matchNumber);
      const { associationData } = await this.fetchPlayersAssociationData([request.player_subbed_in]);
      state.playersAssociationData = { ...state.playersAssociationData, ...associationData };
      this.setQueueState(neatQueueConfig.GuildId, matchNumber, state);
      return state;
    } catch (error) {
      this.logService.warn(
        "Failed to load substitution state",
        new Map([
          ["guildId", request.guild],
          ["channelId", request.channel],
          ["error", String(error)],
        ]),
      );
      return null;
    }
  }

  private async updateLiveTrackerForSubstitution(
    request: NeatQueueSubstitutionRequest,
    matchNumber: number,
    state: NeatQueueState,
  ): Promise<void> {
    const context = { userId: "", guildId: request.guild, channelId: request.channel, queueNumber: matchNumber };
    try {
      let liveTrackerActive = false;
      try {
        const statusResult = await this.liveTrackerService.getTrackerStatus(context);
        liveTrackerActive = statusResult?.state.status === "active" || statusResult?.state.status === "paused";
      } catch {
        // tracker not found or errored
      }
      if (!liveTrackerActive) {
        this.logService.debug("Live tracker not found or inactive, skipping substitution update");
        return;
      }
      const substitutionResult = await this.liveTrackerService.recordSubstitution({
        context,
        playerOutId: request.player_subbed_out.id,
        playerInId: request.player_subbed_in.id,
        playerAssociationData: Preconditions.checkExists(state.playersAssociationData[request.player_subbed_in.id]),
      });
      if (isSuccessResponse(substitutionResult)) {
        this.logService.info(
          `Updated live tracker with substitution for queue ${matchNumber.toString()}`,
          new Map([
            ["guildId", request.guild],
            ["channelId", request.channel],
            ["playerOut", substitutionResult.substitution.playerOutId],
            ["playerIn", substitutionResult.substitution.playerInId],
          ]),
        );
      }
    } catch (error) {
      this.logService.warn(
        "Failed to update live tracker with substitution",
        new Map([
          ["guildId", request.guild],
          ["channelId", request.channel],
          ["error", String(error)],
        ]),
      );
    }
  }

  private async nudgeIndividualTrackersForSubstitution(
    request: NeatQueueSubstitutionRequest,
    neatQueueConfig: NeatQueueConfigRow,
    matchNumber: number,
    state: NeatQueueState,
  ): Promise<void> {
    if (state.seriesContext == null) {
      return;
    }
    try {
      const subInAssoc = state.playersAssociationData[request.player_subbed_in.id];

      const rosters = state.seriesContext.teams.map((team) => [...team.players]);
      const { teamIndex: teamId } = applyRosterSubstitution(rosters, {
        playerOutId: request.player_subbed_out.id,
        playerInId: request.player_subbed_in.id,
        getId: (player) => player.discordId,
        createPlayerIn: () =>
          this.buildSeriesPlayer(subInAssoc, request.player_subbed_in.id, request.player_subbed_in.name),
      });

      const updatedTeams = state.seriesContext.teams.map((team, teamIndex) => ({
        ...team,
        id: teamIndex,
        players: rosters[teamIndex] ?? team.players,
      }));

      const playerOut = this.buildSeriesPlayer(
        state.playersAssociationData[request.player_subbed_out.id],
        request.player_subbed_out.id,
        request.player_subbed_out.name,
      );
      const playerIn = this.buildSeriesPlayer(subInAssoc, request.player_subbed_in.id, request.player_subbed_in.name);

      if (teamId < 0) {
        this.logService.warn(
          "Failed to locate substitution team in series context",
          new Map([
            ["guildId", request.guild],
            ["queueNumber", matchNumber.toString()],
            ["playerOutId", request.player_subbed_out.id],
            ["playerInId", request.player_subbed_in.id],
          ]),
        );
        return;
      }

      const updatedContext: SeriesStartedPayload = { ...state.seriesContext, teams: updatedTeams };

      // Save original teams before updating state for xuid collection
      const originalTeams = state.seriesContext.teams;

      state.seriesContext = updatedContext;
      this.setQueueState(neatQueueConfig.GuildId, matchNumber, state);

      // Send substitution event to all players in the series
      const substitutionPayload = { type: "substituted" as const, teamId, playerOut, playerIn };

      const resolvePlayerXuid = (player: SeriesPlayer): string | null => {
        if (player.xboxId != null) {
          return player.xboxId;
        }

        if (player.discordId == null) {
          return null;
        }

        return state.playersAssociationData[player.discordId]?.xboxId ?? null;
      };

      // Collect all XUIDs from both original and updated teams to get both subbed-out and subbed-in players
      const playerXuidSet = new Set<string>();
      const discordIdsMissingXuids = new Set<string>();

      // Add XUIDs from original teams (includes player being subbed out)
      for (const team of originalTeams) {
        for (const player of team.players) {
          const xuid = resolvePlayerXuid(player);
          if (xuid != null) {
            playerXuidSet.add(xuid);
          } else if (player.discordId != null) {
            discordIdsMissingXuids.add(player.discordId);
          }
        }
      }

      // Add XUIDs from updated teams (includes player being subbed in)
      for (const team of updatedTeams) {
        for (const player of team.players) {
          const xuid = resolvePlayerXuid(player);
          if (xuid != null) {
            playerXuidSet.add(xuid);
          } else if (player.discordId != null) {
            discordIdsMissingXuids.add(player.discordId);
          }
        }
      }
      const fallbackXuids = await Promise.all(
        [...discordIdsMissingXuids].map(async (discordId) => this.findActiveXboxIdentityXuid(discordId)),
      );
      for (const fallbackXuid of fallbackXuids) {
        if (fallbackXuid != null) {
          playerXuidSet.add(fallbackXuid);
        }
      }

      this.logService.debug(
        "nudgeIndividualTrackersForSubstitution: resolved player xuids for substitution nudge",
        new Map([
          ["guildId", request.guild],
          ["queueNumber", matchNumber.toString()],
          ["resolvedXuidCount", playerXuidSet.size.toString()],
        ]),
      );

      if (playerXuidSet.size > 0) {
        try {
          await this.individualTrackerService.nudgeTrackers(Array.from(playerXuidSet), substitutionPayload);
          const playerInXuid =
            resolvePlayerXuid(playerIn) ??
            (playerIn.discordId != null ? await this.findActiveXboxIdentityXuid(playerIn.discordId) : null);
          const plannedMaps = await this.liveTrackerService.getPlannedMapsForQueue(request.guild, matchNumber);
          if (playerInXuid !== null) {
            await this.individualTrackerService.nudgeTrackers([playerInXuid], {
              type: "maps-updated",
              maps: plannedMaps,
            });
          }
        } catch (error: unknown) {
          this.logService.warn(
            "Failed to nudge individual trackers for substitution",
            new Map([
              ["guildId", request.guild],
              ["queueNumber", matchNumber.toString()],
              ["error", String(error)],
            ]),
          );
        }
      } else {
        this.logService.warn(
          "nudgeIndividualTrackersForSubstitution: resolved zero player xuids, no individual trackers will be nudged for substitution",
          new Map([
            ["guildId", request.guild],
            ["queueNumber", matchNumber.toString()],
          ]),
        );
      }
    } catch (nudgeError) {
      this.logService.warn(
        "Failed to nudge individual trackers for substitution",
        new Map([
          ["guildId", request.guild],
          ["queueNumber", matchNumber.toString()],
          ["error", String(nudgeError)],
        ]),
      );
    }
  }

  private async updatePlayersEmbedForSubstitution(
    request: NeatQueueSubstitutionRequest,
    neatQueueConfig: NeatQueueConfigRow,
  ): Promise<void> {
    const { databaseService, discordService, logService } = this;

    try {
      const guildConfig = await databaseService.getGuildConfig(request.guild);
      if (guildConfig.NeatQueueInformerPlayerConnections !== "Y") {
        logService.debug("Player connections are disabled, skipping players embed update");
        return;
      }

      const oldMessageId = await this.getPlayersMessageId(request, neatQueueConfig);
      if (oldMessageId == null) {
        logService.debug("No players message ID found, skipping players embed update");
        return;
      }

      const currentPlayers = await this.getCurrentPlayersFromTimeline(request, neatQueueConfig);
      if (currentPlayers == null) {
        logService.warn("Could not determine current players from timeline");
        return;
      }

      const playersPostMessage = await this.getPlayersPostMessage(guildConfig, currentPlayers);
      if (!playersPostMessage) {
        logService.debug("No players post message generated, skipping players embed update");
        return;
      }

      const newMessage = await discordService.createMessage(request.channel, playersPostMessage);
      await this.storePlayersMessageId(request, neatQueueConfig, newMessage.id);

      try {
        await discordService.deleteMessage(request.channel, oldMessageId, "Updating players list after substitution");
      } catch (error) {
        logService.warn(
          error,
          new Map([
            ["reason", "Failed to delete old players message"],
            ["messageId", oldMessageId],
          ]),
        );
      }

      logService.info(
        "Updated players embed after substitution",
        new Map([
          ["guildId", request.guild],
          ["channelId", request.channel],
          ["oldMessageId", oldMessageId],
          ["newMessageId", newMessage.id],
        ]),
      );
    } catch (error) {
      logService.warn(error, new Map([["reason", "Failed to update players embed for substitution"]]));

      if (error instanceof DiscordError && error.restError.code === 50001) {
        await databaseService.updateGuildConfig(request.guild, {
          NeatQueueInformerPlayerConnections: "N",
        });
      }
    }
  }

  private async finishLiveTrackingIfActive(
    request: NeatQueueMatchCompletedRequest,
    expectedStartTime: string | undefined,
    completion?: LiveTrackerCompletion,
    deferUntilDiscovery = false,
    endDateTime?: string,
  ): Promise<void> {
    const { logService } = this;

    if (expectedStartTime == null) {
      return;
    }
    try {
      const context = {
        userId: "", // Not needed for tracker completion
        guildId: request.guild,
        channelId: request.channel,
        queueNumber: request.match_number,
      };

      if (deferUntilDiscovery && completion != null) {
        if (endDateTime == null) {
          throw new Error("A deferred completion requires its original end date time");
        }
        await this.liveTrackerService.deferTrackerCompletion(context, expectedStartTime, completion, endDateTime);
        logService.info(
          `Deferred live tracker completion for queue ${request.match_number.toString()}`,
          new Map([
            ["guildId", request.guild],
            ["channelId", request.channel],
            ["queueNumber", request.match_number.toString()],
          ]),
        );
        return;
      }

      const stopResult = await this.liveTrackerService.stopTracker(context, expectedStartTime, completion);
      if (isSuccessResponse(stopResult)) {
        logService.info(
          `Auto-stopped live tracker for completed queue ${request.match_number.toString()}`,
          new Map([
            ["guildId", request.guild],
            ["channelId", request.channel],
            ["queueNumber", request.match_number.toString()],
          ]),
        );
      }
    } catch (error) {
      logService.warn(
        "Failed to auto-stop live tracking",
        new Map([
          ["guildId", request.guild],
          ["channelId", request.channel],
          ["queueNumber", request.match_number.toString()],
          ["error", String(error)],
        ]),
      );
      // Don't throw - this is cleanup, shouldn't break the main flow
    }
  }

  private async matchCompletedJob(
    request: NeatQueueMatchCompletedRequest,
    neatQueueConfig: NeatQueueConfigRow,
  ): Promise<void> {
    const completionEndDateTime = new Date().toISOString();
    this.logService.info(
      "Starting NeatQueue MATCH_COMPLETED background job",
      new Map([
        ["guildId", request.guild],
        ["channelId", request.channel],
        ["queueNumber", request.match_number.toString()],
        ["postSeriesMode", neatQueueConfig.PostSeriesMode],
      ]),
    );

    let series: MatchStats[] = [];
    let errorOccurred = false;
    let seriesSource = "live-tracker";
    let finalDiscoverySucceeded = false;
    let timelineDiscoverySucceeded = false;
    let timelineDiscoveryIncomplete = false;
    let mainFlowError: Error | null = null;
    let trackerStatus: LiveTrackerStatusResponse | null = null;
    try {
      const timeline = await this.getTimeline(request, neatQueueConfig);
      timeline.push({ timestamp: completionEndDateTime, event: request });

      try {
        trackerStatus = await this.liveTrackerService.getTrackerStatus({
          userId: "",
          guildId: request.guild,
          channelId: request.channel,
          queueNumber: request.match_number,
        });
        const liveTrackerSeries = await this.resolveSeriesFromLiveTracker(
          request,
          trackerStatus,
          completionEndDateTime,
        );
        finalDiscoverySucceeded = liveTrackerSeries != null;
        if (liveTrackerSeries != null && liveTrackerSeries.length > 0) {
          series = liveTrackerSeries;
        } else {
          seriesSource = "timeline";
          const {
            series: timelineSeries,
            knownResultsIncomplete,
            finalSegmentError,
          } = await this.getSeriesDataFromTimeline(timeline, neatQueueConfig);
          series = timelineSeries;
          timelineDiscoveryIncomplete = knownResultsIncomplete;
          timelineDiscoverySucceeded = finalSegmentError == null && !knownResultsIncomplete;
          if (finalSegmentError != null) {
            errorOccurred = true;
            this.logService.warn(
              finalSegmentError,
              new Map([
                ["reason", "Failed to resolve series data for MATCH_COMPLETED"],
                ["guildId", request.guild],
                ["channelId", request.channel],
                ["queueNumber", request.match_number.toString()],
                ["seriesSource", seriesSource],
              ]),
            );
            await this.handlePostSeriesError(neatQueueConfig.PostSeriesMode, {
              request,
              neatQueueConfig,
              handledError: finalSegmentError,
              timeline,
            });
          }
        }
      } catch (error) {
        this.logService.warn(
          error,
          new Map([
            ["reason", "Failed to resolve series data for MATCH_COMPLETED"],
            ["guildId", request.guild],
            ["channelId", request.channel],
            ["queueNumber", request.match_number.toString()],
            ["seriesSource", seriesSource],
          ]),
        );
        errorOccurred = true;

        const handledError = error instanceof Error ? error : new Error(String(error));
        const opts = { request, neatQueueConfig, handledError, timeline };
        await this.handlePostSeriesError(neatQueueConfig.PostSeriesMode, opts);
      }

      await this.postResolvedSeriesData({ request, neatQueueConfig, series, timeline, errorOccurred, seriesSource });
    } catch (error) {
      mainFlowError = error instanceof Error ? error : new Error(String(error));
    }

    const expectedStartTime =
      trackerStatus?.state.status === "active" || trackerStatus?.state.status === "paused"
        ? trackerStatus.state.startTime
        : undefined;
    const seriesMatchIds = series.map((match) => match.MatchId);
    let cleanupError: Error | null = null;
    try {
      await this.runMatchCompletedCleanup(request, neatQueueConfig, seriesMatchIds);
    } catch (error) {
      cleanupError = error instanceof Error ? error : new Error(String(error));
    }
    const completion =
      request.winning_team_index === -1
        ? undefined
        : {
            matchIds: seriesMatchIds,
            knownResultsIncomplete:
              errorOccurred ||
              (trackerStatus?.state.status === "paused" ? !timelineDiscoverySucceeded : !finalDiscoverySucceeded) ||
              timelineDiscoveryIncomplete,
          };
    const deferUntilDiscovery = trackerStatus?.state.status === "active" && !finalDiscoverySucceeded;
    await this.finishLiveTrackingIfActive(
      request,
      expectedStartTime,
      completion,
      deferUntilDiscovery,
      completionEndDateTime,
    );

    if (mainFlowError != null) {
      if (cleanupError != null) {
        this.logService.warn(
          cleanupError,
          new Map([
            ["reason", "MATCH_COMPLETED cleanup failed after primary error"],
            ["guildId", request.guild],
            ["channelId", request.channel],
            ["queueNumber", request.match_number.toString()],
          ]),
        );
      }
      throw mainFlowError;
    }
    if (cleanupError != null) {
      throw cleanupError;
    }

    this.logService.info(
      "Completed NeatQueue MATCH_COMPLETED background job",
      new Map([
        ["guildId", request.guild],
        ["channelId", request.channel],
        ["queueNumber", request.match_number.toString()],
      ]),
    );
  }

  private async postResolvedSeriesData({
    request,
    neatQueueConfig,
    series,
    timeline,
    errorOccurred,
    seriesSource,
  }: {
    request: NeatQueueMatchCompletedRequest;
    neatQueueConfig: NeatQueueConfigRow;
    series: MatchStats[];
    timeline: NeatQueueTimelineEvent[];
    errorOccurred: boolean;
    seriesSource: string;
  }): Promise<void> {
    if (!errorOccurred && series.length > 0) {
      this.logService.info(
        "Resolved series data for MATCH_COMPLETED",
        new Map([
          ["guildId", request.guild],
          ["channelId", request.channel],
          ["queueNumber", request.match_number.toString()],
          ["seriesSource", seriesSource],
          ["seriesMatchCount", series.length.toString()],
        ]),
      );
      this.logService.info(
        "Posting series data and triggering leaderboard persistence",
        new Map([
          ["guildId", request.guild],
          ["channelId", request.channel],
          ["queueNumber", request.match_number.toString()],
          ["postSeriesMode", neatQueueConfig.PostSeriesMode],
          ["seriesMatchCount", series.length.toString()],
        ]),
      );

      const opts = { request, neatQueueConfig, series, timeline };
      await this.handlePostSeriesData(neatQueueConfig.PostSeriesMode, opts);

      this.logService.info(
        "Completed series post flow for MATCH_COMPLETED",
        new Map([
          ["guildId", request.guild],
          ["channelId", request.channel],
          ["queueNumber", request.match_number.toString()],
          ["postSeriesMode", neatQueueConfig.PostSeriesMode],
        ]),
      );
    } else if (!errorOccurred && series.length === 0) {
      this.logService.warn(
        "No series data resolved for MATCH_COMPLETED; leaderboard persistence will not run",
        new Map([
          ["guildId", request.guild],
          ["channelId", request.channel],
          ["queueNumber", request.match_number.toString()],
          ["seriesSource", seriesSource],
        ]),
      );
    }
  }

  private async runMatchCompletedCleanup(
    request: NeatQueueMatchCompletedRequest,
    neatQueueConfig: NeatQueueConfigRow,
    seriesMatchIds: string[],
  ): Promise<void> {
    const completedQueueState = await this.getQueueState(neatQueueConfig.GuildId, request.match_number);
    const allPlayerXuids = await this.extractXuidsWithFallback(completedQueueState.playersAssociationData);

    this.logService.debug(
      "Running MATCH_COMPLETED cleanup tasks",
      new Map([
        ["guildId", request.guild],
        ["queueNumber", request.match_number.toString()],
        ["resolvedXuidCount", allPlayerXuids.length.toString()],
      ]),
    );

    await Promise.all([
      this.nudgeIndividualTrackersForMatchCompletion(request, neatQueueConfig, allPlayerXuids, seriesMatchIds),
      this.clearTimeline(request, neatQueueConfig),
      this.deletePlayersMessageId(request, neatQueueConfig),
      this.haloService.updateDiscordAssociations(),
    ]);
  }

  private async nudgeIndividualTrackersForMatchCompletion(
    request: NeatQueueMatchCompletedRequest,
    neatQueueConfig: NeatQueueConfigRow,
    allPlayerXuids: string[],
    seriesMatchIds: string[],
  ): Promise<void> {
    this.logService.debug(
      "nudgeIndividualTrackersForMatchCompletion: resolved player xuids for series end nudge",
      new Map([
        ["guildId", neatQueueConfig.GuildId],
        ["queueNumber", request.match_number.toString()],
        ["resolvedXuidCount", allPlayerXuids.length.toString()],
        ["seriesMatchCount", seriesMatchIds.length.toString()],
      ]),
    );
    try {
      await this.individualTrackerService.nudgeTrackers(allPlayerXuids, {
        type: "ended",
        queue: { guildId: neatQueueConfig.GuildId, queueNumber: request.match_number },
        matchIds: seriesMatchIds,
      });
    } catch (error: unknown) {
      this.logService.warn(
        "Failed to nudge individual trackers for match completion",
        new Map([
          ["guildId", neatQueueConfig.GuildId],
          ["queueNumber", request.match_number.toString()],
          ["error", String(error)],
        ]),
      );
    }
  }

  private async resolveSeriesFromLiveTracker(
    request: NeatQueueMatchCompletedRequest,
    liveTrackerStatus: LiveTrackerStatusResponse | null,
    endDateTime: string,
  ): Promise<MatchStats[] | null> {
    const context = {
      userId: "", // Not needed for status check
      guildId: request.guild,
      channelId: request.channel,
      queueNumber: request.match_number,
    };
    if (liveTrackerStatus?.state.status !== "active") {
      this.logService.debug(
        "Live tracker is not active for MATCH_COMPLETED; falling back to timeline resolution",
        new Map([
          ["guildId", request.guild],
          ["channelId", request.channel],
          ["queueNumber", request.match_number.toString()],
          ["status", liveTrackerStatus?.state.status ?? "not_found"],
        ]),
      );
      return null;
    }

    const refreshResult = await this.liveTrackerService.refreshTracker(
      context,
      true,
      liveTrackerStatus.state.startTime,
      endDateTime,
    );
    if (!isSuccessResponse(refreshResult)) {
      const failureDetails = this.getLiveTrackerRefreshFailureDetails(refreshResult);
      const logParams = new Map([
        ["guildId", request.guild],
        ["channelId", request.channel],
        ["queueNumber", request.match_number.toString()],
      ]);
      for (const [key, value] of failureDetails) {
        logParams.set(key, value);
      }
      this.logService.warn(
        "Live tracker refresh failed for MATCH_COMPLETED; falling back to timeline resolution",
        logParams,
      );
      return null;
    }
    if (refreshResult.state.startTime !== liveTrackerStatus.state.startTime) {
      throw new Error("Live tracker session changed during completion refresh");
    }

    const {
      matchIds,
      teams,
      players: rawRefreshedPlayers,
      discoveredMatches: rawDiscoveredMatches,
    } = refreshResult.state;
    const refreshedPlayers = rawRefreshedPlayers as Record<string, APIGuildMember>;
    const discoveredMatches = rawDiscoveredMatches as Record<string, LiveTrackerMatchSummary>;
    this.logService.info(
      "MatchCompletedJob: Retrieved series data from live tracker",
      new Map([
        ["guildId", request.guild],
        ["channelId", request.channel],
        ["queueNumber", request.match_number.toString()],
        ["matchCount", matchIds.length.toString()],
      ]),
    );

    const seriesData = await this.liveTrackerService.getSeriesData(context);
    if (seriesData === null) {
      throw new Error("Failed to get series data from live tracker");
    }
    if (seriesData.startTime !== liveTrackerStatus.state.startTime) {
      throw new Error("Live tracker session changed while resolving completed series");
    }

    const series = seriesData.rawMatches as MatchStats[];
    if (series.length > 0) {
      const mappedTeamPlayers: MatchPlayer[][] = teams.map((team) =>
        team.playerIds.map((playerId) => {
          const guildMember = Preconditions.checkExists(refreshedPlayers[playerId]);
          return {
            id: playerId,
            username: guildMember.user.username,
            globalName: guildMember.user.global_name,
            guildNickname: guildMember.nick ?? null,
          };
        }),
      );

      const playerXuidToGametags = Object.values(discoveredMatches).reduce((acc, match) => {
        for (const [playerXuid, gamertag] of Object.entries(match.playerXuidToGametag)) {
          acc.set(playerXuid, gamertag);
        }
        return acc;
      }, new Map<string, string>());

      await this.haloService.validateDiscordAssociationsFromMatches(mappedTeamPlayers, series, playerXuidToGametags);
    }

    return series;
  }

  private getLiveTrackerRefreshFailureDetails(refreshResult: LiveTrackerRefreshResponse): Map<string, string> {
    if ("error" in refreshResult) {
      return new Map([
        ["error", refreshResult.error],
        ["refreshMessage", refreshResult.message],
      ]);
    }

    return new Map([["error", "refresh_unsuccessful_without_error_message"]]);
  }

  private async handlePostSeriesError(
    mode: NeatQueuePostSeriesDisplayMode,
    opts: {
      request: NeatQueueMatchCompletedRequest;
      neatQueueConfig: NeatQueueConfigRow;
      handledError: Error;
      timeline: NeatQueueTimelineEvent[];
    },
  ): Promise<void> {
    switch (mode) {
      case NeatQueuePostSeriesDisplayMode.THREAD:
        await this.postErrorByThread(opts);
        break;
      case NeatQueuePostSeriesDisplayMode.MESSAGE:
      case NeatQueuePostSeriesDisplayMode.CHANNEL:
        await this.postErrorByChannel(opts);
        break;
      default:
        throw new UnreachableError(mode);
    }
  }

  private async handlePostSeriesData(
    mode: NeatQueuePostSeriesDisplayMode,
    opts: {
      request: NeatQueueMatchCompletedRequest;
      neatQueueConfig: NeatQueueConfigRow;
      series: MatchStats[];
      timeline: NeatQueueTimelineEvent[];
    },
  ): Promise<void> {
    const locale = await this.discordService.getGuildPreferredLocale(opts.neatQueueConfig.GuildId);

    switch (mode) {
      case NeatQueuePostSeriesDisplayMode.THREAD:
        await this.postSeriesDataByThread({ ...opts, locale });
        break;
      case NeatQueuePostSeriesDisplayMode.MESSAGE:
      case NeatQueuePostSeriesDisplayMode.CHANNEL:
        await this.postSeriesDataByChannel({ ...opts, locale });
        break;
      default:
        throw new UnreachableError(mode);
    }
  }

  private buildSeriesPlayer(
    assoc: PlayerAssociationData | undefined,
    fallbackId: string,
    fallbackName: string,
  ): SeriesPlayer {
    return {
      discordId: assoc?.discordId ?? fallbackId,
      discordName: assoc?.discordName ?? fallbackName,
      gamertag: assoc?.gamertag ?? null,
      xboxId: assoc?.xboxId ?? null,
      currentRank: assoc?.currentRank ?? null,
      currentRankTier: assoc?.currentRankTier ?? null,
      currentRankSubTier: assoc?.currentRankSubTier ?? null,
      currentRankMeasurementMatchesRemaining: assoc?.currentRankMeasurementMatchesRemaining ?? null,
      currentRankInitialMeasurementMatches: assoc?.currentRankInitialMeasurementMatches ?? null,
      allTimePeakRank: assoc?.allTimePeakRank ?? null,
      esra: assoc?.esra ?? null,
      lastRankedGamePlayed: assoc?.lastRankedGamePlayed ?? null,
    };
  }

  private async extractXuidsWithFallback(data: Record<string, PlayerAssociationData>): Promise<string[]> {
    const xuidSet = new Set<string>();
    const discordIdsMissingXuids: string[] = [];

    for (const [discordId, associationData] of Object.entries(data)) {
      if (associationData.xboxId != null) {
        xuidSet.add(associationData.xboxId);
        continue;
      }
      discordIdsMissingXuids.push(discordId);
    }

    const fallbackXuids = await Promise.all(
      discordIdsMissingXuids.map(async (discordId) => this.findActiveXboxIdentityXuid(discordId)),
    );
    for (const fallbackXuid of fallbackXuids) {
      if (fallbackXuid != null) {
        xuidSet.add(fallbackXuid);
      }
    }

    return [...xuidSet];
  }

  private async findActiveXboxIdentityXuid(discordId: string): Promise<string | null> {
    try {
      const linkedIdentities = await this.databaseService.findLinkedIdentitiesByUserId(discordId);
      const activeXboxIdentity = linkedIdentities.find(
        (identity) => identity.Provider === "xbox" && identity.IsActive === 1,
      );
      return activeXboxIdentity?.ProviderUserId ?? null;
    } catch (error: unknown) {
      this.logService.warn(
        "Failed to resolve fallback Xbox identity for player, continuing without fallback XUID",
        new Map([
          ["discordId", discordId],
          ["error", String(error)],
        ]),
      );
      return null;
    }
  }

  private getQueueStateKey(guildId: string, queueNumber: number): string {
    return `neatqueue:state:${guildId}:${queueNumber.toString()}`;
  }

  private getMatchNumber(request: NeatQueueTimelineRequest): number | undefined {
    if ("match_number" in request) {
      return request.match_number;
    }
    if ("match_num" in request) {
      return request.match_num;
    }
    return undefined;
  }

  private async getQueueState(guildId: string, queueNumber: number): Promise<NeatQueueState> {
    const cacheKey = this.getQueueStateKey(guildId, queueNumber);
    const defaultState = { timeline: [], playersMessageId: null, playersAssociationData: {} };

    try {
      if (this.queueStateCache.has(cacheKey)) {
        return Preconditions.checkExists(this.queueStateCache.get(cacheKey));
      }

      const data = await this.env.APP_DATA.get<NeatQueueState>(cacheKey, {
        type: "json",
      });

      if (data != null && typeof data === "object" && "timeline" in data) {
        this.queueStateCache.set(cacheKey, data);
        return data;
      }

      this.queueStateCache.set(cacheKey, defaultState);
      return defaultState;
    } catch (error) {
      this.logService.warn(error);
      this.queueStateCache.set(cacheKey, defaultState);
      return defaultState;
    }
  }

  private setQueueState(guildId: string, queueNumber: number, state: NeatQueueState): void {
    const cacheKey = this.getQueueStateKey(guildId, queueNumber);
    this.queueStateCache.set(cacheKey, state);
  }

  private async saveQueueState(request: NeatQueueTimelineRequest, neatQueueConfig: NeatQueueConfigRow): Promise<void> {
    const matchNumber = this.getMatchNumber(request);
    if (matchNumber == null) {
      this.logService.debug("No match number in request, cannot save queue state");
      return;
    }
    const cacheKey = this.getQueueStateKey(neatQueueConfig.GuildId, matchNumber);
    if (!this.queueStateCache.has(cacheKey)) {
      this.logService.debug("No queue state in cache to save for request", new Map([["cacheKey", cacheKey]]));
    }

    const state = Preconditions.checkExists(this.queueStateCache.get(cacheKey));
    await this.env.APP_DATA.put(cacheKey, JSON.stringify(state), {
      expirationTtl: 60 * 60 * 24, // 1 day
    });
  }

  private async deleteQueueState(guildId: string, queueNumber: number): Promise<void> {
    const cacheKey = this.getQueueStateKey(guildId, queueNumber);
    this.queueStateCache.delete(cacheKey);
    await this.env.APP_DATA.delete(cacheKey);
  }

  private async getTimeline(
    request: NeatQueueTimelineRequest,
    neatQueueConfig: NeatQueueConfigRow,
  ): Promise<NeatQueueTimelineEvent[]> {
    const matchNumber = this.getMatchNumber(request);
    if (matchNumber === undefined) {
      this.logService.warn("No match number in request, returning empty timeline");
      return [];
    }

    const state = await this.getQueueState(neatQueueConfig.GuildId, matchNumber);
    return state.timeline;
  }

  private async extendTimeline(request: NeatQueueTimelineRequest, neatQueueConfig: NeatQueueConfigRow): Promise<void> {
    const matchNumber = this.getMatchNumber(request);
    if (matchNumber === undefined) {
      this.logService.warn("No match number in request, cannot extend timeline");
      return;
    }

    const state = await this.getQueueState(neatQueueConfig.GuildId, matchNumber);
    state.timeline.push({ timestamp: new Date().toISOString(), event: request });
    this.setQueueState(neatQueueConfig.GuildId, matchNumber, state);
  }

  private async storePlayersMessageId(
    request: NeatQueueTimelineRequest,
    neatQueueConfig: NeatQueueConfigRow,
    messageId: string,
  ): Promise<void> {
    const matchNumber = this.getMatchNumber(request);
    if (matchNumber === undefined) {
      this.logService.warn("No match number in request, cannot store players message ID");
      return;
    }

    const state = await this.getQueueState(neatQueueConfig.GuildId, matchNumber);
    state.playersMessageId = messageId;
    this.setQueueState(neatQueueConfig.GuildId, matchNumber, state);
  }

  private async getPlayersMessageId(
    request: NeatQueueTimelineRequest,
    neatQueueConfig: NeatQueueConfigRow,
  ): Promise<string | null> {
    const matchNumber = this.getMatchNumber(request);
    if (matchNumber === undefined) {
      this.logService.warn("No match number in request, cannot get players message ID");
      return null;
    }

    const state = await this.getQueueState(neatQueueConfig.GuildId, matchNumber);
    return state.playersMessageId;
  }

  private async deletePlayersMessageId(
    request: NeatQueueTimelineRequest,
    neatQueueConfig: NeatQueueConfigRow,
  ): Promise<void> {
    const matchNumber = this.getMatchNumber(request);
    if (matchNumber === undefined) {
      this.logService.warn("No match number in request, cannot delete players message ID");
      return;
    }

    const state = await this.getQueueState(neatQueueConfig.GuildId, matchNumber);
    state.playersMessageId = null;
    this.setQueueState(neatQueueConfig.GuildId, matchNumber, state);
  }

  private async storePlayersAssociationData(
    request: NeatQueueTimelineRequest,
    neatQueueConfig: NeatQueueConfigRow,
    playersAssociationData: Record<string, PlayerAssociationData>,
  ): Promise<void> {
    const matchNumber = this.getMatchNumber(request);
    if (matchNumber === undefined) {
      this.logService.warn("No match number in request, cannot store players association data");
      return;
    }

    const state = await this.getQueueState(neatQueueConfig.GuildId, matchNumber);
    state.playersAssociationData = playersAssociationData;
    this.setQueueState(neatQueueConfig.GuildId, matchNumber, state);
  }

  private async getCurrentPlayersFromTimeline(
    request: NeatQueueTimelineRequest,
    neatQueueConfig: NeatQueueConfigRow,
  ): Promise<NeatQueuePlayer[] | null> {
    const timeline = await this.getTimeline(request, neatQueueConfig);

    const matchStartedEvent = timeline.find((event) => event.event.action === "MATCH_STARTED");
    if (!matchStartedEvent?.event.action || matchStartedEvent.event.action !== "MATCH_STARTED") {
      this.logService.warn("No MATCH_STARTED event found in timeline");
      return null;
    }

    const currentPlayers = [...matchStartedEvent.event.players];

    for (const { event } of timeline) {
      if (event.action !== "SUBSTITUTION") {
        continue;
      }

      const { teamIndex } = applyRosterSubstitution([currentPlayers], {
        playerOutId: event.player_subbed_out.id,
        playerInId: event.player_subbed_in.id,
        getId: (player) => player.id,
        createPlayerIn: () => event.player_subbed_in,
      });

      if (teamIndex === -1) {
        this.logService.warn(
          "Player to substitute out not found in current players list",
          new Map([
            ["playerOutId", event.player_subbed_out.id],
            ["playerInId", event.player_subbed_in.id],
          ]),
        );
      }
    }

    return currentPlayers;
  }

  private async getPlayersPostMessage(
    config: GuildConfigRow,
    players: NeatQueuePlayer[],
    fetchedData?: PlayersEmbedData,
  ): Promise<RESTPostAPIChannelMessageJSONBody | null> {
    const { databaseService, discordService, haloService } = this;

    const sortedPlayers = players.sort((a, b) => a.name.localeCompare(b.name));
    const playerIds = sortedPlayers.map((player) => player.id);
    if (playerIds.length === 0) {
      return null;
    }

    let discordAssociations, haloPlayersMap, rankedArenaCsrs, esras;

    if (fetchedData) {
      ({ discordAssociations, haloPlayersMap, rankedArenaCsrs, esras } = fetchedData);
    } else {
      discordAssociations = await databaseService.getDiscordAssociations(playerIds);
      this.logService.debug("Discord associations", new Map([["associations", JSON.stringify(discordAssociations)]]));
      const xboxIds = discordAssociations
        .filter(
          (association) =>
            association.GamesRetrievable === GamesRetrievable.YES ||
            association.AssociationReason === AssociationReason.GAME_SIMILARITY,
        )
        .map((assoc) => assoc.XboxId);
      this.logService.debug("Xbox IDs", new Map([["xboxIds", xboxIds]]));
      const haloPlayers = await haloService.getUsersByXuids(xboxIds);
      this.logService.debug("Halo players", new Map([["haloPlayers", JSON.stringify(haloPlayers)]]));
      haloPlayersMap = new Map(haloPlayers.map((player) => [player.xuid, player]));
      rankedArenaCsrs = await haloService.getRankedArenaCsrs(xboxIds);
      this.logService.debug(
        "Ranked Arena CSRs",
        new Map([["rankedArenaCsrs", JSON.stringify(rankedArenaCsrs.entries())]]),
      );
      esras = await haloService.getPlayersEsras(xboxIds);
    }

    const playersEmbed = new NeatQueuePlayersEmbed(
      { discordService },
      {
        players: sortedPlayers.map((player) => ({ id: player.id, name: player.name })),
        discordAssociations,
        haloPlayersMap,
        rankedArenaCsrs,
        esras,
        mapsPostType: config.NeatQueueInformerMapsPost,
      },
    );

    return {
      embeds: [playersEmbed.embed],
      components: playersEmbed.actions,
    };
  }

  private async fetchPlayersAssociationData(players: NeatQueuePlayer[]): Promise<FetchedPlayersData> {
    const { databaseService } = this;

    const sortedPlayers = players.sort((a, b) => a.name.localeCompare(b.name));
    const playerIds = sortedPlayers.map((player) => player.id);
    if (playerIds.length === 0) {
      return {
        associationData: {},
        embedData: { discordAssociations: [], haloPlayersMap: new Map(), rankedArenaCsrs: new Map(), esras: new Map() },
      };
    }

    const discordAssociations = await databaseService.getDiscordAssociations(playerIds);
    this.logService.debug("Discord associations", new Map([["associations", JSON.stringify(discordAssociations)]]));
    const xboxIds = discordAssociations
      .filter(
        (association) =>
          association.GamesRetrievable === GamesRetrievable.YES ||
          association.AssociationReason === AssociationReason.GAME_SIMILARITY,
      )
      .map((assoc) => assoc.XboxId);
    this.logService.debug("Xbox IDs", new Map([["xboxIds", xboxIds]]));

    // xboxId resolution above (needed for nudging) only depends on discordAssociations.
    // The three lookups below are display enrichment only (gamertag/rank/ESRA) - isolate their
    // failures so a flaky Halo API call can't block xuid resolution for the whole roster.
    const [haloPlayersMap, rankedArenaCsrs, esras] = await Promise.all([
      this.fetchHaloPlayersMap(xboxIds),
      this.fetchRankedArenaCsrs(xboxIds),
      this.fetchPlayersEsras(xboxIds),
    ]);

    // Build the player association data record
    const associationData: Record<string, PlayerAssociationData> = {};

    for (const player of sortedPlayers) {
      const association = discordAssociations.find((assoc) => assoc.DiscordId === player.id);
      const xboxId = association?.XboxId ?? null;
      const haloPlayer = xboxId != null ? haloPlayersMap.get(xboxId) : null;
      const gamertag = haloPlayer?.gamertag ?? null;
      const rankData = xboxId != null ? rankedArenaCsrs.get(xboxId) : null;
      const esraData = xboxId != null ? esras.get(xboxId) : null;

      associationData[player.id] = {
        discordId: player.id,
        discordName: player.name,
        xboxId,
        gamertag,
        currentRank: rankData?.Current.Value ?? null,
        currentRankTier: rankData?.Current.Tier ?? null,
        currentRankSubTier: rankData?.Current.SubTier ?? null,
        currentRankMeasurementMatchesRemaining: rankData?.Current.MeasurementMatchesRemaining ?? null,
        currentRankInitialMeasurementMatches: rankData?.Current.InitialMeasurementMatches ?? null,
        allTimePeakRank: rankData?.AllTimeMax.Value ?? null,
        esra: esraData?.esra ?? null,
        lastRankedGamePlayed: esraData?.lastRankedGamePlayed ?? null,
      };
    }

    return {
      associationData,
      embedData: { discordAssociations, haloPlayersMap, rankedArenaCsrs, esras },
    };
  }

  private async fetchHaloPlayersMap(xboxIds: string[]): Promise<Map<string, UserInfo>> {
    try {
      const haloPlayers = await this.haloService.getUsersByXuids(xboxIds);
      this.logService.debug("Halo players", new Map([["haloPlayers", JSON.stringify(haloPlayers)]]));
      return new Map(haloPlayers.map((player) => [player.xuid, player]));
    } catch (error) {
      this.logService.warn(
        error,
        new Map([
          ["reason", "fetchPlayersAssociationData: failed to fetch halo players, continuing without gamertags"],
          ["xboxIdCount", xboxIds.length.toString()],
        ]),
      );
      return new Map<string, UserInfo>();
    }
  }

  private async fetchRankedArenaCsrs(xboxIds: string[]): Promise<Map<string, PlaylistCsrContainer>> {
    try {
      const rankedArenaCsrs = await this.haloService.getRankedArenaCsrs(xboxIds);
      this.logService.debug(
        "Ranked Arena CSRs",
        new Map([["rankedArenaCsrs", JSON.stringify([...rankedArenaCsrs.entries()])]]),
      );
      return rankedArenaCsrs;
    } catch (error) {
      this.logService.warn(
        error,
        new Map([
          ["reason", "fetchPlayersAssociationData: failed to fetch ranked arena CSRs, continuing without rank data"],
          ["xboxIdCount", xboxIds.length.toString()],
        ]),
      );
      return new Map<string, PlaylistCsrContainer>();
    }
  }

  private async fetchPlayersEsras(xboxIds: string[]): Promise<Map<string, PlayerEsraData>> {
    try {
      return await this.haloService.getPlayersEsras(xboxIds);
    } catch (error) {
      this.logService.warn(
        error,
        new Map([
          ["reason", "fetchPlayersAssociationData: failed to fetch player ESRAs, continuing without ESRA data"],
          ["xboxIdCount", xboxIds.length.toString()],
        ]),
      );
      return new Map<string, PlayerEsraData>();
    }
  }

  private async getSeriesDataFromTimeline(
    timeline: NeatQueueTimelineEvent[],
    neatQueueConfig: NeatQueueConfigRow,
  ): Promise<{ series: MatchStats[]; knownResultsIncomplete: boolean; finalSegmentError: Error | null }> {
    const series: MatchStats[] = [];
    let knownResultsIncomplete = false;
    let finalSegmentError: Error | null = null;
    let seriesTeams: NeatQueuePlayer[][] = [];
    let startDateTime: Date | null = null;
    let endDateTime: Date;

    this.logService.debug("Timeline", new Map([["timeline", JSON.parse(JSON.stringify(timeline))]]));

    for (const { timestamp, event } of timeline) {
      const { action } = event;

      switch (action) {
        case "JOIN_QUEUE":
        case "LEAVE_QUEUE":
        case "MATCH_STARTED":
        case "MATCH_CANCELLED": {
          break;
        }
        case "TEAMS_CREATED": {
          startDateTime = new Date(timestamp);
          seriesTeams = event.teams;
          break;
        }
        case "SUBSTITUTION": {
          if (!startDateTime) {
            this.logService.info("Substitution event before teams created, skipping");
            break;
          }
          endDateTime = new Date(timestamp);

          try {
            const mappedTeams: MatchPlayer[][] = await this.mapNeatQueueTeamsToMatchPlayers(
              neatQueueConfig.GuildId,
              seriesTeams,
            );
            const subSeries = await this.getSeriesData(
              neatQueueConfig.GuildId,
              mappedTeams,
              startDateTime,
              endDateTime,
              true,
            );

            series.push(...subSeries);
          } catch (error) {
            // don't fail if its just a substitution
            this.logService.info(error, new Map([["reason", "No series data from substitution"]]));
            knownResultsIncomplete ||= error !== noMatchesInDateRangeError;
            this.haloService.clearUserCache();
          }

          const { player_subbed_out, player_subbed_in } = event;
          applyRosterSubstitution(seriesTeams, {
            playerOutId: player_subbed_out.id,
            playerInId: player_subbed_in.id,
            getId: (player) => player.id,
            createPlayerIn: () => player_subbed_in,
          });

          startDateTime = new Date(timestamp);
          break;
        }
        case "MATCH_COMPLETED": {
          if (event.winning_team_index === -1) {
            await this.clearTimeline(event, neatQueueConfig);
            break;
          }

          endDateTime = new Date(timestamp);
          if (seriesTeams.length === 0) {
            this.logService.warn("No teams found in timeline for match completed, using event teams");
            // it's supposed to come from the timeline, but if the timeline is corrupt or incomplete, use the event
            seriesTeams = event.teams;
          }

          try {
            const mappedTeams: MatchPlayer[][] = await this.mapNeatQueueTeamsToMatchPlayers(
              neatQueueConfig.GuildId,
              seriesTeams,
            );
            const subSeries = await this.getSeriesData(
              neatQueueConfig.GuildId,
              mappedTeams,
              startDateTime ?? sub(endDateTime, { hours: 6 }),
              endDateTime,
              false,
            );
            series.push(...subSeries);
          } catch (error) {
            if (error !== noMatchesInDateRangeError) {
              knownResultsIncomplete = true;
              finalSegmentError = error instanceof Error ? error : new Error(String(error));
            }
            this.haloService.clearUserCache();
          }
          break;
        }
        default: {
          this.logService.warn("Unknown event action", new Map([["action", action]]));
        }
      }
    }

    return { series, knownResultsIncomplete, finalSegmentError };
  }

  private async mapNeatQueueTeamsToMatchPlayers(
    guildId: string,
    seriesTeams: NeatQueuePlayer[][],
  ): Promise<MatchPlayer[][]> {
    const mappedTeams: MatchPlayer[][] = [];
    for (const team of seriesTeams) {
      const mappedTeam: MatchPlayer[] = [];
      for (const player of team) {
        const users = await this.discordService.getUsers(guildId, [player.id]);
        const member = Preconditions.checkExists(users[0], "expected user for match completed");
        mappedTeam.push({
          id: player.id,
          username: member.user.username,
          globalName: member.user.global_name,
          guildNickname: member.nick ?? null,
        });
      }
      mappedTeams.push(mappedTeam);
    }
    return mappedTeams;
  }

  private async getSeriesData(
    guildId: string,
    teams: MatchPlayer[][],
    startDateTime: Date,
    endDateTime: Date,
    isSubstitution: boolean,
  ): Promise<MatchStats[]> {
    const { haloService, discordService } = this;
    const users = await discordService.getUsers(
      guildId,
      teams.flatMap((team) => team.map((player) => player.id)),
    );

    return await haloService.getSeriesFromDiscordQueue(
      {
        teams: teams.map((team) =>
          team.map(({ id: playerId }) => {
            const member = Preconditions.checkExists(users.find(({ user: { id } }) => id === playerId));

            return {
              id: playerId,
              username: member.user.username,
              globalName: member.user.global_name,
              guildNickname: member.nick ?? null,
            };
          }),
        ),
        startDateTime,
        endDateTime,
      },
      isSubstitution,
    );
  }

  private async postSeriesDataByThread({
    request,
    neatQueueConfig,
    series,
    timeline,
    locale,
  }: {
    request: NeatQueueMatchCompletedRequest;
    neatQueueConfig: NeatQueueConfigRow;
    series: MatchStats[];
    timeline: NeatQueueTimelineEvent[];
    locale: string;
  }): Promise<void> {
    const { discordService } = this;
    let foundResultsMessage = false;
    let useFallback = true;
    let thread: RESTPostAPIChannelThreadsResult | undefined;
    const progress = new JobProgressLogger(
      this.logService,
      "Post series data by thread",
      new Map<string, JsonAny>([
        ["guildId", request.guild],
        ["queueNumber", request.match_number],
        ["seriesMatchCount", series.length],
      ]),
    );

    try {
      const resultsMessage = await discordService.getTeamsFromQueueResult(
        neatQueueConfig.GuildId,
        neatQueueConfig.ResultsChannelId,
        request.match_number,
      );
      foundResultsMessage = true;
      progress.step("results message found");

      const { channel_id: channelId, id: messageId } = resultsMessage.message;
      thread = await discordService.startThreadFromMessage(
        channelId,
        messageId,
        getSeriesStatsThreadName(request.match_number, getDiscordSeriesScore(series, this.haloService, locale, true)),
      );
      useFallback = false;
      progress.step("thread created", new Map([["threadId", thread.id]]));

      const finalTeams = this.getTeams(request);
      const substitutions = this.getSubstitutionsFromTimeline(timeline, finalTeams);
      const seriesOverviewEmbed = await this.getSeriesOverviewEmbed({
        guildId: request.guild,
        channelId,
        messageId,
        queue: request.match_number,
        series,
        finalTeams,
        substitutions,
        locale,
      });
      progress.step("series overview embed built");
      await discordService.createMessage(thread.id, {
        embeds: seriesOverviewEmbed.embeds,
        components: seriesOverviewEmbed.components,
      });
      progress.step("series overview posted");

      await Promise.all([
        this.cacheDiscordSeriesStats(request.guild, request.match_number, series, locale),
        this.leaderboardService.persistSeriesData({ request, neatQueueConfig, series, locale }),
        this.postSeriesDetailsToChannel(thread.id, request.guild, series, locale),
      ]);
      progress.step("series details posted and persisted");
      await this.enqueueFilmAnalytics(series);
      progress.step("film analytics enqueued");
    } catch (error) {
      this.logService.warn(error, new Map([["reason", "Failed to post series data to thread"]]));

      if (!foundResultsMessage) {
        return;
      }

      if (useFallback) {
        this.logService.info("Attempting to post direct to channel");

        await this.postSeriesDataByChannel({ request, neatQueueConfig, series, timeline, locale });
      } else if (thread != null) {
        this.logService.info("Attempting to post error to thread");

        const normalizedError = error instanceof Error ? error : new Error(String(error));
        const endUserError = this.getEndUserErrorEmbed(normalizedError, request, neatQueueConfig, timeline);
        await discordService.createMessage(thread.id, {
          embeds: [endUserError.discordEmbed],
          components: endUserError.discordActions,
        });
      }
    }
  }

  private async postErrorByThread({
    request,
    neatQueueConfig,
    handledError,
    timeline,
  }: {
    request: NeatQueueMatchCompletedRequest;
    neatQueueConfig: NeatQueueConfigRow;
    handledError: Error;
    timeline: NeatQueueTimelineEvent[];
  }): Promise<void> {
    const { discordService } = this;
    let useFallback = false;

    try {
      const resultsMessage = await discordService.getTeamsFromQueueResult(
        neatQueueConfig.GuildId,
        neatQueueConfig.ResultsChannelId,
        request.match_number,
      );
      useFallback = true;

      const { channel_id: channelId, id: messageId } = resultsMessage.message;
      const thread = await discordService.startThreadFromMessage(
        channelId,
        messageId,
        getSeriesStatsThreadName(request.match_number),
      );

      const endUserError = this.getEndUserErrorEmbed(handledError, request, neatQueueConfig, timeline);
      await discordService.createMessage(thread.id, {
        embeds: [endUserError.discordEmbed],
        components: endUserError.discordActions,
      });
    } catch (error) {
      this.logService.warn(error, new Map([["reason", "Failed to post error to thread"]]));

      if (useFallback) {
        this.logService.info("Attempting to post direct to channel");

        await this.postErrorByChannel({ request, neatQueueConfig, handledError, timeline });
      }
    }
  }

  private async postSeriesDataByChannel({
    request,
    neatQueueConfig,
    series,
    timeline,
    locale,
  }: {
    request: NeatQueueMatchCompletedRequest;
    neatQueueConfig: NeatQueueConfigRow;
    series: MatchStats[];
    timeline: NeatQueueTimelineEvent[];
    locale: string;
  }): Promise<void> {
    const { discordService } = this;
    let channelId = neatQueueConfig.PostSeriesChannelId ?? neatQueueConfig.ResultsChannelId;

    try {
      const resultsMessage = await discordService.getTeamsFromQueueResult(
        neatQueueConfig.GuildId,
        neatQueueConfig.ResultsChannelId,
        request.match_number,
      );

      const finalTeams = this.getTeams(request);
      const substitutions = this.getSubstitutionsFromTimeline(timeline, finalTeams);
      const seriesOverviewEmbed = await this.getSeriesOverviewEmbed({
        guildId: request.guild,
        channelId: resultsMessage.message.channel_id,
        messageId: resultsMessage.message.id,
        queue: request.match_number,
        series: series,
        finalTeams,
        substitutions,
        locale,
      });

      const createdMessage = await discordService.createMessage(channelId, {
        embeds: seriesOverviewEmbed.embeds,
        components: seriesOverviewEmbed.components,
      });

      const thread = await discordService.startThreadFromMessage(
        channelId,
        createdMessage.id,
        getSeriesStatsThreadName(request.match_number, getDiscordSeriesScore(series, this.haloService, locale, true)),
      );

      channelId = thread.id;
      await Promise.all([
        this.cacheDiscordSeriesStats(request.guild, request.match_number, series, locale),
        this.leaderboardService.persistSeriesData({ request, neatQueueConfig, series, locale }),
        this.postSeriesDetailsToChannel(channelId, request.guild, series, locale),
      ]);
    } catch (error) {
      this.logService.error(error, new Map([["reason", "Failed to post series data direct to channel"]]));

      const normalizedError = error instanceof Error ? error : new Error(String(error));
      const endUserError = this.getEndUserErrorEmbed(normalizedError, request, neatQueueConfig, timeline);
      await discordService.createMessage(channelId, {
        embeds: [endUserError.discordEmbed],
        components: endUserError.discordActions,
      });
    }
  }

  private getTeams(request: NeatQueueMatchCompletedRequest): TeamMapping[] {
    return request.teams.map((team, teamIndex) => {
      const teamName = team[0]?.team_name?.trim();
      return {
        name: teamName == null || teamName === "" ? getTeamName(teamIndex) : teamName,
        playerIds: team.map((player) => player.id),
      };
    });
  }

  private getSubstitutionsFromTimeline(
    timeline: NeatQueueTimelineEvent[],
    finalTeams: TeamMapping[],
  ): SeriesOverviewEmbedSubstitution[] {
    return timeline
      .filter((event) => event.event.action === "SUBSTITUTION")
      .map((event) => {
        const { player_subbed_out, player_subbed_in } = event.event as NeatQueueSubstitutionRequest;
        const rawTeamName = player_subbed_out.team_name;
        const finalTeamName = finalTeams[player_subbed_out.team_num - 1]?.name ?? "";
        const resolvedTeamName =
          rawTeamName != null && rawTeamName !== ""
            ? rawTeamName
            : finalTeamName !== ""
              ? finalTeamName
              : getTeamName(player_subbed_out.team_num - 1);
        return {
          date: new Date(event.timestamp),
          playerOut: player_subbed_out.id,
          playerIn: player_subbed_in.id,
          team: resolvedTeamName,
        };
      });
  }

  private async postErrorByChannel({
    request,
    neatQueueConfig,
    handledError,
    timeline,
  }: {
    request: NeatQueueMatchCompletedRequest;
    neatQueueConfig: NeatQueueConfigRow;
    handledError: Error;
    timeline: NeatQueueTimelineEvent[];
  }): Promise<void> {
    const { discordService } = this;
    const endUserError = this.getEndUserErrorEmbed(handledError, request, neatQueueConfig, timeline);

    try {
      const channelId = neatQueueConfig.PostSeriesChannelId ?? neatQueueConfig.ResultsChannelId;
      await discordService.createMessage(channelId, {
        embeds: [endUserError.discordEmbed],
        components: endUserError.discordActions,
      });
    } catch (error) {
      this.logService.error(error, new Map([["reason", "Failed to post error direct to channel"]]));
    }
  }

  private async postSeriesDetailsToChannel(
    channelId: string,
    guildId: string,
    series: MatchStats[],
    locale: string,
  ): Promise<void> {
    const { databaseService, discordService, haloService } = this;

    const guildConfig = await databaseService.getGuildConfig(guildId);

    const seriesTeamsEmbed = new SeriesTeamsEmbed({ discordService, haloService, guildConfig, locale });
    const seriesTeamsEmbedOutput = await seriesTeamsEmbed.getSeriesEmbed(series);
    await discordService.createMessage(channelId, {
      embeds: [seriesTeamsEmbedOutput],
    });

    const seriesPlayers = await haloService.getPlayerXuidsToGametags(series, {
      presentAtBeginningOnly: true,
    });
    const seriesPlayersEmbed = new SeriesPlayersEmbed({
      discordService,
      haloService,
      guildConfig,
      locale,
    });
    const seriesPlayersEmbedsOutput = await seriesPlayersEmbed.getSeriesEmbed(series, seriesPlayers, locale);
    for (const seriesPlayersEmbedOutput of seriesPlayersEmbedsOutput) {
      await discordService.createMessage(channelId, {
        embeds: [seriesPlayersEmbedOutput],
      });
    }

    if (guildConfig.StatsReturn === StatsReturnType.SERIES_ONLY) {
      await discordService.createMessage(channelId, {
        components: [
          {
            type: ComponentType.ActionRow,
            components: [
              {
                type: ComponentType.Button,
                custom_id: StatsInteractionButton.LoadGames,
                label: "Load game stats",
                style: ButtonStyle.Primary,
                emoji: {
                  name: "🎮",
                },
              },
            ],
          },
        ],
      });
    } else {
      for (const match of series) {
        const players = await haloService.getPlayerXuidsToGametags(match, {
          presentAtBeginningOnly: true,
        });
        const matchEmbed = this.getMatchEmbed(guildConfig, match, locale);
        const embed = await matchEmbed.getEmbed(match, players);

        await discordService.createMessage(channelId, { embeds: [embed] });
      }
    }
  }

  private async getSeriesOverviewEmbed({
    guildId,
    channelId,
    messageId,
    queue,
    series,
    finalTeams,
    substitutions,
    locale,
  }: {
    guildId: string;
    channelId: string;
    messageId: string;
    queue: number;
    series: MatchStats[];
    finalTeams: TeamMapping[];
    substitutions: SeriesOverviewEmbedSubstitution[];
    locale: string;
  }): Promise<SeriesOverviewEmbedOutput> {
    const { discordService, haloService } = this;
    const seriesOverviewEmbed = new SeriesOverviewEmbed({ discordService, haloService });
    return await seriesOverviewEmbed.getEmbed({
      guildId,
      channelId,
      messageId,
      pagesUrl: this.env.PAGES_URL,
      locale,
      queue,
      series,
      finalTeams,
      substitutions,
      hideTeamsDescription: false,
    });
  }

  private async cacheDiscordSeriesStats(
    guildId: string,
    queueNumber: number,
    series: MatchStats[],
    locale: string,
  ): Promise<void> {
    const { discordService, haloService, logService } = this;

    try {
      const renderData = await buildDiscordSeriesRenderDataFromMatches({
        discordService,
        logService,
        haloService,
        guildId,
        queueNumber,
        matches: series,
        locale,
      });

      await discordService.cacheResolvedDiscordSeriesStats({
        guildId,
        queueNumber,
        matchIds: renderData.matches.map((match) => match.matchId),
        renderData,
      });
    } catch (error) {
      logService.warn(
        error,
        new Map([
          ["guildId", guildId],
          ["queueNumber", queueNumber.toString()],
          ["reason", "Failed to cache discord series stats from neatqueue flow"],
        ]),
      );
    }
  }

  private async clearTimeline(request: NeatQueueTimelineRequest, neatQueueConfig: NeatQueueConfigRow): Promise<void> {
    const matchNumber = this.getMatchNumber(request);
    if (matchNumber === undefined) {
      this.logService.warn("No match number in request, cannot clear timeline");
      return;
    }

    await this.deleteQueueState(neatQueueConfig.GuildId, matchNumber);
  }

  private getMatchEmbed(
    guildConfig: GuildConfigRow,
    match: MatchStats,
    locale: string,
  ): BaseMatchEmbed<GameVariantCategory> {
    return create({
      discordService: this.discordService,
      haloService: this.haloService,
      guildConfig,
      gameVariantCategory: match.MatchInfo.GameVariantCategory,
      locale,
    });
  }

  private getEndUserErrorEmbed(
    error: Error,
    request: NeatQueueMatchCompletedRequest,
    neatQueueConfig: NeatQueueConfigRow,
    timeline: NeatQueueTimelineEvent[],
  ): EndUserError {
    const { discordService } = this;
    const endUserError =
      error instanceof EndUserError
        ? error
        : new EndUserError("Something went wrong while trying to post series data", {
            actions: ["retry"],
          });
    const matchStartedEvent = timeline.find(({ event }) => event.action === "MATCH_STARTED");
    const matchCompletedEvent = timeline.find(({ event }) => event.action === "MATCH_COMPLETED");
    const substitutionEvents = timeline.filter(
      ({ event, timestamp }) =>
        event.action === "SUBSTITUTION" && matchStartedEvent != null && isAfter(timestamp, matchStartedEvent.timestamp),
    );

    endUserError.appendData({
      Channel: `<#${neatQueueConfig.ResultsChannelId}>`,
      Queue: request.match_number.toString(),
    });

    if (matchStartedEvent != null) {
      endUserError.appendData({
        Started: discordService.getTimestamp(matchStartedEvent.timestamp),
      });
    }
    if (matchCompletedEvent != null) {
      endUserError.appendData({
        Completed: discordService.getTimestamp(matchCompletedEvent.timestamp),
      });
    }
    if (substitutionEvents.length > 0) {
      endUserError.appendData({
        Substitutions: substitutionEvents
          .map(({ event, timestamp }) => {
            const { player_subbed_out, player_subbed_in } = event as NeatQueueSubstitutionRequest;
            return `<@${player_subbed_in.id}> subbed in for <@${player_subbed_out.id}> on ${discordService.getTimestamp(timestamp)}`;
          })
          .join(", "),
      });
    }

    return endUserError;
  }
}

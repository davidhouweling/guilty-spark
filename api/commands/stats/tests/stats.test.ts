import type {
  APIApplicationCommandInteraction,
  APIApplicationCommandInteractionDataBasicOption,
  APIInteractionResponse,
  APIThreadChannel,
  APIMessage,
  APIMessageComponentButtonInteraction,
  APIMessageComponentSelectMenuInteraction,
  APIModalSubmitInteraction,
  RESTPostAPIChannelThreadsResult,
  APIUserApplicationCommandGuildInteraction,
} from "discord-api-types/v10";
import type { MockInstance } from "vitest";
import { describe, afterEach, beforeEach, vi, it, expect } from "vitest";
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ChannelType,
  ComponentType,
  EmbedType,
  PermissionFlagsBits,
  InteractionResponseType,
  InteractionType,
  InteractionContextType,
  Locale,
  MessageFlags,
  MessageType,
  ThreadAutoArchiveDuration,
} from "discord-api-types/v10";
import { MatchOutcome } from "halo-infinite-api";
import type { MatchStats } from "halo-infinite-api";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import {
  LeaderboardMetric,
  LeaderboardMetricAggregation,
  LeaderboardWindow,
} from "@guilty-spark/shared/halo/leaderboard";
import { LeaderboardPlayerRelationshipMetric } from "@guilty-spark/shared/halo/leaderboard-formatting";
import { StatsCommand } from "../stats";
import { deriveManualSeriesTeams, getManualSeriesFinalMatch } from "../manual-series";
import type { ManualFlowMetadata } from "../stats-flow-types";
import { resolveMatchDerivedSeriesTeams } from "../../../services/halo/match-derived-series-team-mapping";
import type { Services } from "../../../services/install";
import { installFakeServicesWith } from "../../../services/fakes/services";
import {
  aGuildMemberWith,
  apiMessage,
  channelThreadsResult,
  discordNeatQueueData,
  fakeBaseAPIApplicationCommandInteraction,
  fakeButtonClickInteraction,
  modalSubmitInteraction,
  textChannel,
  threadChannel,
} from "../../../services/discord/fakes/data";
import {
  aFakeMatchHistoryEntryWith,
  aMatchWithSwappableRosters,
  getMatchStats,
  getPlayerXuidsToGametags,
} from "../../../services/halo/fakes/data";
import { StatsReturnType } from "../../../services/database/types/guild_config";
import type { NeatQueueConfigRow } from "../../../services/database/types/neat_queue_config";
import { NeatQueuePostSeriesDisplayMode } from "../../../services/database/types/neat_queue_config";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import {
  aFakeDiscordAssociationsRow,
  aFakeGuildConfigRow,
  aFakeLeaderboardPlayerStatsRow,
  aFakeNeatQueueConfigRow,
} from "../../../services/database/fakes/database.fake";
import { EndUserError } from "../../../base/end-user-error";
import { DiscordError } from "../../../services/discord/discord-error";
import {
  PLAYER_STATS_AGGREGATION_SELECT_CONTROL_ID,
  PLAYER_STATS_QUEUE_SELECT_CONTROL_ID,
  PLAYER_STATS_WINDOW_SELECT_CONTROL_ID,
} from "../../../embeds/stats/player-stats-embed";
import {
  PLAYER_COMPARE_AGGREGATION_SELECT_CONTROL_ID,
  PLAYER_COMPARE_QUEUE_SELECT_CONTROL_ID,
  PLAYER_COMPARE_WINDOW_SELECT_CONTROL_ID,
  getPlayerCompareControlIdBase,
} from "../../../embeds/stats/player-compare-embed";
import type { MatchPlayer } from "../../../services/halo/types";
import {
  DISCORD_SERIES_STATS_RESOLVED_CACHE_TTL_SECONDS,
  getDiscordSeriesStatsCacheKey,
} from "../../../services/discord/discord-series-stats";

const applicationCommandInteractionStatsNeatQueue: APIApplicationCommandInteraction = {
  ...fakeBaseAPIApplicationCommandInteraction,
  type: InteractionType.ApplicationCommand,
  guild: {
    features: [],
    id: "fake-guild-id",
    locale: Locale.EnglishUS,
  },
  guild_id: "fake-guild-id",
  data: {
    id: "fake-command-id",
    name: "stats",
    options: [
      {
        name: "neatqueue",
        options: [
          {
            name: "channel",
            type: ApplicationCommandOptionType.Channel,
            value: "fake-channel-id",
          },
          {
            name: "queue",
            type: ApplicationCommandOptionType.Integer,
            value: 1418,
          },
        ],
        type: ApplicationCommandOptionType.Subcommand,
      },
    ],
    resolved: {
      channels: {
        "fake-channel-id": {
          id: "fake-channel-id",
          name: "🥉results",
          permissions: "2230813650837056",
          type: ChannelType.GuildText,
        },
      },
    },
    type: ApplicationCommandType.ChatInput,
  },
};

const applicationCommandInteractionStatsMatch: APIApplicationCommandInteraction = {
  ...fakeBaseAPIApplicationCommandInteraction,
  type: InteractionType.ApplicationCommand,
  guild: {
    features: [],
    id: "fake-guild-id",
    locale: Locale.EnglishUS,
  },
  guild_id: "fake-guild-id",
  data: {
    id: "fake-command-id",
    name: "stats",
    options: [
      {
        name: "match",
        options: [
          {
            name: "id",
            type: ApplicationCommandOptionType.String,
            value: "d81554d7-ddfe-44da-a6cb-000000000ctf",
          },
        ],
        type: ApplicationCommandOptionType.Subcommand,
      },
    ],
    type: ApplicationCommandType.ChatInput,
  },
};

const userContextMenuInteractionPlayerStats: APIUserApplicationCommandGuildInteraction = {
  ...fakeBaseAPIApplicationCommandInteraction,
  type: InteractionType.ApplicationCommand,
  member: Preconditions.checkExists(fakeButtonClickInteraction.member),
  guild: {
    features: [],
    id: "fake-guild-id",
    locale: Locale.EnglishUS,
  },
  guild_id: "fake-guild-id",
  data: {
    id: "fake-command-id",
    name: "Player stats",
    target_id: "target-user-123",
    type: ApplicationCommandType.User,
    resolved: { users: {} },
  },
};

const userContextMenuInteractionCompareStats: APIUserApplicationCommandGuildInteraction = {
  ...fakeBaseAPIApplicationCommandInteraction,
  type: InteractionType.ApplicationCommand,
  member: Preconditions.checkExists(fakeButtonClickInteraction.member),
  guild: {
    features: [],
    id: "fake-guild-id",
    locale: Locale.EnglishUS,
  },
  guild_id: "fake-guild-id",
  data: {
    id: "fake-command-id",
    name: "Compare stats",
    target_id: "target-user-123",
    type: ApplicationCommandType.User,
    resolved: { users: {} },
  },
};

const applicationCommandInteractionStatsFix: APIApplicationCommandInteraction = {
  ...fakeBaseAPIApplicationCommandInteraction,
  type: InteractionType.ApplicationCommand,
  guild: {
    features: [],
    id: "fake-guild-id",
    locale: Locale.EnglishUS,
  },
  guild_id: "fake-guild-id",
  data: {
    id: "fake-command-id",
    name: "stats",
    options: [
      {
        name: "fix",
        options: [
          {
            name: "queue_number",
            type: ApplicationCommandOptionType.Integer,
            value: 777,
          },
        ],
        type: ApplicationCommandOptionType.Subcommand,
      },
    ],
    type: ApplicationCommandType.ChatInput,
  },
};

describe("StatsCommand", () => {
  let statsCommand: StatsCommand;
  let services: Services;
  let env: Env;
  let appDataPutSpy: MockInstance<typeof env.APP_DATA.put>;
  let updateDeferredReplySpy: MockInstance<typeof services.discordService.updateDeferredReply>;
  let updateDeferredReplyWithErrorSpy: MockInstance<typeof services.discordService.updateDeferredReplyWithError>;

  beforeEach(() => {
    env = aFakeEnvWith();
    services = installFakeServicesWith({ env });
    statsCommand = new StatsCommand(services, env);
    appDataPutSpy = vi.spyOn(env.APP_DATA, "put").mockResolvedValue();

    updateDeferredReplySpy = vi.spyOn(services.discordService, "updateDeferredReply").mockResolvedValue(apiMessage);
    updateDeferredReplyWithErrorSpy = vi
      .spyOn(services.discordService, "updateDeferredReplyWithError")
      .mockResolvedValue(apiMessage);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockPlayedQueues(queueChannelIds: readonly string[]): void {
    vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue(
      queueChannelIds.map((channelId) => aFakeNeatQueueConfigRow({ ChannelId: channelId })),
    );
    vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
      aFakeDiscordAssociationsRow({ DiscordId: "discord-user-1", XboxId: "xuid-1" }),
      aFakeDiscordAssociationsRow({ DiscordId: "discord-user-2", XboxId: "xuid-2" }),
    ]);
    vi.spyOn(services.leaderboardService, "getLeaderboardPlayerStats").mockImplementation(async ({ xboxXuid }) =>
      Promise.resolve({
        stats: aFakeLeaderboardPlayerStatsRow({ XboxXuid: xboxXuid, Gamertag: `gamertag-${xboxXuid}` }),
        window: LeaderboardWindow.ThreeMonths,
        resetAt: null,
        startEpochSeconds: 0,
        minGamesPlayed: 1,
        defaultAggregation: LeaderboardMetricAggregation.Total,
      }),
    );
    vi.spyOn(services.leaderboardService, "getLeaderboardPlayerMetricRanks").mockResolvedValue(new Map());
  }

  function getQueueSelectLabels(customId: string): string[] {
    const components = updateDeferredReplySpy.mock.calls[0]?.[1]?.components ?? [];

    for (const actionRow of components) {
      if (actionRow.type !== ComponentType.ActionRow) {
        continue;
      }

      for (const component of actionRow.components) {
        if (
          component.type === ComponentType.StringSelect &&
          (component.custom_id === customId || getPlayerCompareControlIdBase(component.custom_id) === customId)
        ) {
          return component.options.map((option) => option.label);
        }
      }
    }

    return [];
  }

  describe("execute(): subcommand neatqueue", () => {
    beforeEach(() => {
      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "neatqueue",
        mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>([
          ["channel", "1234567890"],
          ["queue", 5],
        ]),
        options: [],
      });
    });

    it("returns response and jobToComplete", () => {
      const { response, jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);

      expect(response).toEqual<APIInteractionResponse>({
        type: InteractionResponseType.DeferredChannelMessageWithSource,
      });
      expect(jobToComplete).toBeInstanceOf(Function);
    });

    describe("jobToComplete", () => {
      let jobToComplete: (() => Promise<void>) | undefined;
      let getTeamsFromQueueSpy: MockInstance<typeof services.discordService.getTeamsFromQueueResult>;
      let getSeriesFromDiscordQueueSpy: MockInstance<typeof services.haloService.getSeriesFromDiscordQueue>;
      let getMessageFromInteractionTokenSpy: MockInstance<
        typeof services.discordService.getMessageFromInteractionToken
      >;
      let getChannelSpy: MockInstance<typeof services.discordService.getChannel>;
      let startThreadFromMessageSpy: MockInstance<typeof services.discordService.startThreadFromMessage>;
      let createMessageSpy: MockInstance<typeof services.discordService.createMessage>;
      let updateDiscordAssociationsSpy: MockInstance<typeof services.haloService.updateDiscordAssociations>;

      beforeEach(() => {
        getTeamsFromQueueSpy = vi
          .spyOn(services.discordService, "getTeamsFromQueueResult")
          .mockResolvedValue(discordNeatQueueData);
        getSeriesFromDiscordQueueSpy = vi
          .spyOn(services.haloService, "getSeriesFromDiscordQueue")
          .mockResolvedValue([
            Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
            Preconditions.checkExists(getMatchStats("e20900f9-4c6c-4003-a175-00000000koth")),
            Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
          ]);
        getMessageFromInteractionTokenSpy = vi
          .spyOn(services.discordService, "getMessageFromInteractionToken")
          .mockResolvedValue(apiMessage);
        getChannelSpy = vi.spyOn(services.discordService, "getChannel").mockResolvedValue(textChannel);
        startThreadFromMessageSpy = vi
          .spyOn(services.discordService, "startThreadFromMessage")
          .mockResolvedValue(channelThreadsResult);
        createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
        updateDiscordAssociationsSpy = vi.spyOn(services.haloService, "updateDiscordAssociations").mockResolvedValue();

        const { jobToComplete: jtc } = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);
        jobToComplete = jtc;
      });

      it("fetches queue data from discordService", async () => {
        await jobToComplete?.();

        expect(getTeamsFromQueueSpy).toHaveBeenCalledWith("fake-guild-id", "1234567890", 5);
      });

      it("calls discordService.updateDeferredReplyWithError with an error when no data is returned from getTeamsFromQueue", async () => {
        const expectedError = new Error("No queue found");
        getTeamsFromQueueSpy.mockReset().mockRejectedValue(expectedError);

        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledOnce();
        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith("fake-token", expectedError, {
          preserveMessage: undefined,
        });
      });

      it('fetches series data from haloService using "getSeriesFromDiscordQueue" with expected data', async () => {
        await jobToComplete?.();

        expect(getSeriesFromDiscordQueueSpy).toHaveBeenCalledOnce();
        expect(getSeriesFromDiscordQueueSpy.mock.lastCall).toMatchInlineSnapshot(`
          [
            {
              "endDateTime": 2024-11-26T11:30:00.000Z,
              "startDateTime": 2024-11-26T05:30:00.000Z,
              "teams": [
                [
                  {
                    "globalName": "DiscordUser01",
                    "guildNickname": null,
                    "id": "000000000000000001",
                    "username": "discord_user_01",
                  },
                  {
                    "globalName": "DiscordUser02",
                    "guildNickname": null,
                    "id": "000000000000000002",
                    "username": "discord_user_02",
                  },
                  {
                    "globalName": null,
                    "guildNickname": null,
                    "id": "000000000000000003",
                    "username": "discord_user_03",
                  },
                  {
                    "globalName": "gamertag0000000000004",
                    "guildNickname": null,
                    "id": "000000000000000004",
                    "username": "not_discord_user_04",
                  },
                ],
                [
                  {
                    "globalName": "DiscordUser05",
                    "guildNickname": null,
                    "id": "000000000000000005",
                    "username": "discord_user_05",
                  },
                  {
                    "globalName": "DiscordUser06",
                    "guildNickname": null,
                    "id": "000000000000000006",
                    "username": "discord_user_06",
                  },
                  {
                    "globalName": "DiscordUser07",
                    "guildNickname": null,
                    "id": "000000000000000007",
                    "username": "discord_user_07",
                  },
                  {
                    "globalName": "DiscordUser08",
                    "guildNickname": null,
                    "id": "000000000000000008",
                    "username": "discord_user_08",
                  },
                ],
              ],
            },
          ]
        `);
      });

      it("calls discordService.updateDeferredReply with series embeds", async () => {
        await jobToComplete?.();

        expect(updateDeferredReplySpy).toHaveBeenCalledOnce();
        expect(updateDeferredReplySpy.mock.lastCall).toMatchSnapshot();
      });

      it("calls discordService.getMessageFromInteractionToken", async () => {
        await jobToComplete?.();

        expect(getMessageFromInteractionTokenSpy).toHaveBeenCalledWith(
          applicationCommandInteractionStatsNeatQueue.token,
        );
      });

      it("calls discordService.getChannel to get the message channel details", async () => {
        await jobToComplete?.();

        expect(getChannelSpy).toHaveBeenCalledWith("1299532381308325949");
      });

      describe("message channel type = GuildText", () => {
        it("calls discordService.startThreadFromMessage", async () => {
          await jobToComplete?.();

          expect(startThreadFromMessageSpy).toHaveBeenCalledWith(
            "1299532381308325949",
            "1314562775950954626",
            "Queue #777 series stats (🦅 2:1 🐍)",
          );
        });

        it("adds series summary and game stats to the thread when guildConfig StatsReturn is SERIES_AND_GAMES", async () => {
          const getGuildConfigSpy = vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
            aFakeGuildConfigRow({
              StatsReturn: StatsReturnType.SERIES_AND_GAMES,
            }),
          );

          await jobToComplete?.();

          expect(getGuildConfigSpy).toHaveBeenCalledWith("fake-guild-id");
          expect(createMessageSpy).toHaveBeenCalledTimes(6);
          expect(createMessageSpy.mock.calls).toMatchSnapshot();
        });

        it("does not add games to the thread when guildConfig StatsReturn is SERIES_ONLY", async () => {
          const getGuildConfigSpy = vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
            aFakeGuildConfigRow({
              StatsReturn: StatsReturnType.SERIES_ONLY,
            }),
          );

          await jobToComplete?.();

          expect(getGuildConfigSpy).toHaveBeenCalledWith("fake-guild-id");
          expect(createMessageSpy).toHaveBeenCalledTimes(4);
        });
      });

      describe.each([ChannelType.GuildText, ChannelType.PublicThread])("thread score in channel type %s", (type) => {
        it.each([
          { ambiguous: false, suffix: " (🦅 2:0 🐍)" },
          { ambiguous: true, suffix: "" },
        ])("uses match-derived identity and omits ambiguity: $ambiguous", async ({ ambiguous, suffix }) => {
          expect.assertions(2);
          const anchor = aMatchWithSwappableRosters({
            matchId: "thread-anchor",
            startTime: "2024-11-26T10:00:00Z",
            mapAssetId: "thread-map-1",
            team0PlayerIds: ["1", "2", "3", "4"],
            team1PlayerIds: ["5", "6", "7", "8"],
            team0Outcome: MatchOutcome.Win,
            team1Outcome: MatchOutcome.Loss,
          });
          const swapped = aMatchWithSwappableRosters({
            matchId: "thread-swapped",
            startTime: "2024-11-26T11:00:00Z",
            mapAssetId: "thread-map-2",
            team0PlayerIds: ambiguous ? ["1", "5"] : ["5", "6", "1", "9"],
            team1PlayerIds: ambiguous ? ["2", "6"] : ["2", "3", "4", "7"],
            team0Outcome: MatchOutcome.Loss,
            team1Outcome: MatchOutcome.Win,
          });
          getSeriesFromDiscordQueueSpy.mockResolvedValue([swapped, anchor]);
          getChannelSpy.mockResolvedValue(type === ChannelType.GuildText ? textChannel : threadChannel);
          const renameSpy = vi.spyOn(services.discordService, "trySetThreadName").mockResolvedValue();

          await jobToComplete?.();

          if (type === ChannelType.GuildText) {
            expect(startThreadFromMessageSpy).toHaveBeenCalledWith(
              apiMessage.channel_id,
              apiMessage.id,
              `Queue #777 series stats${suffix}`,
            );
            expect(renameSpy).not.toHaveBeenCalled();
          } else {
            expect(renameSpy).toHaveBeenCalledWith(
              threadChannel.id,
              `Queue #777 series stats${suffix}`,
              threadChannel.name,
            );
            expect(startThreadFromMessageSpy).not.toHaveBeenCalled();
          }
        });
      });

      describe.each([
        [ChannelType.AnnouncementThread, "AnnouncementThread"],
        [ChannelType.PublicThread, "PublicThread"],
        [ChannelType.PrivateThread, "PrivateThread"],
      ])("message channel type = %s", (channelType, typeName) => {
        beforeEach(() => {
          getChannelSpy.mockReset().mockResolvedValue({
            ...threadChannel,
            type: channelType,
          } as APIThreadChannel);
        });

        it(`does not call discordService.startThreadFromMessage if message channel type is ${typeName}`, async () => {
          await jobToComplete?.();

          expect(startThreadFromMessageSpy).not.toHaveBeenCalled();
        });

        it("renames the existing thread to include the series score", async () => {
          const trySetThreadNameSpy = vi.spyOn(services.discordService, "trySetThreadName").mockResolvedValue();

          await jobToComplete?.();

          expect(trySetThreadNameSpy).toHaveBeenCalledWith(
            "thread-channel-id",
            "Queue #777 series stats (🦅 2:1 🐍)",
            threadChannel.name,
          );
        });

        it("calls createMessage with the thread channel id", async () => {
          await jobToComplete?.();

          expect(createMessageSpy).toHaveBeenCalledTimes(4);
          expect(createMessageSpy).toHaveBeenNthCalledWith(1, "thread-channel-id", expect.anything());
          expect(createMessageSpy).toHaveBeenNthCalledWith(2, "thread-channel-id", expect.anything());
          expect(createMessageSpy).toHaveBeenNthCalledWith(3, "thread-channel-id", expect.anything());
          expect(createMessageSpy).toHaveBeenNthCalledWith(4, "thread-channel-id", expect.anything());
        });
      });

      it("calls haloService.updateDiscordAssociations", async () => {
        await jobToComplete?.();

        expect(updateDiscordAssociationsSpy).toHaveBeenCalledWith();
      });

      it("caches resolved discord series stats after posting embeds", async () => {
        await jobToComplete?.();

        expect(appDataPutSpy).toHaveBeenCalledWith(
          getDiscordSeriesStatsCacheKey("fake-guild-id", 777),
          expect.any(String),
          expect.objectContaining({ expirationTtl: DISCORD_SERIES_STATS_RESOLVED_CACHE_TTL_SECONDS }),
        );
      });

      it("calls discordService.updateDeferredReplyWithError with an error when an error is thrown", async () => {
        const error = new Error("An error occurred.");
        getSeriesFromDiscordQueueSpy.mockReset().mockRejectedValue(error);

        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledOnce();
        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith("fake-token", error, {
          preserveMessage: undefined,
        });
      });

      it("reports the Create Public Threads permission and preserves the series overview when thread creation is forbidden", async () => {
        startThreadFromMessageSpy
          .mockReset()
          .mockRejectedValue(new DiscordError(403, { code: 50013, message: "Missing Permissions" }));

        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledOnce();
        const [, error, options] = Preconditions.checkExists(updateDeferredReplyWithErrorSpy.mock.lastCall);
        expect(error).toBeInstanceOf(EndUserError);
        expect(Preconditions.checkExists(error as EndUserError).endUserMessage).toContain("**Create Public Threads**");
        expect(Preconditions.checkExists(error as EndUserError).actions).toEqual(["retry"]);
        expect(options?.preserveMessage?.embeds).toEqual(updateDeferredReplySpy.mock.calls[0]?.[1]?.embeds);
      });

      it("reports the message sending permissions when posting series stats is forbidden", async () => {
        createMessageSpy
          .mockReset()
          .mockRejectedValue(new DiscordError(403, { code: 50013, message: "Missing Permissions" }));

        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledOnce();
        const [, error, options] = Preconditions.checkExists(updateDeferredReplyWithErrorSpy.mock.lastCall);
        expect(error).toBeInstanceOf(EndUserError);
        expect(Preconditions.checkExists(error as EndUserError).endUserMessage).toContain("**Send Messages**");
        expect(Preconditions.checkExists(error as EndUserError).endUserMessage).toContain(
          "**Send Messages in Threads**",
        );
        expect(options?.preserveMessage?.embeds).toEqual(updateDeferredReplySpy.mock.calls[0]?.[1]?.embeds);
      });

      it("does not rewrite non-permission Discord failures as a permissions error", async () => {
        const discordError = new DiscordError(500, { code: 0, message: "Internal Server Error" });
        createMessageSpy.mockReset().mockRejectedValue(discordError);

        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledOnce();
        expect(updateDeferredReplyWithErrorSpy.mock.lastCall?.[1]).toBe(discordError);
      });
    });

    describe("in a thread without channel or queue options", () => {
      const threadInteraction: APIApplicationCommandInteraction = {
        ...applicationCommandInteractionStatsNeatQueue,
        channel: {
          ...threadChannel,
          type: ChannelType.PublicThread,
          parent_id: "parent-channel-id",
        },
      };

      beforeEach(() => {
        vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
          name: "neatqueue",
          mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>(),
          options: [],
        });
      });

      it("returns response and jobToComplete for in-thread execution", () => {
        const { response, jobToComplete } = statsCommand.execute(threadInteraction);

        expect(response).toEqual<APIInteractionResponse>({
          type: InteractionResponseType.DeferredChannelMessageWithSource,
        });
        expect(jobToComplete).toBeInstanceOf(Function);
      });

      describe("jobToComplete for thread", () => {
        let jobToComplete: (() => Promise<void>) | undefined;
        let getMessagesSpy: MockInstance<typeof services.discordService.getMessages>;
        let getTeamsFromMessageSpy: MockInstance<typeof services.discordService.getTeamsFromMessage>;
        let bulkDeleteMessagesSpy: MockInstance<typeof services.discordService.bulkDeleteMessages>;
        let getSeriesFromDiscordQueueSpy: MockInstance<typeof services.haloService.getSeriesFromDiscordQueue>;
        let createMessageSpy: MockInstance<typeof services.discordService.createMessage>;
        let updateDiscordAssociationsSpy: MockInstance<typeof services.haloService.updateDiscordAssociations>;

        let guiltySparkErrorMessage: APIMessage;
        let threadFirstMessage: APIMessage;

        beforeEach(() => {
          guiltySparkErrorMessage = {
            ...apiMessage,
            id: "guilty-spark-error-message-id",
            author: {
              ...apiMessage.author,
              id: env.DISCORD_APP_ID,
              bot: true,
            },
            embeds: [
              {
                title: "Something went wrong",
                description: "Something went wrong while trying to post series data",
                color: 16711680,
                fields: [
                  {
                    name: "Additional Information",
                    value: "**Channel**: <#1251448849298362419>\n**Queue**: 5710\n**Completed**: <t:1763993169:f>",
                  },
                ],
              },
            ],
          };

          threadFirstMessage = {
            ...apiMessage,
            id: "thread-first-message-id",
            type: MessageType.ThreadStarterMessage,
            referenced_message: {
              ...apiMessage,
              id: "neat-queue-result-message-id",
              author: {
                ...apiMessage.author,
                id: "857633321064595466",
                bot: true,
              },
              embeds: [
                {
                  title: "🏆 Winner For Queue#5710 🏆",
                  color: 16711680,
                  timestamp: "2024-11-26T11:30:00.000000+00:00",
                  fields: [
                    {
                      name: "__Eagle__",
                      value: "<@000000000000000001> *+30.3* **(1030.3)**",
                      inline: true,
                    },
                    {
                      name: "Cobra",
                      value: "<@000000000000000005> *-30.3* **(969.7)**",
                      inline: true,
                    },
                  ],
                },
              ],
            },
          };
          getMessagesSpy = vi
            .spyOn(services.discordService, "getMessages")
            .mockResolvedValue([guiltySparkErrorMessage, threadFirstMessage]);
          getTeamsFromMessageSpy = vi
            .spyOn(services.discordService, "getTeamsFromMessage")
            .mockResolvedValue(discordNeatQueueData);
          bulkDeleteMessagesSpy = vi.spyOn(services.discordService, "bulkDeleteMessages").mockResolvedValue();
          getSeriesFromDiscordQueueSpy = vi
            .spyOn(services.haloService, "getSeriesFromDiscordQueue")
            .mockResolvedValue([
              Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
              Preconditions.checkExists(getMatchStats("e20900f9-4c6c-4003-a175-00000000koth")),
              Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
            ]);
          createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
          updateDiscordAssociationsSpy = vi
            .spyOn(services.haloService, "updateDiscordAssociations")
            .mockResolvedValue();

          const { jobToComplete: jtc } = statsCommand.execute(threadInteraction);
          jobToComplete = jtc;
        });

        it("throws error if not in a thread channel", async () => {
          const nonThreadInteraction: APIApplicationCommandInteraction = {
            ...threadInteraction,
            channel: {
              id: "text-channel-id",
              type: ChannelType.GuildText,
              guild_id: "fake-guild-id",
            } as typeof textChannel,
          };

          vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
            name: "neatqueue",
            mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>(),
            options: [],
          });

          // Don't need to setup getMessages mock since it should fail before that call
          const { jobToComplete: nonThreadJob } = statsCommand.execute(nonThreadInteraction);
          await nonThreadJob?.();

          expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledOnce();
          const errorArg = updateDeferredReplyWithErrorSpy.mock.lastCall?.[1];
          // Just verify an error was thrown, the exact type doesn't matter for this edge case
          expect(errorArg).toBeInstanceOf(Error);
        });

        it("fetches thread messages", async () => {
          await jobToComplete?.();

          expect(getMessagesSpy).toHaveBeenCalledWith("thread-channel-id");
        });

        it("throws error if first message is not from NeatQueue", async () => {
          getMessagesSpy.mockResolvedValue([
            {
              ...threadFirstMessage,
              referenced_message: {
                ...Preconditions.checkExists(threadFirstMessage.referenced_message),
                author: {
                  ...apiMessage.author,
                  id: "wrong-bot-id",
                  bot: true,
                },
              },
            },
          ]);

          await jobToComplete?.();

          expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledOnce();
          const errorArg = updateDeferredReplyWithErrorSpy.mock.lastCall?.[1];
          expect(errorArg).toBeInstanceOf(Error);
          expect((errorArg as Error).message).toContain("not from NeatQueue");
        });

        it("parses previous error messages from Guilty Spark", async () => {
          await jobToComplete?.();

          expect(bulkDeleteMessagesSpy).toHaveBeenCalledWith(
            "thread-channel-id",
            ["guilty-spark-error-message-id"],
            "Cleaning up previous Guilty Spark messages before computing data",
          );
        });

        it("handles retry when previous error has Channel, Queue, and Completed data", async () => {
          const handleRetrySpy = vi.spyOn(services.neatQueueService, "handleRetry").mockResolvedValue();

          await jobToComplete?.();

          expect(handleRetrySpy).toHaveBeenCalledWith<Parameters<typeof services.neatQueueService.handleRetry>>({
            errorEmbed: expect.objectContaining({
              data: {
                Channel: "<#1251448849298362419>",
                Queue: "5710",
                Completed: "<t:1763993169:f>",
              },
            }) as EndUserError,
            guildId: "fake-guild-id",
            interaction: threadInteraction,
          });
          expect(getTeamsFromMessageSpy).not.toHaveBeenCalled();
        });

        it("processes queue message directly when no retry data available", async () => {
          getMessagesSpy.mockResolvedValue([threadFirstMessage]);

          await jobToComplete?.();

          expect(getTeamsFromMessageSpy).toHaveBeenCalledWith("fake-guild-id", threadFirstMessage.referenced_message);
        });

        it("calls getSeriesFromDiscordQueue with correct parameters", async () => {
          getMessagesSpy.mockResolvedValue([threadFirstMessage]);

          await jobToComplete?.();

          expect(getSeriesFromDiscordQueueSpy).toHaveBeenCalledWith<
            Parameters<typeof services.haloService.getSeriesFromDiscordQueue>
          >({
            teams: expect.arrayContaining([
              expect.arrayContaining([
                expect.objectContaining({
                  id: "000000000000000001",
                  username: "discord_user_01",
                }),
              ]),
            ]) as MatchPlayer[][],
            startDateTime: expect.any(Date) as Date,
            endDateTime: expect.any(Date) as Date,
          });
        });

        it("posts series embeds directly to thread", async () => {
          getMessagesSpy.mockResolvedValue([threadFirstMessage]);

          await jobToComplete?.();

          expect(updateDeferredReplySpy).toHaveBeenCalledOnce();
          expect(createMessageSpy).toHaveBeenCalledWith("thread-channel-id", expect.anything());
        });

        it("renames the thread to include the series score", async () => {
          getMessagesSpy.mockResolvedValue([threadFirstMessage]);
          const trySetThreadNameSpy = vi.spyOn(services.discordService, "trySetThreadName").mockResolvedValue();

          await jobToComplete?.();

          expect(trySetThreadNameSpy).toHaveBeenCalledWith(
            "thread-channel-id",
            expect.stringMatching(/^Queue #\d+ series stats \(.+\)$/) as string,
            threadInteraction.channel.name,
          );
        });

        it("posts game stats when StatsReturn is SERIES_AND_GAMES", async () => {
          getMessagesSpy.mockResolvedValue([threadFirstMessage]);
          vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
            aFakeGuildConfigRow({
              StatsReturn: StatsReturnType.SERIES_AND_GAMES,
            }),
          );

          await jobToComplete?.();

          expect(createMessageSpy.mock.calls.length).toBeGreaterThan(2);
        });

        it("only posts Load Games button when StatsReturn is SERIES_ONLY", async () => {
          getMessagesSpy.mockResolvedValue([threadFirstMessage]);
          vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
            aFakeGuildConfigRow({
              StatsReturn: StatsReturnType.SERIES_ONLY,
            }),
          );

          await jobToComplete?.();

          const buttonCall = createMessageSpy.mock.calls.find((call) => call[1].components != null);
          expect(buttonCall).toBeDefined();
          expect(buttonCall?.[1]?.components?.[0]).toMatchObject({
            type: ComponentType.ActionRow,
            components: [
              expect.objectContaining({
                custom_id: "btn_stats_load_games",
              }),
            ],
          });
        });

        it("calls updateDiscordAssociations after processing", async () => {
          getMessagesSpy.mockResolvedValue([threadFirstMessage]);

          await jobToComplete?.();

          expect(updateDiscordAssociationsSpy).toHaveBeenCalled();
        });

        it("caches resolved discord series stats after posting embeds", async () => {
          getMessagesSpy.mockResolvedValue([threadFirstMessage]);

          await jobToComplete?.();

          expect(appDataPutSpy).toHaveBeenCalledWith(
            getDiscordSeriesStatsCacheKey("fake-guild-id", 777),
            expect.any(String),
            expect.objectContaining({ expirationTtl: DISCORD_SERIES_STATS_RESOLVED_CACHE_TTL_SECONDS }),
          );
        });

        it("appends previous error data when new error occurs", async () => {
          getMessagesSpy.mockResolvedValue([threadFirstMessage]);
          getSeriesFromDiscordQueueSpy.mockReset().mockRejectedValue(new Error("API error"));

          await jobToComplete?.();

          expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledOnce();
        });
      });

      it("uses parent_id as channel when in thread with queue option specified", () => {
        vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
          name: "neatqueue",
          mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>([["queue", 5710]]),
          options: [],
        });

        const { jobToComplete } = statsCommand.execute(threadInteraction);

        expect(jobToComplete).toBeInstanceOf(Function);
      });
    });
  });

  describe("execute(): subcommand match", () => {
    beforeEach(() => {
      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "match",
        mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>([
          ["id", "d81554d7-ddfe-44da-a6cb-000000000ctf"],
        ]),
        options: [],
      });
    });

    it("returns response and jobToComplete", () => {
      const { response, jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsMatch);

      expect(response).toEqual({
        data: {},
        type: InteractionResponseType.DeferredChannelMessageWithSource,
      });
      expect(jobToComplete).toBeInstanceOf(Function);
    });

    it("returns an error state for missing options 'id'", () => {
      vi.spyOn(services.discordService, "extractSubcommand")
        .mockReset()
        .mockReturnValue({
          name: "match",
          mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>([["private", true]]),
          options: [],
        });

      const { response, jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsMatch);
      expect(response).toEqual({
        type: InteractionResponseType.ChannelMessageWithSource,
        data: {
          content: "Error: Missing match id",
          flags: MessageFlags.Ephemeral,
        },
      });
      expect(jobToComplete).toBeUndefined();
    });

    describe("jobToComplete", () => {
      const ctfMatch = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      let jobToComplete: (() => Promise<void>) | undefined;
      let getMatchDetailsSpy: MockInstance;
      let getPlayerXuidsToGamertagsSpy: MockInstance;

      beforeEach(() => {
        getMatchDetailsSpy = vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([ctfMatch]);
        getPlayerXuidsToGamertagsSpy = vi
          .spyOn(services.haloService, "getPlayerXuidsToGametags")
          .mockResolvedValue(getPlayerXuidsToGametags());

        const { jobToComplete: jtc } = statsCommand.execute(applicationCommandInteractionStatsMatch);
        jobToComplete = jtc;
      });

      it("calls haloService.getMatchDetails", async () => {
        await jobToComplete?.();

        expect(getMatchDetailsSpy).toHaveBeenCalledWith(["d81554d7-ddfe-44da-a6cb-000000000ctf"]);
      });

      it("calls discordService.updateDeferredReply with an error when no data is returned from getMatchDetails", async () => {
        getMatchDetailsSpy.mockReset().mockResolvedValue([]);

        await jobToComplete?.();

        expect(updateDeferredReplySpy).toHaveBeenCalledOnce();
        expect(updateDeferredReplySpy).toHaveBeenCalledWith("fake-token", {
          content: "Match not found",
        });
      });

      it("calls haloService.getPlayerXuidsToGamertags with the match data", async () => {
        await jobToComplete?.();

        expect(getPlayerXuidsToGamertagsSpy).toHaveBeenCalledWith(ctfMatch, { presentAtBeginningOnly: true });
      });

      it("calls discordService.updateDeferredReply with match embeds", async () => {
        await jobToComplete?.();

        expect(updateDeferredReplySpy).toHaveBeenCalledOnce();
        expect(updateDeferredReplySpy.mock.lastCall).toMatchSnapshot();
      });

      it("calls discordService.updateDeferredReplyWithError with an error when an error is thrown", async () => {
        const error = new Error("An error occurred.");
        getMatchDetailsSpy.mockReset().mockRejectedValue(error);

        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledOnce();
        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith("fake-token", error);
      });
    });
  });

  describe("execute(): subcommand fix", () => {
    beforeEach(() => {
      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "fix",
        mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>([
          ["queue_number", 777],
        ]),
        options: [],
      });
    });

    it("returns deferred ephemeral response", () => {
      const { response, jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsFix);

      expect(response).toEqual({
        type: InteractionResponseType.DeferredChannelMessageWithSource,
        data: {
          flags: MessageFlags.Ephemeral,
        },
      });
      expect(jobToComplete).toBeInstanceOf(Function);
    });

    it("returns immediate error when queue_number is missing outside thread", () => {
      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "fix",
        mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>(),
        options: [],
      });

      const { response } = statsCommand.execute(applicationCommandInteractionStatsFix);

      expect(response).toEqual({
        type: InteractionResponseType.ChannelMessageWithSource,
        data: {
          content: "Error: queue_number is required when running /stats fix outside a thread.",
          flags: MessageFlags.Ephemeral,
        },
      });
    });

    it("starts in-thread fix flow when queue_number is omitted", async () => {
      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "fix",
        mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>(),
        options: [],
      });
      const findQueueNumberForThreadSpy = vi
        .spyOn(services.discordService, "findQueueNumberForThread")
        .mockResolvedValue(777);
      const getTeamsFromQueueResultSpy = vi
        .spyOn(services.discordService, "getTeamsFromQueueResult")
        .mockResolvedValue(discordNeatQueueData);
      vi.spyOn(services.discordService, "computeMemberPermissions").mockResolvedValue(0n);
      vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({
          DiscordId: "000000000000000001",
          XboxId: "xuid-1",
        }),
      ]);
      vi.spyOn(services.haloService, "getUsersByXuids").mockResolvedValue([{ xuid: "xuid-1", gamertag: "player-one" }]);
      updateDeferredReplySpy.mockResolvedValue({
        ...apiMessage,
        id: "fix-flow-message-id",
      });
      const setInteractionMetadataSpy = vi.spyOn(services.discordService, "setInteractionMetadata").mockResolvedValue();

      const threadInteraction: APIApplicationCommandInteraction = {
        ...applicationCommandInteractionStatsFix,
        channel: threadChannel,
        member: {
          ...Preconditions.checkExists(applicationCommandInteractionStatsFix.member),
          user: {
            ...Preconditions.checkExists(applicationCommandInteractionStatsFix.member?.user),
            id: "000000000000000001",
          },
        },
      };

      const { response, jobToComplete } = statsCommand.execute(threadInteraction);
      expect(response).toEqual({
        type: InteractionResponseType.DeferredChannelMessageWithSource,
        data: {
          flags: MessageFlags.Ephemeral,
        },
      });

      await jobToComplete?.();

      expect(findQueueNumberForThreadSpy).toHaveBeenCalledWith("fake-guild-id", "thread-channel-id");
      expect(getTeamsFromQueueResultSpy).toHaveBeenCalledWith("fake-guild-id", "parent-id", 777);
      expect(setInteractionMetadataSpy).toHaveBeenCalledWith(
        "statsFix:fix-flow-message-id",
        expect.objectContaining({
          channelId: "parent-id",
          isManualSeries: false,
          sourceKind: "neatqueue-result",
        }),
      );
      const storedMetadata = Preconditions.checkExists(setInteractionMetadataSpy.mock.calls[0]?.[1]) as {
        queueData: Record<string, unknown>;
      };
      expect(storedMetadata.queueData["timestamp"]).toBeUndefined();
      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
    });

    it("propagates an error when the queue can't be resolved from the parent channel", async () => {
      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "fix",
        mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>(),
        options: [],
      });
      vi.spyOn(services.discordService, "findQueueNumberForThread").mockResolvedValue(777);
      const notFoundError = new EndUserError("No queue found within the last 100 messages of <#parent-id>.");
      vi.spyOn(services.discordService, "getTeamsFromQueueResult").mockRejectedValue(notFoundError);
      const findSeriesOverviewMessageSpy = vi
        .spyOn(services.discordService, "findSeriesOverviewMessage")
        .mockResolvedValue(undefined);

      const threadInteraction: APIApplicationCommandInteraction = {
        ...applicationCommandInteractionStatsFix,
        channel: threadChannel,
      };

      const { jobToComplete } = statsCommand.execute(threadInteraction);
      await jobToComplete?.();

      expect(findSeriesOverviewMessageSpy).toHaveBeenCalledWith("fake-guild-id", 777);
      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith("fake-token", notFoundError);
    });

    describe("when the series has no NeatQueue result", () => {
      const manualQueueNumber = 20261003050709;
      const overviewMessage: APIMessage = { ...apiMessage, id: "overview-message-id", channel_id: "post-channel-id" };
      let setInteractionMetadataSpy: MockInstance<typeof services.discordService.setInteractionMetadata>;
      let getTeamsFromSeriesOverviewSpy: MockInstance<typeof services.discordService.getTeamsFromSeriesOverview>;
      let getTeamsFromQueueResultSpy: MockInstance<typeof services.discordService.getTeamsFromQueueResult>;

      function mockFixSubcommandWith(queueNumber: number): void {
        vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
          name: "fix",
          mappedOptions: new Map([["queue_number", queueNumber]]),
          options: [],
        });
      }

      const queuePlayerInteraction: APIApplicationCommandInteraction = {
        ...applicationCommandInteractionStatsFix,
        member: {
          ...Preconditions.checkExists(applicationCommandInteractionStatsFix.member),
          user: {
            ...Preconditions.checkExists(applicationCommandInteractionStatsFix.member?.user),
            id: "000000000000000001",
          },
        },
      };

      beforeEach(() => {
        getTeamsFromSeriesOverviewSpy = vi
          .spyOn(services.discordService, "getTeamsFromSeriesOverview")
          .mockResolvedValue({ ...discordNeatQueueData, message: overviewMessage, queue: manualQueueNumber });
        getTeamsFromQueueResultSpy = vi.spyOn(services.discordService, "getTeamsFromQueueResult");
        vi.spyOn(services.discordService, "computeMemberPermissions").mockResolvedValue(0n);
        vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
          aFakeDiscordAssociationsRow({ DiscordId: "000000000000000001", XboxId: "xuid-1" }),
        ]);
        vi.spyOn(services.haloService, "getUsersByXuids").mockResolvedValue([
          { xuid: "xuid-1", gamertag: "player-one" },
        ]);
        updateDeferredReplySpy.mockResolvedValue({ ...apiMessage, id: "fix-flow-message-id" });
        setInteractionMetadataSpy = vi.spyOn(services.discordService, "setInteractionMetadata").mockResolvedValue();
      });

      it("loads a manual series from its Guilty Spark overview", async () => {
        mockFixSubcommandWith(manualQueueNumber);
        const findSeriesOverviewMessageSpy = vi
          .spyOn(services.discordService, "findSeriesOverviewMessage")
          .mockResolvedValue(overviewMessage);

        const { jobToComplete } = statsCommand.execute(queuePlayerInteraction);
        await jobToComplete?.();

        expect(getTeamsFromQueueResultSpy).not.toHaveBeenCalled();
        expect(findSeriesOverviewMessageSpy).toHaveBeenCalledWith("fake-guild-id", manualQueueNumber);
        expect(getTeamsFromSeriesOverviewSpy).toHaveBeenCalledWith("fake-guild-id", overviewMessage, manualQueueNumber);
        expect(setInteractionMetadataSpy).toHaveBeenCalledWith(
          "statsFix:fix-flow-message-id",
          expect.objectContaining({
            channelId: "post-channel-id",
            isManualSeries: true,
            sourceKind: "series-overview",
          }),
        );
        expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      });

      it("returns an error when a manual series overview cannot be found", async () => {
        mockFixSubcommandWith(manualQueueNumber);
        vi.spyOn(services.discordService, "findSeriesOverviewMessage").mockResolvedValue(undefined);

        const { jobToComplete } = statsCommand.execute(queuePlayerInteraction);
        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
          "fake-token",
          expect.objectContaining({
            message: `Could not find series stats for queue #${manualQueueNumber.toString()}.`,
          }),
        );
      });

      it("falls back to the series overview when the NeatQueue result cannot be found", async () => {
        mockFixSubcommandWith(42);
        getTeamsFromQueueResultSpy.mockRejectedValue(new EndUserError("No queue found"));
        vi.spyOn(services.discordService, "findSeriesOverviewMessage").mockResolvedValue(overviewMessage);

        const { jobToComplete } = statsCommand.execute(queuePlayerInteraction);
        await jobToComplete?.();

        expect(getTeamsFromSeriesOverviewSpy).toHaveBeenCalledWith("fake-guild-id", overviewMessage, 42);
        expect(setInteractionMetadataSpy).toHaveBeenCalledWith(
          "statsFix:fix-flow-message-id",
          expect.objectContaining({ isManualSeries: false, sourceKind: "series-overview" }),
        );
        expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      });

      it("recognizes manually created series with a regular queue number", async () => {
        mockFixSubcommandWith(42);
        const manualOverviewMessage: APIMessage = {
          ...overviewMessage,
          embeds: [
            {
              type: EmbedType.Rich,
              color: 0x3498db,
              title: "Series stats for queue #42 (🦅 2:1 🐍)",
              fields: [{ name: "Created manually by", value: "<@user-id>" }],
            },
          ],
        };
        getTeamsFromQueueResultSpy.mockRejectedValue(new EndUserError("No queue found"));
        vi.spyOn(services.discordService, "findSeriesOverviewMessage").mockResolvedValue(manualOverviewMessage);

        const { jobToComplete } = statsCommand.execute(queuePlayerInteraction);
        await jobToComplete?.();

        expect(setInteractionMetadataSpy).toHaveBeenCalledWith(
          "statsFix:fix-flow-message-id",
          expect.objectContaining({ isManualSeries: true, sourceKind: "series-overview" }),
        );
      });

      it("loads the series from the overview a thread was started from", async () => {
        vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
          name: "fix",
          mappedOptions: new Map(),
          options: [],
        });
        vi.spyOn(services.discordService, "findQueueNumberForThread").mockResolvedValue(undefined);
        const starterOverview: APIMessage = {
          ...overviewMessage,
          author: { ...overviewMessage.author, id: env.DISCORD_APP_ID },
          embeds: [
            {
              type: EmbedType.Rich,
              color: 0x3498db,
              title: `Series stats for queue #${manualQueueNumber.toString()} (🦅 2:1 🐍)`,
            },
          ],
        };
        vi.spyOn(services.discordService, "getMessage").mockResolvedValue(starterOverview);

        const { jobToComplete } = statsCommand.execute({ ...queuePlayerInteraction, channel: threadChannel });
        await jobToComplete?.();

        expect(getTeamsFromSeriesOverviewSpy).toHaveBeenCalledWith("fake-guild-id", starterOverview, manualQueueNumber);
        expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      });
    });

    it("returns an actionable error when the thread's queue number cannot be determined", async () => {
      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "fix",
        mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>(),
        options: [],
      });
      vi.spyOn(services.discordService, "findQueueNumberForThread").mockResolvedValue(undefined);
      vi.spyOn(services.discordService, "getMessage").mockResolvedValue(apiMessage);
      const getTeamsFromQueueResultSpy = vi.spyOn(services.discordService, "getTeamsFromQueueResult");
      const getTeamsFromMessageSpy = vi.spyOn(services.discordService, "getTeamsFromMessage");

      const threadInteraction: APIApplicationCommandInteraction = {
        ...applicationCommandInteractionStatsFix,
        channel: threadChannel,
      };

      const { jobToComplete } = statsCommand.execute(threadInteraction);
      await jobToComplete?.();

      expect(getTeamsFromQueueResultSpy).not.toHaveBeenCalled();
      expect(getTeamsFromMessageSpy).not.toHaveBeenCalled();
      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message:
            "Could not determine which queue this thread's stats are for. Try running /stats fix queue_number:<queue> from the parent channel instead.",
        }),
      );
    });

    it("returns an actionable error when the thread starter message cannot be fetched", async () => {
      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "fix",
        mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>(),
        options: [],
      });
      vi.spyOn(services.discordService, "findQueueNumberForThread").mockResolvedValue(undefined);
      vi.spyOn(services.discordService, "getMessage").mockRejectedValue(new Error("Unknown Message"));

      const threadInteraction: APIApplicationCommandInteraction = {
        ...applicationCommandInteractionStatsFix,
        channel: threadChannel,
      };

      const { jobToComplete } = statsCommand.execute(threadInteraction);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message:
            "Could not determine which queue this thread's stats are for. Try running /stats fix queue_number:<queue> from the parent channel instead.",
        }),
      );
    });

    it("falls back to the NeatQueue thread starter message when the thread has no series overview", async () => {
      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "fix",
        mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>(),
        options: [],
      });
      vi.spyOn(services.discordService, "findQueueNumberForThread").mockResolvedValue(undefined);
      const getMessageSpy = vi
        .spyOn(services.discordService, "getMessage")
        .mockResolvedValue(discordNeatQueueData.message);
      const getTeamsFromMessageSpy = vi
        .spyOn(services.discordService, "getTeamsFromMessage")
        .mockResolvedValue(discordNeatQueueData);
      const getTeamsFromQueueResultSpy = vi.spyOn(services.discordService, "getTeamsFromQueueResult");
      vi.spyOn(services.discordService, "computeMemberPermissions").mockResolvedValue(0n);
      vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({ DiscordId: "000000000000000001", XboxId: "xuid-1" }),
      ]);
      vi.spyOn(services.haloService, "getUsersByXuids").mockResolvedValue([{ xuid: "xuid-1", gamertag: "player-one" }]);
      updateDeferredReplySpy.mockResolvedValue({ ...apiMessage, id: "fix-flow-message-id" });
      const setInteractionMetadataSpy = vi.spyOn(services.discordService, "setInteractionMetadata").mockResolvedValue();

      const threadInteraction: APIApplicationCommandInteraction = {
        ...applicationCommandInteractionStatsFix,
        channel: threadChannel,
        member: {
          ...Preconditions.checkExists(applicationCommandInteractionStatsFix.member),
          user: {
            ...Preconditions.checkExists(applicationCommandInteractionStatsFix.member?.user),
            id: "000000000000000001",
          },
        },
      };

      const { jobToComplete } = statsCommand.execute(threadInteraction);
      await jobToComplete?.();

      expect(getMessageSpy).toHaveBeenCalledWith("parent-id", "thread-channel-id");
      expect(getTeamsFromMessageSpy).toHaveBeenCalledWith("fake-guild-id", discordNeatQueueData.message);
      expect(getTeamsFromQueueResultSpy).not.toHaveBeenCalled();
      expect(setInteractionMetadataSpy).toHaveBeenCalledWith(
        "statsFix:fix-flow-message-id",
        expect.objectContaining({ channelId: "parent-id" }),
      );
      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
    });

    it("starts player selection flow when user is queue player", async () => {
      const queuePlayerInteraction: APIApplicationCommandInteraction = {
        ...applicationCommandInteractionStatsFix,
        member: {
          ...Preconditions.checkExists(applicationCommandInteractionStatsFix.member),
          user: {
            ...Preconditions.checkExists(applicationCommandInteractionStatsFix.member?.user),
            id: "000000000000000001",
          },
        },
      };

      vi.spyOn(services.discordService, "getTeamsFromQueueResult").mockResolvedValue(discordNeatQueueData);
      vi.spyOn(services.discordService, "computeMemberPermissions").mockResolvedValue(0n);
      vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({
          DiscordId: "000000000000000001",
          XboxId: "xuid-1",
        }),
      ]);
      vi.spyOn(services.haloService, "getUsersByXuids").mockResolvedValue([{ xuid: "xuid-1", gamertag: "player-one" }]);
      const getMessageFromInteractionTokenSpy = vi.spyOn(services.discordService, "getMessageFromInteractionToken");
      updateDeferredReplySpy.mockResolvedValue({
        ...apiMessage,
        id: "fix-flow-message-id",
      });
      const setInteractionMetadataSpy = vi.spyOn(services.discordService, "setInteractionMetadata").mockResolvedValue();

      const { jobToComplete } = statsCommand.execute(queuePlayerInteraction);
      await jobToComplete?.();

      expect(getMessageFromInteractionTokenSpy).not.toHaveBeenCalled();
      expect(updateDeferredReplySpy).toHaveBeenCalledWith("fake-token", expect.anything());
      const updatePayload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
      expect(updatePayload.components?.[0]).toMatchObject({
        type: ComponentType.ActionRow,
        components: [
          expect.objectContaining({
            type: ComponentType.StringSelect,
            custom_id: "btn_stats_fix_player_select",
          }),
        ],
      });
      expect(setInteractionMetadataSpy).toHaveBeenCalledWith(
        "statsFix:fix-flow-message-id",
        expect.objectContaining({
          guildId: "fake-guild-id",
          channelId: "fake-channel-id",
        }),
      );
    });

    it("rejects users that are not queue players and not admins", async () => {
      vi.spyOn(services.discordService, "getTeamsFromQueueResult").mockResolvedValue(discordNeatQueueData);
      vi.spyOn(services.discordService, "computeMemberPermissions").mockResolvedValue(0n);

      const notPlayerInteraction: APIApplicationCommandInteraction = {
        ...applicationCommandInteractionStatsFix,
        member: {
          ...Preconditions.checkExists(applicationCommandInteractionStatsFix.member),
          user: {
            ...Preconditions.checkExists(applicationCommandInteractionStatsFix.member?.user),
            id: "not-in-queue",
          },
        },
      };

      const { jobToComplete } = statsCommand.execute(notPlayerInteraction);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message: "Only players from that queue (or admins) can run /stats fix.",
        }),
      );
    });

    it("returns an error when queue players do not have connected Halo accounts", async () => {
      const queuePlayerInteraction: APIApplicationCommandInteraction = {
        ...applicationCommandInteractionStatsFix,
        member: {
          ...Preconditions.checkExists(applicationCommandInteractionStatsFix.member),
          user: {
            ...Preconditions.checkExists(applicationCommandInteractionStatsFix.member?.user),
            id: "000000000000000001",
          },
        },
      };

      vi.spyOn(services.discordService, "getTeamsFromQueueResult").mockResolvedValue(discordNeatQueueData);
      vi.spyOn(services.discordService, "computeMemberPermissions").mockResolvedValue(0n);
      vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({
          DiscordId: "000000000000000001",
          XboxId: "",
        }),
      ]);

      const { jobToComplete } = statsCommand.execute(queuePlayerInteraction);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message: "No players in that queue have a connected Halo account. Ask a player to run /connect first.",
        }),
      );
    });

    it("allows admins that are not queue players", async () => {
      vi.spyOn(services.discordService, "getTeamsFromQueueResult").mockResolvedValue(discordNeatQueueData);
      vi.spyOn(services.discordService, "computeMemberPermissions").mockResolvedValue(
        PermissionFlagsBits.Administrator,
      );
      vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({
          DiscordId: "000000000000000001",
          XboxId: "xuid-1",
        }),
      ]);
      vi.spyOn(services.haloService, "getUsersByXuids").mockResolvedValue([{ xuid: "xuid-1", gamertag: "player-one" }]);
      updateDeferredReplySpy.mockResolvedValue({
        ...apiMessage,
        id: "fix-flow-message-id",
      });
      vi.spyOn(services.discordService, "setInteractionMetadata").mockResolvedValue();

      const adminInteraction: APIApplicationCommandInteraction = {
        ...applicationCommandInteractionStatsFix,
        member: {
          ...Preconditions.checkExists(applicationCommandInteractionStatsFix.member),
          user: {
            ...Preconditions.checkExists(applicationCommandInteractionStatsFix.member?.user),
            id: "not-in-queue",
          },
        },
      };

      const { jobToComplete } = statsCommand.execute(adminInteraction);
      await jobToComplete?.();

      expect(updateDeferredReplySpy).toHaveBeenCalled();
      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
    });
  });

  describe("/stats manual", () => {
    const ctfMatchId = "d81554d7-ddfe-44da-a6cb-000000000ctf";
    let setInteractionMetadataSpy: MockInstance<typeof services.discordService.setInteractionMetadata>;

    function teamsForMatches(matches: MatchStats[]): ManualFlowMetadata["teams"] {
      const final = Preconditions.checkExists(getManualSeriesFinalMatch(matches));
      const result = resolveMatchDerivedSeriesTeams(matches).find((entry) => entry.matchId === final.MatchId);
      return deriveManualSeriesTeams(
        final,
        new Map(),
        new Map(),
        result?.status === "resolved" ? result.matchTeamIdToSeriesTeamId : undefined,
      );
    }

    function tradedMatches(): MatchStats[] {
      return [
        aMatchWithSwappableRosters({
          matchId: "trade-anchor",
          startTime: "2026-10-03T10:00:00Z",
          mapAssetId: "trade-map-1",
          team0PlayerIds: ["1", "2", "3", "4"],
          team1PlayerIds: ["5", "6", "7", "8"],
          team0Outcome: MatchOutcome.Win,
          team1Outcome: MatchOutcome.Loss,
        }),
        aMatchWithSwappableRosters({
          matchId: "trade-final",
          startTime: "2026-10-03T10:15:00Z",
          mapAssetId: "trade-map-2",
          team0PlayerIds: ["5", "6", "1", "9"],
          team1PlayerIds: ["2", "3", "4", "7"],
          team0Outcome: MatchOutcome.Loss,
          team1Outcome: MatchOutcome.Win,
        }),
      ];
    }

    function mockLinkedPlayerWithRecentGames(): void {
      vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({ DiscordId: "invoker-id", XboxId: "xuid-1" }),
      ]);
      vi.spyOn(services.haloService, "getUsersByXuids").mockResolvedValue([{ xuid: "xuid-1", gamertag: "player-one" }]);
      vi.spyOn(services.haloService, "getEnrichedMatchHistoryForUser").mockResolvedValue({
        gamertag: "player-one",
        xuid: "xuid-1",
        suggestedGroupings: [],
        matches: [aFakeMatchHistoryEntryWith({ matchId: ctfMatchId, modeName: "CTF", mapName: "Bazaar" })],
      });
    }

    function aManualSelectInteractionWith(
      componentType: ComponentType.StringSelect | ComponentType.UserSelect,
      customId: string,
      values: string[],
    ): APIMessageComponentSelectMenuInteraction {
      const data: APIMessageComponentSelectMenuInteraction["data"] =
        componentType === ComponentType.UserSelect
          ? { component_type: componentType, custom_id: customId, values, resolved: { users: {} } }
          : { component_type: componentType, custom_id: customId, values };
      return {
        ...fakeButtonClickInteraction,
        data,
        message: { ...fakeButtonClickInteraction.message, id: "manual-flow-message-id" },
      };
    }

    async function runManualCommandWith(options: Map<string, number>): Promise<void> {
      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "manual",
        mappedOptions: options,
        options: [],
      });

      const { response, jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsFix);
      expect(response).toEqual({
        type: InteractionResponseType.DeferredChannelMessageWithSource,
        data: { flags: MessageFlags.Ephemeral },
      });
      await jobToComplete?.();
    }

    function getLastManualMetadata(): Record<string, unknown> {
      const [key, metadata] = Preconditions.checkExists(setInteractionMetadataSpy.mock.calls.at(-1));
      expect(key).toBe("statsManual:manual-flow-message-id");
      return metadata;
    }

    beforeEach(() => {
      vi.spyOn(services.discordService, "getDiscordUserId").mockReturnValue("invoker-id");
      updateDeferredReplySpy.mockResolvedValue({ ...apiMessage, id: "manual-flow-message-id" });
      setInteractionMetadataSpy = vi.spyOn(services.discordService, "setInteractionMetadata").mockResolvedValue();
    });

    describe("subcommand", () => {
      it("uses the current UTC time as the queue number and shows the invoker's recent games when no queue number is given", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-10-03T05:07:09.123Z"));
        const findNeatQueueConfigSpy = vi.spyOn(services.databaseService, "findNeatQueueConfig");
        mockLinkedPlayerWithRecentGames();

        await runManualCommandWith(new Map());
        vi.useRealTimers();

        const metadata = getLastManualMetadata();
        expect(metadata).toMatchObject({
          guildId: "fake-guild-id",
          queueNumber: 20261003050709,
          queueChannelId: null,
          selectedPlayerId: "invoker-id",
        });
        expect(findNeatQueueConfigSpy).not.toHaveBeenCalled();
        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(payload.components).toEqual([
          {
            type: ComponentType.ActionRow,
            components: [
              expect.objectContaining({
                custom_id: "btn_stats_manual_games_select",
                options: [expect.objectContaining({ value: ctfMatchId, default: false })],
              }),
            ],
          },
          {
            type: ComponentType.ActionRow,
            components: [
              expect.objectContaining({
                type: ComponentType.UserSelect,
                custom_id: "btn_stats_manual_player_select",
                default_values: [{ id: "invoker-id", type: "user" }],
              }),
            ],
          },
          {
            type: ComponentType.ActionRow,
            components: [
              expect.objectContaining({ custom_id: "btn_stats_manual_set_queue_number", label: "Set queue number" }),
              expect.objectContaining({ custom_id: "btn_stats_fix_cancel" }),
            ],
          },
        ]);
      });

      it("uses the only configured queue when a queue number is given", async () => {
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({ ChannelId: "queue-channel-id" }),
        ]);
        mockLinkedPlayerWithRecentGames();

        await runManualCommandWith(new Map([["queue_number", 42]]));

        expect(getLastManualMetadata()).toMatchObject({ queueNumber: 42, queueChannelId: "queue-channel-id" });
      });

      it("asks which queue the series was from when several queues are configured", async () => {
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({ ChannelId: "queue-a" }),
          aFakeNeatQueueConfigRow({ ChannelId: "queue-b" }),
        ]);
        vi.spyOn(services.discordService, "getGuildChannels").mockResolvedValue([]);
        const getEnrichedMatchHistorySpy = vi.spyOn(services.haloService, "getEnrichedMatchHistoryForUser");

        await runManualCommandWith(new Map([["queue_number", 42]]));

        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(payload.components?.[0]).toEqual({
          type: ComponentType.ActionRow,
          components: [
            expect.objectContaining({
              custom_id: "btn_stats_manual_queue_select",
              options: [
                { label: "Queue queue-a", value: "queue-a" },
                { label: "Queue queue-b", value: "queue-b" },
              ],
            }),
          ],
        });
        const metadata = getLastManualMetadata();
        expect(metadata).toMatchObject({
          guildId: "fake-guild-id",
          channelId: applicationCommandInteractionStatsFix.channel.id,
          queueNumber: 42,
          queueChannelId: null,
          queuePage: 0,
        });
        expect(getEnrichedMatchHistorySpy).not.toHaveBeenCalled();
      });

      it("makes configured queues beyond the first page selectable", async () => {
        const configuredQueues = Array.from({ length: 27 }, (_, index) =>
          aFakeNeatQueueConfigRow({ ChannelId: `queue-${index.toString().padStart(2, "0")}` }),
        );
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue(configuredQueues);
        vi.spyOn(services.discordService, "getGuildChannels").mockResolvedValue([]);
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          guildId: "fake-guild-id",
          channelId: applicationCommandInteractionStatsFix.channel.id,
          queueNumber: 42,
          queueChannelId: null,
          queuePage: 0,
        });

        await runManualCommandWith(new Map([["queue_number", 42]]));
        const firstPage = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        const firstQueueSelect = firstPage.components?.[0];
        expect(firstQueueSelect?.type).toBe(ComponentType.ActionRow);
        if (firstQueueSelect?.type !== ComponentType.ActionRow) {
          throw new Error("Expected queue selector action row");
        }
        const [firstQueueMenu] = firstQueueSelect.components;
        if (firstQueueMenu?.type !== ComponentType.StringSelect) {
          throw new Error("Expected queue string select");
        }
        expect(firstQueueMenu.options).toHaveLength(25);
        expect(firstQueueMenu.options).toContainEqual({
          label: "Queue queue-24",
          value: "queue-24",
        });
        expect(firstQueueMenu).toMatchObject({
          custom_id: "btn_stats_manual_queue_select",
        });

        const { response, jobToComplete } = statsCommand.execute({
          ...fakeButtonClickInteraction,
          data: {
            component_type: ComponentType.Button,
            custom_id: "btn_stats_manual_queue_next_page",
          },
          message: { ...fakeButtonClickInteraction.message, id: "manual-flow-message-id" },
        });
        expect(response).toMatchObject({
          type: InteractionResponseType.UpdateMessage,
          data: {
            components: [],
            embeds: [expect.objectContaining({ description: "Loading queue selection..." })],
          },
        });
        await jobToComplete?.();

        const secondPage = Preconditions.checkExists(updateDeferredReplySpy.mock.calls.at(-1)?.[1]);
        const secondQueueSelect = secondPage.components?.[0];
        if (secondQueueSelect?.type !== ComponentType.ActionRow) {
          throw new Error("Expected queue selector action row");
        }
        expect(secondQueueSelect.components[0]).toMatchObject({
          custom_id: "btn_stats_manual_queue_select",
          options: [
            { label: "Queue queue-25", value: "queue-25" },
            { label: "Queue queue-26", value: "queue-26" },
          ],
        });
        expect(getLastManualMetadata()).toMatchObject({ queuePage: 1 });
      });

      it("keeps the player picker visible when the player has no linked Halo account", async () => {
        vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([]);

        await runManualCommandWith(new Map());

        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(payload.embeds?.[0]?.description).toBe(
          "That player does not have a linked Xbox account. Pick a different player.",
        );
        expect(payload.components).toHaveLength(2);
        expect(payload.components?.[0]).toEqual({
          type: ComponentType.ActionRow,
          components: [expect.objectContaining({ custom_id: "btn_stats_manual_player_select" })],
        });
        expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      });
    });

    describe("queue select", () => {
      beforeEach(() => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          guildId: "fake-guild-id",
          channelId: "fake-channel-id",
          queueNumber: 42,
          queueChannelId: null,
        });
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({ ChannelId: "queue-a" }),
          aFakeNeatQueueConfigRow({ ChannelId: "queue-b" }),
        ]);
      });

      it("stores the selected queue channel and shows the invoker's recent games", async () => {
        mockLinkedPlayerWithRecentGames();

        const { response, jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_queue_select", ["queue-b"]),
        );
        expect(response).toMatchObject({
          type: InteractionResponseType.UpdateMessage,
          data: {
            components: [],
            embeds: [expect.objectContaining({ description: "Loading recent custom games..." })],
          },
        });
        await jobToComplete?.();

        expect(getLastManualMetadata()).toMatchObject({
          queueNumber: 42,
          queueChannelId: "queue-b",
          selectedPlayerId: "invoker-id",
        });
      });

      it("rejects a channel that is not a configured queue", async () => {
        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_queue_select", ["queue-z"]),
        );
        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
          "fake-token",
          expect.objectContaining({ message: "The selected channel is not a configured NeatQueue channel." }),
        );
        expect(setInteractionMetadataSpy).not.toHaveBeenCalled();
      });
    });

    describe("player select", () => {
      it("loads the selected player's recent games", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          guildId: "fake-guild-id",
          channelId: "fake-channel-id",
          queueNumber: 42,
          queueChannelId: null,
          selectedPlayerId: "invoker-id",
        });
        mockLinkedPlayerWithRecentGames();
        const getDiscordAssociationsSpy = vi
          .spyOn(services.databaseService, "getDiscordAssociations")
          .mockResolvedValue([aFakeDiscordAssociationsRow({ DiscordId: "other-player-id", XboxId: "xuid-2" })]);

        const { response, jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.UserSelect, "btn_stats_manual_player_select", ["other-player-id"]),
        );
        expect(response).toMatchObject({
          type: InteractionResponseType.UpdateMessage,
          data: {
            components: [],
            embeds: [expect.objectContaining({ description: "Fetching recent custom games..." })],
          },
        });
        await jobToComplete?.();

        expect(getDiscordAssociationsSpy).toHaveBeenCalledWith(["other-player-id"]);
        expect(getLastManualMetadata()).toMatchObject({ selectedPlayerId: "other-player-id" });
      });

      it("returns an expiry error when manual flow state cannot be found", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(null);

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.UserSelect, "btn_stats_manual_player_select", ["other-player-id"]),
        );
        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
          "fake-token",
          expect.objectContaining({ message: "Could not find manual stats state. Please run /stats manual again." }),
        );
      });
    });

    describe("games and outcome select", () => {
      const slayerMatchId = "9535b946-f30c-4a43-b852-000000slayer";
      const baseMetadata = {
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueNumber: 42,
        queueChannelId: null,
        selectedPlayerId: "invoker-id",
      };
      const teams = teamsForMatches([Preconditions.checkExists(getMatchStats(slayerMatchId))]);
      let searchGuildMembersSpy: MockInstance<typeof services.discordService.searchGuildMembers>;

      beforeEach(() => {
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
          Preconditions.checkExists(getMatchStats(ctfMatchId)),
          Preconditions.checkExists(getMatchStats(slayerMatchId)),
        ]);
        vi.spyOn(services.databaseService, "getDiscordAssociationsByXboxId").mockResolvedValue([
          aFakeDiscordAssociationsRow({ DiscordId: "discord-1", XboxId: "0100000000000000" }),
          aFakeDiscordAssociationsRow({ DiscordId: "discord-4", XboxId: "0400000000000000" }),
        ]);
        vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(
          new Map(
            ["01", "02", "05", "09", "04", "08", "11", "12"].map((id) => [`${id}00000000000000`, `gamertag${id}`]),
          ),
        );
        searchGuildMembersSpy = vi
          .spyOn(services.discordService, "searchGuildMembers")
          .mockImplementation(async (_guildId, query) =>
            Promise.resolve(
              query === "gamertag02"
                ? [aGuildMemberWith({ user: { ...aGuildMemberWith().user, id: "discord-2", username: "gamertag02" } })]
                : [],
            ),
          );
      });

      it("maps final-game players to Discord users via links and guild member names, showing gamertags otherwise", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(baseMetadata);

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_games_select", [
            ctfMatchId,
            slayerMatchId,
          ]),
        );
        await jobToComplete?.();

        expect(searchGuildMembersSpy).not.toHaveBeenCalledWith("fake-guild-id", "gamertag01");
        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        const overviewEmbed = Preconditions.checkExists(payload.embeds?.[1]);
        expect(overviewEmbed.description).toContain("**Eagle:** <@discord-1> <@discord-2> gamertag05 gamertag09");
        expect(overviewEmbed.description).toContain("**Cobra:** <@discord-4> gamertag08 gamertag11 gamertag12");
        const metadataTeams = getLastManualMetadata()["teams"];
        expect(metadataTeams).toEqual([
          expect.objectContaining({
            name: "Eagle",
            players: expect.arrayContaining([
              { xuid: "0200000000000000", gamertag: "gamertag02", discordId: "discord-2" },
              { xuid: "0500000000000000", gamertag: "gamertag05", discordId: null },
            ]) as unknown,
          }),
          expect.objectContaining({ name: "Cobra" }),
        ]);
      });

      it("rejects an ambiguous match found across spaced and compact guild searches", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(baseMetadata);
        vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(
          new Map([
            ["0100000000000000", "gamertag01"],
            ["0200000000000000", "Some Player"],
            ["0500000000000000", "gamertag05"],
            ["0900000000000000", "gamertag09"],
            ["0400000000000000", "gamertag04"],
            ["0800000000000000", "gamertag08"],
            ["1100000000000000", "gamertag11"],
            ["1200000000000000", "gamertag12"],
          ]),
        );
        searchGuildMembersSpy.mockImplementation(async (_guildId, query) => {
          if (query === "Some Player") {
            return Promise.resolve([
              aGuildMemberWith({
                nick: "Some Player",
                user: { ...aGuildMemberWith().user, id: "discord-2", username: "another-player", global_name: null },
              }),
            ]);
          }
          if (query === "SomePlayer") {
            return Promise.resolve([
              aGuildMemberWith({
                user: { ...aGuildMemberWith().user, id: "discord-3", username: "someplayer", global_name: null },
              }),
            ]);
          }
          return Promise.resolve([]);
        });

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_games_select", [
            ctfMatchId,
            slayerMatchId,
          ]),
        );
        await jobToComplete?.();

        expect(searchGuildMembersSpy).toHaveBeenCalledWith("fake-guild-id", "Some Player");
        expect(searchGuildMembersSpy).toHaveBeenCalledWith("fake-guild-id", "SomePlayer");
        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        const overviewEmbed = Preconditions.checkExists(payload.embeds?.[1]);
        expect(overviewEmbed.description).toContain("Some Player");
        expect(overviewEmbed.description).not.toContain("<@discord-2>");
        expect(overviewEmbed.description).not.toContain("<@discord-3>");
      });

      it("does not assign one guild member to multiple final-game gamertags", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(baseMetadata);
        const ctfMatch = Preconditions.checkExists(getMatchStats(ctfMatchId));
        const slayerMatch = Preconditions.checkExists(getMatchStats(slayerMatchId));
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
          ctfMatch,
          { ...slayerMatch, Players: [...slayerMatch.Players].reverse() },
        ]);
        searchGuildMembersSpy.mockImplementation(async (_guildId, query) => {
          const members = await Promise.resolve(
            query === "gamertag02" || query === "gamertag05"
              ? [
                  aGuildMemberWith({
                    nick: "gamertag05",
                    user: {
                      ...aGuildMemberWith().user,
                      id: "discord-collision",
                      username: "gamertag02",
                      global_name: null,
                    },
                  }),
                ]
              : [],
          );
          return members;
        });

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_games_select", [
            ctfMatchId,
            slayerMatchId,
          ]),
        );
        await jobToComplete?.();

        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        const overviewEmbed = Preconditions.checkExists(payload.embeds?.[1]);
        expect(overviewEmbed.description).toContain("gamertag02");
        expect(overviewEmbed.description).toContain("gamertag05");
        expect(overviewEmbed.description).not.toContain("<@discord-collision>");
      });

      it("logs guild search failures and keeps the player as an unlinked gamertag", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(baseMetadata);
        const searchError = new Error("Guild member search failed");
        searchGuildMembersSpy.mockRejectedValue(searchError);
        const warnSpy = vi.spyOn(services.logService, "warn");

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_games_select", [
            ctfMatchId,
            slayerMatchId,
          ]),
        );
        await jobToComplete?.();

        const [loggedError, logContext] = Preconditions.checkExists(warnSpy.mock.lastCall);
        expect(loggedError).toBe(searchError);
        expect(logContext?.get("reason")).toBe("Failed to search guild members for manual series gamertag");
        expect(logContext?.get("guildId")).toBe("fake-guild-id");
        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        const overviewEmbed = Preconditions.checkExists(payload.embeds?.[1]);
        expect(overviewEmbed.description).toContain("gamertag02");
        expect(overviewEmbed.description).not.toContain("<@discord-2>");
      });

      it("derives teams from the selected games and shows a series preview with an outcome select", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(baseMetadata);

        const { response, jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_games_select", [
            ctfMatchId,
            slayerMatchId,
          ]),
        );
        expect(response).toMatchObject({ type: InteractionResponseType.UpdateMessage });
        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        const overviewEmbed = Preconditions.checkExists(payload.embeds?.[1]);
        expect(overviewEmbed.title).toContain("Series stats for queue #42");
        expect(overviewEmbed.url).toBeUndefined();
        expect(overviewEmbed.description).toContain("**Eagle:** <@discord-1>");
        expect(overviewEmbed.description).toContain("**Cobra:** <@discord-4>");
        expect(payload.components?.[0]).toEqual({
          type: ComponentType.ActionRow,
          components: [
            expect.objectContaining({
              custom_id: "btn_stats_manual_outcome_select",
              options: [
                expect.objectContaining({ label: "Eagle wins", value: "TEAM_0" }),
                expect.objectContaining({ label: "Cobra wins", value: "TEAM_1" }),
                expect.objectContaining({ label: "Tie", value: "TIE" }),
              ],
            }),
          ],
        });
        expect(getLastManualMetadata()).toMatchObject({
          selectedMatchIds: [ctfMatchId, slayerMatchId],
        });
        expect(payload.components?.[1]).toEqual({
          type: ComponentType.ActionRow,
          components: [
            expect.objectContaining({ custom_id: "btn_stats_manual_confirm" }),
            expect.objectContaining({ custom_id: "btn_stats_manual_adjust_score" }),
            expect.objectContaining({ custom_id: "btn_stats_fix_cancel" }),
          ],
        });
      });

      it("rejects a series when a later selected game does not have exactly two teams", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(baseMetadata);
        const ctfMatch = Preconditions.checkExists(getMatchStats(ctfMatchId));
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
          ctfMatch,
          { ...ctfMatch, Teams: ctfMatch.Teams.slice(0, 1) },
        ]);

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_games_select", [
            ctfMatchId,
            slayerMatchId,
          ]),
        );
        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
          "fake-token",
          expect.objectContaining({ message: "Manual series stats only support games between two teams." }),
        );
      });

      it("derives the series outcome consistently when teams swap sides", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(baseMetadata);
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
          aMatchWithSwappableRosters({
            matchId: "manual-series-anchor",
            startTime: "2026-10-03T10:00:00Z",
            mapAssetId: "manual-series-map-1",
            team0PlayerIds: ["0100000000000000", "0200000000000000"],
            team1PlayerIds: ["0400000000000000", "0800000000000000"],
            team0Outcome: MatchOutcome.Win.valueOf(),
            team1Outcome: MatchOutcome.Loss.valueOf(),
          }),
          aMatchWithSwappableRosters({
            matchId: "manual-series-swapped",
            startTime: "2026-10-03T10:15:00Z",
            mapAssetId: "manual-series-map-2",
            team0PlayerIds: ["0400000000000000", "0800000000000000"],
            team1PlayerIds: ["0100000000000000", "0200000000000000"],
            team0Outcome: MatchOutcome.Loss.valueOf(),
            team1Outcome: MatchOutcome.Win.valueOf(),
          }),
        ]);
        vi.spyOn(services.databaseService, "getDiscordAssociationsByXboxId").mockResolvedValue([
          aFakeDiscordAssociationsRow({ DiscordId: "discord-1", XboxId: "0100000000000000" }),
          aFakeDiscordAssociationsRow({ DiscordId: "discord-2", XboxId: "0200000000000000" }),
          aFakeDiscordAssociationsRow({ DiscordId: "discord-4", XboxId: "0400000000000000" }),
          aFakeDiscordAssociationsRow({ DiscordId: "discord-8", XboxId: "0800000000000000" }),
        ]);

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_games_select", [
            ctfMatchId,
            slayerMatchId,
          ]),
        );
        await jobToComplete?.();

        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(payload.embeds?.[0]?.description).toContain("Derived result: Eagle wins");
        expect(payload.embeds?.[1]?.description).toContain("**Eagle:** <@discord-1> <@discord-2>");
        expect(payload.embeds?.[1]?.description).toContain("**Cobra:** <@discord-4> <@discord-8>");
      });

      it("aligns final teams, score and winner after a swap with a trade and substitute", async () => {
        const matches = tradedMatches();
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(baseMetadata);
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue(matches);
        vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(new Map());
        vi.spyOn(services.databaseService, "getDiscordAssociationsByXboxId").mockResolvedValue([]);

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_games_select", [
            "trade-anchor",
            "trade-final",
          ]),
        );
        await jobToComplete?.();

        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(payload.embeds?.[0]?.description).toContain("Derived result: Eagle wins (🦅 2:0 🐍)");
        expect(payload.embeds?.[1]?.title).toContain("(🦅 2:0 🐍)");
        expect(payload.embeds?.[1]?.description).toContain("**Eagle:** 2 3 4 7");
        expect(payload.embeds?.[1]?.description).toContain("**Cobra:** 5 6 1 9");
        expect(getLastManualMetadata()).toMatchObject({ selectedSeriesOutcome: "TEAM_0" });
      });

      it("recalculates the result when selecting different games with the same displayed teams", async () => {
        const match = Preconditions.checkExists(tradedMatches()[0]);
        const matches = [match];
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue(matches);
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...baseMetadata,
          selectedMatchIds: ["previous-selection"],
          teams: teamsForMatches(matches),
          selectedSeriesOutcome: "TEAM_1",
        });

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_games_select", [match.MatchId]),
        );
        await jobToComplete?.();

        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(payload.embeds?.[0]?.description).toContain("Final result: Eagle wins");
        expect(getLastManualMetadata()).toMatchObject({ selectedSeriesOutcome: "TEAM_0" });
      });

      it("clears and explains previous edits when game selection reverses displayed teams", async () => {
        const matches = tradedMatches();
        const final = Preconditions.checkExists(matches[1]);
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue(matches);
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...baseMetadata,
          selectedMatchIds: ["trade-final"],
          teams: deriveManualSeriesTeams(final, new Map(), new Map()),
          seriesScore: { team0: 3, team1: 1 },
          selectedSeriesOutcome: "TEAM_0",
        });

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_games_select", [
            "trade-anchor",
            "trade-final",
          ]),
        );
        await jobToComplete?.();

        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(payload.embeds?.[0]?.description).toContain(
          "Displayed teams changed; previous score and result were cleared",
        );
        expect(payload.embeds?.[0]?.description).toContain("Final result: Select a final result");
        expect(getLastManualMetadata()).toMatchObject({ seriesScore: undefined, selectedSeriesOutcome: undefined });
      });

      it("derives the default outcome after a substitute joins the team that swapped sides", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(baseMetadata);
        const matches = [
          aMatchWithSwappableRosters({
            matchId: "manual-series-anchor",
            startTime: "2026-10-03T10:00:00Z",
            mapAssetId: "manual-series-map-1",
            team0PlayerIds: ["0100000000000000", "0200000000000000"],
            team1PlayerIds: ["0400000000000000", "0800000000000000"],
            team0Outcome: MatchOutcome.Win.valueOf(),
            team1Outcome: MatchOutcome.Loss.valueOf(),
          }),
          aMatchWithSwappableRosters({
            matchId: "manual-series-substitute-swap",
            startTime: "2026-10-03T10:15:00Z",
            mapAssetId: "manual-series-map-2",
            team0PlayerIds: ["0400000000000000", "0800000000000000"],
            team1PlayerIds: ["0100000000000000", "0900000000000000"],
            team0Outcome: MatchOutcome.Loss.valueOf(),
            team1Outcome: MatchOutcome.Win.valueOf(),
          }),
        ].map((match, matchIndex) => ({
          ...match,
          Teams: match.Teams.map((team, teamIndex) => ({
            ...team,
            Stats: {
              ...team.Stats,
              CoreStats: {
                ...team.Stats.CoreStats,
                Score: matchIndex === 0 ? (teamIndex === 0 ? 50 : 20) : teamIndex === 0 ? 15 : 40,
              },
            },
          })),
        }));
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue(matches);

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_games_select", [
            ctfMatchId,
            slayerMatchId,
          ]),
        );
        await jobToComplete?.();

        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(payload.embeds?.[0]?.description).toContain("Derived result: Eagle wins");
        expect(payload.embeds?.[1]?.title).toContain("2:0");
        expect(payload.embeds?.[1]?.fields?.[2]?.value).toContain("40:15");
        expect(getLastManualMetadata()).toMatchObject({ selectedSeriesOutcome: "TEAM_0" });
      });

      it("requires an explicit outcome when a roster replacement makes team identity ambiguous", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(baseMetadata);
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
          aMatchWithSwappableRosters({
            matchId: "manual-series-anchor",
            startTime: "2026-10-03T10:00:00Z",
            mapAssetId: "manual-series-map-1",
            team0PlayerIds: ["0100000000000000", "0200000000000000"],
            team1PlayerIds: ["0400000000000000", "0800000000000000"],
            team0Outcome: MatchOutcome.Win.valueOf(),
            team1Outcome: MatchOutcome.Loss.valueOf(),
          }),
          aMatchWithSwappableRosters({
            matchId: "manual-series-unknown-rosters",
            startTime: "2026-10-03T10:15:00Z",
            mapAssetId: "manual-series-map-2",
            team0PlayerIds: ["1100000000000000", "1200000000000000"],
            team1PlayerIds: ["1400000000000000", "1800000000000000"],
            team0Outcome: MatchOutcome.Win.valueOf(),
            team1Outcome: MatchOutcome.Loss.valueOf(),
          }),
        ]);

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_games_select", [
            ctfMatchId,
            slayerMatchId,
          ]),
        );
        await jobToComplete?.();

        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(payload.embeds?.[0]?.description).toContain("Derived result: Could not determine automatically");
        expect(payload.embeds?.[0]?.description).toContain("Final result: Select a final result");
        expect(payload.embeds?.[0]?.description).not.toContain("null");
        expect(payload.embeds?.[1]?.title).toBe("Series stats for queue #42");
        expect(payload.components?.[0]).toMatchObject({
          type: ComponentType.ActionRow,
          components: [
            {
              type: ComponentType.StringSelect,
              options: [{ default: false }, { default: false }, { default: false }],
            },
          ],
        });
        expect(getLastManualMetadata()).toMatchObject({ selectedSeriesOutcome: undefined });
      });

      it("shows the preview and accepts an explicit outcome when the first game's initial roster is incomplete", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(baseMetadata);
        const firstMatch = aMatchWithSwappableRosters({
          matchId: "manual-series-incomplete-anchor",
          startTime: "2026-10-03T10:00:00Z",
          mapAssetId: "manual-series-map-1",
          team0PlayerIds: ["0100000000000000", "0200000000000000"],
          team1PlayerIds: ["0400000000000000", "0800000000000000"],
          team0Outcome: MatchOutcome.Win.valueOf(),
          team1Outcome: MatchOutcome.Loss.valueOf(),
        });
        const secondMatch = aMatchWithSwappableRosters({
          matchId: "manual-series-follow-up",
          startTime: "2026-10-03T10:15:00Z",
          mapAssetId: "manual-series-map-2",
          team0PlayerIds: ["0100000000000000", "0200000000000000"],
          team1PlayerIds: ["0400000000000000", "0800000000000000"],
          team0Outcome: MatchOutcome.Win.valueOf(),
          team1Outcome: MatchOutcome.Loss.valueOf(),
        });
        const incompleteFirstMatch = {
          ...firstMatch,
          Players: firstMatch.Players.map((player) =>
            player.LastTeamId === 1
              ? { ...player, ParticipationInfo: { ...player.ParticipationInfo, PresentAtBeginning: false } }
              : player,
          ),
        };
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([incompleteFirstMatch, secondMatch]);

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_games_select", [
            ctfMatchId,
            slayerMatchId,
          ]),
        );
        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
        expect(Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]).embeds?.[0]?.description).toContain(
          "Derived result: Eagle wins",
        );

        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...baseMetadata,
          selectedMatchIds: [ctfMatchId, slayerMatchId],
          teams: teamsForMatches([incompleteFirstMatch, secondMatch]),
        });
        const { jobToComplete: selectOutcomeJob } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_outcome_select", ["TEAM_0"]),
        );
        await selectOutcomeJob?.();

        expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
        expect(getLastManualMetadata()).toMatchObject({ selectedSeriesOutcome: "TEAM_0" });
        expect(
          Preconditions.checkExists(updateDeferredReplySpy.mock.calls.at(-1)?.[1]).embeds?.[0]?.description,
        ).toContain("Final result: Eagle wins");
      });

      it("stores the adjusted outcome and marks it as the final result in the preview", async () => {
        const associationsSpy = vi.spyOn(services.databaseService, "getDiscordAssociationsByXboxId");
        const gamertagsSpy = vi.spyOn(services.haloService, "getPlayerXuidsToGametags");
        const memberSearchSpy = vi.spyOn(services.discordService, "searchGuildMembers");
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...baseMetadata,
          selectedMatchIds: [ctfMatchId, slayerMatchId],
          teams,
          selectedSeriesOutcome: "TEAM_0",
        });

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_outcome_select", ["TIE"]),
        );
        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(payload.embeds?.[0]?.description).toContain("Final result: Tie");
        expect(getLastManualMetadata()).toMatchObject({ selectedSeriesOutcome: "TIE" });
        expect(associationsSpy).not.toHaveBeenCalled();
        expect(gamertagsSpy).not.toHaveBeenCalled();
        expect(memberSearchSpy).not.toHaveBeenCalled();
      });
    });

    describe("confirm", () => {
      const slayerMatchId = "9535b946-f30c-4a43-b852-000000slayer";
      const confirmInteraction: APIMessageComponentButtonInteraction = {
        ...fakeButtonClickInteraction,
        data: { component_type: ComponentType.Button, custom_id: "btn_stats_manual_confirm" },
        message: { ...fakeButtonClickInteraction.message, id: "manual-flow-message-id" },
      };
      const confirmedMetadata = {
        guildId: "fake-guild-id",
        channelId: "command-channel-id",
        queueNumber: 20261003050709,
        queueChannelId: null,
        selectedPlayerId: "invoker-id",
        selectedMatchIds: [ctfMatchId, slayerMatchId],
        teams: [
          { name: "Eagle", players: [{ xuid: "0100000000000000", gamertag: "gamertag01", discordId: "discord-1" }] },
          { name: "Cobra", players: [{ xuid: "0400000000000000", gamertag: "gamertag04", discordId: "discord-4" }] },
        ],
        selectedSeriesOutcome: "TEAM_1",
      };
      let createMessageSpy: MockInstance<typeof services.discordService.createMessage>;
      let startThreadFromMessageSpy: MockInstance<typeof services.discordService.startThreadFromMessage>;
      let deleteChannelSpy: MockInstance<typeof services.discordService.deleteChannel>;
      let cacheResolvedDiscordSeriesStatsSpy: MockInstance<
        typeof services.discordService.cacheResolvedDiscordSeriesStats
      >;
      let cacheDiscordSeriesMatchIdsSpy: MockInstance<typeof services.discordService.cacheDiscordSeriesMatchIds>;
      let persistReconciledSeriesDataSpy: MockInstance<typeof services.leaderboardService.persistReconciledSeriesData>;

      async function confirm(): Promise<void> {
        const metadata = await services.discordService.getInteractionMetadata<ManualFlowMetadata>("test");
        if (metadata != null) {
          const matches = await services.haloService.getMatchDetails(metadata.selectedMatchIds ?? []);
          vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
            ...metadata,
            teams: teamsForMatches(matches),
          });
        }
        const { response, jobToComplete } = statsCommand.execute(confirmInteraction);
        expect(response).toMatchObject({ type: InteractionResponseType.UpdateMessage });
        await jobToComplete?.();
      }

      beforeEach(() => {
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
          Preconditions.checkExists(getMatchStats(ctfMatchId)),
          Preconditions.checkExists(getMatchStats(slayerMatchId)),
        ]);
        vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
        );
        vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());
        vi.spyOn(services.discordService, "getChannel").mockResolvedValue(textChannel);
        createMessageSpy = vi
          .spyOn(services.discordService, "createMessage")
          .mockResolvedValueOnce({ ...apiMessage, id: "overview-message-id" })
          .mockResolvedValue(apiMessage);
        startThreadFromMessageSpy = vi.spyOn(services.discordService, "startThreadFromMessage").mockResolvedValue({
          id: "new-thread-id",
          type: ChannelType.PublicThread,
        } as RESTPostAPIChannelThreadsResult);
        deleteChannelSpy = vi.spyOn(services.discordService, "deleteChannel").mockResolvedValue();
        cacheResolvedDiscordSeriesStatsSpy = vi
          .spyOn(services.discordService, "cacheResolvedDiscordSeriesStats")
          .mockResolvedValue();
        cacheDiscordSeriesMatchIdsSpy = vi
          .spyOn(services.discordService, "cacheDiscordSeriesMatchIds")
          .mockResolvedValue();
        persistReconciledSeriesDataSpy = vi
          .spyOn(services.leaderboardService, "persistReconciledSeriesData")
          .mockResolvedValue();
      });

      it.each([
        { scenario: "edited raw-side teams", edited: true, reversedLabels: false },
        { scenario: "unedited raw-side teams", edited: false, reversedLabels: false },
        { scenario: "reversed labels", edited: true, reversedLabels: true },
      ])(
        "refreshes $scenario without publishing until a fresh result is confirmed",
        async ({ edited, reversedLabels }) => {
          const matches = tradedMatches();
          const final = Preconditions.checkExists(matches[1]);
          vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue(matches);
          const metadataSpy = vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
            ...confirmedMetadata,
            selectedMatchIds: ["trade-anchor", "trade-final"],
            teams: reversedLabels
              ? teamsForMatches(matches)?.map((team) => ({
                  ...team,
                  name: team.name === "Eagle" ? "Cobra" : "Eagle",
                }))
              : deriveManualSeriesTeams(final, new Map(), new Map()),
            seriesScore: edited ? { team0: 3, team1: 1 } : undefined,
            selectedSeriesOutcome: edited ? "TEAM_0" : undefined,
          });

          const { jobToComplete } = statsCommand.execute(confirmInteraction);
          await jobToComplete?.();

          expect(createMessageSpy).not.toHaveBeenCalled();
          expect(cacheDiscordSeriesMatchIdsSpy).not.toHaveBeenCalled();
          expect(updateDeferredReplySpy.mock.calls[0]?.[1].embeds?.[0]?.description).toContain(
            "Displayed teams changed; previous score and result were cleared",
          );
          expect(getLastManualMetadata()).toMatchObject({ seriesScore: undefined, selectedSeriesOutcome: undefined });
          metadataSpy.mockResolvedValue(getLastManualMetadata());

          const { jobToComplete: selectResult } = statsCommand.execute(
            aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_outcome_select", ["TEAM_1"]),
          );
          await selectResult?.();
          metadataSpy.mockResolvedValue(getLastManualMetadata());
          const { jobToComplete: confirmAgain } = statsCommand.execute(confirmInteraction);
          await confirmAgain?.();

          expect(createMessageSpy).toHaveBeenCalled();
          expect(createMessageSpy.mock.calls[0]?.[1].embeds?.[0]?.fields).toContainEqual(
            expect.objectContaining({ name: "Final series result", value: "Cobra wins" }),
          );
        },
      );

      it("posts the overview to the command channel, threads the stats and skips the leaderboard without a queue channel", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(confirmedMetadata);

        await confirm();

        expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
        const [overviewChannelId, overviewPayload] = Preconditions.checkExists(createMessageSpy.mock.calls[0]);
        expect(overviewChannelId).toBe("command-channel-id");
        expect(overviewPayload.embeds?.[0]?.title).toContain("Series stats for queue #20261003050709");
        expect(overviewPayload.embeds?.[0]?.url).toBeUndefined();
        expect(overviewPayload.embeds?.[0]?.fields).toContainEqual(
          expect.objectContaining({ name: "Final series result", value: "Cobra wins" }),
        );
        expect(overviewPayload.embeds?.[0]?.fields).toContainEqual(
          expect.objectContaining({ name: "Created manually by" }),
        );
        expect(startThreadFromMessageSpy).toHaveBeenCalledWith(
          "command-channel-id",
          "overview-message-id",
          expect.stringContaining("Queue #20261003050709 series stats"),
        );
        expect(createMessageSpy).toHaveBeenCalledWith("new-thread-id", expect.anything());
        expect(cacheResolvedDiscordSeriesStatsSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            guildId: "fake-guild-id",
            queueNumber: 20261003050709,
          }),
        );
        expect(cacheDiscordSeriesMatchIdsSpy).toHaveBeenCalledWith("fake-guild-id", 20261003050709, [
          ctfMatchId,
          slayerMatchId,
        ]);
        expect(JSON.stringify(overviewPayload.components)).toContain(
          "http://localhost:4321/stats/discord/fake-guild-id/20261003050709",
        );
        expect(persistReconciledSeriesDataSpy).not.toHaveBeenCalled();
        expect(updateDeferredReplySpy).toHaveBeenCalledWith("fake-token", {
          embeds: [expect.objectContaining({ description: "Series stats were posted in <#new-thread-id>." })],
          components: [],
        });
      });

      it("publishes substitution-aware series scores and team totals", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...confirmedMetadata,
          queueChannelId: "queue-a",
          selectedSeriesOutcome: "TEAM_0",
        });
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({ ChannelId: "queue-a" }),
        ]);
        vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(
          new Map([
            ["0100000000000000", "Player A"],
            ["0200000000000000", "Player B"],
            ["0400000000000000", "Player C"],
            ["0800000000000000", "Player D"],
            ["0900000000000000", "Substitute"],
          ]),
        );
        const anchorMatch = aMatchWithSwappableRosters({
          matchId: "manual-anchor",
          startTime: "2026-10-03T10:00:00Z",
          mapAssetId: "manual-map-1",
          team0PlayerIds: ["0100000000000000", "0200000000000000"],
          team1PlayerIds: ["0400000000000000", "0800000000000000"],
          team0Outcome: MatchOutcome.Win.valueOf(),
          team1Outcome: MatchOutcome.Loss.valueOf(),
        });
        const substituteMatch = aMatchWithSwappableRosters({
          matchId: "manual-substitute",
          startTime: "2026-10-03T10:15:00Z",
          mapAssetId: "manual-map-2",
          team0PlayerIds: ["0400000000000000", "0800000000000000"],
          team1PlayerIds: ["0100000000000000", "0900000000000000"],
          team0Outcome: MatchOutcome.Loss.valueOf(),
          team1Outcome: MatchOutcome.Win.valueOf(),
        });
        const matches = [anchorMatch, substituteMatch].map((match, matchIndex) => ({
          ...match,
          Teams: match.Teams.map((team, teamIndex) => ({
            ...team,
            Stats: {
              ...team.Stats,
              CoreStats: {
                ...team.Stats.CoreStats,
                Score: matchIndex === 0 ? (teamIndex === 0 ? 50 : 20) : teamIndex === 0 ? 15 : 40,
                Kills: matchIndex === 0 ? (teamIndex === 0 ? 10 : 20) : teamIndex === 0 ? 30 : 40,
              },
            },
          })),
        }));
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue(matches);

        await confirm();

        const [, overviewPayload] = Preconditions.checkExists(createMessageSpy.mock.calls[0]);
        expect(overviewPayload.embeds?.[0]?.title).toContain("2:0");
        expect(startThreadFromMessageSpy).toHaveBeenCalledWith(
          expect.any(String),
          "overview-message-id",
          "Queue #20261003050709 series stats (🦅 2:0 🐍)",
        );
        expect(overviewPayload.embeds?.[0]?.url).toBe("https://discord.com/channels/fake-guild-id/queue-a");
        expect(overviewPayload.embeds?.[0]?.fields?.[2]?.value).toContain("40:15");
        const [, teamStatsPayload] = Preconditions.checkExists(createMessageSpy.mock.calls[1]);
        const eagleField = teamStatsPayload.embeds?.[0]?.fields?.find((field) => field.name === "Eagle");
        expect(eagleField?.value).toContain("50");
        const eaglePlayerEmbed = createMessageSpy.mock.calls
          .map(([, payload]) => payload.embeds?.[0])
          .find((embed) => embed?.title === "Accumulated Series Stats by Players for Eagle");
        expect(eaglePlayerEmbed?.fields?.some((field) => field.name.startsWith("Substitute"))).toBe(true);
        expect(persistReconciledSeriesDataSpy).toHaveBeenCalledWith(expect.objectContaining({ seriesScore: "2:0" }));
      });

      it("preserves a verified manual score when the displayed teams are unchanged", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...confirmedMetadata,
          queueChannelId: "queue-a",
          seriesScore: { team0: 3, team1: 1 },
          selectedSeriesOutcome: "TEAM_0",
        });
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({ ChannelId: "queue-a" }),
        ]);

        await confirm();

        expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
        expect(startThreadFromMessageSpy).toHaveBeenCalledWith(
          "results-channel-1",
          "overview-message-id",
          "Queue #20261003050709 series stats (🦅 3:1 🐍)",
        );
        expect(createMessageSpy.mock.calls[0]?.[1].embeds?.[0]?.title).toContain("(🦅 3:1 🐍)");
        expect(persistReconciledSeriesDataSpy).toHaveBeenCalledWith(expect.objectContaining({ seriesScore: "3:1" }));
      });

      it("persists an unavailable score when a match has an unusable collapse key", async () => {
        const match = Preconditions.checkExists(getMatchStats(ctfMatchId));
        const incomplete = {
          ...match,
          MatchInfo: { ...match.MatchInfo, MapVariant: { ...match.MatchInfo.MapVariant, AssetId: "" } },
        };
        const matches = [incomplete];
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue(matches);
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...confirmedMetadata,
          queueChannelId: "queue-a",
          selectedMatchIds: matches.map((entry) => entry.MatchId),
          selectedSeriesOutcome: "TEAM_0",
        });
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({ ChannelId: "queue-a" }),
        ]);

        await confirm();

        expect(persistReconciledSeriesDataSpy).toHaveBeenCalledWith(expect.objectContaining({ seriesScore: null }));
      });

      it("does not publish the overview when persisting manual-series match ids fails", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(confirmedMetadata);
        cacheDiscordSeriesMatchIdsSpy.mockRejectedValue(new Error("KV write failed"));

        await confirm();

        expect(createMessageSpy).not.toHaveBeenCalled();
        expect(startThreadFromMessageSpy).not.toHaveBeenCalled();
        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith("fake-token", expect.any(Error));
      });

      it("publishes a manually selected tie in the public overview", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...confirmedMetadata,
          selectedSeriesOutcome: "TIE",
        });

        await confirm();

        const [, overviewPayload] = Preconditions.checkExists(createMessageSpy.mock.calls[0]);
        expect(overviewPayload.embeds?.[0]?.fields).toContainEqual(
          expect.objectContaining({ name: "Final series result", value: "Tie" }),
        );
      });

      it("posts to the queue's post channel and persists to the leaderboard when a queue channel is known", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...confirmedMetadata,
          queueNumber: 42,
          queueChannelId: "queue-a",
        });
        const queueConfig = aFakeNeatQueueConfigRow({ ChannelId: "queue-a", PostSeriesChannelId: "post-channel-id" });
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([queueConfig]);

        await confirm();

        expect(createMessageSpy).toHaveBeenNthCalledWith(1, "post-channel-id", expect.anything());
        expect(persistReconciledSeriesDataSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            guildId: "fake-guild-id",
            channelId: "queue-a",
            queueNumber: 42,
            neatQueueConfig: queueConfig,
            winnerTeamIndex: 1,
          }),
        );
      });

      it("posts directly into the command channel when it is already a thread", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(confirmedMetadata);
        vi.spyOn(services.discordService, "getChannel").mockResolvedValue(threadChannel);

        await confirm();

        expect(startThreadFromMessageSpy).not.toHaveBeenCalled();
        expect(createMessageSpy).toHaveBeenNthCalledWith(1, "command-channel-id", expect.anything());
        expect(createMessageSpy).toHaveBeenNthCalledWith(2, "command-channel-id", expect.anything());
        expect(updateDeferredReplySpy).toHaveBeenCalledWith("fake-token", {
          embeds: [expect.objectContaining({ description: "Series stats were posted in <#command-channel-id>." })],
          components: [],
        });
      });

      it("keeps manual stats in the invoking thread when a queue destination is configured", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...confirmedMetadata,
          queueNumber: 42,
          queueChannelId: "queue-a",
        });
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({
            ChannelId: "queue-a",
            ResultsChannelId: "results-channel-id",
            PostSeriesChannelId: "post-channel-id",
          }),
        ]);
        vi.spyOn(services.discordService, "getChannel").mockResolvedValue(threadChannel);

        await confirm();

        expect(createMessageSpy).toHaveBeenNthCalledWith(1, "command-channel-id", expect.anything());
        expect(startThreadFromMessageSpy).not.toHaveBeenCalled();
        expect(persistReconciledSeriesDataSpy).toHaveBeenCalled();
      });

      it("posts game stats immediately when reusing a thread with lazy game stats configured", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(confirmedMetadata);
        vi.spyOn(services.discordService, "getChannel").mockResolvedValue(threadChannel);
        vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
        );
        const getPlayerXuidsToGametagsSpy = vi.spyOn(services.haloService, "getPlayerXuidsToGametags");

        await confirm();

        expect(
          createMessageSpy.mock.calls.some(
            ([, payload]) =>
              payload.components?.some(
                (component) =>
                  component.type === ComponentType.ActionRow &&
                  component.components.some(
                    (button) =>
                      button.type === ComponentType.Button &&
                      "custom_id" in button &&
                      button.custom_id === "btn_stats_load_games",
                  ),
              ) === true,
          ),
        ).toBe(false);
        expect(getPlayerXuidsToGametagsSpy).toHaveBeenCalledWith(Preconditions.checkExists(getMatchStats(ctfMatchId)), {
          presentAtBeginningOnly: true,
        });
        expect(getPlayerXuidsToGametagsSpy).toHaveBeenCalledWith(
          Preconditions.checkExists(getMatchStats(slayerMatchId)),
          { presentAtBeginningOnly: true },
        );
      });

      it("posts game stats immediately in announcement threads", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(confirmedMetadata);
        vi.spyOn(services.discordService, "getChannel").mockResolvedValue({
          ...textChannel,
          type: ChannelType.GuildAnnouncement,
        });
        startThreadFromMessageSpy.mockResolvedValue({
          id: "new-announcement-thread-id",
          type: ChannelType.AnnouncementThread,
        } as RESTPostAPIChannelThreadsResult);
        const getPlayerXuidsToGametagsSpy = vi.spyOn(services.haloService, "getPlayerXuidsToGametags");

        await confirm();

        expect(
          createMessageSpy.mock.calls.some(
            ([, payload]) =>
              payload.components?.some(
                (component) =>
                  component.type === ComponentType.ActionRow &&
                  component.components.some(
                    (button) =>
                      button.type === ComponentType.Button &&
                      "custom_id" in button &&
                      button.custom_id === "btn_stats_load_games",
                  ),
              ) === true,
          ),
        ).toBe(false);
        expect(getPlayerXuidsToGametagsSpy).toHaveBeenCalledWith(Preconditions.checkExists(getMatchStats(ctfMatchId)), {
          presentAtBeginningOnly: true,
        });
      });

      it("deletes the overview if thread creation fails", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(confirmedMetadata);
        const threadError = new Error("Thread creation failed");
        startThreadFromMessageSpy.mockRejectedValue(threadError);
        const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue();

        await confirm();

        expect(deleteMessageSpy).toHaveBeenCalledWith(
          "command-channel-id",
          "overview-message-id",
          "Removing manual series overview after thread creation failed",
        );
        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalled();
      });

      it("removes the manual overview and newly created thread when posting thread contents fails", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(confirmedMetadata);
        const postError = new Error("Thread content post failed");
        createMessageSpy
          .mockReset()
          .mockResolvedValueOnce({ ...apiMessage, id: "partial-overview-message-id" })
          .mockRejectedValueOnce(postError);
        const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue();

        await confirm();

        expect(deleteChannelSpy).toHaveBeenCalledWith("new-thread-id", "Removing incomplete manual series thread");
        expect(deleteMessageSpy).toHaveBeenCalledWith(
          "command-channel-id",
          "partial-overview-message-id",
          "Removing manual series overview after stats publication failed",
        );
        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith("fake-token", postError);
      });

      it("removes only this confirmation's messages when posting fails in a reused thread", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(confirmedMetadata);
        vi.spyOn(services.discordService, "getChannel").mockResolvedValue(threadChannel);
        const postError = new Error("Thread content post failed");
        createMessageSpy
          .mockReset()
          .mockResolvedValueOnce({ ...apiMessage, id: "manual-overview-in-thread" })
          .mockResolvedValueOnce({ ...apiMessage, id: "manual-series-embed" })
          .mockRejectedValueOnce(postError);
        const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue();

        await confirm();

        expect(deleteChannelSpy).not.toHaveBeenCalled();
        expect(deleteMessageSpy).toHaveBeenNthCalledWith(
          1,
          "command-channel-id",
          "manual-overview-in-thread",
          "Removing incomplete manual series stats",
        );
        expect(deleteMessageSpy).toHaveBeenNthCalledWith(
          2,
          "command-channel-id",
          "manual-series-embed",
          "Removing incomplete manual series stats",
        );
        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith("fake-token", postError);
      });

      it("continues deleting tracked messages when one rollback deletion fails", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(confirmedMetadata);
        vi.spyOn(services.discordService, "getChannel").mockResolvedValue(threadChannel);
        const postError = new Error("Thread content post failed");
        const cleanupError = new Error("Message deletion failed");
        createMessageSpy
          .mockReset()
          .mockResolvedValueOnce({ ...apiMessage, id: "manual-overview-in-thread" })
          .mockResolvedValueOnce({ ...apiMessage, id: "manual-series-embed" })
          .mockRejectedValueOnce(postError);
        const deleteMessageSpy = vi
          .spyOn(services.discordService, "deleteMessage")
          .mockRejectedValueOnce(cleanupError)
          .mockResolvedValue();

        await confirm();

        expect(deleteMessageSpy).toHaveBeenCalledTimes(2);
        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
          "fake-token",
          expect.objectContaining({
            errors: [postError, cleanupError],
          }),
        );
      });

      it("maps the selected winner to its actual Halo team ID and stable roster IDs", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...confirmedMetadata,
          queueNumber: 42,
          queueChannelId: "queue-a",
        });
        const queueConfig = aFakeNeatQueueConfigRow({ ChannelId: "queue-a" });
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([queueConfig]);
        const mapTeamIds = (match: NonNullable<ReturnType<typeof getMatchStats>>): typeof match => ({
          ...match,
          Teams: match.Teams.map((team) => ({ ...team, TeamId: team.TeamId + 2 })),
          Players: match.Players.map((player) => ({
            ...player,
            LastTeamId: player.LastTeamId + 2,
            PlayerTeamStats: player.PlayerTeamStats.map((teamStats) => ({
              ...teamStats,
              TeamId: teamStats.TeamId + 2,
            })),
          })),
        });
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
          mapTeamIds(Preconditions.checkExists(getMatchStats(ctfMatchId))),
          mapTeamIds(Preconditions.checkExists(getMatchStats(slayerMatchId))),
        ]);

        await confirm();

        expect(persistReconciledSeriesDataSpy).toHaveBeenCalledWith(expect.objectContaining({ winnerTeamIndex: 3 }));
      });

      it("assigns a substitute to the same series team after teams swap sides", async () => {
        const scoreSpy = vi.spyOn(services.haloService, "getSeriesScore");
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...confirmedMetadata,
          queueNumber: 42,
          queueChannelId: "queue-a",
          selectedSeriesOutcome: "TEAM_0",
        });
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({ ChannelId: "queue-a" }),
        ]);
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
          aMatchWithSwappableRosters({
            matchId: "manual-anchor",
            startTime: "2026-10-03T10:00:00Z",
            mapAssetId: "manual-map-1",
            team0PlayerIds: ["0100000000000000", "0200000000000000"],
            team1PlayerIds: ["0400000000000000", "0800000000000000"],
            team0Outcome: MatchOutcome.Win.valueOf(),
            team1Outcome: MatchOutcome.Loss.valueOf(),
          }),
          aMatchWithSwappableRosters({
            matchId: "manual-substitute-after-swap",
            startTime: "2026-10-03T10:15:00Z",
            mapAssetId: "manual-map-2",
            team0PlayerIds: ["0400000000000000", "0800000000000000"],
            team1PlayerIds: ["0100000000000000", "0200000000000000", "0900000000000000"],
            team0Outcome: MatchOutcome.Loss.valueOf(),
            team1Outcome: MatchOutcome.Win.valueOf(),
          }),
        ]);

        await confirm();

        const [persistInput] = Preconditions.checkExists(persistReconciledSeriesDataSpy.mock.calls[0]);
        expect(persistInput.seriesTeamIdByXuid?.get("0900000000000000")).toBe(0);
        expect(persistInput.seriesScore).toBe("2:0");
        expect(scoreSpy.mock.lastCall?.[0]).toBe(persistInput.series);
      });

      it("propagates substitute identities across consecutive roster turnovers", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...confirmedMetadata,
          queueNumber: 42,
          queueChannelId: "queue-a",
          selectedSeriesOutcome: "TEAM_0",
        });
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({ ChannelId: "queue-a" }),
        ]);
        const wrapPlayerIds = (match: MatchStats): MatchStats => ({
          ...match,
          Players: match.Players.map((player) => ({
            ...player,
            PlayerId: `xuid(${player.PlayerId})`,
          })),
        });
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
          wrapPlayerIds(
            aMatchWithSwappableRosters({
              matchId: "manual-turnover-1",
              startTime: "2026-10-03T10:00:00Z",
              mapAssetId: "manual-map-1",
              team0PlayerIds: ["0100000000000000", "0200000000000000"],
              team1PlayerIds: ["0300000000000000", "0400000000000000"],
              team0Outcome: MatchOutcome.Win.valueOf(),
              team1Outcome: MatchOutcome.Loss.valueOf(),
            }),
          ),
          wrapPlayerIds(
            aMatchWithSwappableRosters({
              matchId: "manual-turnover-2",
              startTime: "2026-10-03T10:15:00Z",
              mapAssetId: "manual-map-2",
              team0PlayerIds: ["0100000000000000", "0500000000000000"],
              team1PlayerIds: ["0300000000000000", "0600000000000000"],
              team0Outcome: MatchOutcome.Win.valueOf(),
              team1Outcome: MatchOutcome.Loss.valueOf(),
            }),
          ),
          wrapPlayerIds(
            aMatchWithSwappableRosters({
              matchId: "manual-turnover-3",
              startTime: "2026-10-03T10:30:00Z",
              mapAssetId: "manual-map-3",
              team0PlayerIds: ["0600000000000000", "0700000000000000"],
              team1PlayerIds: ["0500000000000000", "0800000000000000"],
              team0Outcome: MatchOutcome.Win.valueOf(),
              team1Outcome: MatchOutcome.Loss.valueOf(),
            }),
          ),
        ]);

        await confirm();

        const [persistInput] = Preconditions.checkExists(persistReconciledSeriesDataSpy.mock.calls[0]);
        expect(persistInput.seriesTeamIdByXuid?.get("0500000000000000")).toBe(0);
        expect(persistInput.seriesTeamIdByXuid?.get("0600000000000000")).toBe(1);
      });

      it("skips leaderboard persistence when the initial manual rosters cannot be resolved", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...confirmedMetadata,
          queueNumber: 42,
          queueChannelId: "queue-a",
          selectedSeriesOutcome: "TEAM_0",
        });
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({ ChannelId: "queue-a" }),
        ]);
        const firstMatch = aMatchWithSwappableRosters({
          matchId: "manual-unresolved-anchor",
          startTime: "2026-10-03T10:00:00Z",
          mapAssetId: "manual-map-1",
          team0PlayerIds: ["0100000000000000", "0200000000000000"],
          team1PlayerIds: ["0300000000000000", "0400000000000000"],
          team0Outcome: MatchOutcome.Win.valueOf(),
          team1Outcome: MatchOutcome.Loss.valueOf(),
        });
        firstMatch.Players = firstMatch.Players.filter((player) => player.LastTeamId === 0);
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
          firstMatch,
          aMatchWithSwappableRosters({
            matchId: "manual-unresolved-follow-up",
            startTime: "2026-10-03T10:15:00Z",
            mapAssetId: "manual-map-2",
            team0PlayerIds: ["0100000000000000", "0500000000000000"],
            team1PlayerIds: ["0300000000000000", "0600000000000000"],
            team0Outcome: MatchOutcome.Win.valueOf(),
            team1Outcome: MatchOutcome.Loss.valueOf(),
          }),
        ]);
        const warnSpy = vi.spyOn(services.logService, "warn");

        await confirm();

        expect(persistReconciledSeriesDataSpy).not.toHaveBeenCalled();
        const [error, logContext] = Preconditions.checkExists(warnSpy.mock.lastCall);
        expect(error).toBeInstanceOf(Error);
        expect(logContext?.get("context")).toBe("Manual stats leaderboard persistence failed");
      });

      it("returns an error when no final result was selected", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...confirmedMetadata,
          selectedSeriesOutcome: undefined,
        });

        await confirm();

        expect(createMessageSpy).not.toHaveBeenCalled();
        expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
          "fake-token",
          expect.objectContaining({ message: "No final series result was selected. Please run /stats manual again." }),
        );
      });
    });

    describe("set queue number", () => {
      const slayerMatchId = "9535b946-f30c-4a43-b852-000000slayer";
      const timestampMetadata = {
        guildId: "fake-guild-id",
        channelId: "command-channel-id",
        queueNumber: 20261003050709,
        queueChannelId: null,
        selectedPlayerId: "invoker-id",
      };
      const previewMetadata = {
        ...timestampMetadata,
        selectedMatchIds: [ctfMatchId, slayerMatchId],
        teams: teamsForMatches([Preconditions.checkExists(getMatchStats(slayerMatchId))]),
        selectedSeriesOutcome: "TEAM_1",
      };

      function aQueueNumberModalSubmitWith(value: string): APIModalSubmitInteraction {
        return {
          ...modalSubmitInteraction,
          data: {
            custom_id: "btn_stats_manual_queue_number_modal",
            components: [
              {
                id: 1,
                type: ComponentType.Label,
                component: { id: 2, type: ComponentType.TextInput, custom_id: "queue_number", value },
              },
            ],
          },
          message: { ...Preconditions.checkExists(modalSubmitInteraction.message), id: "manual-flow-message-id" },
        };
      }

      beforeEach(() => {
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
          Preconditions.checkExists(getMatchStats(ctfMatchId)),
          Preconditions.checkExists(getMatchStats(slayerMatchId)),
        ]);
      });

      it("opens a modal asking for the queue number", () => {
        const { response, jobToComplete } = statsCommand.execute({
          ...fakeButtonClickInteraction,
          data: { component_type: ComponentType.Button, custom_id: "btn_stats_manual_set_queue_number" },
        });

        expect(jobToComplete).toBeUndefined();
        expect(response).toMatchObject({
          type: InteractionResponseType.Modal,
          data: {
            custom_id: "btn_stats_manual_queue_number_modal",
            components: [{ type: ComponentType.Label, component: { custom_id: "queue_number" } }],
          },
        });
      });

      it.each(["0", "abc", "1000000000", "12.5"])("rejects the invalid queue number %s", (value) => {
        const { response, jobToComplete } = statsCommand.execute(aQueueNumberModalSubmitWith(value));

        expect(jobToComplete).toBeUndefined();
        expect(response).toMatchObject({
          type: InteractionResponseType.ChannelMessageWithSource,
          data: {
            flags: MessageFlags.Ephemeral,
            embeds: [expect.objectContaining({ title: "Invalid queue number" })],
          },
        });
      });

      it("returns to the preview with the new queue number and the only configured queue", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(previewMetadata);
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({ ChannelId: "queue-a" }),
        ]);

        const { response, jobToComplete } = statsCommand.execute(aQueueNumberModalSubmitWith(" 42 "));
        expect(response).toEqual({ type: InteractionResponseType.DeferredMessageUpdate });
        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(payload.embeds?.[1]?.title).toContain("Series stats for queue #42");
        expect(payload.components?.[1]).toEqual({
          type: ComponentType.ActionRow,
          components: [
            expect.objectContaining({ custom_id: "btn_stats_manual_confirm" }),
            expect.objectContaining({ custom_id: "btn_stats_manual_adjust_score" }),
            expect.objectContaining({ custom_id: "btn_stats_fix_cancel" }),
          ],
        });
        expect(getLastManualMetadata()).toMatchObject({ queueNumber: 42, queueChannelId: "queue-a" });
      });

      it("preserves an unset result when refreshing only the queue number", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...previewMetadata,
          selectedSeriesOutcome: undefined,
        });
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({ ChannelId: "queue-a" }),
        ]);

        const { jobToComplete } = statsCommand.execute(aQueueNumberModalSubmitWith("42"));
        await jobToComplete?.();

        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(payload.embeds?.[0]?.description).toContain("Final result: Select a final result");
        expect(payload.embeds?.[0]?.description).not.toContain("Final result: Eagle wins");
        expect(getLastManualMetadata()).toMatchObject({ selectedSeriesOutcome: undefined });
      });

      it("keeps matching empty completion rosters from triggering reconfirmation", async () => {
        const ctf = Preconditions.checkExists(getMatchStats(ctfMatchId));
        const final = Preconditions.checkExists(getMatchStats(slayerMatchId));
        const emptyTeamId = Preconditions.checkExists(final.Teams[0]).TeamId;
        const finalWithoutSide = {
          ...final,
          Players: final.Players.filter((player) => player.LastTeamId !== emptyTeamId),
        };
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([ctf, finalWithoutSide]);
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...previewMetadata,
          teams: deriveManualSeriesTeams(finalWithoutSide, new Map(), new Map()),
          selectedSeriesOutcome: "TEAM_0",
        });
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({ ChannelId: "queue-a" }),
        ]);

        const { jobToComplete } = statsCommand.execute(aQueueNumberModalSubmitWith("42"));
        await jobToComplete?.();

        expect(updateDeferredReplySpy.mock.calls[0]?.[1].embeds?.[0]?.description).not.toContain(
          "Displayed teams changed",
        );
        expect(getLastManualMetadata()).toMatchObject({ selectedSeriesOutcome: "TEAM_0" });
      });

      it("asks for the queue channel when several queues are configured, then returns to the preview", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(previewMetadata);
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({ ChannelId: "queue-a" }),
          aFakeNeatQueueConfigRow({ ChannelId: "queue-b" }),
        ]);
        vi.spyOn(services.discordService, "getGuildChannels").mockResolvedValue([]);

        const { jobToComplete } = statsCommand.execute(aQueueNumberModalSubmitWith("42"));
        await jobToComplete?.();

        const queueSelectPayload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(JSON.stringify(queueSelectPayload.components)).toContain("btn_stats_manual_queue_select");
        const queueSelectMetadata = getLastManualMetadata();
        expect(queueSelectMetadata).toMatchObject({ queueNumber: 42, queueChannelId: null });

        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(queueSelectMetadata);
        const { jobToComplete: queueSelectJob } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_queue_select", ["queue-b"]),
        );
        await queueSelectJob?.();

        const previewPayload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[1]?.[1]);
        expect(previewPayload.embeds?.[1]?.title).toContain("Series stats for queue #42");
        expect(getLastManualMetadata()).toMatchObject({ queueNumber: 42, queueChannelId: "queue-b" });
      });

      it("returns to the games screen when no games were chosen yet", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(timestampMetadata);
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([]);
        mockLinkedPlayerWithRecentGames();

        const { jobToComplete } = statsCommand.execute(aQueueNumberModalSubmitWith("42"));
        await jobToComplete?.();

        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(JSON.stringify(payload.components)).toContain("btn_stats_manual_games_select");
        expect(JSON.stringify(payload.components)).not.toContain("btn_stats_manual_set_queue_number");
        expect(getLastManualMetadata()).toMatchObject({ queueNumber: 42, queueChannelId: null });
      });
    });

    describe("adjust score", () => {
      const slayerMatchId = "9535b946-f30c-4a43-b852-000000slayer";
      const previewMetadata = {
        guildId: "fake-guild-id",
        channelId: "command-channel-id",
        queueNumber: 42,
        queueChannelId: null,
        selectedPlayerId: "invoker-id",
        selectedMatchIds: [ctfMatchId, slayerMatchId],
        teams: teamsForMatches([Preconditions.checkExists(getMatchStats(slayerMatchId))]),
        selectedSeriesOutcome: "TEAM_1",
      };

      function aScoreModalSubmitWith(team0Wins: string, team1Wins: string): APIModalSubmitInteraction {
        return {
          ...modalSubmitInteraction,
          data: {
            custom_id: "btn_stats_manual_score_modal",
            components: [
              {
                id: 1,
                type: ComponentType.Label,
                component: { id: 2, type: ComponentType.TextInput, custom_id: "team0_wins", value: team0Wins },
              },
              {
                id: 3,
                type: ComponentType.Label,
                component: { id: 4, type: ComponentType.TextInput, custom_id: "team1_wins", value: team1Wins },
              },
            ],
          },
          message: { ...Preconditions.checkExists(modalSubmitInteraction.message), id: "manual-flow-message-id" },
        };
      }

      beforeEach(() => {
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
          Preconditions.checkExists(getMatchStats(ctfMatchId)),
          Preconditions.checkExists(getMatchStats(slayerMatchId)),
        ]);
      });

      it("opens a modal asking for each team's games won", () => {
        const { response } = statsCommand.execute({
          ...fakeButtonClickInteraction,
          data: { component_type: ComponentType.Button, custom_id: "btn_stats_manual_adjust_score" },
        });

        expect(response).toMatchObject({
          type: InteractionResponseType.Modal,
          data: {
            custom_id: "btn_stats_manual_score_modal",
            components: [
              { type: ComponentType.Label, component: { custom_id: "team0_wins" } },
              { type: ComponentType.Label, component: { custom_id: "team1_wins" } },
            ],
          },
        });
      });

      it.each([
        ["-1", "2"],
        ["abc", "2"],
        ["3", "100"],
      ])("rejects the invalid score %s:%s", (team0Wins, team1Wins) => {
        const { response, jobToComplete } = statsCommand.execute(aScoreModalSubmitWith(team0Wins, team1Wins));

        expect(jobToComplete).toBeUndefined();
        expect(response).toMatchObject({
          type: InteractionResponseType.ChannelMessageWithSource,
          data: { flags: MessageFlags.Ephemeral, embeds: [expect.objectContaining({ title: "Invalid score" })] },
        });
      });

      it("shows the adjusted score in the preview and sets the matching final result", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue(previewMetadata);

        const { response, jobToComplete } = statsCommand.execute(aScoreModalSubmitWith("3", " 1"));
        expect(response).toEqual({ type: InteractionResponseType.DeferredMessageUpdate });
        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
        const payload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
        expect(payload.embeds?.[0]?.description).toContain("Final result: Eagle wins (🦅 3:1 🐍)");
        expect(payload.embeds?.[1]?.title).toBe("Series stats for queue #42 (🦅 3:1 🐍)");
        expect(getLastManualMetadata()).toMatchObject({
          seriesScore: { team0: 3, team1: 1 },
          selectedSeriesOutcome: "TEAM_0",
        });
      });

      it("does not apply a score submitted from a stale preview", async () => {
        const matches = tradedMatches();
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue(matches);
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...previewMetadata,
          selectedMatchIds: ["trade-anchor", "trade-final"],
          teams: deriveManualSeriesTeams(Preconditions.checkExists(matches[1]), new Map(), new Map()),
          selectedSeriesOutcome: undefined,
        });

        const { jobToComplete } = statsCommand.execute(aScoreModalSubmitWith("3", "1"));
        await jobToComplete?.();

        expect(updateDeferredReplySpy.mock.calls[0]?.[1].embeds?.[0]?.description).toContain(
          "Displayed teams changed; previous score and result were cleared",
        );
        expect(getLastManualMetadata()).toMatchObject({ seriesScore: undefined, selectedSeriesOutcome: undefined });
      });

      it("keeps the adjusted score when the selected result still matches it", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...previewMetadata,
          seriesScore: { team0: 3, team1: 1 },
          selectedSeriesOutcome: "TEAM_0",
        });

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_outcome_select", ["TEAM_0"]),
        );
        await jobToComplete?.();

        expect(getLastManualMetadata()).toMatchObject({ seriesScore: { team0: 3, team1: 1 } });
      });

      it("clears the adjusted score when a conflicting result is selected", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...previewMetadata,
          seriesScore: { team0: 3, team1: 1 },
          selectedSeriesOutcome: "TEAM_0",
        });

        const { jobToComplete } = statsCommand.execute(
          aManualSelectInteractionWith(ComponentType.StringSelect, "btn_stats_manual_outcome_select", ["TEAM_1"]),
        );
        await jobToComplete?.();

        const metadata = getLastManualMetadata();
        expect(metadata["seriesScore"]).toBeUndefined();
        expect(metadata["selectedSeriesOutcome"]).toBe("TEAM_1");
      });

      it("uses the adjusted score when posting, caching and persisting the series", async () => {
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          ...previewMetadata,
          queueChannelId: "queue-a",
          seriesScore: { team0: 3, team1: 1 },
          selectedSeriesOutcome: "TEAM_0",
        });
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
          aFakeNeatQueueConfigRow({ ChannelId: "queue-a" }),
        ]);
        vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
        );
        vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());
        vi.spyOn(services.discordService, "getChannel").mockResolvedValue(textChannel);
        const createMessageSpy = vi
          .spyOn(services.discordService, "createMessage")
          .mockResolvedValueOnce({ ...apiMessage, id: "overview-message-id" })
          .mockResolvedValue(apiMessage);
        const startThreadFromMessageSpy = vi
          .spyOn(services.discordService, "startThreadFromMessage")
          .mockResolvedValue({ id: "new-thread-id" } as RESTPostAPIChannelThreadsResult);
        const cacheResolvedDiscordSeriesStatsSpy = vi
          .spyOn(services.discordService, "cacheResolvedDiscordSeriesStats")
          .mockResolvedValue();
        const persistReconciledSeriesDataSpy = vi
          .spyOn(services.leaderboardService, "persistReconciledSeriesData")
          .mockResolvedValue();

        const { jobToComplete } = statsCommand.execute({
          ...fakeButtonClickInteraction,
          data: { component_type: ComponentType.Button, custom_id: "btn_stats_manual_confirm" },
          message: { ...fakeButtonClickInteraction.message, id: "manual-flow-message-id" },
        });
        await jobToComplete?.();

        expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
        const [, overviewPayload] = Preconditions.checkExists(createMessageSpy.mock.calls[0]);
        expect(overviewPayload.embeds?.[0]?.title).toBe("Series stats for queue #42 (🦅 3:1 🐍)");
        expect(startThreadFromMessageSpy).toHaveBeenCalledWith(
          expect.any(String),
          "overview-message-id",
          "Queue #42 series stats (🦅 3:1 🐍)",
        );
        expect(cacheResolvedDiscordSeriesStatsSpy).toHaveBeenCalledWith(
          expect.objectContaining({ renderData: expect.objectContaining({ seriesScore: "3:1" }) as unknown }),
        );
        expect(persistReconciledSeriesDataSpy).toHaveBeenCalledWith(
          expect.objectContaining({ seriesScore: "3:1", winnerTeamIndex: 0 }),
        );
      });
    });
  });

  describe("execute(): message component fix player select", () => {
    it("retries fix-flow metadata with backoff before returning not-found error", async () => {
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: "btn_stats_fix_player_select",
          values: ["000000000000000001"],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      const getInteractionMetadataSpy = vi
        .spyOn(services.discordService, "getInteractionMetadata")
        .mockResolvedValue(null);

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(getInteractionMetadataSpy).toHaveBeenCalledTimes(4);
      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message: "Could not find fix-flow state. Please run /stats fix again.",
        }),
      );
    });

    it("loads candidate games and shows multi-select", async () => {
      const firstMatchId = "d81554d7-ddfe-44da-a6cb-000000000ctf";
      const secondMatchId = "e20900f9-4c6c-4003-a175-00000000koth";
      const thirdMatchId = "9535b946-f30c-4a43-b852-000000slayer";
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: "btn_stats_fix_player_select",
          values: ["000000000000000001"],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: discordNeatQueueData,
      });
      vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({
          DiscordId: "000000000000000001",
          XboxId: "xuid-1",
        }),
      ]);
      vi.spyOn(services.haloService, "getUsersByXuids").mockResolvedValue([{ xuid: "xuid-1", gamertag: "player-one" }]);
      vi.spyOn(services.haloService, "getEnrichedMatchHistoryForUser").mockResolvedValue({
        gamertag: "player-one",
        xuid: "xuid-1",
        suggestedGroupings: [],
        matches: [
          aFakeMatchHistoryEntryWith({
            matchId: firstMatchId,
            modeName: "CTF",
            mapName: "Bazaar",
            resultString: "Win - 3:1",
            endTime: "2025-01-01 10:00 AM",
          }),
          aFakeMatchHistoryEntryWith({
            matchId: secondMatchId,
            modeName: "Strongholds",
            mapName: "Live Fire",
            resultString: "Loss - 2:3",
            endTime: "2025-01-01 10:20 AM",
          }),
          aFakeMatchHistoryEntryWith({
            matchId: thirdMatchId,
            modeName: "Slayer",
            mapName: "Recharge",
            resultString: "Win - 50:45",
            endTime: "2025-01-01 10:40 AM",
          }),
        ],
      });
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue({
        threadId: "existing-thread-id",
        parentOverviewMessage: { channelId: "post-channel-id", messageId: "stats-overview-id" },
      });
      const getMessageSpy = vi.spyOn(services.discordService, "getMessage").mockResolvedValue({
        ...apiMessage,
        id: "stats-overview-id",
        embeds: [
          {
            type: EmbedType.Rich,
            color: 0x3498db,
            title: "Series stats for queue #777 (2-1)",
            fields: [
              {
                name: "Game",
                value:
                  "[CTF on Bazaar](https://halodatahive.com/Infinite/Match/d81554d7-ddfe-44da-a6cb-000000000ctf)\n[Slayer on Recharge](https://halodatahive.com/Infinite/Match/9535b946-f30c-4a43-b852-000000slayer)",
                inline: true,
              },
            ],
          },
        ],
      });
      const setInteractionMetadataSpy = vi.spyOn(services.discordService, "setInteractionMetadata").mockResolvedValue();

      const { response, jobToComplete } = statsCommand.execute(interaction);
      expect(response).toEqual({
        type: InteractionResponseType.UpdateMessage,
        data: {
          embeds: [expect.objectContaining({ description: "Fetching recent custom games..." })],
          components: [],
        },
      });

      await jobToComplete?.();

      expect(getMessageSpy).toHaveBeenCalledWith("post-channel-id", "stats-overview-id");
      expect(updateDeferredReplySpy).toHaveBeenCalledWith("fake-token", expect.anything());
      expect(updateDeferredReplySpy).toHaveBeenCalledTimes(1);

      const updatePayload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
      expect(updatePayload.components?.[0]).toMatchObject({
        components: [
          expect.objectContaining({
            custom_id: "btn_stats_fix_games_select",
            options: [
              expect.objectContaining({
                value: firstMatchId,
                label: "CTF Bazaar - Win - 3:1",
                description: expect.stringMatching(/^Ended .+ ago \(\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\)$/) as string,
                default: true,
              }),
              expect.objectContaining({
                value: secondMatchId,
                label: "Strongholds Live Fire - Loss - 2:3",
                description: expect.stringMatching(/^Ended .+ ago \(\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\)$/) as string,
                default: false,
              }),
              expect.objectContaining({
                value: thirdMatchId,
                label: "Slayer Recharge - Win - 50:45",
                description: expect.stringMatching(/^Ended .+ ago \(\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\)$/) as string,
                default: true,
              }),
            ],
          }),
        ],
      });

      expect(setInteractionMetadataSpy).toHaveBeenCalledWith("statsFix:fix-flow-message-id", expect.anything());
      const interactionMetadata = Preconditions.checkExists(setInteractionMetadataSpy.mock.calls[0]?.[1]);
      expect(interactionMetadata["selectedPlayerId"]).toBe("000000000000000001");
      expect(interactionMetadata["selectedMatchIds"]).toEqual([firstMatchId, thirdMatchId]);
    });

    it("keeps the provided end time when relative-time parsing fails", async () => {
      const firstMatchId = "d81554d7-ddfe-44da-a6cb-000000000ctf";
      const secondMatchId = "e20900f9-4c6c-4003-a175-00000000koth";
      const thirdMatchId = "9535b946-f30c-4a43-b852-000000slayer";
      const unparseableEndTime = "31.12.2025, 22:10:00";
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: "btn_stats_fix_player_select",
          values: ["000000000000000001"],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: discordNeatQueueData,
      });
      vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({
          DiscordId: "000000000000000001",
          XboxId: "xuid-1",
        }),
      ]);
      vi.spyOn(services.haloService, "getUsersByXuids").mockResolvedValue([{ xuid: "xuid-1", gamertag: "player-one" }]);
      vi.spyOn(services.haloService, "getEnrichedMatchHistoryForUser").mockResolvedValue({
        gamertag: "player-one",
        xuid: "xuid-1",
        suggestedGroupings: [],
        matches: [
          aFakeMatchHistoryEntryWith({
            matchId: firstMatchId,
            modeName: "CTF",
            mapName: "Bazaar",
            resultString: "Win - 3:1",
            endTime: unparseableEndTime,
            endTimeIso: "",
          }),
          aFakeMatchHistoryEntryWith({
            matchId: secondMatchId,
            modeName: "Strongholds",
            mapName: "Live Fire",
            resultString: "Loss - 2:3",
            endTime: "2025-01-01 10:20 AM",
          }),
          aFakeMatchHistoryEntryWith({
            matchId: thirdMatchId,
            modeName: "Slayer",
            mapName: "Recharge",
            resultString: "Win - 50:45",
            endTime: "2025-01-01 10:40 AM",
          }),
        ],
      });
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue(undefined);

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      const updatePayload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
      const actionRow = Preconditions.checkExists(updatePayload.components?.[0]);
      if (!("components" in actionRow)) {
        throw new Error("Expected action row component");
      }
      const selectComponent = Preconditions.checkExists(actionRow.components[0]);
      if (!("options" in selectComponent)) {
        throw new Error("Expected select component");
      }
      expect(selectComponent).toMatchObject({
        custom_id: "btn_stats_fix_games_select",
      });
      expect(selectComponent.options).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            value: firstMatchId,
            description: `Ended at ${unparseableEndTime}`,
          }),
        ]),
      );
    });

    it("falls back to absolute time when end time resolves in the future", async () => {
      const firstMatchId = "d81554d7-ddfe-44da-a6cb-000000000ctf";
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: "btn_stats_fix_player_select",
          values: ["000000000000000001"],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: discordNeatQueueData,
      });
      vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({
          DiscordId: "000000000000000001",
          XboxId: "xuid-1",
        }),
      ]);
      vi.spyOn(services.haloService, "getUsersByXuids").mockResolvedValue([{ xuid: "xuid-1", gamertag: "player-one" }]);
      vi.spyOn(services.haloService, "getEnrichedMatchHistoryForUser").mockResolvedValue({
        gamertag: "player-one",
        xuid: "xuid-1",
        suggestedGroupings: [],
        matches: [
          aFakeMatchHistoryEntryWith({
            matchId: firstMatchId,
            modeName: "CTF",
            mapName: "Bazaar",
            resultString: "Win - 3:1",
            endTime: "9/1/2100, 3:00:00 PM",
            endTimeIso: "2100-09-01T15:00:00.000Z",
          }),
        ],
      });
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue(undefined);

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      const updatePayload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
      const actionRow = Preconditions.checkExists(updatePayload.components?.[0]);
      if (!("components" in actionRow)) {
        throw new Error("Expected action row component");
      }
      const selectComponent = Preconditions.checkExists(actionRow.components[0]);
      if (!("options" in selectComponent)) {
        throw new Error("Expected select component");
      }

      expect(selectComponent.options).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            value: firstMatchId,
            description: "Ended at 2100-09-01 15:00 UTC",
          }),
        ]),
      );
    });

    it("returns an error when selected player has no linked xbox account", async () => {
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: "btn_stats_fix_player_select",
          values: ["000000000000000001"],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: discordNeatQueueData,
      });
      vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({
          DiscordId: "000000000000000001",
          XboxId: "",
        }),
      ]);

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message: "That player does not have a linked Xbox account.",
        }),
      );
    });
  });

  describe("execute(): message component fix games select", () => {
    it("creates preview embed and shows confirm/cancel buttons", async () => {
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: "btn_stats_fix_games_select",
          values: ["d81554d7-ddfe-44da-a6cb-000000000ctf", "9535b946-f30c-4a43-b852-000000slayer"],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: discordNeatQueueData,
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
      ]);
      const setInteractionMetadataSpy = vi.spyOn(services.discordService, "setInteractionMetadata").mockResolvedValue();

      const { response, jobToComplete } = statsCommand.execute(interaction);
      expect(response).toEqual({ type: InteractionResponseType.DeferredMessageUpdate });

      await jobToComplete?.();

      expect(setInteractionMetadataSpy).toHaveBeenCalledWith(
        "statsFix:fix-flow-message-id",
        expect.objectContaining({
          selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf", "9535b946-f30c-4a43-b852-000000slayer"],
          selectedSeriesOutcome: "TIE",
        }),
      );
      const updatePayload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
      const statusEmbed = Preconditions.checkExists(updatePayload.embeds?.[0]);
      expect(statusEmbed.description).toContain("Preview generated. Confirm to replace the previous series stats.");
      expect(statusEmbed.description).toContain("Derived result:");
      expect(statusEmbed.description).toContain("Final result:");
      expect(updatePayload.components).toEqual([
        {
          type: ComponentType.ActionRow,
          components: [expect.objectContaining({ custom_id: "btn_stats_fix_outcome_select" })],
        },
        {
          type: ComponentType.ActionRow,
          components: [
            expect.objectContaining({ custom_id: "btn_stats_fix_confirm" }),
            expect.objectContaining({ custom_id: "btn_stats_fix_cancel" }),
          ],
        },
      ]);
    });

    it("resets final outcome to the newly derived outcome when game selection changes", async () => {
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: "btn_stats_fix_games_select",
          values: ["d81554d7-ddfe-44da-a6cb-000000000ctf", "9535b946-f30c-4a43-b852-000000slayer"],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: discordNeatQueueData,
        selectedSeriesOutcome: "TEAM_1",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
      ]);
      const setInteractionMetadataSpy = vi.spyOn(services.discordService, "setInteractionMetadata").mockResolvedValue();

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(setInteractionMetadataSpy).toHaveBeenCalledWith(
        "statsFix:fix-flow-message-id",
        expect.objectContaining({
          selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf", "9535b946-f30c-4a43-b852-000000slayer"],
          selectedSeriesOutcome: "TIE",
        }),
      );
      const updatePayload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
      const statusEmbed = Preconditions.checkExists(updatePayload.embeds?.[0]);
      expect(statusEmbed.description).toContain("Derived result: Tie");
      expect(statusEmbed.description).toContain("Final result: Tie");
    });

    it("sanitizes markdown in team labels for outcome selector", async () => {
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: "btn_stats_fix_games_select",
          values: ["d81554d7-ddfe-44da-a6cb-000000000ctf", "9535b946-f30c-4a43-b852-000000slayer"],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: {
          ...discordNeatQueueData,
          teams: [
            { ...Preconditions.checkExists(discordNeatQueueData.teams[0]), name: "__Cobra__" },
            { ...Preconditions.checkExists(discordNeatQueueData.teams[1]), name: "**Viper**" },
          ],
        },
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
      ]);
      vi.spyOn(services.discordService, "setInteractionMetadata").mockResolvedValue();

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      const updatePayload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
      const outcomeRow = Preconditions.checkExists(updatePayload.components?.[0]);
      if (!("components" in outcomeRow)) {
        throw new Error("Expected outcome action row");
      }
      const outcomeSelect = Preconditions.checkExists(outcomeRow.components[0]);
      if (!("options" in outcomeSelect)) {
        throw new Error("Expected outcome select");
      }

      expect(outcomeSelect.options).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ value: "TEAM_0", label: "Cobra wins" }),
          expect.objectContaining({ value: "TEAM_1", label: "Viper wins" }),
        ]),
      );
    });

    it("truncates outcome selector labels to Discord's 100 character limit", async () => {
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: "btn_stats_fix_games_select",
          values: ["d81554d7-ddfe-44da-a6cb-000000000ctf", "9535b946-f30c-4a43-b852-000000slayer"],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: {
          ...discordNeatQueueData,
          teams: [
            { ...Preconditions.checkExists(discordNeatQueueData.teams[0]), name: "A".repeat(140) },
            { ...Preconditions.checkExists(discordNeatQueueData.teams[1]), name: "B".repeat(160) },
          ],
        },
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
      ]);
      vi.spyOn(services.discordService, "setInteractionMetadata").mockResolvedValue();

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      const updatePayload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
      const outcomeRow = Preconditions.checkExists(updatePayload.components?.[0]);
      if (!("components" in outcomeRow)) {
        throw new Error("Expected outcome action row");
      }
      const outcomeSelect = Preconditions.checkExists(outcomeRow.components[0]);
      if (!("options" in outcomeSelect)) {
        throw new Error("Expected outcome select");
      }

      const team0Option = Preconditions.checkExists(outcomeSelect.options.find((option) => option.value === "TEAM_0"));
      const team1Option = Preconditions.checkExists(outcomeSelect.options.find((option) => option.value === "TEAM_1"));
      expect(team0Option.label.length).toBe(100);
      expect(team1Option.label.length).toBe(100);
    });
  });

  describe("execute(): message component fix outcome select", () => {
    it("persists an explicit tie outcome and rerenders the preview", async () => {
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: "btn_stats_fix_outcome_select",
          values: ["TIE"],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };
      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: discordNeatQueueData,
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf", "9535b946-f30c-4a43-b852-000000slayer"],
        selectedSeriesOutcome: "TEAM_1",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
      ]);
      const setInteractionMetadataSpy = vi.spyOn(services.discordService, "setInteractionMetadata").mockResolvedValue();

      const { response, jobToComplete } = statsCommand.execute(interaction);
      expect(response).toEqual({ type: InteractionResponseType.DeferredMessageUpdate });

      await jobToComplete?.();

      expect(setInteractionMetadataSpy).toHaveBeenCalledWith(
        "statsFix:fix-flow-message-id",
        expect.objectContaining({ selectedSeriesOutcome: "TIE" }),
      );
      const updatePayload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
      const statusEmbed = Preconditions.checkExists(updatePayload.embeds?.[0]);
      expect(statusEmbed.description).toContain("Final result: Tie");
    });

    it("returns an error when no outcome value is selected", async () => {
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: "btn_stats_fix_outcome_select",
          values: [],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message: "No series outcome selected. Please run /stats fix again.",
        }),
      );
    });
  });

  describe("execute(): message component fix confirm", () => {
    it("returns an error when selected series outcome is missing from fix-flow metadata", async () => {
      const interaction: APIMessageComponentButtonInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.Button,
          custom_id: "btn_stats_fix_confirm",
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: {
          ...discordNeatQueueData,
          message: {
            ...discordNeatQueueData.message,
            id: "queue-neatqueue-message-id",
          },
        },
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf", "9535b946-f30c-4a43-b852-000000slayer"],
      });

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message: "No final series result was selected. Please run /stats fix again.",
        }),
      );
    });

    it("rebuilds stats in related thread and marks amendment", async () => {
      const interaction: APIMessageComponentButtonInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.Button,
          custom_id: "btn_stats_fix_confirm",
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: {
          ...discordNeatQueueData,
          teams: discordNeatQueueData.teams.map((team, index) =>
            index === 0 ? { ...team, unlinkedGamertags: ["unlinked-one unlinked-two"] } : team,
          ),
          message: {
            ...discordNeatQueueData.message,
            id: "queue-neatqueue-message-id",
          },
        },
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf", "9535b946-f30c-4a43-b852-000000slayer"],
        selectedSeriesOutcome: "TEAM_1",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
      ]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({ ChannelId: "queue-channel-id", ResultsChannelId: "fake-channel-id" }),
      ]);
      const persistReconciledSeriesDataSpy = vi
        .spyOn(services.leaderboardService, "persistReconciledSeriesData")
        .mockResolvedValue();
      const findExistingSeriesStatsThreadLocationSpy = vi
        .spyOn(services.discordService, "findExistingSeriesStatsThreadLocation")
        .mockResolvedValue({
          threadId: "existing-thread-id",
          parentOverviewMessage: { channelId: "post-channel-id", messageId: "original-overview-message-id" },
        });
      const findBotMessagesInThreadSpy = vi
        .spyOn(services.discordService, "findBotMessagesInThread")
        .mockResolvedValue([
          {
            ...apiMessage,
            id: "thread-msg-1",
            content: "old bot stats message",
            author: {
              ...apiMessage.author,
              id: env.DISCORD_APP_ID,
            },
          },
          {
            ...apiMessage,
            id: "thread-msg-3",
            content: "another bot stats message",
            author: {
              ...apiMessage.author,
              id: env.DISCORD_APP_ID,
            },
          },
        ]);
      const bulkDeleteMessagesSpy = vi.spyOn(services.discordService, "bulkDeleteMessages").mockResolvedValue();
      const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue();
      const editMessageSpy = vi.spyOn(services.discordService, "editMessage").mockResolvedValue(apiMessage);
      const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      const startThreadFromMessageSpy = vi.spyOn(services.discordService, "startThreadFromMessage");
      const trySetThreadNameSpy = vi.spyOn(services.discordService, "trySetThreadName").mockResolvedValue();
      const cacheResolvedDiscordSeriesStatsSpy = vi
        .spyOn(services.discordService, "cacheResolvedDiscordSeriesStats")
        .mockResolvedValue();
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());

      const { response, jobToComplete } = statsCommand.execute(interaction);
      expect(response).toEqual({ type: InteractionResponseType.DeferredMessageUpdate });

      await jobToComplete?.();

      expect(findExistingSeriesStatsThreadLocationSpy).toHaveBeenCalledWith("fake-guild-id", 777);
      expect(findBotMessagesInThreadSpy).toHaveBeenCalledWith("fake-guild-id", "existing-thread-id");
      expect(bulkDeleteMessagesSpy).toHaveBeenCalledWith(
        "existing-thread-id",
        ["thread-msg-1", "thread-msg-3"],
        "Replacing amended series stats",
      );
      expect(deleteMessageSpy).not.toHaveBeenCalledWith(
        "fake-channel-id",
        "original-overview-message-id",
        "Replacing amended series stats",
      );
      expect(editMessageSpy).toHaveBeenCalledWith("post-channel-id", "original-overview-message-id", expect.anything());
      expect(startThreadFromMessageSpy).not.toHaveBeenCalled();
      expect(createMessageSpy).toHaveBeenCalledWith("existing-thread-id", expect.anything());
      expect(trySetThreadNameSpy).toHaveBeenCalledWith(
        "existing-thread-id",
        expect.stringMatching(/^Queue #777 series stats \(.+\)$/) as string,
      );
      expect(cacheResolvedDiscordSeriesStatsSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          guildId: "fake-guild-id",
          queueNumber: 777,
        }),
      );
      const editMessagePayload = Preconditions.checkExists(editMessageSpy.mock.calls[0]?.[2]);
      const firstEmbed = Preconditions.checkExists(editMessagePayload.embeds?.[0]);
      expect(firstEmbed.description).toContain("unlinked-one unlinked-two");
      const amendedByField = firstEmbed.fields?.find((field) => field.name === "Amended by");
      expect(amendedByField).toBeDefined();
      expect(Preconditions.checkExists(amendedByField).value.length).toBeGreaterThan(0);
      expect(persistReconciledSeriesDataSpy).toHaveBeenCalledWith(
        expect.objectContaining({ winnerTeamIndex: 1, queueNumber: 777, channelId: "queue-channel-id" }),
      );
      expect(updateDeferredReplySpy).toHaveBeenCalledWith("fake-token", {
        embeds: [expect.objectContaining({ description: "Series stats were amended successfully." })],
        components: [],
      });
    });

    it("persists reconciled winner as -1 when final selected outcome is tie", async () => {
      const interaction: APIMessageComponentButtonInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.Button,
          custom_id: "btn_stats_fix_confirm",
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: {
          ...discordNeatQueueData,
          message: {
            ...discordNeatQueueData.message,
            id: "queue-neatqueue-message-id",
          },
        },
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf", "9535b946-f30c-4a43-b852-000000slayer"],
        selectedSeriesOutcome: "TIE",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
      ]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({ ChannelId: "fake-channel-id" }),
      ]);
      const persistReconciledSeriesDataSpy = vi
        .spyOn(services.leaderboardService, "persistReconciledSeriesData")
        .mockResolvedValue();
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue(undefined);
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "startThreadFromMessage").mockResolvedValue({
        id: "new-thread-id",
      } as RESTPostAPIChannelThreadsResult);
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(persistReconciledSeriesDataSpy).toHaveBeenCalledWith(
        expect.objectContaining({ winnerTeamIndex: -1, queueNumber: 777 }),
      );
      expect(updateDeferredReplySpy).toHaveBeenCalledWith("fake-token", {
        embeds: [expect.objectContaining({ description: "Series stats were amended successfully." })],
        components: [],
      });
    });

    it("continues successfully when leaderboard reconciliation fails after discord updates", async () => {
      const interaction: APIMessageComponentButtonInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.Button,
          custom_id: "btn_stats_fix_confirm",
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: {
          ...discordNeatQueueData,
          message: {
            ...discordNeatQueueData.message,
            id: "queue-neatqueue-message-id",
          },
        },
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf", "9535b946-f30c-4a43-b852-000000slayer"],
        selectedSeriesOutcome: "TEAM_1",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
      ]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({ ChannelId: "fake-channel-id" }),
      ]);
      vi.spyOn(services.leaderboardService, "persistReconciledSeriesData").mockRejectedValue(
        new Error("leaderboard unavailable"),
      );
      const logWarnSpy = vi.spyOn(services.logService, "warn");
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue(undefined);
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "startThreadFromMessage").mockResolvedValue({
        id: "new-thread-id",
      } as RESTPostAPIChannelThreadsResult);
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(logWarnSpy).toHaveBeenCalled();
      const [warnError, warnContext] = Preconditions.checkExists(
        logWarnSpy.mock.calls.find(
          ([, extra]) => extra?.get("context") === "Stats fix leaderboard reconciliation failed",
        ),
      );
      expect(warnError).toBeInstanceOf(Error);
      expect(warnContext?.get("context")).toBe("Stats fix leaderboard reconciliation failed");
      expect(warnContext?.get("guildId")).toBe("fake-guild-id");
      expect(warnContext?.get("channelId")).toBe("fake-channel-id");
      expect(warnContext?.get("queue")).toBe("777");
      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      expect(updateDeferredReplySpy).toHaveBeenCalledWith("fake-token", {
        embeds: [expect.objectContaining({ description: "Series stats were amended successfully." })],
        components: [],
      });
    });

    it("skips leaderboard reconciliation for manual series without a queue number", async () => {
      const cacheMatchIdsSpy = vi.spyOn(services.discordService, "cacheDiscordSeriesMatchIds").mockResolvedValue();
      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        isManualSeries: true,
        sourceKind: "series-overview",
        queueData: { ...discordNeatQueueData, queue: 20261003050709 },
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf"],
        selectedSeriesOutcome: "TEAM_1",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
      ]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({ ChannelId: "fake-channel-id" }),
      ]);
      const persistReconciledSeriesDataSpy = vi.spyOn(services.leaderboardService, "persistReconciledSeriesData");
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue({
        threadId: "existing-thread-id",
      });
      vi.spyOn(services.discordService, "findBotMessagesInThread").mockResolvedValue([]);
      vi.spyOn(services.discordService, "findSeriesErrorMessagesInChannel").mockResolvedValue([]);
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());

      const { jobToComplete } = statsCommand.execute({
        ...fakeButtonClickInteraction,
        data: { component_type: ComponentType.Button, custom_id: "btn_stats_fix_confirm" },
        message: { ...fakeButtonClickInteraction.message, id: "fix-flow-message-id" },
      });
      await jobToComplete?.();

      expect(persistReconciledSeriesDataSpy).not.toHaveBeenCalled();
      expect(cacheMatchIdsSpy).toHaveBeenCalledWith("fake-guild-id", 20261003050709, [
        "d81554d7-ddfe-44da-a6cb-000000000ctf",
      ]);
      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
    });

    it("keeps a normal overview fallback classified as a NeatQueue series", async () => {
      const cacheMatchIdsSpy = vi.spyOn(services.discordService, "cacheDiscordSeriesMatchIds").mockResolvedValue();
      const cacheResolvedSeriesSpy = vi
        .spyOn(services.discordService, "cacheResolvedDiscordSeriesStats")
        .mockResolvedValue();
      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "123456789012345678",
        channelId: "post-channel-id",
        sourceKind: "series-overview",
        isManualSeries: false,
        queueData: {
          ...discordNeatQueueData,
          queue: 42,
          message: {
            ...discordNeatQueueData.message,
            author: { ...discordNeatQueueData.message.author, id: env.DISCORD_APP_ID },
            channel_id: "post-channel-id",
            embeds: [
              {
                type: EmbedType.Rich,
                color: 0x3498db,
                url: "https://discord.com/channels/123456789012345678/222222222222222222/333333333333333333",
                title: "Series stats for queue #42 (🦅 2:1 🐍)",
              },
            ],
          },
        },
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf"],
        selectedSeriesOutcome: "TEAM_1",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
      ]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({
          ChannelId: "queue-channel-id",
          ResultsChannelId: "222222222222222222",
          PostSeriesChannelId: "post-channel-id",
        }),
        aFakeNeatQueueConfigRow({ ChannelId: "other-queue-channel-id", ResultsChannelId: "222222222222222222" }),
      ]);
      const persistReconciledSeriesDataSpy = vi
        .spyOn(services.leaderboardService, "persistReconciledSeriesData")
        .mockResolvedValue();
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue({
        threadId: "existing-thread-id",
      });
      vi.spyOn(services.discordService, "findBotMessagesInThread").mockResolvedValue([]);
      vi.spyOn(services.discordService, "findSeriesErrorMessagesInChannel").mockResolvedValue([]);
      const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());

      const { jobToComplete } = statsCommand.execute({
        ...fakeButtonClickInteraction,
        data: { component_type: ComponentType.Button, custom_id: "btn_stats_fix_confirm" },
        message: { ...fakeButtonClickInteraction.message, id: "fix-flow-message-id" },
      });
      await jobToComplete?.();

      const amendedOverview = Preconditions.checkExists(createMessageSpy.mock.calls[0]?.[1].embeds?.[0]);
      expect(amendedOverview.url).toBe(
        "https://discord.com/channels/123456789012345678/222222222222222222/333333333333333333",
      );
      expect(cacheMatchIdsSpy).not.toHaveBeenCalled();
      const cachedRenderData = Preconditions.checkExists(cacheResolvedSeriesSpy.mock.calls[0]?.[0]).renderData;
      expect(cachedRenderData.matches[0]).not.toHaveProperty("seriesMatch");
      expect(persistReconciledSeriesDataSpy).toHaveBeenCalledWith(
        expect.objectContaining({ channelId: "queue-channel-id", queueNumber: 42 }),
      );
      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
    });

    it("prefers the overview's post-channel config over a results-channel collision", async () => {
      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "post-channel-id",
        sourceKind: "series-overview",
        isManualSeries: true,
        queueData: {
          ...discordNeatQueueData,
          queue: 42,
          message: {
            ...discordNeatQueueData.message,
            embeds: [
              {
                type: EmbedType.Rich,
                color: 0x3498db,
                title: "Series stats for queue #42 (🦅 2:1 🐍)",
                fields: [{ name: "Created manually by", value: "<@user-id>" }],
              },
            ],
          },
        },
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf"],
        selectedSeriesOutcome: "TIE",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
      ]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({ ChannelId: "queue-a", ResultsChannelId: "post-channel-id" }),
        aFakeNeatQueueConfigRow({ ChannelId: "queue-b", PostSeriesChannelId: "post-channel-id" }),
      ]);
      const persistReconciledSeriesDataSpy = vi
        .spyOn(services.leaderboardService, "persistReconciledSeriesData")
        .mockResolvedValue();
      const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue({
        threadId: "existing-thread-id",
      });
      vi.spyOn(services.discordService, "findBotMessagesInThread").mockResolvedValue([]);
      vi.spyOn(services.discordService, "findSeriesErrorMessagesInChannel").mockResolvedValue([]);
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());

      const { jobToComplete } = statsCommand.execute({
        ...fakeButtonClickInteraction,
        data: { component_type: ComponentType.Button, custom_id: "btn_stats_fix_confirm" },
        message: { ...fakeButtonClickInteraction.message, id: "fix-flow-message-id" },
      });
      await jobToComplete?.();

      expect(persistReconciledSeriesDataSpy).toHaveBeenCalledWith(
        expect.objectContaining({ channelId: "queue-b", queueNumber: 42, winnerTeamIndex: -1 }),
      );
      const amendedOverview = Preconditions.checkExists(createMessageSpy.mock.calls[0]?.[1].embeds?.[0]);
      expect(amendedOverview.fields).toContainEqual(
        expect.objectContaining({ name: "Final series result", value: "Tie" }),
      );
      expect(amendedOverview.fields).toContainEqual(expect.objectContaining({ name: "Created manually by" }));
    });

    it("ignores an overview self-link when resolving its queue config", async () => {
      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "123456789012345678",
        channelId: "111111111111111111",
        sourceKind: "series-overview",
        isManualSeries: false,
        queueData: {
          ...discordNeatQueueData,
          queue: 42,
          message: {
            ...discordNeatQueueData.message,
            id: "overview-message-id",
            channel_id: "111111111111111111",
            author: { ...discordNeatQueueData.message.author, id: env.DISCORD_APP_ID },
            embeds: [
              {
                type: EmbedType.Rich,
                color: 0x3498db,
                url: "https://discord.com/channels/123456789012345678/111111111111111111/overview-message-id",
                title: "Series stats for queue #42 (🦅 2:1 🐍)",
              },
            ],
          },
        },
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf"],
        selectedSeriesOutcome: "TEAM_1",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
      ]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({ ChannelId: "queue-a", ResultsChannelId: "111111111111111111" }),
        aFakeNeatQueueConfigRow({ ChannelId: "queue-b", PostSeriesChannelId: "111111111111111111" }),
      ]);
      const persistReconciledSeriesDataSpy = vi
        .spyOn(services.leaderboardService, "persistReconciledSeriesData")
        .mockResolvedValue();
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue({
        threadId: "existing-thread-id",
      });
      vi.spyOn(services.discordService, "findBotMessagesInThread").mockResolvedValue([]);
      vi.spyOn(services.discordService, "findSeriesErrorMessagesInChannel").mockResolvedValue([]);
      const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());

      const { jobToComplete } = statsCommand.execute({
        ...fakeButtonClickInteraction,
        data: { component_type: ComponentType.Button, custom_id: "btn_stats_fix_confirm" },
        message: { ...fakeButtonClickInteraction.message, id: "fix-flow-message-id" },
      });
      await jobToComplete?.();

      const amendedOverview = Preconditions.checkExists(createMessageSpy.mock.calls[0]?.[1].embeds?.[0]);
      expect(amendedOverview.url).toBeUndefined();
      expect(persistReconciledSeriesDataSpy).toHaveBeenCalledWith(
        expect.objectContaining({ channelId: "queue-b", queueNumber: 42 }),
      );
      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
    });

    it("resolves a manually selected queue from its overview channel link", async () => {
      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "123456789012345678",
        channelId: "invoking-thread-id",
        sourceKind: "series-overview",
        isManualSeries: true,
        queueData: {
          ...discordNeatQueueData,
          queue: 42,
          message: {
            ...discordNeatQueueData.message,
            channel_id: "invoking-thread-id",
            author: { ...discordNeatQueueData.message.author, id: env.DISCORD_APP_ID },
            embeds: [
              {
                type: EmbedType.Rich,
                color: 0x3498db,
                url: "https://discord.com/channels/123456789012345678/222222222222222222",
                title: "Series stats for queue #42 (🦅 2:1 🐍)",
                fields: [{ name: "Created manually by", value: "<@user-id>" }],
              },
            ],
          },
        },
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf"],
        selectedSeriesOutcome: "TEAM_1",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
      ]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({ ChannelId: "222222222222222222", ResultsChannelId: "results-a" }),
        aFakeNeatQueueConfigRow({ ChannelId: "queue-b", ResultsChannelId: "results-b" }),
      ]);
      const persistReconciledSeriesDataSpy = vi
        .spyOn(services.leaderboardService, "persistReconciledSeriesData")
        .mockResolvedValue();
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue({
        threadId: "existing-thread-id",
      });
      vi.spyOn(services.discordService, "findBotMessagesInThread").mockResolvedValue([]);
      vi.spyOn(services.discordService, "findSeriesErrorMessagesInChannel").mockResolvedValue([]);
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());

      const { jobToComplete } = statsCommand.execute({
        ...fakeButtonClickInteraction,
        data: { component_type: ComponentType.Button, custom_id: "btn_stats_fix_confirm" },
        message: { ...fakeButtonClickInteraction.message, id: "fix-flow-message-id" },
      });
      await jobToComplete?.();

      expect(persistReconciledSeriesDataSpy).toHaveBeenCalledWith(
        expect.objectContaining({ channelId: "222222222222222222", queueNumber: 42 }),
      );
      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
    });

    it("does not infer a queue config from a timestamp-numbered manual overview channel", async () => {
      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "overview-channel-id",
        sourceKind: "series-overview",
        isManualSeries: true,
        queueData: {
          ...discordNeatQueueData,
          queue: 20261003050709,
          message: {
            ...discordNeatQueueData.message,
            channel_id: "overview-channel-id",
            author: { ...discordNeatQueueData.message.author, id: env.DISCORD_APP_ID },
            embeds: [
              {
                type: EmbedType.Rich,
                color: 0x3498db,
                title: "Series stats for queue #20261003050709 (🦅 2:1 🐍)",
                fields: [{ name: "Created manually by", value: "<@user-id>" }],
              },
            ],
          },
        },
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf"],
        selectedSeriesOutcome: "TEAM_1",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
      ]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({
          ChannelId: "unrelated-queue-channel-id",
          ResultsChannelId: "overview-channel-id",
          PostSeriesChannelId: "unrelated-post-channel-id",
          PostSeriesMode: NeatQueuePostSeriesDisplayMode.CHANNEL,
        }),
      ]);
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue(undefined);
      const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "startThreadFromMessage").mockResolvedValue({
        id: "new-thread-id",
      } as RESTPostAPIChannelThreadsResult);
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());

      const { jobToComplete } = statsCommand.execute({
        ...fakeButtonClickInteraction,
        data: { component_type: ComponentType.Button, custom_id: "btn_stats_fix_confirm" },
        message: { ...fakeButtonClickInteraction.message, id: "fix-flow-message-id" },
      });
      await jobToComplete?.();

      const [overviewChannelId] = Preconditions.checkExists(createMessageSpy.mock.calls[0]);
      expect(overviewChannelId).toBe("overview-channel-id");
      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
    });

    it("prefers the NeatQueue channel over a shared results channel", async () => {
      const interaction: APIMessageComponentButtonInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.Button,
          custom_id: "btn_stats_fix_confirm",
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: discordNeatQueueData,
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf"],
        selectedSeriesOutcome: "TEAM_1",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
      ]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({ ChannelId: "fake-channel-id", ResultsChannelId: "other-results-channel-id" }),
        aFakeNeatQueueConfigRow({ ChannelId: "queue-b", ResultsChannelId: "fake-channel-id" }),
        aFakeNeatQueueConfigRow({ ChannelId: "queue-c", ResultsChannelId: "fake-channel-id" }),
      ]);
      const persistReconciledSeriesDataSpy = vi
        .spyOn(services.leaderboardService, "persistReconciledSeriesData")
        .mockResolvedValue();
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue(undefined);
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "startThreadFromMessage").mockResolvedValue({
        id: "new-thread-id",
      } as RESTPostAPIChannelThreadsResult);
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(persistReconciledSeriesDataSpy).toHaveBeenCalledWith(
        expect.objectContaining({ channelId: "fake-channel-id", queueNumber: 777 }),
      );
    });

    it("reuses and cleans up the NeatQueue result thread when no series overview exists", async () => {
      const interaction: APIMessageComponentButtonInteraction = {
        ...fakeButtonClickInteraction,
        data: { component_type: ComponentType.Button, custom_id: "btn_stats_fix_confirm" },
        message: { ...fakeButtonClickInteraction.message, id: "fix-flow-message-id" },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: {
          ...discordNeatQueueData,
          message: {
            ...discordNeatQueueData.message,
            id: "queue-neatqueue-message-id",
            thread: { ...threadChannel, id: "neatqueue-thread-id" },
          },
        },
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf"],
        selectedSeriesOutcome: "TEAM_1",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
      ]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({ ChannelId: "fake-channel-id" }),
      ]);
      vi.spyOn(services.leaderboardService, "persistReconciledSeriesData").mockResolvedValue();
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue(undefined);
      vi.spyOn(services.discordService, "findSeriesErrorMessagesInChannel").mockResolvedValue([]);
      const findBotMessagesInThreadSpy = vi
        .spyOn(services.discordService, "findBotMessagesInThread")
        .mockResolvedValue([
          {
            ...apiMessage,
            id: "thread-error-message-id",
            embeds: [new EndUserError("Something broke", { data: { Queue: "777" } }).discordEmbed],
          },
        ]);
      const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue();
      const createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      const startThreadFromMessageSpy = vi.spyOn(services.discordService, "startThreadFromMessage");
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(findBotMessagesInThreadSpy).toHaveBeenCalledWith("fake-guild-id", "neatqueue-thread-id");
      expect(deleteMessageSpy).toHaveBeenCalledWith(
        "neatqueue-thread-id",
        "thread-error-message-id",
        "Replacing amended series stats",
      );
      const [firstCreateChannelId, firstCreatePayload] = Preconditions.checkExists(createMessageSpy.mock.calls[0]);
      expect(firstCreateChannelId).toBe("neatqueue-thread-id");
      expect(firstCreatePayload.embeds?.[0]?.title).toContain("Series stats for queue #777");
      expect(startThreadFromMessageSpy).not.toHaveBeenCalled();
      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
    });

    it("deletes previous series error messages from the results channel when no post channel is set", async () => {
      const interaction: APIMessageComponentButtonInteraction = {
        ...fakeButtonClickInteraction,
        data: { component_type: ComponentType.Button, custom_id: "btn_stats_fix_confirm" },
        message: { ...fakeButtonClickInteraction.message, id: "fix-flow-message-id" },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "queue-channel-id",
        queueData: {
          ...discordNeatQueueData,
          message: { ...discordNeatQueueData.message, id: "queue-neatqueue-message-id" },
        },
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf"],
        selectedSeriesOutcome: "TEAM_1",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
      ]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({
          ChannelId: "queue-channel-id",
          ResultsChannelId: "fake-channel-id",
        }),
      ]);
      vi.spyOn(services.leaderboardService, "persistReconciledSeriesData").mockResolvedValue();
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue(undefined);
      const findSeriesErrorMessagesInChannelSpy = vi
        .spyOn(services.discordService, "findSeriesErrorMessagesInChannel")
        .mockResolvedValue([{ ...apiMessage, id: "post-channel-error-id" }]);
      const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue();
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "startThreadFromMessage").mockResolvedValue({
        id: "new-thread-id",
      } as RESTPostAPIChannelThreadsResult);
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(findSeriesErrorMessagesInChannelSpy).toHaveBeenCalledWith("fake-guild-id", "fake-channel-id", {
        queueNumber: 777,
        resultsChannelId: "fake-channel-id",
        afterMessageId: "queue-neatqueue-message-id",
      });
      expect(deleteMessageSpy).toHaveBeenCalledWith(
        "fake-channel-id",
        "post-channel-error-id",
        "Replacing amended series stats",
      );
      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
    });

    it("completes the fix when previous error cleanup fails", async () => {
      const interaction: APIMessageComponentButtonInteraction = {
        ...fakeButtonClickInteraction,
        data: { component_type: ComponentType.Button, custom_id: "btn_stats_fix_confirm" },
        message: { ...fakeButtonClickInteraction.message, id: "fix-flow-message-id" },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: discordNeatQueueData,
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf"],
        selectedSeriesOutcome: "TEAM_1",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
      ]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([]);
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue(undefined);
      vi.spyOn(services.discordService, "findSeriesErrorMessagesInChannel").mockRejectedValue(
        new Error("search unavailable"),
      );
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.discordService, "startThreadFromMessage").mockResolvedValue({
        id: "new-thread-id",
      } as RESTPostAPIChannelThreadsResult);
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      expect(updateDeferredReplySpy).toHaveBeenCalledWith("fake-token", {
        embeds: [expect.objectContaining({ description: "Series stats were amended successfully." })],
        components: [],
      });
    });

    describe("when no existing series stats thread is found", () => {
      let createMessageSpy: MockInstance<typeof services.discordService.createMessage>;
      let startThreadFromMessageSpy: MockInstance<typeof services.discordService.startThreadFromMessage>;

      async function confirmFixWith(neatQueueConfig: NeatQueueConfigRow): Promise<void> {
        const interaction: APIMessageComponentButtonInteraction = {
          ...fakeButtonClickInteraction,
          data: { component_type: ComponentType.Button, custom_id: "btn_stats_fix_confirm" },
          message: { ...fakeButtonClickInteraction.message, id: "fix-flow-message-id" },
        };
        vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
          guildId: "fake-guild-id",
          channelId: "fake-channel-id",
          queueData: {
            ...discordNeatQueueData,
            message: { ...discordNeatQueueData.message, id: "queue-neatqueue-message-id" },
          },
          selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf", "9535b946-f30c-4a43-b852-000000slayer"],
          selectedSeriesOutcome: "TEAM_1",
        });
        vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([neatQueueConfig]);

        const { jobToComplete } = statsCommand.execute(interaction);
        await jobToComplete?.();
      }

      beforeEach(() => {
        vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
          Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
          Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
        ]);
        vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
        );
        vi.spyOn(services.leaderboardService, "persistReconciledSeriesData").mockResolvedValue();
        vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue(undefined);
        vi.spyOn(services.discordService, "findSeriesErrorMessagesInChannel").mockResolvedValue([]);
        vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());
        createMessageSpy = vi
          .spyOn(services.discordService, "createMessage")
          .mockResolvedValueOnce({ ...apiMessage, id: "new-overview-message-id" })
          .mockResolvedValue(apiMessage);
        startThreadFromMessageSpy = vi
          .spyOn(services.discordService, "startThreadFromMessage")
          .mockResolvedValue({ id: "new-thread-id" } as RESTPostAPIChannelThreadsResult);
      });

      it("posts the overview to the post channel and threads from it in message mode", async () => {
        await confirmFixWith(
          aFakeNeatQueueConfigRow({
            ChannelId: "fake-channel-id",
            PostSeriesMode: NeatQueuePostSeriesDisplayMode.MESSAGE,
            PostSeriesChannelId: "post-channel-id",
          }),
        );

        expect(createMessageSpy).toHaveBeenNthCalledWith(1, "post-channel-id", expect.anything());
        expect(startThreadFromMessageSpy).toHaveBeenCalledWith(
          "post-channel-id",
          "new-overview-message-id",
          expect.stringContaining("Queue #777 series stats"),
        );
        expect(createMessageSpy).toHaveBeenCalledWith("new-thread-id", expect.anything());
        expect(updateDeferredReplySpy).toHaveBeenCalledWith("fake-token", {
          embeds: [expect.objectContaining({ description: "Series stats were amended successfully." })],
          components: [],
        });
      });

      it("posts the overview to the results channel in channel mode without a post channel", async () => {
        await confirmFixWith(
          aFakeNeatQueueConfigRow({
            ChannelId: "fake-channel-id",
            ResultsChannelId: "results-channel-id",
            PostSeriesMode: NeatQueuePostSeriesDisplayMode.CHANNEL,
          }),
        );

        expect(createMessageSpy).toHaveBeenNthCalledWith(1, "results-channel-id", expect.anything());
        expect(startThreadFromMessageSpy).toHaveBeenCalledWith(
          "results-channel-id",
          "new-overview-message-id",
          expect.stringContaining("Queue #777 series stats"),
        );
      });

      it("threads from the NeatQueue result message and posts the overview inside it in thread mode", async () => {
        await confirmFixWith(
          aFakeNeatQueueConfigRow({
            ChannelId: "fake-channel-id",
            PostSeriesMode: NeatQueuePostSeriesDisplayMode.THREAD,
          }),
        );

        expect(startThreadFromMessageSpy).toHaveBeenCalledTimes(1);
        expect(startThreadFromMessageSpy).toHaveBeenCalledWith(
          "fake-channel-id",
          "queue-neatqueue-message-id",
          expect.stringContaining("Queue #777 series stats"),
        );
        const [firstCreateChannelId, firstCreatePayload] = Preconditions.checkExists(createMessageSpy.mock.calls[0]);
        expect(firstCreateChannelId).toBe("new-thread-id");
        expect(firstCreatePayload.embeds?.[0]?.title).toContain("Series stats for queue #777");
      });

      it("falls back to a channel post when the NeatQueue result thread can't be started", async () => {
        startThreadFromMessageSpy
          .mockReset()
          .mockRejectedValueOnce(new Error("thread already exists"))
          .mockResolvedValue({ id: "fallback-thread-id" } as RESTPostAPIChannelThreadsResult);

        await confirmFixWith(
          aFakeNeatQueueConfigRow({
            ChannelId: "fake-channel-id",
            ResultsChannelId: "results-channel-id",
            PostSeriesMode: NeatQueuePostSeriesDisplayMode.THREAD,
          }),
        );

        expect(startThreadFromMessageSpy).toHaveBeenNthCalledWith(
          2,
          "results-channel-id",
          "new-overview-message-id",
          expect.stringContaining("Queue #777 series stats"),
        );
        expect(createMessageSpy).toHaveBeenNthCalledWith(1, "results-channel-id", expect.anything());
        expect(createMessageSpy).toHaveBeenCalledWith("fallback-thread-id", expect.anything());
        expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      });
    });

    it("falls back to single deletes when bulk delete fails in an existing thread", async () => {
      const interaction: APIMessageComponentButtonInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.Button,
          custom_id: "btn_stats_fix_confirm",
        },
        message: {
          ...fakeButtonClickInteraction.message,
          id: "fix-flow-message-id",
        },
      };

      vi.spyOn(services.discordService, "getInteractionMetadata").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel-id",
        queueData: {
          ...discordNeatQueueData,
          message: {
            ...discordNeatQueueData.message,
            id: "queue-neatqueue-message-id",
          },
        },
        selectedMatchIds: ["d81554d7-ddfe-44da-a6cb-000000000ctf", "9535b946-f30c-4a43-b852-000000slayer"],
        selectedSeriesOutcome: "TEAM_1",
      });
      vi.spyOn(services.haloService, "getMatchDetails").mockResolvedValue([
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
      ]);
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(
        aFakeGuildConfigRow({ StatsReturn: StatsReturnType.SERIES_ONLY }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({ ChannelId: "fake-channel-id" }),
      ]);
      vi.spyOn(services.discordService, "findExistingSeriesStatsThreadLocation").mockResolvedValue({
        threadId: "existing-thread-id",
      });
      vi.spyOn(services.discordService, "findBotMessagesInThread").mockResolvedValue([
        {
          ...apiMessage,
          id: "thread-msg-1",
          content: "old bot stats message",
          author: {
            ...apiMessage.author,
            id: env.DISCORD_APP_ID,
          },
        },
        {
          ...apiMessage,
          id: "thread-msg-2",
          content: "another bot stats message",
          author: {
            ...apiMessage.author,
            id: env.DISCORD_APP_ID,
          },
        },
      ]);
      const bulkDeleteMessagesSpy = vi
        .spyOn(services.discordService, "bulkDeleteMessages")
        .mockRejectedValueOnce(new Error("bulk delete failed"));
      const deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue();
      vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(bulkDeleteMessagesSpy).toHaveBeenCalledWith(
        "existing-thread-id",
        ["thread-msg-1", "thread-msg-2"],
        "Replacing amended series stats",
      );
      expect(deleteMessageSpy).toHaveBeenCalledTimes(2);
      expect(deleteMessageSpy).toHaveBeenNthCalledWith(
        1,
        "existing-thread-id",
        "thread-msg-1",
        "Replacing amended series stats",
      );
      expect(deleteMessageSpy).toHaveBeenNthCalledWith(
        2,
        "existing-thread-id",
        "thread-msg-2",
        "Replacing amended series stats",
      );
      expect(updateDeferredReplySpy).toHaveBeenCalledWith("fake-token", {
        embeds: [expect.objectContaining({ description: "Series stats were amended successfully." })],
        components: [],
      });
    });
  });

  describe("execute(): message component fix cancel", () => {
    it("marks flow as cancelled", async () => {
      const interaction: APIMessageComponentButtonInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.Button,
          custom_id: "btn_stats_fix_cancel",
        },
      };

      const { response, jobToComplete } = statsCommand.execute(interaction);
      expect(response).toEqual({ type: InteractionResponseType.DeferredMessageUpdate });

      await jobToComplete?.();

      expect(updateDeferredReplySpy).toHaveBeenCalledWith("fake-token", {
        embeds: [expect.objectContaining({ description: "Cancelled." })],
        components: [],
      });
    });
  });

  describe("execute(): not found", () => {
    const applicationCommandInteractionNotFound: APIApplicationCommandInteraction = {
      ...applicationCommandInteractionStatsMatch,
      data: {
        id: "1300004385459408960",
        name: "not-found",
        options: [],
        type: ApplicationCommandType.ChatInput,
      },
    };

    beforeEach(() => {
      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "not-found",
        mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>([]),
        options: [],
      });
    });

    it("returns an error response", () => {
      expect(statsCommand.execute(applicationCommandInteractionNotFound)).toEqual({
        response: {
          type: InteractionResponseType.ChannelMessageWithSource,
          data: {
            content: "Error: Unknown subcommand",
            flags: MessageFlags.Ephemeral,
          },
        },
      });
    });
  });

  describe("execute(): message component retry button", () => {
    let retryButtonInteraction: APIMessageComponentButtonInteraction;
    let handleRetrySpy: MockInstance<typeof services.neatQueueService.handleRetry>;

    beforeEach(() => {
      const errorEmbed = new EndUserError("Something went wrong", {
        data: {
          Channel: "<#1234567890>",
          Queue: "5",
          Completed: "<t:1700000000:f>",
        },
        actions: ["retry"],
      });

      retryButtonInteraction = {
        ...fakeButtonClickInteraction,
        message: {
          ...fakeButtonClickInteraction.message,
          embeds: [errorEmbed.discordEmbed],
        },
        data: {
          component_type: ComponentType.Button,
          custom_id: "btn_stats_retry",
        },
      };

      handleRetrySpy = vi.spyOn(services.neatQueueService, "handleRetry").mockResolvedValue();
    });

    it("returns DeferredMessageUpdate response for retry button", () => {
      const { response, jobToComplete } = statsCommand.execute(retryButtonInteraction);

      expect(response).toEqual({
        type: InteractionResponseType.DeferredMessageUpdate,
      });
      expect(jobToComplete).toBeInstanceOf(Function);
    });

    it("calls neatQueueService.handleRetry with correct parameters", async () => {
      const { jobToComplete } = statsCommand.execute(retryButtonInteraction);
      await jobToComplete?.();

      expect(handleRetrySpy).toHaveBeenCalledOnce();
      expect(handleRetrySpy).toHaveBeenCalledWith({
        errorEmbed: EndUserError.fromDiscordEmbed(Preconditions.checkExists(retryButtonInteraction.message.embeds[0])),
        guildId: "fake-guild-id",
        interaction: retryButtonInteraction,
      });
    });

    it("handles error when embed is missing from message", async () => {
      const interactionWithoutEmbed = {
        ...retryButtonInteraction,
        message: {
          ...retryButtonInteraction.message,
          embeds: [],
        },
      };

      const { jobToComplete } = statsCommand.execute(interactionWithoutEmbed);
      await jobToComplete?.();

      expect(handleRetrySpy).not.toHaveBeenCalled();
      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledOnce();
      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message: "No end user error found in the message embeds",
        }),
      );
    });

    it("handles error when embed cannot be parsed as EndUserError", async () => {
      const interactionWithInvalidEmbed = {
        ...retryButtonInteraction,
        message: {
          ...retryButtonInteraction.message,
          embeds: [
            {
              title: "Some title",
              description: "Some description",
              color: 0x123456, // Invalid color for EndUserError
            },
          ],
        },
      };

      const { jobToComplete } = statsCommand.execute(interactionWithInvalidEmbed);
      await jobToComplete?.();

      expect(handleRetrySpy).not.toHaveBeenCalled();
      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledOnce();
      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message: "No end user error found in the message embeds",
        }),
      );
    });

    it("handles error when neatQueueService.handleRetry throws", async () => {
      const retryError = new Error("Retry failed");
      handleRetrySpy.mockReset().mockRejectedValue(retryError);

      const { jobToComplete } = statsCommand.execute(retryButtonInteraction);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledOnce();
      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith("fake-token", retryError);
    });
  });

  describe("execute(): message component load games button", () => {
    let loadGamesButtonInteraction: APIMessageComponentButtonInteraction;
    let getMessageSpy: MockInstance<typeof services.discordService.getMessage>;
    let getMessagesSpy: MockInstance<typeof services.discordService.getMessages>;
    let getMatchDetailsSpy: MockInstance<typeof services.haloService.getMatchDetails>;
    let createMessageSpy: MockInstance<typeof services.discordService.createMessage>;
    let deleteMessageSpy: MockInstance<typeof services.discordService.deleteMessage>;
    let mockParentMessage: APIMessage;

    beforeEach(() => {
      mockParentMessage = {
        id: "parent-message-id",
        channel_id: "parent-channel-id",
        author: {
          id: env.DISCORD_APP_ID,
          username: "GuiltySparkBot",
          discriminator: "0",
          avatar: null,
          global_name: null,
          bot: true,
        },
        content: "",
        timestamp: "2024-01-01T00:00:00.000Z",
        edited_timestamp: null,
        tts: false,
        mention_everyone: false,
        mentions: [],
        mention_roles: [],
        attachments: [],
        embeds: [
          {
            title: "Series stats for queue #5 (3-1)",
            description:
              "**Team 1:** <@user1> <@user2>\n**Team 2:** <@user3> <@user4>\n\n-# Start time: <t:1700000000:f> | End time: <t:1700003600:f>",
            url: "https://discord.com/channels/fake-guild-id/parent-channel-id/parent-message-id",
            color: 0x3498db,
            fields: [
              {
                name: "Game",
                value:
                  "[CTF on Bazaar](https://halodatahive.com/Infinite/Match/d81554d7-ddfe-44da-a6cb-000000000ctf)\n[Slayer on Recharge](https://halodatahive.com/Infinite/Match/9535b946-f30c-4a43-b852-000000slayer)",
                inline: true,
              },
              {
                name: "Duration",
                value: "10m 30s\n8m 15s",
                inline: true,
              },
              {
                name: "Score (🦅:🐍)",
                value: "3-1\n50-45",
                inline: true,
              },
            ],
          },
        ],
        pinned: false,
        type: MessageType.Default,
      };

      const loadGamesThreadChannel: APIThreadChannel = {
        id: "thread-channel-id",
        type: ChannelType.PublicThread,
        name: "Queue #5 series stats",
        parent_id: "parent-channel-id",
        owner_id: env.DISCORD_APP_ID,
        message_count: 5,
        member_count: 2,
        thread_metadata: {
          archived: false,
          auto_archive_duration: ThreadAutoArchiveDuration.OneHour,
          archive_timestamp: "2024-01-01T00:00:00.000Z",
          locked: false,
        },
      };

      loadGamesButtonInteraction = {
        ...fakeButtonClickInteraction,
        channel: loadGamesThreadChannel,
        data: {
          component_type: ComponentType.Button,
          custom_id: "btn_stats_load_games",
        },
      };

      getMessageSpy = vi.spyOn(services.discordService, "getMessage").mockResolvedValue(mockParentMessage);
      getMessagesSpy = vi.spyOn(services.discordService, "getMessages").mockResolvedValue([]);
      getMatchDetailsSpy = vi
        .spyOn(services.haloService, "getMatchDetails")
        .mockResolvedValue([
          Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
          Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
        ]);
      createMessageSpy = vi.spyOn(services.discordService, "createMessage").mockResolvedValue(apiMessage);
      deleteMessageSpy = vi.spyOn(services.discordService, "deleteMessage").mockResolvedValue();
      vi.spyOn(services.haloService, "getPlayerXuidsToGametags").mockResolvedValue(getPlayerXuidsToGametags());
      vi.spyOn(services.databaseService, "getGuildConfig").mockResolvedValue(aFakeGuildConfigRow());
    });

    it("returns DeferredMessageUpdate response for load games button", () => {
      const { response, jobToComplete } = statsCommand.execute(loadGamesButtonInteraction);

      expect(response).toEqual({
        type: InteractionResponseType.DeferredMessageUpdate,
      });
      expect(jobToComplete).toBeInstanceOf(Function);
    });

    it("extracts match IDs from a single embed and loads game stats", async () => {
      const { jobToComplete } = statsCommand.execute(loadGamesButtonInteraction);
      await jobToComplete?.();

      expect(getMessageSpy).toHaveBeenCalledWith("parent-channel-id", "thread-channel-id");
      expect(getMatchDetailsSpy).toHaveBeenCalledWith([
        "d81554d7-ddfe-44da-a6cb-000000000ctf",
        "9535b946-f30c-4a43-b852-000000slayer",
      ]);
      expect(createMessageSpy).toHaveBeenCalledTimes(2);
      expect(deleteMessageSpy).toHaveBeenCalledWith(
        "thread-channel-id",
        "fake-message-id",
        "Removing load games buttons",
      );
    });

    it("extracts match IDs from multiple embeds in a single message", async () => {
      const messageWithMultipleEmbeds: APIMessage = {
        ...mockParentMessage,
        embeds: [
          {
            title: "Series stats for queue #5 (3-1)",
            color: 0x3498db,
            fields: [
              {
                name: "Game",
                value: "[CTF on Bazaar](https://halodatahive.com/Infinite/Match/d81554d7-ddfe-44da-a6cb-000000000ctf)",
                inline: true,
              },
              { name: "Duration", value: "10m 30s", inline: true },
              { name: "Score (🦅:🐍)", value: "3-1", inline: true },
            ],
          },
          {
            color: 0x3498db,
            fields: [
              {
                name: "Game",
                value:
                  "[Slayer on Recharge](https://halodatahive.com/Infinite/Match/9535b946-f30c-4a43-b852-000000slayer)",
                inline: true,
              },
              { name: "Duration", value: "8m 15s", inline: true },
              { name: "Score (🦅:🐍)", value: "50-45", inline: true },
            ],
          },
        ],
      };

      getMessageSpy.mockResolvedValue(messageWithMultipleEmbeds);

      const { jobToComplete } = statsCommand.execute(loadGamesButtonInteraction);
      await jobToComplete?.();

      expect(getMatchDetailsSpy).toHaveBeenCalledWith([
        "d81554d7-ddfe-44da-a6cb-000000000ctf",
        "9535b946-f30c-4a43-b852-000000slayer",
      ]);
      expect(createMessageSpy).toHaveBeenCalledTimes(2);
    });

    it("handles NeatQueue bot scenario by collecting embeds from thread messages", async () => {
      const neatQueueParentMessage: APIMessage = {
        ...mockParentMessage,
        author: {
          id: "857633321064595466", // NEAT_QUEUE_BOT_USER_ID
          username: "NeatQueue",
          discriminator: "0",
          avatar: null,
          global_name: null,
          bot: true,
        },
      };

      const threadMessagesWithMultipleEmbeds: APIMessage[] = [
        {
          ...apiMessage,
          id: "thread-message-1",
          author: {
            id: env.DISCORD_APP_ID,
            username: "GuiltySparkBot",
            discriminator: "0",
            avatar: null,
            global_name: null,
            bot: true,
          },
          embeds: [
            {
              type: EmbedType.Rich,
              title: "Series stats for queue #5 (3-1)",
              color: 0x3498db,
              fields: [
                {
                  name: "Game",
                  value:
                    "[CTF on Bazaar](https://halodatahive.com/Infinite/Match/d81554d7-ddfe-44da-a6cb-000000000ctf)",
                  inline: true,
                },
              ],
            },
          ],
        },
        {
          ...apiMessage,
          id: "thread-message-2",
          author: {
            id: env.DISCORD_APP_ID,
            username: "GuiltySparkBot",
            discriminator: "0",
            avatar: null,
            global_name: null,
            bot: true,
          },
          embeds: [
            {
              type: EmbedType.Rich,
              color: 0x3498db,
              fields: [
                {
                  name: "Game",
                  value:
                    "[Slayer on Recharge](https://halodatahive.com/Infinite/Match/9535b946-f30c-4a43-b852-000000slayer)",
                  inline: true,
                },
              ],
            },
          ],
        },
      ];

      getMessageSpy.mockResolvedValue(neatQueueParentMessage);
      getMessagesSpy.mockResolvedValue(threadMessagesWithMultipleEmbeds);

      const { jobToComplete } = statsCommand.execute(loadGamesButtonInteraction);
      await jobToComplete?.();

      expect(getMessagesSpy).toHaveBeenCalledWith("thread-channel-id");
      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      expect(getMatchDetailsSpy).toHaveBeenCalledWith([
        "d81554d7-ddfe-44da-a6cb-000000000ctf",
        "9535b946-f30c-4a43-b852-000000slayer",
      ]);
    });

    it("handles error when no embeds are found", async () => {
      const messageWithoutEmbeds: APIMessage = {
        ...mockParentMessage,
        embeds: [],
      };

      getMessageSpy.mockResolvedValue(messageWithoutEmbeds);

      const { jobToComplete } = statsCommand.execute(loadGamesButtonInteraction);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledOnce();
      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message: "No series stats embeds found",
        }),
      );
    });

    it("handles error when no game data fields are found", async () => {
      const messageWithoutGameData: APIMessage = {
        ...mockParentMessage,
        embeds: [
          {
            title: "Series stats for queue #5",
            color: 0x3498db,
            fields: [
              { name: "Duration", value: "10m 30s", inline: true },
              { name: "Score", value: "3-1", inline: true },
            ],
          },
        ],
      };

      getMessageSpy.mockResolvedValue(messageWithoutGameData);

      const { jobToComplete } = statsCommand.execute(loadGamesButtonInteraction);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledOnce();
      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message: "Missing games data",
        }),
      );
      expect(getMatchDetailsSpy).not.toHaveBeenCalled();
      expect(createMessageSpy).not.toHaveBeenCalled();
    });
  });

  describe("execute(): subcommand player", () => {
    beforeEach(() => {
      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "player",
        mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>(),
        options: [],
      });
    });

    it("returns a clear error when the guild has no configured NeatQueue channels", async () => {
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([]);

      const { jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message: "This server has no configured NeatQueue channels. Set one up before using this command.",
        }),
      );
    });

    it("returns a private response by default and accepts a public visibility override", () => {
      const privateResponse = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);

      expect(privateResponse.response).toEqual({
        type: InteractionResponseType.DeferredChannelMessageWithSource,
        data: { flags: MessageFlags.Ephemeral },
      });

      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "player",
        mappedOptions: new Map([["visible", "public"]]),
        options: [],
      });
      const publicResponse = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);

      expect(publicResponse.response).toEqual({
        type: InteractionResponseType.DeferredChannelMessageWithSource,
        data: {},
      });
    });

    it("uses a public or private visibility option instead of the previous boolean", () => {
      const statsCommandData = statsCommand.commands.find(
        (command) => command.type === ApplicationCommandType.ChatInput,
      );
      const playerSubCommand = statsCommandData?.options?.find((option) => option.name === "player");
      const visibilityOption =
        playerSubCommand?.type === ApplicationCommandOptionType.Subcommand
          ? playerSubCommand.options?.find((option) => option.name === "visible")
          : undefined;

      expect(visibilityOption).toEqual({
        type: ApplicationCommandOptionType.String,
        name: "visible",
        description: "Who can see the response (defaults to private)",
        choices: [
          { name: "Public", value: "public" },
          { name: "Private", value: "private" },
        ],
        required: false,
      });
    });

    it("stops probing configured queues for played-queue options once 24 have been found", async () => {
      const configuredQueues = Array.from({ length: 40 }, (_unused, index) =>
        aFakeNeatQueueConfigRow({ ChannelId: `queue-${index.toString()}` }),
      );
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue(configuredQueues);
      vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({ DiscordId: "discord-user-1", XboxId: "2533274000000001" }),
      ]);

      const statsResponse = {
        stats: aFakeLeaderboardPlayerStatsRow(),
        window: LeaderboardWindow.ThreeMonths,
        resetAt: null,
        startEpochSeconds: 0,
        minGamesPlayed: 1,
        defaultAggregation: LeaderboardMetricAggregation.AvgPerGame,
      };
      const getLeaderboardPlayerStatsSpy = vi
        .spyOn(services.leaderboardService, "getLeaderboardPlayerStats")
        .mockImplementation(async ({ queueChannelId }) =>
          // The overall-stats lookup (queueChannelId: null) always succeeds; every configured
          // queue also has qualifying games, so the probe should stop as soon as it has found the
          // first 24 played queues rather than probing all 40 configured queues.
          Promise.resolve(
            queueChannelId == null || configuredQueues.some((queue) => queue.ChannelId === queueChannelId)
              ? statsResponse
              : null,
          ),
        );
      vi.spyOn(services.leaderboardService, "getLeaderboardPlayerMetricRanks").mockResolvedValue(new Map());

      const { jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      const queueProbeCalls = getLeaderboardPlayerStatsSpy.mock.calls.filter(
        ([{ queueChannelId }]) => queueChannelId != null,
      );
      expect(queueProbeCalls.length).toBeLessThan(configuredQueues.length);
      expect(queueProbeCalls.length).toBeGreaterThanOrEqual(24);
    });

    it("labels played-queue options with their discord channel name", async () => {
      mockPlayedQueues(["queue-1", "queue-2"]);
      vi.spyOn(services.discordService, "getGuildChannels").mockResolvedValue([
        { ...textChannel, id: "queue-1", name: "hcs-queue" },
        { ...textChannel, id: "queue-2", name: "open-queue" },
      ]);

      const { jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      expect(getQueueSelectLabels(PLAYER_STATS_QUEUE_SELECT_CONTROL_ID)).toEqual([
        "All configured queues",
        "#hcs-queue",
        "#open-queue",
      ]);
    });

    it("falls back to the queue channel id when the channel name cannot be resolved", async () => {
      mockPlayedQueues(["queue-1", "queue-2"]);
      vi.spyOn(services.discordService, "getGuildChannels").mockRejectedValue(new Error("missing access"));

      const { jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      expect(getQueueSelectLabels(PLAYER_STATS_QUEUE_SELECT_CONTROL_ID)).toEqual([
        "All configured queues",
        "Queue queue-1",
        "Queue queue-2",
      ]);
    });

    it("does not offer 'Last reset' as a static window choice, since it silently falls back to the default window without a reset marker", () => {
      const statsCommandData = statsCommand.commands.find(
        (command) => command.type === ApplicationCommandType.ChatInput,
      );
      const playerSubCommand = statsCommandData?.options?.find((option) => option.name === "player");
      const windowOption =
        playerSubCommand?.type === ApplicationCommandOptionType.Subcommand
          ? playerSubCommand.options?.find((option) => option.name === "window")
          : undefined;

      expect(windowOption?.type === ApplicationCommandOptionType.String ? windowOption.choices : undefined).toEqual(
        expect.not.arrayContaining([expect.objectContaining({ value: LeaderboardWindow.LastReset })]),
      );
    });
  });

  describe("execute(): subcommand compare", () => {
    beforeEach(() => {
      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "compare",
        mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>([
          ["player1", "discord-user-1"],
          ["player2", "discord-user-2"],
        ]),
        options: [],
      });
    });

    it("returns a clear error when the guild has no configured NeatQueue channels", async () => {
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([]);

      const { jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message: "This server has no configured NeatQueue channels. Set one up before using this command.",
        }),
      );
    });

    it("rejects when the same player is selected for both slots", async () => {
      vi.spyOn(services.discordService, "extractSubcommand").mockReturnValue({
        name: "compare",
        mappedOptions: new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>([
          ["player1", "discord-user-1"],
          ["player2", "discord-user-1"],
        ]),
        options: [],
      });
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([aFakeNeatQueueConfigRow()]);

      const { jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({ message: "Player 1 and Player 2 must be different players." }),
      );
    });

    it("errors when either player is not linked to a Halo account", async () => {
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([aFakeNeatQueueConfigRow()]);
      vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({ DiscordId: "discord-user-1", XboxId: "xuid-1" }),
      ]);

      const { jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({ message: "Both Discord users must be linked to a Halo account." }),
      );
    });

    it("returns a private response by default", () => {
      const response = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);

      expect(response.response).toEqual({
        type: InteractionResponseType.DeferredChannelMessageWithSource,
        data: { flags: MessageFlags.Ephemeral },
      });
    });

    it("resolves both players and renders the comparison table", async () => {
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([aFakeNeatQueueConfigRow()]);
      vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({ DiscordId: "discord-user-1", XboxId: "xuid-1" }),
        aFakeDiscordAssociationsRow({ DiscordId: "discord-user-2", XboxId: "xuid-2" }),
      ]);
      vi.spyOn(services.leaderboardService, "getLeaderboardPlayerStats").mockImplementation(async ({ xboxXuid }) =>
        Promise.resolve({
          stats: aFakeLeaderboardPlayerStatsRow({ XboxXuid: xboxXuid, Gamertag: `gamertag-${xboxXuid}` }),
          window: LeaderboardWindow.ThreeMonths,
          resetAt: null,
          startEpochSeconds: 0,
          minGamesPlayed: 1,
          defaultAggregation: LeaderboardMetricAggregation.Total,
        }),
      );

      const { jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      const response = updateDeferredReplySpy.mock.calls[0]?.[1];
      const [embed] = response?.embeds ?? [];
      expect(embed?.title).toBe("gamertag-xuid-1 vs gamertag-xuid-2 - Total");
    });

    it("shows each player's rank alongside their value", async () => {
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([aFakeNeatQueueConfigRow()]);
      vi.spyOn(services.databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({ DiscordId: "discord-user-1", XboxId: "xuid-1" }),
        aFakeDiscordAssociationsRow({ DiscordId: "discord-user-2", XboxId: "xuid-2" }),
      ]);
      vi.spyOn(services.leaderboardService, "getLeaderboardPlayerStats").mockImplementation(async ({ xboxXuid }) =>
        Promise.resolve({
          stats: aFakeLeaderboardPlayerStatsRow({ XboxXuid: xboxXuid, Gamertag: `gamertag-${xboxXuid}`, Kills: 600 }),
          window: LeaderboardWindow.ThreeMonths,
          resetAt: null,
          startEpochSeconds: 0,
          minGamesPlayed: 1,
          defaultAggregation: LeaderboardMetricAggregation.Total,
        }),
      );
      const getRanksSpy = vi.spyOn(services.leaderboardService, "getLeaderboardPlayersMetricRanks").mockResolvedValue(
        new Map([
          ["xuid-1", new Map([[LeaderboardMetric.Kills, { rank: 1, total: 20 }]])],
          ["xuid-2", new Map([[LeaderboardMetric.Kills, { rank: 4, total: 20 }]])],
        ]),
      );

      const { jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);
      await jobToComplete?.();

      expect(getRanksSpy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ xboxXuids: ["xuid-1", "xuid-2"] }));
      const response = updateDeferredReplySpy.mock.calls[0]?.[1];
      const [embed] = response?.embeds ?? [];
      const [statField, player1Field, player2Field] = embed?.fields ?? [];
      const killsIndex = statField?.value.split("\n").indexOf("Kills");

      expect(player1Field?.value.split("\n")[killsIndex ?? -1]).toBe("🥇 | 600");
      expect(player2Field?.value.split("\n")[killsIndex ?? -1]).toBe("#4 | 600");
    });

    it("labels queue options with their discord channel name", async () => {
      mockPlayedQueues(["queue-1", "queue-2"]);
      vi.spyOn(services.discordService, "getGuildChannels").mockResolvedValue([
        { ...textChannel, id: "queue-1", name: "hcs-queue" },
        { ...textChannel, id: "queue-2", name: "open-queue" },
      ]);

      const { jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      expect(getQueueSelectLabels(PLAYER_COMPARE_QUEUE_SELECT_CONTROL_ID)).toEqual([
        "All configured queues",
        "#hcs-queue",
        "#open-queue",
      ]);
    });

    it("falls back to the queue channel id when the channel name cannot be resolved", async () => {
      mockPlayedQueues(["queue-1", "queue-2"]);
      vi.spyOn(services.discordService, "getGuildChannels").mockRejectedValue(new Error("missing access"));

      const { jobToComplete } = statsCommand.execute(applicationCommandInteractionStatsNeatQueue);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      expect(getQueueSelectLabels(PLAYER_COMPARE_QUEUE_SELECT_CONTROL_ID)).toEqual([
        "All configured queues",
        "Queue queue-1",
        "Queue queue-2",
      ]);
    });
  });

  describe("execute(): Player stats user command", () => {
    it("registers a guild-only user context command", () => {
      const userCommand = statsCommand.commands.find((command) => command.type === ApplicationCommandType.User);

      expect(userCommand).toEqual({
        type: ApplicationCommandType.User,
        name: "Player stats",
        description: "",
        contexts: [InteractionContextType.Guild],
        default_member_permissions: null,
      });
    });

    it("resolves the context menu target as the player to display", async () => {
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({ GuildId: "fake-guild-id" }),
      ]);
      const getDiscordAssociationsSpy = vi
        .spyOn(services.databaseService, "getDiscordAssociations")
        .mockResolvedValue([aFakeDiscordAssociationsRow({ DiscordId: "target-user-123" })]);
      vi.spyOn(services.leaderboardService, "getLeaderboardPlayerStats").mockResolvedValue(null);

      const { response, jobToComplete } = statsCommand.execute(userContextMenuInteractionPlayerStats);
      await jobToComplete?.();

      expect(response).toEqual({
        type: InteractionResponseType.DeferredChannelMessageWithSource,
        data: { flags: MessageFlags.Ephemeral },
      });
      expect(getDiscordAssociationsSpy).toHaveBeenCalledWith(["target-user-123"]);
      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({ message: "No games played in the selected window and queue scope." }),
      );
    });
  });

  describe("execute(): Compare stats user command", () => {
    it("registers a guild-only user context command", () => {
      const userCommands = statsCommand.commands.filter((command) => command.type === ApplicationCommandType.User);

      expect(userCommands).toContainEqual({
        type: ApplicationCommandType.User,
        name: "Compare stats",
        description: "",
        contexts: [InteractionContextType.Guild],
        default_member_permissions: null,
      });
    });

    it("compares the invoking user against the right-clicked target", async () => {
      vi.spyOn(services.databaseService, "findNeatQueueConfig").mockResolvedValue([
        aFakeNeatQueueConfigRow({ GuildId: "fake-guild-id" }),
      ]);
      const getDiscordAssociationsSpy = vi
        .spyOn(services.databaseService, "getDiscordAssociations")
        .mockResolvedValue([
          aFakeDiscordAssociationsRow({ DiscordId: "discord_user_01", XboxId: "xuid-invoker" }),
          aFakeDiscordAssociationsRow({ DiscordId: "target-user-123", XboxId: "xuid-target" }),
        ]);
      vi.spyOn(services.leaderboardService, "getLeaderboardPlayerStats").mockResolvedValue(null);

      const { response, jobToComplete } = statsCommand.execute(userContextMenuInteractionCompareStats);
      await jobToComplete?.();

      expect(response).toEqual({
        type: InteractionResponseType.DeferredChannelMessageWithSource,
        data: { flags: MessageFlags.Ephemeral },
      });
      expect(getDiscordAssociationsSpy).toHaveBeenCalledWith(["discord_user_01", "target-user-123"]);
      expect(updateDeferredReplyWithErrorSpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          message: "No games played by one or both players in the selected window and queue scope.",
        }),
      );
    });
  });

  describe("execute(): message component player stats select", () => {
    it("returns an ephemeral response when a different user selects a player stats filter", () => {
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        member: {
          ...Preconditions.checkExists(fakeButtonClickInteraction.member),
          user: {
            ...Preconditions.checkExists(fakeButtonClickInteraction.member?.user),
            id: "different-discord-user",
          },
        },
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: PLAYER_STATS_WINDOW_SELECT_CONTROL_ID,
          values: [LeaderboardWindow.OneMonth],
        },
      };

      const response = statsCommand.execute(interaction);

      expect(response).toEqual({
        response: {
          type: InteractionResponseType.ChannelMessageWithSource,
          data: {
            embeds: [
              expect.objectContaining({
                title: "Stats embed locked",
                description: "Only the person who called the command can use this stats embed.",
                color: 0xffa500,
              }),
            ],
            flags: MessageFlags.Ephemeral,
          },
        },
      });
      expect(updateDeferredReplySpy).not.toHaveBeenCalled();
    });

    it("recognizes the command invoker via message.interaction when interaction_metadata is absent", () => {
      const { interaction_metadata: _interaction_metadata, ...messageWithoutMetadata }: APIMessage =
        fakeButtonClickInteraction.message;
      expect(_interaction_metadata).toEqual(fakeButtonClickInteraction.message.interaction_metadata);
      expect(messageWithoutMetadata).not.toHaveProperty("interaction_metadata");
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: PLAYER_STATS_WINDOW_SELECT_CONTROL_ID,
          values: [LeaderboardWindow.OneMonth],
        },
        message: {
          ...messageWithoutMetadata,
          // eslint-disable-next-line @typescript-eslint/no-deprecated -- Exercises compatibility with legacy Discord messages.
          interaction: {
            id: "fake-interaction-id",
            name: "stats",
            type: InteractionType.ApplicationCommand,
            user: Preconditions.checkExists(_interaction_metadata).user,
          },
        },
      };

      const response = statsCommand.execute(interaction);

      expect(response.response.type).toBe(InteractionResponseType.DeferredMessageUpdate);
    });

    it("defers the acknowledgement and renders the loading state before the resolved stats", async () => {
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: PLAYER_STATS_WINDOW_SELECT_CONTROL_ID,
          values: [LeaderboardWindow.OneMonth],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          components: [
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.StringSelect,
                  custom_id: PLAYER_STATS_AGGREGATION_SELECT_CONTROL_ID,
                  options: [{ label: "Total", value: LeaderboardMetricAggregation.Total, default: true }],
                },
              ],
            },
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.StringSelect,
                  custom_id: PLAYER_STATS_WINDOW_SELECT_CONTROL_ID,
                  options: [{ label: "3 months", value: LeaderboardWindow.ThreeMonths, default: true }],
                },
              ],
            },
          ],
          embeds: [{ title: "gamertag01 - Total", url: "https://guilty-spark.app/stats/player/2533274000000001" }],
        },
      };

      const { response, jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(response).toEqual({ type: InteractionResponseType.DeferredMessageUpdate });
      const updatePayload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
      expect(updatePayload).toEqual({
        embeds: [
          expect.objectContaining({
            title: "gamertag01 - Total",
            description: "Updating stats...",
          }),
        ],
        components: [
          expect.objectContaining({
            components: [
              expect.objectContaining({ custom_id: PLAYER_STATS_AGGREGATION_SELECT_CONTROL_ID, disabled: false }),
            ],
          }),
          expect.objectContaining({
            components: [
              expect.objectContaining({ custom_id: PLAYER_STATS_WINDOW_SELECT_CONTROL_ID, disabled: false }),
            ],
          }),
        ],
      });
    });

    it("renders the selected relationship view with pair eligibility context", async () => {
      const playerStats = aFakeLeaderboardPlayerStatsRow();
      vi.spyOn(services.leaderboardService, "getLeaderboardPlayerRelationships").mockResolvedValue({
        stats: playerStats,
        rows: [
          {
            XboxXuid: "2533274000000002",
            DiscordUserId: "discord-user-2",
            Gamertag: "teammate01",
            MetricValue: 0.75,
            SharedCount: 4,
            Wins: 3,
            Perfects: 0,
          },
        ],
        window: LeaderboardWindow.ThreeMonths,
        resetAt: null,
        metric: LeaderboardPlayerRelationshipMetric.SeriesWinRateWith,
      });
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: PLAYER_STATS_AGGREGATION_SELECT_CONTROL_ID,
          values: [LeaderboardPlayerRelationshipMetric.SeriesWinRateWith],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          components: [
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.StringSelect,
                  custom_id: PLAYER_STATS_AGGREGATION_SELECT_CONTROL_ID,
                  options: [{ label: "Total", value: LeaderboardMetricAggregation.Total, default: true }],
                },
              ],
            },
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.StringSelect,
                  custom_id: PLAYER_STATS_WINDOW_SELECT_CONTROL_ID,
                  options: [{ label: "3 months", value: LeaderboardWindow.ThreeMonths, default: true }],
                },
              ],
            },
          ],
          embeds: [{ title: "gamertag01 - Total" }],
        },
      };

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      const response = updateDeferredReplySpy.mock.calls.at(-1)?.[1];
      const [embed] = response?.embeds ?? [];
      expect(embed?.title).toBe("gamertag01 - Highest series win rate with");
      expect(embed?.footer).toEqual({ text: "Min shared series: 3" });
      expect(embed?.fields).toContainEqual({ name: "Player", value: "teammate01", inline: true });
      expect(embed?.fields).toContainEqual({ name: "Rank", value: "🥇", inline: true });
      expect(embed?.fields).toContainEqual({ name: "Value", value: "75% (3/4 shared series)", inline: true });
    });

    it("shows an empty state when no games were played in the selected window", async () => {
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: PLAYER_STATS_WINDOW_SELECT_CONTROL_ID,
          values: [LeaderboardWindow.ThreeMonths],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          components: [
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.StringSelect,
                  custom_id: PLAYER_STATS_AGGREGATION_SELECT_CONTROL_ID,
                  options: [{ label: "Total", value: LeaderboardMetricAggregation.Total, default: true }],
                },
              ],
            },
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.StringSelect,
                  custom_id: PLAYER_STATS_WINDOW_SELECT_CONTROL_ID,
                  options: [{ label: "1 month", value: LeaderboardWindow.OneMonth, default: true }],
                },
              ],
            },
          ],
          embeds: [
            {
              title: "gamertag01 - Total",
              footer: { text: "Min games: 5 | Total players: 10" },
            },
          ],
        },
      };

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      expect(updateDeferredReplySpy).toHaveBeenCalledWith(
        "fake-token",
        expect.objectContaining({
          embeds: [
            expect.objectContaining({
              description: "No games played in 3M for the selected queue scope.",
              footer: { text: "No games played" },
            }),
          ],
        }),
      );
    });
  });

  describe("execute(): message component compare select", () => {
    it("returns an ephemeral response when a different user selects a compare filter", () => {
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        member: {
          ...Preconditions.checkExists(fakeButtonClickInteraction.member),
          user: {
            ...Preconditions.checkExists(fakeButtonClickInteraction.member?.user),
            id: "different-discord-user",
          },
        },
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: PLAYER_COMPARE_WINDOW_SELECT_CONTROL_ID,
          values: [LeaderboardWindow.OneMonth],
        },
      };

      const response = statsCommand.execute(interaction);

      expect(response).toEqual({
        response: {
          type: InteractionResponseType.ChannelMessageWithSource,
          data: {
            embeds: [
              expect.objectContaining({
                title: "Stats embed locked",
                description: "Only the person who called the command can use this stats embed.",
                color: 0xffa500,
              }),
            ],
            flags: MessageFlags.Ephemeral,
          },
        },
      });
      expect(updateDeferredReplySpy).not.toHaveBeenCalled();
    });

    it("defers the acknowledgement and renders the loading state before the resolved stats", async () => {
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: PLAYER_COMPARE_WINDOW_SELECT_CONTROL_ID,
          values: [LeaderboardWindow.OneMonth],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          components: [
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.StringSelect,
                  custom_id: PLAYER_COMPARE_AGGREGATION_SELECT_CONTROL_ID,
                  options: [{ label: "Total", value: LeaderboardMetricAggregation.Total, default: true }],
                },
              ],
            },
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.StringSelect,
                  custom_id: PLAYER_COMPARE_WINDOW_SELECT_CONTROL_ID,
                  options: [{ label: "3 months", value: LeaderboardWindow.ThreeMonths, default: true }],
                },
              ],
            },
          ],
          embeds: [
            { title: "player-one vs player-two - Total", url: "https://guilty-spark.app/stats/compare/xuid-1/xuid-2" },
          ],
        },
      };

      const { response, jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(response).toEqual({ type: InteractionResponseType.DeferredMessageUpdate });
      const updatePayload = Preconditions.checkExists(updateDeferredReplySpy.mock.calls[0]?.[1]);
      expect(updatePayload.embeds).toEqual([expect.objectContaining({ description: "Updating stats..." })]);
      expect(updatePayload.components).toHaveLength(2);
    });

    it("renders the updated comparison table when the window changes", async () => {
      vi.spyOn(services.leaderboardService, "getLeaderboardPlayerStats").mockImplementation(async ({ xboxXuid }) =>
        Promise.resolve({
          stats: aFakeLeaderboardPlayerStatsRow({ XboxXuid: xboxXuid, Gamertag: `gamertag-${xboxXuid}` }),
          window: LeaderboardWindow.OneMonth,
          resetAt: null,
          startEpochSeconds: 0,
          minGamesPlayed: 1,
          defaultAggregation: LeaderboardMetricAggregation.Total,
        }),
      );
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: PLAYER_COMPARE_WINDOW_SELECT_CONTROL_ID,
          values: [LeaderboardWindow.OneMonth],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          components: [
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.StringSelect,
                  custom_id: PLAYER_COMPARE_AGGREGATION_SELECT_CONTROL_ID,
                  options: [{ label: "Total", value: LeaderboardMetricAggregation.Total, default: true }],
                },
              ],
            },
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.StringSelect,
                  custom_id: PLAYER_COMPARE_WINDOW_SELECT_CONTROL_ID,
                  options: [{ label: "3 months", value: LeaderboardWindow.ThreeMonths, default: true }],
                },
              ],
            },
          ],
          embeds: [
            { title: "player-one vs player-two - Total", url: "https://guilty-spark.app/stats/compare/xuid-1/xuid-2" },
          ],
        },
      };

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      const response = updateDeferredReplySpy.mock.calls.at(-1)?.[1];
      const [embed] = response?.embeds ?? [];
      expect(embed?.title).toBe("gamertag-xuid-1 vs gamertag-xuid-2 - Total");
    });

    it("applies the resolved stats after the loading state so the loading embed cannot overwrite them", async () => {
      vi.spyOn(services.leaderboardService, "getLeaderboardPlayerStats").mockImplementation(async ({ xboxXuid }) =>
        Promise.resolve({
          stats: aFakeLeaderboardPlayerStatsRow({ XboxXuid: xboxXuid, Gamertag: `gamertag-${xboxXuid}` }),
          window: LeaderboardWindow.OneMonth,
          resetAt: null,
          startEpochSeconds: 0,
          minGamesPlayed: 1,
          defaultAggregation: LeaderboardMetricAggregation.Total,
        }),
      );
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: PLAYER_COMPARE_WINDOW_SELECT_CONTROL_ID,
          values: [LeaderboardWindow.OneMonth],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          components: [
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.StringSelect,
                  custom_id: PLAYER_COMPARE_AGGREGATION_SELECT_CONTROL_ID,
                  options: [{ label: "Total", value: LeaderboardMetricAggregation.Total, default: true }],
                },
              ],
            },
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.StringSelect,
                  custom_id: PLAYER_COMPARE_WINDOW_SELECT_CONTROL_ID,
                  options: [{ label: "3 months", value: LeaderboardWindow.ThreeMonths, default: true }],
                },
              ],
            },
          ],
          embeds: [
            {
              title: "player-one vs player-two - Total",
              url: "https://guilty-spark.app/stats/compare/xuid-1/xuid-2",
              fields: [
                { name: "Stat", value: "Kills", inline: true },
                { name: "player-one", value: "#1 | 600", inline: true },
                { name: "player-two", value: "#4 | 450", inline: true },
              ],
            },
          ],
        },
      };

      const { response, jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      // Responding with UpdateMessage lets Discord apply the loading embed after this job's edit,
      // stranding the message on "Updating stats..." — the ack must stay deferred.
      expect(response).toEqual({ type: InteractionResponseType.DeferredMessageUpdate });
      const editedDescriptions = updateDeferredReplySpy.mock.calls.map((call) => call[1].embeds?.[0]?.description);
      expect(editedDescriptions[0]).toBe("Updating stats...");
      expect(editedDescriptions.at(-1)).not.toBe("Updating stats...");

      // The loading edit shimmers the value columns with the animated emoji while leaving the
      // "Stat" labels and select controls untouched/enabled, rather than blanking the whole table.
      const loadingFields = updateDeferredReplySpy.mock.calls[0]?.[1].embeds?.[0]?.fields ?? [];
      const [statField, player1Field] = loadingFields;
      expect(statField).toEqual({ name: "Stat", value: "Kills", inline: true });
      expect(player1Field?.value).toContain("<a:loading:");
      const loadingComponents = updateDeferredReplySpy.mock.calls[0]?.[1].components ?? [];
      const [actionRow] = loadingComponents;
      expect(actionRow?.type === ComponentType.ActionRow && actionRow.components[0]).toMatchObject({
        disabled: false,
      });
    });

    it("renders the head-to-head page when the type select switches to head to head", async () => {
      vi.spyOn(services.leaderboardService, "getLeaderboardPlayerStats").mockImplementation(async ({ xboxXuid }) =>
        Promise.resolve({
          stats: aFakeLeaderboardPlayerStatsRow({ XboxXuid: xboxXuid, Gamertag: `gamertag-${xboxXuid}` }),
          window: LeaderboardWindow.ThreeMonths,
          resetAt: null,
          startEpochSeconds: 0,
          minGamesPlayed: 1,
          defaultAggregation: LeaderboardMetricAggregation.Total,
        }),
      );
      const getPairRelationshipSpy = vi
        .spyOn(services.leaderboardService, "getLeaderboardPlayerPairRelationship")
        .mockResolvedValue({
          SeriesPlayedWith: 1,
          Player1SeriesWinsWith: 1,
          Player2SeriesWinsWith: 0,
          SeriesPlayedAgainst: 2,
          Player1SeriesWinsAgainst: 1,
          Player2SeriesWinsAgainst: 1,
          GamesPlayedWith: 2,
          Player1GameWinsWith: 2,
          Player2GameWinsWith: 1,
          GamesPlayedAgainst: 4,
          Player1GameWinsAgainst: 2,
          Player2GameWinsAgainst: 2,
          HeadToHeadGamesPlayed: 4,
          Player1Kills: 10,
          Player1Perfects: 0,
          Player2Kills: 8,
          Player2Perfects: 1,
        });
      const interaction: APIMessageComponentSelectMenuInteraction = {
        ...fakeButtonClickInteraction,
        data: {
          component_type: ComponentType.StringSelect,
          custom_id: PLAYER_COMPARE_AGGREGATION_SELECT_CONTROL_ID,
          values: ["head-to-head"],
        },
        message: {
          ...fakeButtonClickInteraction.message,
          components: [
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.StringSelect,
                  custom_id: PLAYER_COMPARE_AGGREGATION_SELECT_CONTROL_ID,
                  options: [{ label: "Total", value: LeaderboardMetricAggregation.Total, default: true }],
                },
              ],
            },
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.StringSelect,
                  custom_id: PLAYER_COMPARE_WINDOW_SELECT_CONTROL_ID,
                  options: [{ label: "3 months", value: LeaderboardWindow.ThreeMonths, default: true }],
                },
              ],
            },
          ],
          embeds: [
            { title: "player-one vs player-two - Total", url: "https://guilty-spark.app/stats/compare/xuid-1/xuid-2" },
          ],
        },
      };

      const { jobToComplete } = statsCommand.execute(interaction);
      await jobToComplete?.();

      expect(updateDeferredReplyWithErrorSpy).not.toHaveBeenCalled();
      expect(getPairRelationshipSpy).toHaveBeenCalledWith(
        expect.objectContaining({ xboxXuid1: "xuid-1", xboxXuid2: "xuid-2" }),
      );
      const response = updateDeferredReplySpy.mock.calls.at(-1)?.[1];
      const [embed] = response?.embeds ?? [];
      expect(embed?.title).toBe("gamertag-xuid-1 vs gamertag-xuid-2 - Head to head");
    });
  });
});

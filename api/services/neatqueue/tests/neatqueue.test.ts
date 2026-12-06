import type { MockInstance } from "vitest";
import { describe, beforeEach, it, expect, vi, afterEach } from "vitest";
import type {
  APIChannel,
  APIMessage,
  APIApplicationCommandInteraction,
  APIEmbed,
  APIGuildMember,
} from "discord-api-types/v10";
import { ChannelType, ComponentType, Locale } from "discord-api-types/v10";
import { sub } from "date-fns";
import type { LiveTrackerMatchSummary } from "@guilty-spark/shared/live-tracker/types";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { MatchOutcome } from "halo-infinite-api";
import type {
  SeriesEndedPayload,
  SeriesStartedPayload,
} from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/nudge";
import type { SeriesPlayer, SeriesTeam } from "../../../durable-objects/individual-tracker/types";
import { NeatQueueService } from "../neatqueue";
import type { DatabaseService } from "../../database/database";
import {
  aFakeDatabaseServiceWith,
  aFakeDiscordAssociationsRow,
  aFakeGuildConfigRow,
  aFakeLinkedIdentitiesRow,
  aFakeNeatQueueConfigRow,
} from "../../database/fakes/database.fake";
import { aFakeLogServiceWith } from "../../log/fakes/log.fake";
import type { LogService } from "../../log/types";
import type { DiscordService } from "../../discord/discord";
import type { HaloService } from "../../halo/halo";
import { aFakeDiscordServiceWith } from "../../discord/fakes/discord.fake";
import { aFakeHaloServiceWith } from "../../halo/fakes/halo.fake";
import { aFakeLeaderboardServiceWith } from "../../leaderboard/fakes/leaderboard.fake";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import { aFakeLiveTrackerServiceWith } from "../../live-tracker/fakes/live-tracker.fake";
import { aFakeLiveTrackerStateWith } from "../../../durable-objects/live-tracker/fakes/live-tracker-do.fake";
import type { LiveTrackerService } from "../../live-tracker/live-tracker";
import { aFakeIndividualTrackerServiceWith } from "../../individual-tracker/fakes/individual-tracker.fake";
import type { IndividualTrackerService } from "../../individual-tracker/individual-tracker";
import type { NeatQueueConfigRow } from "../../database/types/neat_queue_config";
import { NeatQueuePostSeriesDisplayMode } from "../../database/types/neat_queue_config";
import {
  getFakeNeatQueueData,
  aFakeNeatQueueStateWith,
  neatQueueStateFromTimeline,
  createSamplePlayerAssociationData,
} from "../fakes/data";
import type { NeatQueueMatchCompletedRequest, NeatQueueRequest, NeatQueueState } from "../types";
import { getRankedArenaCsrsData, getMatchStats, aMatchWithSwappableRosters } from "../../halo/fakes/data";
import {
  aGuildMemberWith,
  apiMessage,
  channelThreadsResult,
  discordNeatQueueData,
  fakeBaseAPIApplicationCommandInteraction,
  fakeButtonClickInteraction,
  guild,
  guildMember,
  textChannel,
} from "../../discord/fakes/data";
import { EndUserError } from "../../../base/end-user-error";
import { StatsReturnType, MapsPostType, MapsFormatType, MapsPlaylistType } from "../../database/types/guild_config";
import { DiscordError } from "../../discord/discord-error";

const startThread: APIChannel = {
  type: ChannelType.PublicThread,
  id: "thread-id",
  name: "Match Completed",
  applied_tags: [],
};

describe("NeatQueueService", () => {
  // align this with time just after ctf.json match completed
  const now = new Date("2024-11-26T10:48:00.000Z").getTime();
  let env: Env;
  let logService: LogService;
  let databaseService: DatabaseService;
  let discordService: DiscordService;
  let haloService: HaloService;
  let leaderboardService: ReturnType<typeof aFakeLeaderboardServiceWith>;
  let liveTrackerService: LiveTrackerService;
  let individualTrackerService: IndividualTrackerService;
  let neatQueueService: NeatQueueService;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);

    env = aFakeEnvWith();
    logService = aFakeLogServiceWith();
    databaseService = aFakeDatabaseServiceWith();
    discordService = aFakeDiscordServiceWith();
    haloService = aFakeHaloServiceWith();
    leaderboardService = aFakeLeaderboardServiceWith({ databaseService, haloService, logService });
    liveTrackerService = aFakeLiveTrackerServiceWith({ logService, discordService, env });
    individualTrackerService = aFakeIndividualTrackerServiceWith();
    neatQueueService = new NeatQueueService({
      env,
      logService,
      databaseService,
      discordService,
      haloService,
      leaderboardService,
      liveTrackerService,
      individualTrackerService,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("hashAuthorizationKey", () => {
    it("hashes the authorization key", () => {
      const key = "testKey";
      const guildId = "testGuildId";
      const hashedKey = neatQueueService.hashAuthorizationKey(key, guildId);
      expect(hashedKey).toMatchInlineSnapshot(`"efc1e2914df1e04a9ede085bdff142fd3978a5698ae3dfb8fdee8c3090d24b3a"`);
    });
  });

  describe("verifyRequest", () => {
    let request: Request;

    beforeEach(() => {
      request = new Request("https://example.com", {
        method: "POST",
        headers: new Headers({ authorization: "Bearer test" }),
        body: JSON.stringify({ type: "neatqueue", guild: "guild-1", channel: "channel-1" }),
      });
    });

    it("returns isValid: true and includes interaction and config when valid", async () => {
      const fakeConfig = aFakeNeatQueueConfigRow({
        GuildId: "guild-1",
        ChannelId: "channel-1",
        WebhookSecret: "hashed-secret",
      });
      const findConfigSpy = vi.spyOn(databaseService, "findNeatQueueConfig").mockResolvedValue([fakeConfig]);
      vi.spyOn(neatQueueService, "hashAuthorizationKey").mockReturnValue("hashed-secret");

      const result = await neatQueueService.verifyRequest(request);

      expect(findConfigSpy).toHaveBeenCalledWith({ GuildId: "guild-1", WebhookSecret: "hashed-secret" });
      expect(result).toEqual({
        isValid: true,
        interaction: { type: "neatqueue", guild: "guild-1", channel: "channel-1" },
        rawBody: '{"type":"neatqueue","guild":"guild-1","channel":"channel-1"}',
        neatQueueConfig: fakeConfig,
      });
    });

    it("returns isValid: false and error when Authorization header is missing", async () => {
      request.headers.delete("authorization");

      const result = await neatQueueService.verifyRequest(request);

      expect(result).toEqual({
        isValid: false,
        rawBody: '{"type":"neatqueue","guild":"guild-1","channel":"channel-1"}',
        error: "Missing Authorization header",
      });
    });

    it("returns isValid: false and error when request body is invalid JSON", async () => {
      request = new Request("https://example.com", {
        method: "POST",
        headers: new Headers({ authorization: "Bearer test" }),
        body: "not-json",
      });

      const result = await neatQueueService.verifyRequest(request);

      expect(result).toEqual({ isValid: false, rawBody: "not-json", error: "Invalid JSON" });
    });

    it("returns isValid: false when config is not found", async () => {
      vi.spyOn(databaseService, "findNeatQueueConfig").mockResolvedValue([]);

      const result = await neatQueueService.verifyRequest(request);

      expect(result).toEqual({
        isValid: false,
        rawBody: '{"type":"neatqueue","guild":"guild-1","channel":"channel-1"}',
      });
    });
  });

  describe("handleRequest", () => {
    let neatQueueConfig: NeatQueueConfigRow;

    beforeEach(() => {
      neatQueueConfig = aFakeNeatQueueConfigRow();
    });

    describe.each([
      ["JOIN_QUEUE", getFakeNeatQueueData("joinQueue")],
      ["LEAVE_QUEUE", getFakeNeatQueueData("leaveQueue")],
      ["MATCH_CANCELLED", getFakeNeatQueueData("matchCancelled")],
    ] as const)("acknowledges: %s", (_action, request) => {
      it("returns OK response and no jobToComplete", () => {
        const { response, jobToComplete } = neatQueueService.handleRequest(request, neatQueueConfig);

        expect(response).toBeInstanceOf(Response);
        expect(response.status).toBe(200);
        expect(jobToComplete).toBeUndefined();
      });
    });

    describe.each([
      ["MATCH_STARTED", getFakeNeatQueueData("matchStarted")],
      ["TEAMS_CREATED", getFakeNeatQueueData("teamsCreated")],
      ["SUBSTITUTION", getFakeNeatQueueData("substitution")],
    ])("timeline-extending actions: %s", (_action, request) => {
      it("returns OK response and jobToComplete that extends timeline", async () => {
        const appDataPutSpy = vi.spyOn(env.APP_DATA, "put").mockResolvedValue();
        const appDataGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
        appDataGetSpy.mockResolvedValueOnce(aFakeNeatQueueStateWith());

        const { response, jobToComplete } = neatQueueService.handleRequest(request, neatQueueConfig);

        expect(response).toBeInstanceOf(Response);
        expect(response.status).toBe(200);
        expect(jobToComplete).toBeInstanceOf(Function);

        await jobToComplete?.();

        expect(appDataGetSpy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ type: "json" }));
        expect(appDataPutSpy).toHaveBeenCalledWith(
          expect.any(String),
          expect.stringContaining(request.action),
          expect.objectContaining({ expirationTtl: 60 * 60 * 24 }),
        );
      });
    });

    describe("MATCH_STARTED", () => {
      let discordAssociationsSpy: MockInstance<typeof databaseService.getDiscordAssociations>;
      let guildIdSpy: MockInstance<typeof discordService.getGuild>;
      let getChannelSpy: MockInstance<typeof discordService.getChannel>;
      let getGuildMemberSpy: MockInstance<typeof discordService.getGuildMember>;
      let hasPermissionsSpy: MockInstance<typeof discordService.hasPermissions>;
      let createMessageSpy: MockInstance<typeof discordService.createMessage>;
      let getRankedArenaCsrsSpy: MockInstance<typeof haloService.getRankedArenaCsrs>;
      let getPlayersEsrasSpy: MockInstance<typeof haloService.getPlayersEsras>;
      let getGuildConfigSpy: MockInstance<typeof databaseService.getGuildConfig>;
      let updateGuildConfigSpy: MockInstance<typeof databaseService.updateGuildConfig>;
      let warnSpy: MockInstance<typeof logService.warn>;
      let jobToComplete: () => Promise<void>;

      beforeEach(() => {
        discordAssociationsSpy = vi
          .spyOn(databaseService, "getDiscordAssociations")
          .mockResolvedValue([aFakeDiscordAssociationsRow()]);
        guildIdSpy = vi.spyOn(discordService, "getGuild").mockResolvedValue(guild);
        getChannelSpy = vi.spyOn(discordService, "getChannel").mockResolvedValue(textChannel);
        getGuildMemberSpy = vi.spyOn(discordService, "getGuildMember").mockResolvedValue(guildMember);
        hasPermissionsSpy = vi.spyOn(discordService, "hasPermissions").mockReturnValue({ hasAll: true, missing: [] });
        createMessageSpy = vi.spyOn(discordService, "createMessage").mockResolvedValue(apiMessage);
        getRankedArenaCsrsSpy = vi.spyOn(haloService, "getRankedArenaCsrs").mockResolvedValue(getRankedArenaCsrsData());
        getPlayersEsrasSpy = vi
          .spyOn(haloService, "getPlayersEsras")
          .mockResolvedValue(
            new Map([["0000000000001", { esra: 1350, lastRankedGamePlayed: "2026-02-15T18:30:45.000Z" }]]),
          );
        getGuildConfigSpy = vi
          .spyOn(databaseService, "getGuildConfig")
          .mockResolvedValue(aFakeGuildConfigRow({ NeatQueueInformerPlayerConnections: "Y" }));
        updateGuildConfigSpy = vi.spyOn(databaseService, "updateGuildConfig").mockResolvedValue();
        warnSpy = vi.spyOn(logService, "warn");
        vi.spyOn(haloService, "getMapModesForPlaylist").mockResolvedValue([
          "Slayer",
          "Capture the Flag",
          "Strongholds",
          "Oddball",
          "King of the Hill",
        ]);

        const request = getFakeNeatQueueData("matchStarted");
        jobToComplete = Preconditions.checkExists(
          neatQueueService.handleRequest(request, neatQueueConfig).jobToComplete,
        );
      });

      it("creates a message if permissions are present", async () => {
        await jobToComplete();

        expect(discordAssociationsSpy).toHaveBeenCalledOnce();
        expect(discordAssociationsSpy).toHaveBeenCalledWith(["discord_user_02", "discord_user_01"]);
        expect(guildIdSpy).toHaveBeenCalledOnce();
        expect(guildIdSpy).toHaveBeenCalledWith("guild-id");
        expect(getChannelSpy).toHaveBeenCalledOnce();
        expect(getChannelSpy).toHaveBeenCalledWith("1299532381308325949");
        expect(getGuildMemberSpy).toHaveBeenCalledOnce();
        expect(getGuildMemberSpy).toHaveBeenCalledWith("guild-id", "DISCORD_APP_ID");
        expect(createMessageSpy).toHaveBeenCalledOnce();
        expect(createMessageSpy.mock.calls[0]).toMatchInlineSnapshot(`
          [
            "1299532381308325949",
            {
              "components": [
                {
                  "components": [
                    {
                      "custom_id": "btn_connect_initiate",
                      "emoji": {
                        "name": "🔗",
                      },
                      "label": "Connect my Halo account",
                      "style": 1,
                      "type": 2,
                    },
                    {
                      "custom_id": "btn_maps_initiate",
                      "emoji": {
                        "name": "🗺️",
                      },
                      "label": "Maps",
                      "style": 2,
                      "type": 2,
                    },
                  ],
                  "type": 1,
                },
              ],
              "embeds": [
                {
                  "color": 3447003,
                  "description": "-# Legend: ESRA = expected skill rank average | ATP = all time peak",
                  "fields": [
                    {
                      "inline": true,
                      "name": "Player",
                      "value": "<@discord_user_02>
          <@discord_user_01>",
                    },
                    {
                      "inline": true,
                      "name": "Halo Profile",
                      "value": "*Not Connected*
          [gamertag0000000000001](https://halodatahive.com/Player/Infinite/gamertag0000000000001)",
                    },
                    {
                      "inline": true,
                      "name": "Current Rank (ESRA, ATP)",
                      "value": "*-*
          <:Diamond6:1398928201975205958>1451 (<:Diamond4:1398928145700098201>1350, <:Onyx:1398928229087182992>1565)",
                    },
                  ],
                  "footer": {
                    "text": "Something not right? Click the 'Connect my Halo account' button below to connect your Halo account.",
                  },
                  "title": "Players in queue",
                },
              ],
            },
          ]
        `);
      });

      it("logs a warning if permissions are missing", async () => {
        hasPermissionsSpy.mockReset().mockReturnValue({ hasAll: false, missing: [1n] });

        await jobToComplete();
        expect(warnSpy).toHaveBeenCalledWith(expect.any(Error), expect.any(Map));
        expect(createMessageSpy).not.toHaveBeenCalled();
      });

      it("logs a warning but still creates the players message if haloService.getUsersByXuids throws", async () => {
        const error = new Error("Failed to fetch users");
        vi.spyOn(haloService, "getUsersByXuids").mockRejectedValue(error);

        await jobToComplete();
        expect(warnSpy).toHaveBeenCalledWith(error, expect.any(Map));
        expect(createMessageSpy).toHaveBeenCalledOnce();
      });

      it("logs a warning but still creates the players message if haloService.getRankedArenaCsrs throws", async () => {
        const error = new Error("Failed to fetch ranked arena CSRs");
        getRankedArenaCsrsSpy.mockRejectedValue(error);

        await jobToComplete();
        expect(warnSpy).toHaveBeenCalledWith(error, expect.any(Map));
        expect(createMessageSpy).toHaveBeenCalledOnce();
      });

      it("logs a warning but still creates the players message if haloService.getPlayersEsras throws", async () => {
        const error = new Error("Failed to fetch player ESRAs");
        getPlayersEsrasSpy.mockRejectedValue(error);

        await jobToComplete();
        expect(warnSpy).toHaveBeenCalledWith(error, expect.any(Map));
        expect(createMessageSpy).toHaveBeenCalledOnce();
      });

      it("skips message creation when NeatQueueInformerPlayerConnections is disabled", async () => {
        getGuildConfigSpy.mockReset().mockResolvedValue(
          aFakeGuildConfigRow({
            NeatQueueInformerPlayerConnections: "N",
            NeatQueueInformerMapsPost: MapsPostType.OFF,
          }),
        );

        await jobToComplete();

        expect(createMessageSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
      });

      it("stores player association data when creating players message", async () => {
        const appDataPutSpy = vi.spyOn(env.APP_DATA, "put").mockResolvedValue();
        await jobToComplete();

        // Verify APP_DATA.put was called (for both timeline and player association data)
        expect(appDataPutSpy).toHaveBeenCalled();

        // Find the call that stored player association data
        const putCalls = appDataPutSpy.mock.calls;
        const associationDataCall = putCalls.find((call) => {
          const stateJson = call[1] as string;
          try {
            const state = JSON.parse(stateJson) as NeatQueueState;
            return Object.entries(state.playersAssociationData).length > 0;
          } catch {
            return false;
          }
        });

        expect(associationDataCall).toBeDefined();

        // Verify the structure of the stored data
        const stateJson = associationDataCall?.[1] as string;
        const state = JSON.parse(stateJson) as NeatQueueState;

        // Should have association data for both players
        expect(Object.keys(state.playersAssociationData)).toEqual(
          expect.arrayContaining(["discord_user_01", "discord_user_02"]),
        );

        const rawPlayerData = state.playersAssociationData["discord_user_01"];
        const playerData = Preconditions.checkExists(rawPlayerData, "Player data should exist for discord_user_01");
        expect(playerData.discordId).toBe("discord_user_01");
        expect(typeof playerData.discordName).toBe("string");
        expect(typeof playerData.xboxId).toBe("string");
        expect(typeof playerData.gamertag).toBe("string");
        // Verify all rank and ESRA fields exist
        expect(playerData).toHaveProperty("currentRank");
        expect(playerData).toHaveProperty("currentRankTier");
        expect(playerData).toHaveProperty("currentRankSubTier");
        expect(playerData).toHaveProperty("allTimePeakRank");
        expect(playerData).toHaveProperty("esra");
      });

      it("updates config and logs warning when Discord getChannel fails with missing access", async () => {
        getChannelSpy.mockReset().mockRejectedValue(
          new DiscordError(403, {
            code: 50001,
            message: "Missing Access",
          }),
        );

        await jobToComplete();

        expect(updateGuildConfigSpy).toHaveBeenCalledWith(
          "guild-id",
          expect.objectContaining({
            NeatQueueInformerPlayerConnections: "N",
            NeatQueueInformerMapsPost: MapsPostType.OFF,
          }),
        );
        expect(warnSpy).toHaveBeenCalledWith(expect.any(Error), expect.any(Map));
        expect(createMessageSpy).not.toHaveBeenCalled();
      });

      it("updates config and logs warning when Discord permission calculation returns false", async () => {
        hasPermissionsSpy.mockReset().mockReturnValue({ hasAll: false, missing: [1n] });

        await jobToComplete();

        expect(updateGuildConfigSpy).toHaveBeenCalledWith(
          "guild-id",
          expect.objectContaining({
            NeatQueueInformerPlayerConnections: "N",
            NeatQueueInformerMapsPost: MapsPostType.OFF,
          }),
        );
        expect(warnSpy).toHaveBeenCalledWith(expect.any(Error), expect.any(Map));
        expect(createMessageSpy).not.toHaveBeenCalled();
      });

      it("skips all posting when both player connections and maps are disabled", async () => {
        getGuildConfigSpy.mockReset().mockResolvedValue(
          aFakeGuildConfigRow({
            NeatQueueInformerPlayerConnections: "N",
            NeatQueueInformerMapsPost: MapsPostType.OFF,
          }),
        );

        await jobToComplete();

        expect(createMessageSpy).not.toHaveBeenCalled();
        expect(guildIdSpy).not.toHaveBeenCalled();
        expect(getChannelSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
      });

      it("posts players message when player connections are enabled and maps are disabled", async () => {
        getGuildConfigSpy.mockReset().mockResolvedValue(
          aFakeGuildConfigRow({
            NeatQueueInformerPlayerConnections: "Y",
            NeatQueueInformerMapsPost: MapsPostType.OFF,
          }),
        );

        await jobToComplete();

        expect(createMessageSpy).toHaveBeenCalledTimes(1);
        const [, messageData] = createMessageSpy.mock.calls[0] as [
          string,
          { embeds: unknown[]; components: unknown[] },
        ];
        expect(messageData.embeds).toBeDefined();
        expect(messageData.components).toBeDefined();

        // Check that only connect button is present, not maps button
        const messageString = JSON.stringify(messageData);
        expect(messageString).toContain("btn_connect_initiate");
        expect(messageString).not.toContain("btn_maps_initiate");
      });

      it("posts maps message when maps are set to AUTO and player connections are disabled", async () => {
        const guildConfig = aFakeGuildConfigRow({
          NeatQueueInformerPlayerConnections: "N",
          NeatQueueInformerMapsPost: MapsPostType.AUTO,
          NeatQueueInformerMapsPlaylist: MapsPlaylistType.RANKED_ARENA,
          NeatQueueInformerMapsFormat: MapsFormatType.OBJECTIVE,
          NeatQueueInformerMapsCount: 3,
        });
        getGuildConfigSpy.mockReset().mockResolvedValue(guildConfig);
        vi.spyOn(discordService, "getTeamsFromQueueChannel").mockResolvedValue({
          ...discordNeatQueueData,
          queue: 1,
        });
        vi.spyOn(haloService, "getMapModesForPlaylist").mockResolvedValue(["Slayer"]);
        const maps = [
          { map: "Map 1", mode: "Slayer" },
          { map: "Map 2", mode: "Capture the Flag" },
        ] as const;
        const generateMapsSpy = vi.spyOn(haloService, "generateMaps").mockResolvedValue([...maps]);
        await jobToComplete();

        expect(generateMapsSpy).toHaveBeenCalledWith({
          playlist: guildConfig.NeatQueueInformerMapsPlaylist,
          format: MapsFormatType.SLAYER,
          count: guildConfig.NeatQueueInformerMapsCount,
        });
        expect(createMessageSpy).toHaveBeenCalledTimes(1);
        const [, messageData] = createMessageSpy.mock.calls[0] as [
          string,
          { embeds: unknown[]; components: unknown[] },
        ];
        expect(messageData.embeds).toBeDefined();
        expect(messageData.components).toBeDefined();
        expect(JSON.stringify(messageData)).toContain("select_maps_count");
        expect(JSON.stringify(messageData)).toContain("btn_maps_regenerate");
        expect(JSON.stringify(messageData)).toContain("AUTO Queue: 1");
      });

      it("posts both players message and maps message when both are enabled", async () => {
        getGuildConfigSpy.mockReset().mockResolvedValue(
          aFakeGuildConfigRow({
            NeatQueueInformerPlayerConnections: "Y",
            NeatQueueInformerMapsPost: MapsPostType.AUTO,
          }),
        );
        const generateMapsSpy = vi.spyOn(haloService, "generateMaps").mockResolvedValue([
          { map: "Map 1", mode: "Slayer" },
          { map: "Map 2", mode: "Capture the Flag" },
        ]);

        await jobToComplete();

        expect(generateMapsSpy).toHaveBeenCalledWith({
          playlist: expect.any(String) as string,
          format: expect.any(String) as string,
          count: expect.any(Number) as number,
        });
        expect(createMessageSpy).toHaveBeenCalledTimes(2);

        // First call should be players message
        const [, firstMessageData] = createMessageSpy.mock.calls[0] as [string, { embeds: unknown[] }];
        const firstMessageString = JSON.stringify(firstMessageData);
        expect(firstMessageString).toContain("Players in queue");

        // Second call should be maps message
        const [, secondMessageData] = createMessageSpy.mock.calls[1] as [
          string,
          { embeds: unknown[]; components: unknown[] },
        ];
        expect(secondMessageData.embeds).toBeDefined();
        expect(secondMessageData.components).toBeDefined();
      });

      it("includes maps button in players message when maps are set to BUTTON", async () => {
        getGuildConfigSpy.mockReset().mockResolvedValue(
          aFakeGuildConfigRow({
            NeatQueueInformerPlayerConnections: "Y",
            NeatQueueInformerMapsPost: MapsPostType.BUTTON,
          }),
        );

        await jobToComplete();

        expect(createMessageSpy).toHaveBeenCalledTimes(1);
        const [, messageData] = createMessageSpy.mock.calls[0] as [string, { components: unknown[] }];
        const messageString = JSON.stringify(messageData);
        expect(messageString).toContain("btn_connect_initiate");
        expect(messageString).toContain("btn_maps_initiate");
      });

      it("does not include maps button in players message when maps are set to OFF", async () => {
        getGuildConfigSpy.mockReset().mockResolvedValue(
          aFakeGuildConfigRow({
            NeatQueueInformerPlayerConnections: "Y",
            NeatQueueInformerMapsPost: MapsPostType.OFF,
          }),
        );

        await jobToComplete();

        expect(createMessageSpy).toHaveBeenCalledTimes(1);
        const [, messageData] = createMessageSpy.mock.calls[0] as [string, { components: unknown[] }];
        const messageString = JSON.stringify(messageData);
        expect(messageString).toContain("btn_connect_initiate");
        expect(messageString).not.toContain("btn_maps_initiate");
      });

      it("posts maps button when maps are set to BUTTON and player connections are disabled", async () => {
        getGuildConfigSpy.mockReset().mockResolvedValue(
          aFakeGuildConfigRow({
            NeatQueueInformerPlayerConnections: "N",
            NeatQueueInformerMapsPost: MapsPostType.BUTTON,
          }),
        );

        await jobToComplete();

        expect(createMessageSpy).toHaveBeenCalledTimes(1);
        const [, messageData] = createMessageSpy.mock.calls[0] as [string, { components: unknown[] }];
        const messageString = JSON.stringify(messageData);
        expect(messageString).toContain("btn_maps_initiate");
        expect(messageString).not.toContain("btn_connect_initiate");
        expect(messageString).not.toContain("Players in queue");
      });
    });

    describe("MATCH_COMPLETED", () => {
      let appDataGetSpy: MockInstance;
      let appDataDeleteSpy: MockInstance;
      let getTeamsFromQueueSpy: MockInstance<typeof discordService.getTeamsFromQueueResult>;
      let haloServiceGetSeriesFromDiscordQueueSpy: MockInstance<typeof haloService.getSeriesFromDiscordQueue>;
      let haloServiceUpdateDiscordAssociationsSpy: MockInstance<typeof haloService.updateDiscordAssociations>;
      let discordServiceStartThreadFromMessageSpy: MockInstance<typeof discordService.startThreadFromMessage>;
      let discordServiceCreateMessageSpy: MockInstance<typeof discordService.createMessage>;
      let cacheResolvedDiscordSeriesStatsSpy: MockInstance<typeof discordService.cacheResolvedDiscordSeriesStats>;
      let persistSeriesDataSpy: MockInstance<typeof leaderboardService.persistSeriesData>;
      let filmAnalyticsSendBatchSpy: MockInstance<typeof env.FILM_ANALYTICS_QUEUE.sendBatch>;

      beforeEach(() => {
        appDataGetSpy = vi.spyOn(env.APP_DATA, "get");
        appDataGetSpy.mockResolvedValue(
          aFakeNeatQueueStateWith({
            timeline: [
              {
                timestamp: sub(new Date(), { minutes: 15 }).toISOString(),
                event: getFakeNeatQueueData("teamsCreated"),
              },
            ],
          }),
        );
        appDataDeleteSpy = vi.spyOn(env.APP_DATA, "delete").mockResolvedValue();
        cacheResolvedDiscordSeriesStatsSpy = vi
          .spyOn(discordService, "cacheResolvedDiscordSeriesStats")
          .mockResolvedValue();

        // Mock live tracker to be inactive so tests fall back to timeline-based flow
        vi.spyOn(liveTrackerService, "getTrackerStatus").mockResolvedValue({
          state: aFakeLiveTrackerStateWith({ status: "stopped" }),
        });

        const [match1, match2] = [
          getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"),
          getMatchStats("e20900f9-4c6c-4003-a175-00000000koth"),
        ];
        haloServiceGetSeriesFromDiscordQueueSpy = vi
          .spyOn(haloService, "getSeriesFromDiscordQueue")
          .mockResolvedValue([Preconditions.checkExists(match1), Preconditions.checkExists(match2)]);
        haloServiceUpdateDiscordAssociationsSpy = vi
          .spyOn(haloService, "updateDiscordAssociations")
          .mockResolvedValue();

        getTeamsFromQueueSpy = vi
          .spyOn(discordService, "getTeamsFromQueueResult")
          .mockResolvedValue(discordNeatQueueData);
        discordServiceStartThreadFromMessageSpy = vi
          .spyOn(discordService, "startThreadFromMessage")
          .mockResolvedValue(startThread);
        discordServiceCreateMessageSpy = vi.spyOn(discordService, "createMessage").mockResolvedValue(apiMessage);
        persistSeriesDataSpy = vi.spyOn(leaderboardService, "persistSeriesData").mockResolvedValue();
        filmAnalyticsSendBatchSpy = vi.spyOn(env.FILM_ANALYTICS_QUEUE, "sendBatch");
        vi.spyOn(discordService, "getUsers").mockResolvedValue([
          aGuildMemberWith({
            user: {
              id: "discord_user_01",
              username: "soundmanD",
              global_name: "soundmanD",
              discriminator: "0001",
              avatar: "avatar1",
            },
          }),
          aGuildMemberWith({
            user: {
              id: "discord_user_02",
              username: "discord_user_02",
              global_name: "discord_user_02",
              discriminator: "0002",
              avatar: "avatar2",
            },
          }),
          aGuildMemberWith({
            user: {
              id: "discord_user_03",
              username: "discord_user_03",
              global_name: "discord_user_03",
              discriminator: "0003",
              avatar: "avatar3",
            },
          }),
        ]);
      });

      it("returns OK response and jobToComplete", () => {
        const { response, jobToComplete } = neatQueueService.handleRequest(
          getFakeNeatQueueData("matchCompleted"),
          neatQueueConfig,
        );
        expect(response).toBeInstanceOf(Response);
        expect(response.status).toBe(200);
        expect(jobToComplete).toBeInstanceOf(Function);
      });

      it("persists team mentions in the series overview", async () => {
        const { jobToComplete } = neatQueueService.handleRequest(
          getFakeNeatQueueData("matchCompleted"),
          neatQueueConfig,
        );
        await jobToComplete?.();

        const overviewEmbed = discordServiceCreateMessageSpy.mock.calls
          .flatMap(([, messageData]) => messageData.embeds ?? [])
          .find((embed) => embed.title?.startsWith("Series stats for queue #") === true);
        const description = Preconditions.checkExists(
          overviewEmbed?.description,
          "Expected a team description in the series overview",
        );
        expect(description).toContain("**Eagle:** <@discord_user_01>\n**Cobra:** <@discord_user_02>");
      });

      it("handles no winning team event", async () => {
        const noWinningTeamData: NeatQueueMatchCompletedRequest = {
          ...getFakeNeatQueueData("matchCompleted"),
          winning_team_index: -1,
        };
        const { response, jobToComplete } = neatQueueService.handleRequest(noWinningTeamData, neatQueueConfig);
        expect(response).toBeInstanceOf(Response);
        expect(response.status).toBe(200);

        await jobToComplete?.();

        expect(appDataDeleteSpy).toHaveBeenCalledWith("neatqueue:state:guild-1:2");
        expect(persistSeriesDataSpy).not.toHaveBeenCalled();
      });

      it("discard neatqueue events that are not of concern", async () => {
        const matchCompletedTimes = new Date();
        const eventTimeline = [
          {
            timestamp: sub(matchCompletedTimes, { minutes: 20 }).toISOString(),
            event: getFakeNeatQueueData("joinQueue"),
          },
          {
            timestamp: sub(matchCompletedTimes, { minutes: 19 }).toISOString(),
            event: getFakeNeatQueueData("leaveQueue"),
          },
          {
            timestamp: sub(matchCompletedTimes, { minutes: 18 }).toISOString(),
            event: getFakeNeatQueueData("matchStarted"),
          },
          {
            timestamp: sub(matchCompletedTimes, { minutes: 15 }).toISOString(),
            event: getFakeNeatQueueData("teamsCreated"),
          },
        ];
        appDataGetSpy.mockReset().mockResolvedValue(neatQueueStateFromTimeline(eventTimeline));

        const { response, jobToComplete } = neatQueueService.handleRequest(
          getFakeNeatQueueData("matchCompleted"),
          neatQueueConfig,
        );
        expect(response).toBeInstanceOf(Response);
        expect(response.status).toBe(200);

        await expect(jobToComplete?.()).resolves.toBeUndefined();
      });

      it("discards substitution event if it was before teams created", async () => {
        const matchCompletedTimes = new Date();
        const eventTimeline = [
          {
            timestamp: sub(matchCompletedTimes, { minutes: 19 }).toISOString(),
            event: getFakeNeatQueueData("joinQueue"),
          },
          {
            timestamp: sub(matchCompletedTimes, { minutes: 18 }).toISOString(),
            event: getFakeNeatQueueData("leaveQueue"),
          },
          {
            timestamp: sub(matchCompletedTimes, { minutes: 17 }).toISOString(),
            event: getFakeNeatQueueData("substitution"),
          },
          {
            timestamp: sub(matchCompletedTimes, { minutes: 16 }).toISOString(),
            event: getFakeNeatQueueData("matchStarted"),
          },
          {
            timestamp: sub(matchCompletedTimes, { minutes: 15 }).toISOString(),
            event: getFakeNeatQueueData("teamsCreated"),
          },
        ];
        appDataGetSpy.mockReset().mockResolvedValue(neatQueueStateFromTimeline(eventTimeline));
        const { response, jobToComplete } = neatQueueService.handleRequest(
          getFakeNeatQueueData("matchCompleted"),
          neatQueueConfig,
        );
        expect(response).toBeInstanceOf(Response);
        expect(response.status).toBe(200);
        await expect(jobToComplete?.()).resolves.toBeUndefined();

        expect(haloServiceGetSeriesFromDiscordQueueSpy).toHaveBeenCalledWith(
          {
            startDateTime: new Date("2024-11-26T10:33:00.000Z"),
            endDateTime: new Date("2024-11-26T10:48:00.000Z"),
            teams: [
              [
                {
                  globalName: "soundmanD",
                  guildNickname: null,
                  id: "discord_user_01",
                  username: "soundmanD",
                },
              ],
              [
                {
                  globalName: "discord_user_02",
                  guildNickname: null,
                  id: "discord_user_02",
                  username: "discord_user_02",
                },
              ],
            ],
          },
          false,
        );
      });

      it("enqueues film analytics for each match in the resolved series", async () => {
        const { jobToComplete } = neatQueueService.handleRequest(
          getFakeNeatQueueData("matchCompleted"),
          neatQueueConfig,
        );
        await jobToComplete?.();

        expect(filmAnalyticsSendBatchSpy).toHaveBeenCalledWith([
          { body: { matchId: "d81554d7-ddfe-44da-a6cb-000000000ctf" } },
          { body: { matchId: "e20900f9-4c6c-4003-a175-00000000koth" } },
        ]);
      });

      it("logs and completes when enqueueing film analytics fails", async () => {
        const logWarnSpy = vi.spyOn(logService, "warn");
        const error = new Error("queue unavailable");
        filmAnalyticsSendBatchSpy.mockRejectedValue(error);

        const { jobToComplete } = neatQueueService.handleRequest(
          getFakeNeatQueueData("matchCompleted"),
          neatQueueConfig,
        );
        await expect(jobToComplete?.()).resolves.toBeUndefined();

        expect(logWarnSpy).toHaveBeenCalledWith(
          error,
          new Map([
            ["context", "Failed to enqueue film analytics"],
            ["matchIds", "d81554d7-ddfe-44da-a6cb-000000000ctf, e20900f9-4c6c-4003-a175-00000000koth"],
          ]),
        );
      });

      describe.each([
        {
          mode: NeatQueuePostSeriesDisplayMode.THREAD,
          modeName: "THREAD",
          channelId: "1299532381308325949",
          messageId: "1310523001611096064",
        },
        {
          mode: NeatQueuePostSeriesDisplayMode.MESSAGE,
          modeName: "MESSAGE",
          channelId: "results-channel-1",
          messageId: "1314562775950954626",
        },
        {
          mode: NeatQueuePostSeriesDisplayMode.CHANNEL,
          modeName: "CHANNEL",
          channelId: "other-channel-id",
          messageId: "1314562775950954626",
        },
      ])("NeatQueueConfig.PostSeriesMode = $modeName", ({ mode, channelId, messageId }) => {
        beforeEach(() => {
          neatQueueConfig.PostSeriesMode = mode;
          if (mode === NeatQueuePostSeriesDisplayMode.CHANNEL) {
            neatQueueConfig.PostSeriesChannelId = channelId;
          }
        });

        it("calls haloService.getSeriesFromDiscordQueue with expected parameters", async () => {
          const { jobToComplete } = neatQueueService.handleRequest(
            getFakeNeatQueueData("matchCompleted"),
            neatQueueConfig,
          );
          await jobToComplete?.();

          expect(haloServiceGetSeriesFromDiscordQueueSpy).toHaveBeenCalledWith(
            {
              startDateTime: new Date("2024-11-26T10:33:00.000Z"),
              endDateTime: new Date("2024-11-26T10:48:00.000Z"),
              teams: [
                [
                  {
                    globalName: "soundmanD",
                    guildNickname: null,
                    id: "discord_user_01",
                    username: "soundmanD",
                  },
                ],
                [
                  {
                    globalName: "discord_user_02",
                    guildNickname: null,
                    id: "discord_user_02",
                    username: "discord_user_02",
                  },
                ],
              ],
            },
            false,
          );
        });

        it("creates the thread/message and posts overviews, clears timeline", async () => {
          const { jobToComplete } = neatQueueService.handleRequest(
            getFakeNeatQueueData("matchCompleted"),
            neatQueueConfig,
          );

          await jobToComplete?.();

          expect(discordServiceStartThreadFromMessageSpy).toHaveBeenCalledWith(
            channelId,
            messageId,
            `Queue #2 series stats (🦅 2:0 🐍)`,
          );

          expect(discordServiceCreateMessageSpy).toHaveBeenCalledTimes(5);
          expect(discordServiceCreateMessageSpy.mock.calls).toMatchSnapshot();
          expect(appDataDeleteSpy).toHaveBeenCalledWith("neatqueue:state:guild-1:2");
          expect(cacheResolvedDiscordSeriesStatsSpy).toHaveBeenCalledOnce();
          const [cacheArg] = cacheResolvedDiscordSeriesStatsSpy.mock.calls[0] ?? [];
          const resolvedCacheArg = Preconditions.checkExists(cacheArg);
          expect(resolvedCacheArg.queueNumber).toBe(2);
          expect(typeof resolvedCacheArg.guildId).toBe("string");
          expect(Array.isArray(resolvedCacheArg.matchIds)).toBe(true);

          expect(persistSeriesDataSpy).toHaveBeenCalledOnce();
          const [persistArg] = persistSeriesDataSpy.mock.calls[0] ?? [];
          const resolvedPersistArg = Preconditions.checkExists(persistArg);
          expect(resolvedPersistArg.request.guild).toBe("guild-id");
          expect(resolvedPersistArg.request.match_number).toBe(2);
          expect(resolvedPersistArg.request.winning_team_index).toBe(0);
          expect(resolvedPersistArg.neatQueueConfig.ChannelId).toBe("channel-1");
          expect(resolvedPersistArg.neatQueueConfig.ResultsChannelId).toBe("results-channel-1");
          expect(resolvedPersistArg.locale).toBe("en-US");
          expect(Array.isArray(resolvedPersistArg.series)).toBe(true);
        });

        it("uses the guild's preferred locale instead of a hardcoded locale", async () => {
          vi.spyOn(discordService, "getGuild").mockResolvedValue({ ...guild, preferred_locale: Locale.German });

          const { jobToComplete } = neatQueueService.handleRequest(
            getFakeNeatQueueData("matchCompleted"),
            neatQueueConfig,
          );

          await jobToComplete?.();

          expect(persistSeriesDataSpy).toHaveBeenCalledOnce();
          const [persistArg] = persistSeriesDataSpy.mock.calls[0] ?? [];
          expect(Preconditions.checkExists(persistArg).locale).toBe(Locale.German);
        });

        it("creates the thread/message and posts overviews and game stats, clears timeline", async () => {
          vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(
            aFakeGuildConfigRow({
              StatsReturn: StatsReturnType.SERIES_AND_GAMES,
            }),
          );

          const { jobToComplete } = neatQueueService.handleRequest(
            getFakeNeatQueueData("matchCompleted"),
            neatQueueConfig,
          );

          await jobToComplete?.();

          expect(discordServiceStartThreadFromMessageSpy).toHaveBeenCalledWith(
            channelId,
            messageId,
            `Queue #2 series stats (🦅 2:0 🐍)`,
          );

          expect(discordServiceCreateMessageSpy).toHaveBeenCalledTimes(6);
          expect(discordServiceCreateMessageSpy.mock.calls).toMatchSnapshot();
          expect(appDataDeleteSpy).toHaveBeenCalledWith("neatqueue:state:guild-1:2");
        });

        it("passes modified match data to leaderboard persistence", async () => {
          const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
          const matchPlayer = Preconditions.checkExists(match.Players.find((player) => player.PlayerType === 1));
          const playerTeamStats = Preconditions.checkExists(matchPlayer.PlayerTeamStats[0]);
          playerTeamStats.Stats.CoreStats.DamageTaken = 0;
          playerTeamStats.Stats.CoreStats.Deaths = 0;
          playerTeamStats.Stats.CoreStats.DamageDealt = 4000;
          haloServiceGetSeriesFromDiscordQueueSpy.mockResolvedValueOnce([match]);

          const { jobToComplete } = neatQueueService.handleRequest(
            getFakeNeatQueueData("matchCompleted"),
            neatQueueConfig,
          );

          await jobToComplete?.();

          expect(persistSeriesDataSpy).toHaveBeenCalledOnce();
          const [persistArg] = persistSeriesDataSpy.mock.calls[0] ?? [];
          const [firstPersistedMatch] = Preconditions.checkExists(persistArg).series;
          const persistedPlayer = Preconditions.checkExists(
            Preconditions.checkExists(firstPersistedMatch).Players.find((player) => player.PlayerType === 1),
          );
          const persistedStats = Preconditions.checkExists(persistedPlayer.PlayerTeamStats[0]).Stats.CoreStats;
          expect(persistedStats.DamageTaken).toBe(0);
          expect(persistedStats.Deaths).toBe(0);
          expect(persistedStats.DamageDealt).toBe(4000);
        });

        it("calls haloService.updateDiscordAssociations with expected parameters", async () => {
          const { jobToComplete } = neatQueueService.handleRequest(
            getFakeNeatQueueData("matchCompleted"),
            neatQueueConfig,
          );
          await jobToComplete?.();
          expect(haloServiceUpdateDiscordAssociationsSpy).toHaveBeenCalled();
        });

        it("handles missing results message", async () => {
          const logSpy =
            mode === NeatQueuePostSeriesDisplayMode.THREAD
              ? vi.spyOn(logService, "warn")
              : vi.spyOn(logService, "error");

          const errorMessage = "No queue found within the last 100 messages";
          getTeamsFromQueueSpy.mockReset().mockRejectedValue(new EndUserError(errorMessage, { handled: true }));

          const { jobToComplete } = neatQueueService.handleRequest(
            getFakeNeatQueueData("matchCompleted"),
            neatQueueConfig,
          );

          await jobToComplete?.();

          if (mode === NeatQueuePostSeriesDisplayMode.THREAD) {
            expect(logSpy).toHaveBeenCalledOnce();
            const [error, reasonMap] = logSpy.mock.calls[0] ?? [];
            expect(error).toBeInstanceOf(EndUserError);
            expect((error as EndUserError).endUserMessage).toBe(errorMessage);
            expect(reasonMap).toEqual(new Map([["reason", "Failed to post series data to thread"]]));
            expect(discordServiceStartThreadFromMessageSpy).not.toHaveBeenCalled();
            expect(discordServiceCreateMessageSpy).not.toHaveBeenCalled();
          } else {
            expect(logSpy).toHaveBeenCalledOnce();
            const [error, reasonMap] = logSpy.mock.calls[0] ?? [];
            expect(error).toBeInstanceOf(EndUserError);
            expect((error as EndUserError).endUserMessage).toBe(errorMessage);
            expect((error as EndUserError).data).toEqual({
              Channel: `<#results-channel-1>`,
              Completed: "<t:1732618080:f>",
              Queue: "2",
            });
            expect(reasonMap).toEqual(new Map([["reason", "Failed to post series data direct to channel"]]));
            expect(discordServiceStartThreadFromMessageSpy).not.toHaveBeenCalled();
            expect(discordServiceCreateMessageSpy).toHaveBeenCalledOnce();
            expect(discordServiceCreateMessageSpy.mock.calls[0]).toMatchSnapshot();
            expect(appDataDeleteSpy).toHaveBeenCalledWith("neatqueue:state:guild-1:2");
          }
        });

        it("handles corrupted timeline data by leveraging broader 6h approach", async () => {
          appDataGetSpy.mockReset().mockRejectedValue(new Error("Corrupted timeline data"));

          const { jobToComplete } = neatQueueService.handleRequest(
            getFakeNeatQueueData("matchCompleted"),
            neatQueueConfig,
          );

          await jobToComplete?.();

          expect(discordServiceStartThreadFromMessageSpy).toHaveBeenCalledWith(
            channelId,
            messageId,
            `Queue #2 series stats (🦅 2:0 🐍)`,
          );
          expect(discordServiceCreateMessageSpy).toHaveBeenCalledTimes(5);
        });

        it("handles failure to clear timeline data (high level error handling)", async () => {
          const noWinningTeamData: NeatQueueMatchCompletedRequest = {
            ...getFakeNeatQueueData("matchCompleted"),
            winning_team_index: -1,
          };
          appDataDeleteSpy.mockReset().mockRejectedValueOnce(new Error("Failed to delete timeline data"));

          const { jobToComplete } = neatQueueService.handleRequest(noWinningTeamData, neatQueueConfig);

          await jobToComplete?.();

          if (mode === NeatQueuePostSeriesDisplayMode.THREAD) {
            expect(discordServiceStartThreadFromMessageSpy).toHaveBeenCalledWith(
              channelId,
              messageId,
              `Queue #2 series stats`,
            );
          }

          expect(discordServiceCreateMessageSpy).toHaveBeenCalledTimes(1);
          expect(discordServiceCreateMessageSpy.mock.calls[0]).toMatchSnapshot();
        });

        it("handles substitution event by merging match data and displaying all players data", async () => {
          const matchCompletedTimes = new Date();
          const eventTimeline = [
            {
              timestamp: sub(matchCompletedTimes, { hours: 1, minutes: 15 }).toISOString(),
              event: getFakeNeatQueueData("teamsCreated"),
            },
            {
              timestamp: sub(matchCompletedTimes, { minutes: 45 }).toISOString(),
              event: getFakeNeatQueueData("substitution"),
            },
          ];
          appDataGetSpy.mockReset().mockResolvedValue(neatQueueStateFromTimeline(eventTimeline));

          haloServiceGetSeriesFromDiscordQueueSpy.mockReset();
          haloServiceGetSeriesFromDiscordQueueSpy.mockImplementation(async (queueData) => {
            if (queueData.startDateTime.getTime() === new Date("2024-11-26T10:03:00.000Z").getTime()) {
              return Promise.resolve([
                Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
              ]);
            }
            return Promise.resolve([Preconditions.checkExists(getMatchStats("cf0fb794-2df1-4ba1-9415-00000oddball"))]);
          });

          const { jobToComplete } = neatQueueService.handleRequest(
            getFakeNeatQueueData("matchCompleted"),
            neatQueueConfig,
          );
          await jobToComplete?.();

          expect(haloServiceGetSeriesFromDiscordQueueSpy).toHaveBeenCalledTimes(2);
          expect(haloServiceGetSeriesFromDiscordQueueSpy).toHaveBeenNthCalledWith(
            1,
            {
              startDateTime: new Date("2024-11-26T09:33:00.000Z"),
              endDateTime: new Date("2024-11-26T10:03:00.000Z"),
              teams: [
                [
                  {
                    globalName: "soundmanD",
                    guildNickname: null,
                    id: "discord_user_01",
                    username: "soundmanD",
                  },
                ],
                [
                  {
                    globalName: "discord_user_02",
                    guildNickname: null,
                    id: "discord_user_02",
                    username: "discord_user_02",
                  },
                ],
              ],
            },
            true,
          );
          expect(haloServiceGetSeriesFromDiscordQueueSpy).toHaveBeenNthCalledWith(
            2,
            {
              startDateTime: new Date("2024-11-26T10:03:00.000Z"),
              endDateTime: new Date("2024-11-26T10:48:00.000Z"),
              teams: [
                [
                  {
                    globalName: "discord_user_03",
                    guildNickname: null,
                    id: "discord_user_03",
                    username: "discord_user_03",
                  },
                ],
                [
                  {
                    globalName: "discord_user_02",
                    guildNickname: null,
                    id: "discord_user_02",
                    username: "discord_user_02",
                  },
                ],
              ],
            },
            false,
          );

          expect(discordServiceStartThreadFromMessageSpy).toHaveBeenCalledWith(
            channelId,
            messageId,
            `Queue #2 series stats (🦅 1:1 🐍)`,
          );

          expect(discordServiceCreateMessageSpy).toHaveBeenCalledTimes(5);
          expect(discordServiceCreateMessageSpy.mock.calls).toMatchSnapshot();
          expect(persistSeriesDataSpy).toHaveBeenCalledOnce();
        });

        describe("substitution team name in Discord embed", () => {
          function buildTimelineWithSubstitution(
            substitutionEvent: ReturnType<typeof getFakeNeatQueueData<"substitution">>,
          ): ReturnType<typeof neatQueueStateFromTimeline> {
            const matchCompletedTimes = new Date();
            return neatQueueStateFromTimeline([
              {
                timestamp: sub(matchCompletedTimes, { hours: 1, minutes: 15 }).toISOString(),
                event: getFakeNeatQueueData("teamsCreated"),
              },
              {
                timestamp: sub(matchCompletedTimes, { minutes: 45 }).toISOString(),
                event: substitutionEvent,
              },
            ]);
          }

          function findGameFieldValue(calls: Parameters<typeof discordService.createMessage>[]): string | null {
            for (const [, msg] of calls) {
              const gameField = msg.embeds?.[0]?.fields?.find((f) => f.name === "Game");
              if (gameField != null) {
                return gameField.value;
              }
            }
            return null;
          }

          beforeEach(() => {
            haloServiceGetSeriesFromDiscordQueueSpy.mockReset();
            haloServiceGetSeriesFromDiscordQueueSpy.mockImplementation(async (queueData) => {
              if (queueData.startDateTime.getTime() === new Date("2024-11-26T10:03:00.000Z").getTime()) {
                return Promise.resolve([
                  Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
                ]);
              }
              return Promise.resolve([
                Preconditions.checkExists(getMatchStats("cf0fb794-2df1-4ba1-9415-00000oddball")),
              ]);
            });
          });

          it("falls back to default team name when team_name is empty string on finalTeams", async () => {
            const substitutionBase = getFakeNeatQueueData("substitution");
            const matchCompleted: NeatQueueMatchCompletedRequest = {
              ...getFakeNeatQueueData("matchCompleted"),
              teams: getFakeNeatQueueData("matchCompleted").teams.map((team) =>
                team.map((player) => ({ ...player, team_name: "" })),
              ),
            };
            appDataGetSpy.mockReset().mockResolvedValue(buildTimelineWithSubstitution(substitutionBase));

            const { jobToComplete } = neatQueueService.handleRequest(matchCompleted, neatQueueConfig);
            await jobToComplete?.();

            const gameFieldValue = findGameFieldValue(discordServiceCreateMessageSpy.mock.calls);
            expect(gameFieldValue).toContain("(Eagle)");
          });

          it("uses custom team name from matchCompleted teams when set", async () => {
            const substitutionBase = getFakeNeatQueueData("substitution");
            const matchCompleted: NeatQueueMatchCompletedRequest = {
              ...getFakeNeatQueueData("matchCompleted"),
              teams: getFakeNeatQueueData("matchCompleted").teams.map((team, teamIndex) =>
                team.map((player) => ({
                  ...player,
                  team_name: teamIndex === 0 ? "Team Alpha" : "Team Beta",
                })),
              ),
            };
            appDataGetSpy.mockReset().mockResolvedValue(buildTimelineWithSubstitution(substitutionBase));

            const { jobToComplete } = neatQueueService.handleRequest(matchCompleted, neatQueueConfig);
            await jobToComplete?.();

            const gameFieldValue = findGameFieldValue(discordServiceCreateMessageSpy.mock.calls);
            expect(gameFieldValue).toContain("(Team Alpha)");
          });

          it("prioritises team_name from the substitution event itself over matchCompleted team names", async () => {
            const substitutionBase = getFakeNeatQueueData("substitution");
            const substitution = {
              ...substitutionBase,
              player_subbed_out: { ...substitutionBase.player_subbed_out, team_name: "Event Team" },
            };
            const matchCompleted: NeatQueueMatchCompletedRequest = {
              ...getFakeNeatQueueData("matchCompleted"),
              teams: getFakeNeatQueueData("matchCompleted").teams.map((team) =>
                team.map((player) => ({ ...player, team_name: "Match Team" })),
              ),
            };
            appDataGetSpy.mockReset().mockResolvedValue(buildTimelineWithSubstitution(substitution));

            const { jobToComplete } = neatQueueService.handleRequest(matchCompleted, neatQueueConfig);
            await jobToComplete?.();

            const gameFieldValue = findGameFieldValue(discordServiceCreateMessageSpy.mock.calls);
            expect(gameFieldValue).toContain("(Event Team)");
            expect(gameFieldValue).not.toContain("(Match Team)");
          });
        });

        if (mode === NeatQueuePostSeriesDisplayMode.THREAD) {
          it("falls back to creating a message in post series channel if it fails to create thread", async () => {
            const error = new Error("Failed to create thread");
            const logServiceWarnSpy = vi.spyOn(logService, "warn");
            const getGuildPreferredLocaleSpy = vi.spyOn(discordService, "getGuildPreferredLocale");

            discordServiceStartThreadFromMessageSpy
              .mockReset()
              .mockRejectedValueOnce(error)
              .mockResolvedValueOnce({
                ...startThread,
                id: "thread-id-2",
              });

            const { jobToComplete } = neatQueueService.handleRequest(
              getFakeNeatQueueData("matchCompleted"),
              neatQueueConfig,
            );

            await jobToComplete?.();

            expect(logServiceWarnSpy).toHaveBeenCalledWith(
              error,
              new Map([["reason", "Failed to post series data to thread"]]),
            );

            expect(discordServiceStartThreadFromMessageSpy).toHaveBeenCalledTimes(2);
            expect(discordServiceCreateMessageSpy).toHaveBeenCalledTimes(5);
            expect(discordServiceCreateMessageSpy.mock.calls[0]).toMatchSnapshot();
            expect(discordServiceCreateMessageSpy).toHaveBeenNthCalledWith(2, "thread-id-2", expect.any(Object));
            expect(discordServiceCreateMessageSpy).toHaveBeenNthCalledWith(3, "thread-id-2", expect.any(Object));

            // The locale resolved for the initial thread attempt is reused for the channel fallback,
            // instead of being fetched again from Discord.
            expect(getGuildPreferredLocaleSpy).toHaveBeenCalledOnce();
          });
        }
      });

      it("validates discord associations when live tracker is active with discovered matches", async () => {
        // Mock live tracker state
        vi.spyOn(liveTrackerService, "getTrackerStatus").mockResolvedValue({
          state: aFakeLiveTrackerStateWith({ status: "active" }),
        });

        const validateSpy = vi.spyOn(haloService, "validateDiscordAssociationsFromMatches").mockResolvedValue();

        // Setup live tracker data
        const match = Preconditions.checkExists(
          [
            getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"),
            getMatchStats("e20900f9-4c6c-4003-a175-00000000koth"),
          ][0],
        );
        const matchIds = [match.MatchId];

        const teams: { name: string; playerIds: string[] }[] = [{ name: "Cobra", playerIds: ["user1"] }];

        const players: Record<string, APIGuildMember> = {
          user1: aGuildMemberWith({
            user: { id: "user1", username: "User1", global_name: "GlobalUser1", discriminator: "0000", avatar: null },
          }),
        };

        const discoveredMatches: Record<string, LiveTrackerMatchSummary> = {
          [match.MatchId]: {
            matchId: match.MatchId,
            gameMap: "Live Fire",
            gameType: "Slayer",
            gameTypeAndMap: "Slayer on Live Fire",
            gameMapThumbnailUrl: "http://example.com/thumb.jpg",
            duration: "10:00",
            gameScore: "50-48",
            gameSubScore: null,
            startTime: new Date().toISOString(),
            endTime: new Date().toISOString(),
            playerXuidToGametag: { "xuid-1": "Gamertag1" },
          },
        };

        const state = aFakeLiveTrackerStateWith({
          matchIds,
          discoveredMatches,
          teams,
          players,
        });

        vi.spyOn(liveTrackerService, "refreshTracker").mockResolvedValue({
          success: true,
          state,
        });

        vi.spyOn(liveTrackerService, "getSeriesData").mockResolvedValue({
          seriesId: { guildId: "fake-guild-id", queueNumber: 1 },
          teams,
          seriesScore: "0:0",
          matchIds,
          discoveredMatches,
          rawMatches: [match],
          playersAssociationData: {},
          substitutions: [],
          startTime: new Date().toISOString(),
          lastUpdateTime: new Date().toISOString(),
        });

        const { jobToComplete } = neatQueueService.handleRequest(
          getFakeNeatQueueData("matchCompleted"),
          neatQueueConfig,
        );

        await jobToComplete?.();

        expect(validateSpy).toHaveBeenCalled();
        const callArgs = Preconditions.checkExists(validateSpy.mock.calls[0]);

        // Check mapped players
        expect(callArgs[0]).toHaveLength(1);
        const argPlayers = Preconditions.checkExists(callArgs[0]);
        const argTeamPlayers = Preconditions.checkExists(argPlayers[0]);
        const argPlayer = Preconditions.checkExists(argTeamPlayers[0]);

        expect(argPlayer).toEqual(
          expect.objectContaining({
            id: "user1",
            username: "User1",
            globalName: "GlobalUser1",
          }),
        );

        const [, , passedMap] = callArgs;
        expect(passedMap).toBeInstanceOf(Map);
        expect(passedMap.get("xuid-1")).toBe("Gamertag1");
      });

      it("falls back to timeline resolution when the live tracker refresh is already in progress", async () => {
        vi.spyOn(liveTrackerService, "getTrackerStatus").mockResolvedValue({
          state: aFakeLiveTrackerStateWith({ status: "active" }),
        });
        vi.spyOn(liveTrackerService, "refreshTracker").mockResolvedValue({
          success: false,
          error: "in_progress",
          message: "A refresh is already in progress, please wait",
        });
        const getSeriesDataSpy = vi.spyOn(liveTrackerService, "getSeriesData");
        const warnSpy = vi.spyOn(logService, "warn");

        const { jobToComplete } = neatQueueService.handleRequest(
          getFakeNeatQueueData("matchCompleted"),
          neatQueueConfig,
        );

        await jobToComplete?.();

        const fallbackCall = warnSpy.mock.calls.find(
          ([message]) =>
            message === "Live tracker refresh failed for MATCH_COMPLETED; falling back to timeline resolution",
        );
        const fallbackParams = Preconditions.checkExists(fallbackCall?.[1]);
        expect(fallbackParams.get("error")).toBe("in_progress");
        expect(getSeriesDataSpy).not.toHaveBeenCalled();
        const resolveFailureCall = warnSpy.mock.calls.find(
          ([, params]) => params?.get("reason") === "Failed to resolve series data for MATCH_COMPLETED",
        );
        expect(resolveFailureCall).toBeUndefined();
      });
    });

    it("returns OK response for unknown action", () => {
      const unknownRequest = {
        ...getFakeNeatQueueData("joinQueue"),
        action: "UNKNOWN_ACTION",
      } as unknown as NeatQueueRequest;
      const { response, jobToComplete } = neatQueueService.handleRequest(unknownRequest, neatQueueConfig);

      expect(response).toBeInstanceOf(Response);
      expect(jobToComplete).toBeUndefined();
    });
  });

  describe("handleRetry", () => {
    let fakeMessage: APIMessage;
    let fakeErrorEmbed: EndUserError;
    let cacheResolvedDiscordSeriesStatsSpy: MockInstance<typeof discordService.cacheResolvedDiscordSeriesStats>;
    let getSeriesFromDiscordQueueSpy: MockInstance<typeof haloService.getSeriesFromDiscordQueue>;
    let editMessageSpy: MockInstance<typeof discordService.editMessage>;

    beforeEach(() => {
      fakeMessage = {
        ...apiMessage,
        channel_id: "channel-123",
      };

      fakeErrorEmbed = new EndUserError("Retry test error", {
        data: {
          Channel: "<#queue-channel-456>",
          Queue: "1",
          Started: "<t:1700000000:f>",
          Completed: "<t:1700003600:f>",
          Substitutions: "<@discord_user_01> subbed in for <@discord_user_02> on <t:1700001800:f>",
        },
      });

      vi.spyOn(discordService, "getChannel").mockResolvedValue({
        type: ChannelType.GuildText,
        id: "channel-123",
      } as APIChannel);

      vi.spyOn(discordService, "getTeamsFromQueueResult").mockResolvedValue({
        message: apiMessage,
        queue: 1,
        timestamp: new Date(),
        teams: [
          {
            name: "Team 1",
            players: [
              aGuildMemberWith({
                user: {
                  id: "discord_user_01",
                  username: "player1",
                  global_name: "Player 1",
                  discriminator: "0001",
                  avatar: "avatar1",
                },
              }),
              aGuildMemberWith({
                user: {
                  id: "discord_user_02",
                  username: "player2",
                  global_name: "Player 2",
                  discriminator: "0002",
                  avatar: "avatar2",
                },
              }),
            ],
          },
          {
            name: "Team 2",
            players: [
              aGuildMemberWith({
                user: {
                  id: "discord_user_03",
                  username: "player3",
                  global_name: "Player 3",
                  discriminator: "0003",
                  avatar: "avatar3",
                },
              }),
              aGuildMemberWith({
                user: {
                  id: "discord_user_04",
                  username: "player4",
                  global_name: "Player 4",
                  discriminator: "0004",
                  avatar: "avatar4",
                },
              }),
            ],
          },
        ],
      });

      vi.spyOn(discordService, "getDateFromTimestamp").mockImplementation((timestamp) => {
        if (timestamp === "<t:1700000000:f>") {
          return new Date(1700000000 * 1000);
        }
        if (timestamp === "<t:1700003600:f>") {
          return new Date(1700003600 * 1000);
        }
        if (timestamp === "<t:1700001800:f>") {
          return new Date(1700001800 * 1000);
        }
        return new Date();
      });

      getSeriesFromDiscordQueueSpy = vi.spyOn(haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
      editMessageSpy = vi.spyOn(discordService, "editMessage").mockResolvedValue(apiMessage);
      cacheResolvedDiscordSeriesStatsSpy = vi
        .spyOn(discordService, "cacheResolvedDiscordSeriesStats")
        .mockResolvedValue();
    });

    it("processes retry for failed series fetch", async () => {
      const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      getSeriesFromDiscordQueueSpy.mockResolvedValue([match]);

      await neatQueueService.handleRetry({
        errorEmbed: fakeErrorEmbed,
        guildId: "guild-123",
        message: fakeMessage,
      });

      expect(getSeriesFromDiscordQueueSpy).toHaveBeenCalled();
      expect(editMessageSpy).toHaveBeenCalled();
      expect(cacheResolvedDiscordSeriesStatsSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          guildId: "guild-123",
          queueNumber: 1,
          matchIds: expect.any(Array) as string[],
        }),
      );
    });

    it("handles missing queue message gracefully", async () => {
      vi.spyOn(discordService, "getTeamsFromQueueResult").mockRejectedValue(
        new EndUserError("Error getting teams from queue result"),
      );
      const editMessageSpyForMissingQueue = vi.spyOn(discordService, "editMessage").mockResolvedValue(apiMessage);

      await neatQueueService.handleRetry({
        errorEmbed: fakeErrorEmbed,
        guildId: "guild-123",
        message: fakeMessage,
      });

      expect(editMessageSpyForMissingQueue).toHaveBeenCalledOnce();
      expect(editMessageSpyForMissingQueue.mock.calls[0]).toMatchInlineSnapshot(`
        [
          "channel-123",
          "1314562775950954626",
          {
            "components": [],
            "embeds": [
              {
                "color": 16711680,
                "description": "Error getting teams from queue result",
                "fields": [
                  {
                    "name": "Additional Information",
                    "value": "**Channel**: <#queue-channel-456>
        **Queue**: 1
        **Started**: <t:1700000000:f>
        **Completed**: <t:1700003600:f>
        **Substitutions**: <@discord_user_01> subbed in for <@discord_user_02> on <t:1700001800:f>",
                  },
                ],
                "title": "Something went wrong",
              },
            ],
          },
        ]
      `);
    });

    it("handles non-text channel gracefully", async () => {
      vi.spyOn(discordService, "getChannel").mockResolvedValue({
        type: ChannelType.GuildVoice,
        id: "voice-channel-123",
      } as APIChannel);
      const logWarnSpy = vi.spyOn(logService, "warn");

      await neatQueueService.handleRetry({
        errorEmbed: fakeErrorEmbed,
        guildId: "guild-123",
        message: fakeMessage,
      });

      expect(logWarnSpy).toHaveBeenCalledWith("Expected channel for retry", expect.any(Map));
    });

    it("reports the Create Public Threads permission and keeps the series overview when thread creation is forbidden", async () => {
      const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      getSeriesFromDiscordQueueSpy.mockResolvedValue([match]);
      vi.spyOn(discordService, "startThreadFromMessage").mockRejectedValue(
        new DiscordError(403, { code: 50013, message: "Missing Permissions" }),
      );

      await neatQueueService.handleRetry({
        errorEmbed: fakeErrorEmbed,
        guildId: "guild-123",
        message: fakeMessage,
      });

      expect(editMessageSpy).toHaveBeenCalledTimes(2);
      const [, , failureUpdate] = Preconditions.checkExists(editMessageSpy.mock.lastCall);
      expect(failureUpdate.embeds?.length).toBeGreaterThan(1);
      expect(failureUpdate.embeds?.at(-1)?.description).toContain("**Create Public Threads**");
      expect(failureUpdate.components?.at(-1)).toEqual(expect.objectContaining({ type: ComponentType.ActionRow }));
    });

    it("keeps the retry failure update within Discord's embed limit", async () => {
      const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      getSeriesFromDiscordQueueSpy.mockResolvedValue(Array.from({ length: 100 }, () => match));
      vi.spyOn(discordService, "startThreadFromMessage").mockRejectedValue(
        new DiscordError(403, { code: 50013, message: "Missing Permissions" }),
      );

      await neatQueueService.handleRetry({
        errorEmbed: fakeErrorEmbed,
        guildId: "guild-123",
        message: fakeMessage,
      });

      const [, , failureUpdate] = Preconditions.checkExists(editMessageSpy.mock.lastCall);
      expect(failureUpdate.embeds).toHaveLength(10);
      expect(failureUpdate.embeds?.at(-1)?.description).toContain("**Create Public Threads**");
    });

    it("renames the existing thread instead of starting a new one when retrying inside a thread", async () => {
      const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      getSeriesFromDiscordQueueSpy.mockResolvedValue([match]);
      vi.spyOn(discordService, "getChannel").mockResolvedValue({
        type: ChannelType.PublicThread,
        id: "channel-123",
        name: "Queue #1 series stats",
      });
      vi.spyOn(discordService, "createMessage").mockResolvedValue(apiMessage);
      const startThreadFromMessageSpy = vi.spyOn(discordService, "startThreadFromMessage");
      const trySetThreadNameSpy = vi.spyOn(discordService, "trySetThreadName").mockResolvedValue();

      await neatQueueService.handleRetry({
        errorEmbed: fakeErrorEmbed,
        guildId: "guild-123",
        message: fakeMessage,
      });

      expect(startThreadFromMessageSpy).not.toHaveBeenCalled();
      expect(trySetThreadNameSpy).toHaveBeenCalledWith(
        "channel-123",
        expect.stringMatching(/^Queue #1 series stats \(.+\)$/) as string,
        "Queue #1 series stats",
      );
    });

    describe.each([ChannelType.GuildText, ChannelType.PublicThread])(
      "retry thread score in channel type %s",
      (type) => {
        it.each([
          { ambiguous: false, suffix: " (🦅 2:0 🐍)" },
          { ambiguous: true, suffix: "" },
        ])("uses match-derived identity and omits ambiguity: $ambiguous", async ({ ambiguous, suffix }) => {
          expect.assertions(2);
          const anchor = aMatchWithSwappableRosters({
            matchId: "retry-anchor",
            startTime: "2024-11-26T10:00:00Z",
            mapAssetId: "retry-map-1",
            team0PlayerIds: ["1", "2", "3", "4"],
            team1PlayerIds: ["5", "6", "7", "8"],
            team0Outcome: MatchOutcome.Win,
            team1Outcome: MatchOutcome.Loss,
          });
          const swapped = aMatchWithSwappableRosters({
            matchId: "retry-swapped",
            startTime: "2024-11-26T11:00:00Z",
            mapAssetId: "retry-map-2",
            team0PlayerIds: ambiguous ? ["1", "5"] : ["5", "6", "1", "9"],
            team1PlayerIds: ambiguous ? ["2", "6"] : ["2", "3", "4", "7"],
            team0Outcome: MatchOutcome.Loss,
            team1Outcome: MatchOutcome.Win,
          });
          getSeriesFromDiscordQueueSpy.mockResolvedValue([swapped, anchor]);
          vi.spyOn(discordService, "getChannel").mockResolvedValue(
            type === ChannelType.GuildText
              ? { ...textChannel, id: "channel-123" }
              : { type: ChannelType.PublicThread, id: "channel-123", name: "Old score" },
          );
          vi.spyOn(discordService, "createMessage").mockResolvedValue(apiMessage);
          const createThreadSpy = vi
            .spyOn(discordService, "startThreadFromMessage")
            .mockResolvedValue(channelThreadsResult);
          const renameSpy = vi.spyOn(discordService, "trySetThreadName").mockResolvedValue();

          await neatQueueService.handleRetry({
            errorEmbed: fakeErrorEmbed,
            guildId: "guild-123",
            message: fakeMessage,
          });

          if (type === ChannelType.GuildText) {
            expect(createThreadSpy).toHaveBeenCalledWith(
              "channel-123",
              fakeMessage.id,
              `Queue #1 series stats${suffix}`,
            );
            expect(renameSpy).not.toHaveBeenCalled();
          } else {
            expect(renameSpy).toHaveBeenCalledWith("channel-123", `Queue #1 series stats${suffix}`, "Old score");
            expect(createThreadSpy).not.toHaveBeenCalled();
          }
        });
      },
    );

    it("starts the stats thread from the clicked message when retrying from a button interaction", async () => {
      const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      getSeriesFromDiscordQueueSpy.mockResolvedValue([match]);
      vi.spyOn(discordService, "updateDeferredReply").mockResolvedValue(apiMessage);
      vi.spyOn(discordService, "createMessage").mockResolvedValue(apiMessage);
      const startThreadFromMessageSpy = vi
        .spyOn(discordService, "startThreadFromMessage")
        .mockResolvedValue(channelThreadsResult);

      await neatQueueService.handleRetry({
        errorEmbed: fakeErrorEmbed,
        guildId: "guild-123",
        interaction: fakeButtonClickInteraction,
      });

      expect(startThreadFromMessageSpy).toHaveBeenCalledWith(
        fakeButtonClickInteraction.channel.id,
        fakeButtonClickInteraction.message.id,
        expect.any(String),
      );
    });

    it("processes retry with interaction parameter instead of message", async () => {
      const fakeInteraction = {
        ...fakeBaseAPIApplicationCommandInteraction,
        channel: {
          id: "channel-123",
          type: ChannelType.GuildText,
        },
        token: "fake-interaction-token",
      } as APIApplicationCommandInteraction;

      const getSeriesFromDiscordQueueSpyForInteraction = vi.spyOn(haloService, "getSeriesFromDiscordQueue");
      const updateDeferredReplySpy = vi.spyOn(discordService, "updateDeferredReply").mockResolvedValue(apiMessage);

      await neatQueueService.handleRetry({
        errorEmbed: fakeErrorEmbed,
        guildId: "guild-123",
        interaction: fakeInteraction,
      });

      expect(getSeriesFromDiscordQueueSpyForInteraction).toHaveBeenCalled();
      expect(updateDeferredReplySpy).toHaveBeenCalledWith("fake-interaction-token", expect.any(Object));
    });

    it("updates deferred reply with error when using interaction parameter", async () => {
      const fakeInteraction = {
        ...fakeBaseAPIApplicationCommandInteraction,
        channel: {
          id: "channel-123",
          type: ChannelType.GuildText,
        },
        token: "fake-interaction-token",
      } as APIApplicationCommandInteraction;

      vi.spyOn(discordService, "getTeamsFromQueueResult").mockRejectedValue(new Error("Test error"));
      const updateDeferredReplySpy = vi.spyOn(discordService, "updateDeferredReply").mockResolvedValue(apiMessage);

      await neatQueueService.handleRetry({
        errorEmbed: fakeErrorEmbed,
        guildId: "guild-123",
        interaction: fakeInteraction,
      });

      expect(updateDeferredReplySpy).toHaveBeenCalledWith(
        "fake-interaction-token",
        expect.objectContaining<Parameters<typeof discordService.updateDeferredReply>[1]>({
          embeds: expect.arrayContaining<APIEmbed>([
            expect.objectContaining<APIEmbed>({
              title: "Something went wrong",
            }) as APIEmbed,
          ]) as APIEmbed[],
        }),
      );
    });
  });

  describe("updatePlayersEmbed", () => {
    let discordAssociationsSpy: MockInstance<typeof databaseService.getDiscordAssociations>;
    let getRankedArenaCsrsSpy: MockInstance<typeof haloService.getRankedArenaCsrs>;
    let getPlayersEsrasSpy: MockInstance<typeof haloService.getPlayersEsras>;

    beforeEach(() => {
      discordAssociationsSpy = vi
        .spyOn(databaseService, "getDiscordAssociations")
        .mockResolvedValue([aFakeDiscordAssociationsRow()]);
      getRankedArenaCsrsSpy = vi.spyOn(haloService, "getRankedArenaCsrs").mockResolvedValue(getRankedArenaCsrsData());
      getPlayersEsrasSpy = vi
        .spyOn(haloService, "getPlayersEsras")
        .mockResolvedValue(
          new Map([["0000000000001", { esra: 1350, lastRankedGamePlayed: "2026-02-15T18:30:45.000Z" }]]),
        );
    });

    it("updates the players embed when timeline and match started event exist", async () => {
      const channelId = "channel-123";
      const messageId = "message-123";
      const guildId = "guild-123";
      const timeline = [
        {
          timestamp: new Date().toISOString(),
          event: getFakeNeatQueueData("matchStarted"),
        },
      ];
      vi.spyOn(env.APP_DATA, "list").mockResolvedValue({
        keys: [{ name: `neatqueue:${guildId}:${channelId}` }],
        list_complete: true,
        cacheStatus: null,
      });
      const appDataGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      appDataGetSpy.mockResolvedValue(timeline);
      const editMessageSpy = vi.spyOn(discordService, "editMessage").mockResolvedValue(apiMessage);

      await neatQueueService.updatePlayersEmbed(guildId, channelId, messageId);

      expect(appDataGetSpy).toHaveBeenCalledOnce();
      expect(appDataGetSpy).toHaveBeenCalledWith(`neatqueue:${guildId}:${channelId}`, { type: "json" });
      expect(discordAssociationsSpy).toHaveBeenCalledOnce();
      expect(discordAssociationsSpy).toHaveBeenCalledWith(["discord_user_02", "discord_user_01"]);
      expect(getRankedArenaCsrsSpy).toHaveBeenCalledOnce();
      expect(getRankedArenaCsrsSpy).toHaveBeenCalledWith(["0000000000001"]);
      expect(getPlayersEsrasSpy).toHaveBeenCalledOnce();
      expect(getPlayersEsrasSpy).toHaveBeenCalledWith(["0000000000001"]);
      expect(editMessageSpy).toHaveBeenCalledOnce();
      expect(editMessageSpy.mock.calls[0]).toMatchInlineSnapshot(`
        [
          "channel-123",
          "message-123",
          {
            "components": [
              {
                "components": [
                  {
                    "custom_id": "btn_connect_initiate",
                    "emoji": {
                      "name": "🔗",
                    },
                    "label": "Connect my Halo account",
                    "style": 1,
                    "type": 2,
                  },
                  {
                    "custom_id": "btn_maps_initiate",
                    "emoji": {
                      "name": "🗺️",
                    },
                    "label": "Maps",
                    "style": 2,
                    "type": 2,
                  },
                ],
                "type": 1,
              },
            ],
            "embeds": [
              {
                "color": 3447003,
                "description": "-# Legend: ESRA = expected skill rank average | ATP = all time peak",
                "fields": [
                  {
                    "inline": true,
                    "name": "Player",
                    "value": "<@discord_user_02>
        <@discord_user_01>",
                  },
                  {
                    "inline": true,
                    "name": "Halo Profile",
                    "value": "*Not Connected*
        [gamertag0000000000001](https://halodatahive.com/Player/Infinite/gamertag0000000000001)",
                  },
                  {
                    "inline": true,
                    "name": "Current Rank (ESRA, ATP)",
                    "value": "*-*
        <:Diamond6:1398928201975205958>1451 (<:Diamond4:1398928145700098201>1350, <:Onyx:1398928229087182992>1565)",
                  },
                ],
                "footer": {
                  "text": "Something not right? Click the 'Connect my Halo account' button below to connect your Halo account.",
                },
                "title": "Players in queue",
              },
            ],
          },
        ]
      `);
    });

    it("logs error if no key found for channel", async () => {
      const logErrorSpy = vi.spyOn(logService, "error");
      vi.spyOn(env.APP_DATA, "list").mockResolvedValue({ keys: [], list_complete: true, cacheStatus: null });
      await neatQueueService.updatePlayersEmbed("guild-123", "channel-123", "message-123");

      expect(logErrorSpy).toHaveBeenCalledWith(expect.any(Error), expect.any(Map));
    });

    it("logs error if timeline is not an array", async () => {
      const logErrorSpy = vi.spyOn(logService, "error");
      vi.spyOn(env.APP_DATA, "list").mockResolvedValue({
        keys: [{ name: "neatqueue:guild-123:channel-123" }],
        list_complete: true,
        cacheStatus: null,
      });
      vi.spyOn(env.APP_DATA, "get").mockResolvedValue(new Map());
      await neatQueueService.updatePlayersEmbed("guild-123", "channel-123", "message-123");

      expect(logErrorSpy).toHaveBeenCalledWith(expect.any(Error), expect.any(Map));
    });

    it("logs error if no match started event found", async () => {
      const logErrorSpy = vi.spyOn(logService, "error");
      vi.spyOn(env.APP_DATA, "list").mockResolvedValue({
        keys: [{ name: "neatqueue:guild-123:channel-123" }],
        list_complete: true,
        cacheStatus: null,
      });
      vi.spyOn(env.APP_DATA, "get").mockResolvedValue(new Map([["timeline", []]]));
      await neatQueueService.updatePlayersEmbed("guild-123", "channel-123", "message-123");

      expect(logErrorSpy).toHaveBeenCalledWith(expect.any(Error), expect.any(Map));
    });

    it("fetches guild config when updating players embed", async () => {
      const guildId = "guild-123";
      const channelId = "channel-123";
      const messageId = "message-123";
      const timeline = [
        {
          timestamp: new Date().toISOString(),
          event: getFakeNeatQueueData("matchStarted"),
        },
      ];

      const getGuildConfigSpy = vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(aFakeGuildConfigRow());
      vi.spyOn(env.APP_DATA, "list").mockResolvedValue({
        keys: [{ name: `neatqueue:${guildId}:${channelId}` }],
        list_complete: true,
        cacheStatus: null,
      });
      const appDataGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      appDataGetSpy.mockResolvedValue(timeline);
      vi.spyOn(discordService, "editMessage").mockResolvedValue(apiMessage);

      await neatQueueService.updatePlayersEmbed(guildId, channelId, messageId);

      expect(getGuildConfigSpy).toHaveBeenCalledOnce();
      expect(getGuildConfigSpy).toHaveBeenCalledWith(guildId);
    });
  });

  describe("SUBSTITUTION player embed updates", () => {
    let neatQueueConfig: NeatQueueConfigRow;
    let createMessageSpy: MockInstance;
    let deleteMessageSpy: MockInstance;
    let getGuildConfigSpy: MockInstance;
    let appDataGetSpy: MockInstance;
    let appDataPutSpy: MockInstance;

    beforeEach(() => {
      neatQueueConfig = aFakeNeatQueueConfigRow();
      createMessageSpy = vi.spyOn(discordService, "createMessage").mockResolvedValue(apiMessage);
      deleteMessageSpy = vi.spyOn(discordService, "deleteMessage").mockResolvedValue();
      getGuildConfigSpy = vi.spyOn(databaseService, "getGuildConfig");
      appDataGetSpy = vi.spyOn(env.APP_DATA, "get");
      appDataPutSpy = vi.spyOn(env.APP_DATA, "put");
    });

    it("updates players embed when substitution occurs and player connections are enabled", async () => {
      const substitutionRequest = getFakeNeatQueueData("substitution");
      const matchStartedRequest = getFakeNeatQueueData("matchStarted");

      getGuildConfigSpy.mockResolvedValue(
        aFakeGuildConfigRow({
          NeatQueueInformerPlayerConnections: "Y",
        }),
      );

      const oldMessageId = "old-message-123";
      const newMessageId = "new-message-456";
      const timeline = [
        { timestamp: new Date().toISOString(), event: matchStartedRequest },
        { timestamp: new Date().toISOString(), event: substitutionRequest },
      ];

      appDataGetSpy.mockResolvedValue(
        aFakeNeatQueueStateWith({
          timeline,
          playersMessageId: oldMessageId,
        }),
      );
      appDataPutSpy.mockResolvedValue(undefined);
      createMessageSpy.mockResolvedValue({ ...apiMessage, id: newMessageId });

      const { response, jobToComplete } = neatQueueService.handleRequest(substitutionRequest, neatQueueConfig);

      expect(response.status).toBe(200);
      expect(jobToComplete).toBeDefined();

      await jobToComplete?.();

      expect(createMessageSpy).toHaveBeenCalledOnce();
      expect(deleteMessageSpy).toHaveBeenCalledOnce();
      expect(deleteMessageSpy).toHaveBeenCalledWith(
        substitutionRequest.channel,
        oldMessageId,
        "Updating players list after substitution",
      );
      expect(appDataPutSpy).toHaveBeenCalled();
      // Verify the put includes the new message ID in the state
      // Use the last call since extendTimeline also calls put
      const putCalls = appDataPutSpy.mock.calls;
      const lastPutCall = putCalls[putCalls.length - 1];
      expect(lastPutCall?.[0]).toContain("neatqueue:state:guild-1:3");
      const stateJson = lastPutCall?.[1] as string;
      const savedState = JSON.parse(stateJson) as NeatQueueState;
      expect(savedState.playersMessageId).toBe(newMessageId);
    });

    it("skips update when player connections are disabled", async () => {
      const substitutionRequest = getFakeNeatQueueData("substitution");

      getGuildConfigSpy.mockResolvedValue(
        aFakeGuildConfigRow({
          NeatQueueInformerPlayerConnections: "N",
        }),
      );

      const { jobToComplete } = neatQueueService.handleRequest(substitutionRequest, neatQueueConfig);
      await jobToComplete?.();

      expect(createMessageSpy).not.toHaveBeenCalled();
      expect(deleteMessageSpy).not.toHaveBeenCalled();
    });

    it("skips update when no message ID is stored", async () => {
      const substitutionRequest = getFakeNeatQueueData("substitution");

      getGuildConfigSpy.mockResolvedValue(
        aFakeGuildConfigRow({
          NeatQueueInformerPlayerConnections: "Y",
        }),
      );

      appDataGetSpy.mockResolvedValue(aFakeNeatQueueStateWith());

      const { jobToComplete } = neatQueueService.handleRequest(substitutionRequest, neatQueueConfig);
      await jobToComplete?.();

      expect(createMessageSpy).not.toHaveBeenCalled();
      expect(deleteMessageSpy).not.toHaveBeenCalled();
    });

    it("skips update when timeline has no MATCH_STARTED event", async () => {
      const substitutionRequest = getFakeNeatQueueData("substitution");
      const warnSpy = vi.spyOn(logService, "warn");

      getGuildConfigSpy.mockResolvedValue(
        aFakeGuildConfigRow({
          NeatQueueInformerPlayerConnections: "Y",
        }),
      );

      const oldMessageId = "old-message-123";
      const timeline = [{ timestamp: new Date().toISOString(), event: substitutionRequest }];

      appDataGetSpy.mockResolvedValue(
        aFakeNeatQueueStateWith({
          timeline,
          playersMessageId: oldMessageId,
        }),
      );

      const { jobToComplete } = neatQueueService.handleRequest(substitutionRequest, neatQueueConfig);
      await jobToComplete?.();

      expect(warnSpy).toHaveBeenCalledWith("No MATCH_STARTED event found in timeline");
      expect(createMessageSpy).not.toHaveBeenCalled();
      expect(deleteMessageSpy).not.toHaveBeenCalled();
    });

    it("continues if old message deletion fails but logs warning", async () => {
      const substitutionRequest = getFakeNeatQueueData("substitution");
      const matchStartedRequest = getFakeNeatQueueData("matchStarted");
      const warnSpy = vi.spyOn(logService, "warn");

      getGuildConfigSpy.mockResolvedValue(
        aFakeGuildConfigRow({
          NeatQueueInformerPlayerConnections: "Y",
        }),
      );

      const oldMessageId = "old-message-123";
      const newMessageId = "new-message-456";
      const timeline = [
        { timestamp: new Date().toISOString(), event: matchStartedRequest },
        { timestamp: new Date().toISOString(), event: substitutionRequest },
      ];

      appDataGetSpy.mockResolvedValue(
        aFakeNeatQueueStateWith({
          timeline,
          playersMessageId: oldMessageId,
        }),
      );
      appDataPutSpy.mockResolvedValue(undefined);
      createMessageSpy.mockResolvedValue({ ...apiMessage, id: newMessageId });
      deleteMessageSpy.mockRejectedValue(new Error("Message not found"));

      const { jobToComplete } = neatQueueService.handleRequest(substitutionRequest, neatQueueConfig);
      await jobToComplete?.();

      expect(createMessageSpy).toHaveBeenCalledOnce();
      expect(deleteMessageSpy).toHaveBeenCalledOnce();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          size: 2,
        }),
      );
    });

    it("applies multiple substitutions in correct order", async () => {
      const matchStartedRequest = getFakeNeatQueueData("matchStarted");
      const substitution1 = getFakeNeatQueueData("substitution");
      const substitution2 = {
        ...getFakeNeatQueueData("substitution"),
        player_subbed_out: substitution1.player_subbed_in,
        player_subbed_in: { ...substitution1.player_subbed_in, id: "new-player-2", name: "New Player 2" },
      };

      getGuildConfigSpy.mockResolvedValue(
        aFakeGuildConfigRow({
          NeatQueueInformerPlayerConnections: "Y",
        }),
      );

      const oldMessageId = "old-message-123";
      const newMessageId = "new-message-456";
      const timeline = [
        { timestamp: new Date().toISOString(), event: matchStartedRequest },
        { timestamp: new Date(Date.now() + 1000).toISOString(), event: substitution1 },
        { timestamp: new Date(Date.now() + 2000).toISOString(), event: substitution2 },
      ];

      appDataGetSpy.mockResolvedValue(
        aFakeNeatQueueStateWith({
          timeline,
          playersMessageId: oldMessageId,
        }),
      );
      appDataPutSpy.mockResolvedValue(undefined);
      createMessageSpy.mockResolvedValue({ ...apiMessage, id: newMessageId });

      const { jobToComplete } = neatQueueService.handleRequest(substitution2, neatQueueConfig);
      await jobToComplete?.();

      expect(createMessageSpy).toHaveBeenCalledOnce();

      const [, messageData] = createMessageSpy.mock.calls[0] as [string, { embeds: unknown[] }];
      const messageString = JSON.stringify(messageData);

      expect(messageString).toContain("new-player-2");
      expect(messageString).not.toContain(substitution1.player_subbed_out.id);
    });

    it("swaps teams without duplicating players when both substitution players are already in the match", async () => {
      const matchStartedRequest = getFakeNeatQueueData("matchStarted");
      const [firstPlayer, secondPlayer] = matchStartedRequest.players;
      const substitutionBase = getFakeNeatQueueData("substitution");
      const swap = {
        ...substitutionBase,
        player_subbed_out: { ...Preconditions.checkExists(firstPlayer), team_num: 0 },
        player_subbed_in: { ...Preconditions.checkExists(secondPlayer), team_num: 1 },
      };

      getGuildConfigSpy.mockResolvedValue(
        aFakeGuildConfigRow({
          NeatQueueInformerPlayerConnections: "Y",
        }),
      );

      appDataGetSpy.mockResolvedValue(
        aFakeNeatQueueStateWith({
          timeline: [
            { timestamp: new Date().toISOString(), event: matchStartedRequest },
            { timestamp: new Date(Date.now() + 1000).toISOString(), event: swap },
          ],
          playersMessageId: "old-message-123",
        }),
      );
      appDataPutSpy.mockResolvedValue(undefined);
      createMessageSpy.mockResolvedValue({ ...apiMessage, id: "new-message-456" });

      const { jobToComplete } = neatQueueService.handleRequest(swap, neatQueueConfig);
      await jobToComplete?.();

      expect(createMessageSpy).toHaveBeenCalledOnce();

      const [, messageData] = createMessageSpy.mock.calls[0] as [
        string,
        { embeds: { fields: { name: string; value: string }[] }[] },
      ];
      const playerField = Preconditions.checkExists(
        messageData.embeds[0]?.fields.find((field) => field.name === "Player"),
      );

      expect(playerField.value.split("\n").toSorted()).toEqual(["<@discord_user_01>", "<@discord_user_02>"]);
    });

    it("disables feature when Discord returns missing access error", async () => {
      const substitutionRequest = getFakeNeatQueueData("substitution");
      const matchStartedRequest = getFakeNeatQueueData("matchStarted");
      const updateGuildConfigSpy = vi.spyOn(databaseService, "updateGuildConfig");

      getGuildConfigSpy.mockResolvedValue(
        aFakeGuildConfigRow({
          NeatQueueInformerPlayerConnections: "Y",
        }),
      );

      const oldMessageId = "old-message-123";
      const timeline = [
        { timestamp: new Date().toISOString(), event: matchStartedRequest },
        { timestamp: new Date().toISOString(), event: substitutionRequest },
      ];

      appDataGetSpy.mockResolvedValue(
        aFakeNeatQueueStateWith({
          timeline,
          playersMessageId: oldMessageId,
        }),
      );

      const discordError = new DiscordError(403, {
        code: 50001,
        message: "Missing Access",
      });
      createMessageSpy.mockRejectedValue(discordError);

      const { jobToComplete } = neatQueueService.handleRequest(substitutionRequest, neatQueueConfig);
      await jobToComplete?.();

      expect(updateGuildConfigSpy).toHaveBeenCalledWith(substitutionRequest.guild, {
        NeatQueueInformerPlayerConnections: "N",
      });
    });

    it("stores message ID after creating new message", async () => {
      const substitutionRequest = getFakeNeatQueueData("substitution");
      const matchStartedRequest = getFakeNeatQueueData("matchStarted");

      getGuildConfigSpy.mockResolvedValue(
        aFakeGuildConfigRow({
          NeatQueueInformerPlayerConnections: "Y",
        }),
      );

      const oldMessageId = "old-message-123";
      const newMessageId = "new-message-456";
      const timeline = [
        { timestamp: new Date().toISOString(), event: matchStartedRequest },
        { timestamp: new Date().toISOString(), event: substitutionRequest },
      ];

      appDataGetSpy.mockResolvedValue(
        aFakeNeatQueueStateWith({
          timeline,
          playersMessageId: oldMessageId,
        }),
      );
      appDataPutSpy.mockResolvedValue(undefined);
      createMessageSpy.mockResolvedValue({ ...apiMessage, id: newMessageId });

      const { jobToComplete } = neatQueueService.handleRequest(substitutionRequest, neatQueueConfig);
      await jobToComplete?.();

      expect(appDataPutSpy).toHaveBeenCalled();
      // Verify the state was saved with the new message ID
      // Use the last call since extendTimeline also calls put
      const putCalls = appDataPutSpy.mock.calls;
      const lastPutCall = putCalls[putCalls.length - 1];
      expect(lastPutCall?.[0]).toContain("neatqueue:state:guild-1:3");
      const stateJson = lastPutCall?.[1] as string;
      const savedState = JSON.parse(stateJson) as NeatQueueState;
      expect(savedState.playersMessageId).toBe(newMessageId);
    });
  });

  describe("individual tracker nudge fan-out", () => {
    let neatQueueConfig: NeatQueueConfigRow;
    let nudgeTrackersSpy: MockInstance<IndividualTrackerService["nudgeTrackers"]>;

    beforeEach(() => {
      neatQueueConfig = aFakeNeatQueueConfigRow();
      nudgeTrackersSpy = vi.spyOn(individualTrackerService, "nudgeTrackers").mockResolvedValue(undefined);
    });

    it("nudges queue players when confirmed maps change after series start", async () => {
      const plannedMaps = [{ mode: "FFA Slayer", map: "Live Fire" }];
      const seriesContext: SeriesStartedPayload = {
        type: "started",
        title: "Test Server",
        subtitle: "Queue #3",
        guildIconUrl: null,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [{ discordId: "player-1", discordName: "Player", gamertag: "Tag", xboxId: "xuid-1" }],
          },
        ],
      };
      (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(aFakeNeatQueueStateWith({ seriesContext }));

      await neatQueueService.nudgePlannedMaps("guild-1", 3, plannedMaps);

      expect(nudgeTrackersSpy).toHaveBeenCalledWith(["xuid-1"], { type: "maps-updated", maps: plannedMaps });
    });

    it("excludes substituted-out players from map update nudges", async () => {
      const seriesContext: SeriesStartedPayload = {
        type: "started",
        title: "Test Server",
        subtitle: "Queue #3",
        guildIconUrl: null,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [{ discordId: "player-in", discordName: "In", gamertag: "In", xboxId: null }],
          },
        ],
      };
      const playersAssociationData = {
        "player-out": { ...createSamplePlayerAssociationData("player-out", "Out", "Out"), xboxId: "xuid-out" },
        "player-in": { ...createSamplePlayerAssociationData("player-in", "In", "In"), xboxId: "xuid-in" },
      };
      (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(
        aFakeNeatQueueStateWith({ seriesContext, playersAssociationData }),
      );

      await neatQueueService.nudgePlannedMaps("guild-1", 3, [{ mode: "Slayer", map: "Live Fire" }]);

      expect(nudgeTrackersSpy).toHaveBeenCalledWith(["xuid-in"], {
        type: "maps-updated",
        maps: [{ mode: "Slayer", map: "Live Fire" }],
      });
    });

    it("falls back to active linked Xbox identities for map update nudges", async () => {
      const seriesContext: SeriesStartedPayload = {
        type: "started",
        title: "Test Server",
        subtitle: "Queue #3",
        guildIconUrl: null,
        teams: [
          {
            id: 0,
            name: "Eagle",
            players: [{ discordId: "player-1", discordName: "Player", gamertag: "Tag", xboxId: null }],
          },
        ],
      };
      (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(
        aFakeNeatQueueStateWith({ seriesContext, playersAssociationData: {} }),
      );
      vi.spyOn(databaseService, "findLinkedIdentitiesByUserId").mockResolvedValue([
        aFakeLinkedIdentitiesRow({
          UserId: "player-1",
          Provider: "xbox",
          ProviderUserId: "xuid-linked",
          IsActive: 1,
        }),
      ]);

      await neatQueueService.nudgePlannedMaps("guild-1", 3, [{ mode: "Slayer", map: "Live Fire" }]);

      expect(nudgeTrackersSpy).toHaveBeenCalledWith(["xuid-linked"], {
        type: "maps-updated",
        maps: [{ mode: "Slayer", map: "Live Fire" }],
      });
    });

    it("does not nudge trackers for maps confirmed before the series starts", async () => {
      (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(aFakeNeatQueueStateWith());

      await neatQueueService.nudgePlannedMaps("guild-1", 3, [{ mode: "Slayer", map: "Live Fire" }]);

      expect(nudgeTrackersSpy).not.toHaveBeenCalled();
    });

    describe("TEAMS_CREATED nudge", () => {
      it("nudges all player XUIDs with series context when association data has XUIDs", async () => {
        const teamsCreatedRequest = getFakeNeatQueueData("teamsCreated");
        const plannedMaps = [{ mode: "FFA Slayer", map: "Live Fire" }];
        vi.spyOn(liveTrackerService, "getPlannedMapsForQueue").mockResolvedValue(plannedMaps);
        const playersAssociationData = {
          discord_user_01: createSamplePlayerAssociationData("discord_user_01", "soundmanD", "SoundmanD"),
          discord_user_02: createSamplePlayerAssociationData("discord_user_02", "discord_user_02", "User02"),
        };
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(
          aFakeNeatQueueStateWith({ playersAssociationData }),
        );
        vi.spyOn(env.APP_DATA, "put").mockResolvedValue();
        vi.spyOn(discordService, "getGuild").mockResolvedValue({
          ...guild,
          id: "guild-1",
          name: "Test Server",
          icon: null,
        });
        vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ NeatQueueInformerLiveTracking: "N" }),
        );

        const { jobToComplete } = neatQueueService.handleRequest(teamsCreatedRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).toHaveBeenCalledOnce();
        const [xuids, payload] = nudgeTrackersSpy.mock.calls[0] as [string[], unknown];
        expect(xuids).toHaveLength(2);
        expect(xuids).toContain("xuid_discord_user_01");
        expect(xuids).toContain("xuid_discord_user_02");
        expect(payload).toMatchObject({
          queue: { guildId: teamsCreatedRequest.guild, queueNumber: teamsCreatedRequest.match_number },
          title: "Test Server",
          plannedMaps,
          subtitle: `Queue #${teamsCreatedRequest.match_number.toString()}`,
          guildIconUrl: null,
          teams: expect.arrayContaining<SeriesTeam>([
            expect.objectContaining<Partial<SeriesTeam>>({
              players: expect.arrayContaining<SeriesPlayer>([
                expect.objectContaining<Partial<SeriesPlayer>>({
                  discordId: "discord_user_01",
                  gamertag: "SoundmanD",
                }) as SeriesPlayer,
              ]) as SeriesPlayer[],
            }) as SeriesTeam,
          ]) as SeriesTeam[],
        });
        expect(payload).toMatchObject({
          teams: [
            { id: 0, name: "Eagle" },
            { id: 1, name: "Cobra" },
          ],
        });
      });

      it("fetches association data and nudges even when queue state has no prior association data", async () => {
        const teamsCreatedRequest = getFakeNeatQueueData("teamsCreated");
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(aFakeNeatQueueStateWith());
        vi.spyOn(env.APP_DATA, "put").mockResolvedValue();
        vi.spyOn(discordService, "getGuild").mockResolvedValue({
          ...guild,
          id: "guild-1",
          name: "Test Server",
          icon: null,
        });
        vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue([
          aFakeDiscordAssociationsRow({ DiscordId: "discord_user_01", XboxId: "xuid_discord_user_01" }),
          aFakeDiscordAssociationsRow({ DiscordId: "discord_user_02", XboxId: "xuid_discord_user_02" }),
        ]);
        vi.spyOn(haloService, "getUsersByXuids").mockResolvedValue([]);
        vi.spyOn(haloService, "getRankedArenaCsrs").mockResolvedValue(new Map());
        vi.spyOn(haloService, "getPlayersEsras").mockResolvedValue(new Map());
        vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ NeatQueueInformerLiveTracking: "N" }),
        );

        const { jobToComplete } = neatQueueService.handleRequest(teamsCreatedRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).toHaveBeenCalledOnce();
        const [xuids] = nudgeTrackersSpy.mock.calls[0] as [string[], unknown];
        expect(xuids).toContain("xuid_discord_user_01");
        expect(xuids).toContain("xuid_discord_user_02");
      });

      it("still nudges resolved player XUIDs when a Halo enrichment call (rank/ESRA/gamertag) throws", async () => {
        const teamsCreatedRequest = getFakeNeatQueueData("teamsCreated");
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(aFakeNeatQueueStateWith());
        vi.spyOn(env.APP_DATA, "put").mockResolvedValue();
        vi.spyOn(discordService, "getGuild").mockResolvedValue({
          ...guild,
          id: "guild-1",
          name: "Test Server",
          icon: null,
        });
        vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue([
          aFakeDiscordAssociationsRow({ DiscordId: "discord_user_01", XboxId: "xuid_discord_user_01" }),
          aFakeDiscordAssociationsRow({ DiscordId: "discord_user_02", XboxId: "xuid_discord_user_02" }),
        ]);
        vi.spyOn(haloService, "getUsersByXuids").mockRejectedValue(new Error("Halo API rate limited"));
        vi.spyOn(haloService, "getRankedArenaCsrs").mockRejectedValue(new Error("Halo API rate limited"));
        vi.spyOn(haloService, "getPlayersEsras").mockRejectedValue(new Error("Halo API rate limited"));
        vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ NeatQueueInformerLiveTracking: "N" }),
        );

        const { jobToComplete } = neatQueueService.handleRequest(teamsCreatedRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).toHaveBeenCalledOnce();
        const [xuids] = nudgeTrackersSpy.mock.calls[0] as [string[], unknown];
        expect(xuids).toContain("xuid_discord_user_01");
        expect(xuids).toContain("xuid_discord_user_02");
      });

      it("falls back to active linked Xbox identities when player association xboxId is missing", async () => {
        const teamsCreatedRequest = getFakeNeatQueueData("teamsCreated");
        const playersAssociationData = {
          discord_user_01: {
            ...createSamplePlayerAssociationData("discord_user_01", "soundmanD", "SoundmanD"),
            xboxId: null,
          },
          discord_user_02: {
            ...createSamplePlayerAssociationData("discord_user_02", "discord_user_02", "User02"),
            xboxId: null,
          },
        };
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(
          aFakeNeatQueueStateWith({ playersAssociationData }),
        );
        vi.spyOn(env.APP_DATA, "put").mockResolvedValue();
        vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue([]);
        vi.spyOn(databaseService, "findLinkedIdentitiesByUserId").mockImplementation(async (userId) => {
          if (userId === "discord_user_01") {
            return Promise.resolve([
              aFakeLinkedIdentitiesRow({
                UserId: "discord_user_01",
                Provider: "xbox",
                ProviderUserId: "xuid_linked_01",
                IsActive: 1,
              }),
            ]);
          }

          if (userId === "discord_user_02") {
            return Promise.resolve([
              aFakeLinkedIdentitiesRow({
                UserId: "discord_user_02",
                Provider: "xbox",
                ProviderUserId: "xuid_linked_02",
                IsActive: 1,
              }),
            ]);
          }

          return Promise.resolve([]);
        });
        vi.spyOn(haloService, "getUsersByXuids").mockResolvedValue([]);
        vi.spyOn(haloService, "getRankedArenaCsrs").mockResolvedValue(new Map());
        vi.spyOn(haloService, "getPlayersEsras").mockResolvedValue(new Map());
        vi.spyOn(discordService, "getGuild").mockResolvedValue({
          ...guild,
          id: "guild-1",
          name: "Test Server",
          icon: null,
        });
        vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ NeatQueueInformerLiveTracking: "N" }),
        );

        const { jobToComplete } = neatQueueService.handleRequest(teamsCreatedRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).toHaveBeenCalledOnce();
        const [xuids] = nudgeTrackersSpy.mock.calls[0] as [string[], unknown];
        expect(xuids).toContain("xuid_linked_01");
        expect(xuids).toContain("xuid_linked_02");
      });

      it("uses guild display name for title even when explicit team names are set", async () => {
        const teamsCreatedRequest = getFakeNeatQueueData("teamsCreated");
        const expectedSearchStartTime = new Date(
          teamsCreatedRequest.teams[0]?.[0]?.timestamp ?? "2026-01-01T00:00:00.000Z",
        ).toISOString();
        const team0Player = teamsCreatedRequest.teams[0]?.[0];
        const team1Player = teamsCreatedRequest.teams[1]?.[0];
        if (team0Player != null) {
          team0Player.team_name = "Eagles";
        }
        if (team1Player != null) {
          team1Player.team_name = "Cobras";
        }
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(aFakeNeatQueueStateWith());
        vi.spyOn(env.APP_DATA, "put").mockResolvedValue();
        vi.spyOn(discordService, "getGuild").mockResolvedValue({
          ...guild,
          id: "guild-1",
          name: "Test Server",
          icon: null,
        });
        vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ NeatQueueInformerLiveTracking: "N" }),
        );

        const { jobToComplete } = neatQueueService.handleRequest(teamsCreatedRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).toHaveBeenCalledOnce();
        const [, payload] = nudgeTrackersSpy.mock.calls[0] as [string[], SeriesStartedPayload];
        expect(payload.title).toBe("Test Server");
        expect(payload.startedAt).toBe(new Date(now).toISOString());
        expect(payload.searchStartTime).toBe(expectedSearchStartTime);
      });

      it("uses earliest valid player timestamp as searchStartTime when earlier entries are invalid", async () => {
        vi.setSystemTime(new Date("2026-07-17T10:00:00.000Z"));

        const teamsCreatedRequest = getFakeNeatQueueData("teamsCreated");
        const [firstTeam, secondTeam] = teamsCreatedRequest.teams;
        if (firstTeam?.[0] == null || secondTeam?.[0] == null) {
          throw new Error("Expected fake teamsCreated payload to include at least 2 players");
        }

        firstTeam[0].timestamp = "not-a-date";
        secondTeam[0].timestamp = "2026-07-17T09:58:00.000Z";

        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(aFakeNeatQueueStateWith());
        vi.spyOn(env.APP_DATA, "put").mockResolvedValue();
        vi.spyOn(discordService, "getGuild").mockResolvedValue({
          ...guild,
          id: "guild-1",
          name: "Test Server",
          icon: null,
        });
        vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ NeatQueueInformerLiveTracking: "N" }),
        );

        const { jobToComplete } = neatQueueService.handleRequest(teamsCreatedRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).toHaveBeenCalledOnce();
        const [, payload] = nudgeTrackersSpy.mock.calls[0] as [string[], SeriesStartedPayload];
        expect(payload.startedAt).toBe("2026-07-17T10:00:00.000Z");
        expect(payload.searchStartTime).toBe("2026-07-17T09:58:00.000Z");
      });

      it("omits searchStartTime when no player timestamps are valid", async () => {
        const teamsCreatedRequest = getFakeNeatQueueData("teamsCreated");
        for (const team of teamsCreatedRequest.teams) {
          for (const player of team) {
            player.timestamp = "not-a-date";
          }
        }

        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(aFakeNeatQueueStateWith());
        vi.spyOn(env.APP_DATA, "put").mockResolvedValue();
        vi.spyOn(discordService, "getGuild").mockResolvedValue({
          ...guild,
          id: "guild-1",
          name: "Test Server",
          icon: null,
        });
        vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ NeatQueueInformerLiveTracking: "N" }),
        );

        const { jobToComplete } = neatQueueService.handleRequest(teamsCreatedRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).toHaveBeenCalledOnce();
        const [, payload] = nudgeTrackersSpy.mock.calls[0] as [string[], SeriesStartedPayload];
        expect(payload.searchStartTime).toBeUndefined();
        expect(payload.startedAt).toBe(new Date(now).toISOString());
      });

      it("uses guild ID as title fallback when getGuild fails and team names are unavailable", async () => {
        const teamsCreatedRequest = getFakeNeatQueueData("teamsCreated");
        teamsCreatedRequest.teams = [];
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(aFakeNeatQueueStateWith());
        vi.spyOn(env.APP_DATA, "put").mockResolvedValue();
        vi.spyOn(discordService, "getGuild").mockRejectedValue(new Error("Discord API error"));
        vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ NeatQueueInformerLiveTracking: "N" }),
        );

        const { jobToComplete } = neatQueueService.handleRequest(teamsCreatedRequest, neatQueueConfig);
        await expect(jobToComplete?.()).resolves.toBeUndefined();
        expect(nudgeTrackersSpy).toHaveBeenCalledOnce();
        const [, payload] = nudgeTrackersSpy.mock.calls[0] as [string[], SeriesStartedPayload];
        expect(payload.title).toBe(teamsCreatedRequest.guild);
        expect(payload.guildIconUrl).toBeNull();
      });
    });

    describe("SUBSTITUTION nudge", () => {
      it("nudges sub-out with null and sub-in with updated context when seriesContext exists", async () => {
        const substitutionRequest = getFakeNeatQueueData("substitution");
        const seriesContext = {
          type: "started" as const,
          title: "Test Server",
          subtitle: "Queue #3",
          guildIconUrl: null,
          plannedMaps: [{ mode: "Slayer", map: "Live Fire" }],
          teams: [
            {
              id: 0,
              name: "Team 1",
              players: [
                {
                  discordId: "discord_user_01",
                  discordName: "soundmanD",
                  gamertag: "SoundmanD",
                  xboxId: "xuid_discord_user_01",
                },
              ],
            },
          ],
        };
        const playersAssociationData = {
          discord_user_01: createSamplePlayerAssociationData("discord_user_01", "soundmanD", "SoundmanD"),
          discord_user_03: {
            ...createSamplePlayerAssociationData("discord_user_03", "newPlayer", "NewPlayer"),
            xboxId: null,
          },
        };
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(
          aFakeNeatQueueStateWith({ seriesContext, playersAssociationData }),
        );
        vi.spyOn(env.APP_DATA, "put").mockResolvedValue();
        vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue([
          aFakeDiscordAssociationsRow({ DiscordId: "discord_user_03" }),
        ]);
        vi.spyOn(databaseService, "findLinkedIdentitiesByUserId").mockResolvedValue([
          aFakeLinkedIdentitiesRow({
            UserId: "discord_user_03",
            Provider: "xbox",
            ProviderUserId: "xuid_linked_03",
            IsActive: 1,
          }),
        ]);
        vi.spyOn(haloService, "getUsersByXuids").mockResolvedValue([]);
        vi.spyOn(haloService, "getRankedArenaCsrs").mockResolvedValue(new Map());
        vi.spyOn(haloService, "getPlayersEsras").mockResolvedValue(new Map());
        vi.spyOn(liveTrackerService, "getTrackerStatus").mockResolvedValue({
          state: aFakeLiveTrackerStateWith({ status: "active" }),
        });
        vi.spyOn(liveTrackerService, "recordSubstitution").mockResolvedValue({
          success: true,
          substitution: { playerOutId: "discord_user_01", playerInId: "discord_user_03", teamIndex: 0 },
        });
        vi.spyOn(liveTrackerService, "getPlannedMapsForQueue").mockResolvedValue([
          { mode: "Strongholds", map: "Recharge" },
        ]);
        vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ NeatQueueInformerPlayerConnections: "N" }),
        );

        const { jobToComplete } = neatQueueService.handleRequest(substitutionRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).toHaveBeenCalledTimes(2);
        const [xuids, payload] = nudgeTrackersSpy.mock.calls[0] as [string[], unknown];
        expect(xuids).toContain("xuid_discord_user_01");
        expect(xuids).not.toContain("xuid_discord_user_03");
        const playerInXuid = xuids.find((xuid) => xuid !== "xuid_discord_user_01");
        expect(playerInXuid).toBeDefined();
        expect(payload).toMatchObject({
          type: "substituted",
          teamId: 0,
          playerOut: expect.objectContaining({ discordId: "discord_user_01" }) as SeriesPlayer,
          playerIn: expect.objectContaining({ discordId: "discord_user_03" }) as SeriesPlayer,
        });
        expect(nudgeTrackersSpy.mock.calls[1]).toEqual([
          [playerInXuid],
          { type: "maps-updated", maps: [{ mode: "Strongholds", map: "Recharge" }] },
        ]);
      });

      it("nudges even when live tracker is not active", async () => {
        const substitutionRequest = getFakeNeatQueueData("substitution");
        const seriesContext = {
          type: "started" as const,
          title: "Test Server",
          subtitle: "Queue #3",
          guildIconUrl: null,
          teams: [
            {
              id: 0,
              name: "Team 1",
              players: [
                {
                  discordId: "discord_user_01",
                  discordName: "soundmanD",
                  gamertag: "SoundmanD",
                  xboxId: "xuid_discord_user_01",
                },
              ],
            },
          ],
        };
        const playersAssociationData = {
          discord_user_01: createSamplePlayerAssociationData("discord_user_01", "soundmanD", "SoundmanD"),
          discord_user_03: createSamplePlayerAssociationData("discord_user_03", "newPlayer", "NewPlayer"),
        };
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(
          aFakeNeatQueueStateWith({ seriesContext, playersAssociationData }),
        );
        vi.spyOn(env.APP_DATA, "put").mockResolvedValue();
        vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue([
          aFakeDiscordAssociationsRow({ DiscordId: "discord_user_03", XboxId: "xuid_discord_user_03" }),
        ]);
        vi.spyOn(haloService, "getUsersByXuids").mockResolvedValue([]);
        vi.spyOn(haloService, "getRankedArenaCsrs").mockResolvedValue(new Map());
        vi.spyOn(haloService, "getPlayersEsras").mockResolvedValue(new Map());
        vi.spyOn(liveTrackerService, "getTrackerStatus").mockResolvedValue({
          state: aFakeLiveTrackerStateWith({ status: "stopped" }),
        });
        vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ NeatQueueInformerPlayerConnections: "N" }),
        );

        const { jobToComplete } = neatQueueService.handleRequest(substitutionRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).toHaveBeenCalledOnce();
        const [xuids, payload] = nudgeTrackersSpy.mock.calls[0] as [string[], unknown];
        expect(xuids).toContain("xuid_discord_user_01");
        expect(xuids).toContain("xuid_discord_user_03");
        expect(payload).toMatchObject({ type: "substituted" });
      });

      it("collects XUIDs from series players when association data is missing", async () => {
        const substitutionRequest = getFakeNeatQueueData("substitution");
        const seriesContext = {
          type: "started" as const,
          title: "Test Server",
          subtitle: "Queue #3",
          guildIconUrl: null,
          teams: [
            {
              id: 0,
              name: "Team 1",
              players: [
                {
                  discordId: "discord_user_01",
                  discordName: "soundmanD",
                  gamertag: "SoundmanD",
                  xboxId: "xuid_discord_user_01",
                },
              ],
            },
          ],
        };
        const playersAssociationData = {
          discord_user_03: createSamplePlayerAssociationData("discord_user_03", "newPlayer", "NewPlayer"),
        };

        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(
          aFakeNeatQueueStateWith({ seriesContext, playersAssociationData }),
        );
        vi.spyOn(env.APP_DATA, "put").mockResolvedValue();
        vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue([
          aFakeDiscordAssociationsRow({ DiscordId: "discord_user_03", XboxId: "xuid_discord_user_03" }),
        ]);
        vi.spyOn(haloService, "getUsersByXuids").mockResolvedValue([]);
        vi.spyOn(haloService, "getRankedArenaCsrs").mockResolvedValue(new Map());
        vi.spyOn(haloService, "getPlayersEsras").mockResolvedValue(new Map());
        vi.spyOn(liveTrackerService, "getTrackerStatus").mockResolvedValue({
          state: aFakeLiveTrackerStateWith({ status: "stopped" }),
        });
        vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ NeatQueueInformerPlayerConnections: "N" }),
        );

        const { jobToComplete } = neatQueueService.handleRequest(substitutionRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).toHaveBeenCalledOnce();
        const [xuids] = nudgeTrackersSpy.mock.calls[0] as [string[], unknown];
        expect(xuids).toContain("xuid_discord_user_01");
        expect(xuids).toContain("xuid_discord_user_03");
      });

      it("skips nudge when seriesContext is not set", async () => {
        const substitutionRequest = getFakeNeatQueueData("substitution");
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(aFakeNeatQueueStateWith());
        vi.spyOn(env.APP_DATA, "put").mockResolvedValue();
        vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue([]);
        vi.spyOn(haloService, "getUsersByXuids").mockResolvedValue([]);
        vi.spyOn(haloService, "getRankedArenaCsrs").mockResolvedValue(new Map());
        vi.spyOn(haloService, "getPlayersEsras").mockResolvedValue(new Map());
        vi.spyOn(liveTrackerService, "getTrackerStatus").mockResolvedValue({
          state: aFakeLiveTrackerStateWith({ status: "active" }),
        });
        vi.spyOn(liveTrackerService, "recordSubstitution").mockResolvedValue({
          success: true,
          substitution: { playerOutId: "discord_user_01", playerInId: "discord_user_03", teamIndex: 0 },
        });
        vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(
          aFakeGuildConfigRow({ NeatQueueInformerPlayerConnections: "N" }),
        );

        const { jobToComplete } = neatQueueService.handleRequest(substitutionRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).not.toHaveBeenCalled();
      });
    });

    describe("MATCH_COMPLETED nudge", () => {
      const anEndedPayload = (
        request: NeatQueueMatchCompletedRequest,
        matchIds: string[] = [],
      ): SeriesEndedPayload => ({
        type: "ended",
        queue: { guildId: neatQueueConfig.GuildId, queueNumber: request.match_number },
        matchIds,
      });

      it("nudges all player XUIDs with null payload on match completion", async () => {
        const matchCompletedRequest = getFakeNeatQueueData("matchCompleted");
        const playersAssociationData = {
          discord_user_01: createSamplePlayerAssociationData("discord_user_01", "soundmanD", "SoundmanD"),
          discord_user_02: createSamplePlayerAssociationData("discord_user_02", "discord_user_02", "User02"),
        };
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(
          aFakeNeatQueueStateWith({
            playersAssociationData,
            timeline: [{ timestamp: new Date().toISOString(), event: getFakeNeatQueueData("teamsCreated") }],
          }),
        );
        vi.spyOn(env.APP_DATA, "delete").mockResolvedValue();
        vi.spyOn(liveTrackerService, "getTrackerStatus").mockResolvedValue({
          state: aFakeLiveTrackerStateWith({ status: "stopped" }),
        });
        vi.spyOn(haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(haloService, "updateDiscordAssociations").mockResolvedValue();
        vi.spyOn(discordService, "getTeamsFromQueueResult").mockResolvedValue(discordNeatQueueData);
        vi.spyOn(discordService, "getUsers").mockResolvedValue([guildMember]);

        const { jobToComplete } = neatQueueService.handleRequest(matchCompletedRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).toHaveBeenCalledOnce();
        const [xuids, payload] = nudgeTrackersSpy.mock.calls[0] as [string[], { type: "ended" }];
        expect(xuids).toHaveLength(2);
        expect(xuids).toContain("xuid_discord_user_01");
        expect(xuids).toContain("xuid_discord_user_02");
        expect(payload).toEqual(anEndedPayload(matchCompletedRequest));
      });

      it("nudges trackers with the resolved series match ids even when posting series data fails", async () => {
        const matchCompletedRequest = getFakeNeatQueueData("matchCompleted");
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(aFakeNeatQueueStateWith());
        const cleanupError = new Error("timeline cleanup failed");
        vi.spyOn(env.APP_DATA, "delete").mockRejectedValue(cleanupError);
        const cleanupWarningSpy = vi.spyOn(logService, "warn");
        const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
        const liveTrackerState = aFakeLiveTrackerStateWith({ status: "active", matchIds: [match.MatchId] });
        vi.spyOn(liveTrackerService, "getTrackerStatus").mockResolvedValue({ state: liveTrackerState });
        vi.spyOn(liveTrackerService, "refreshTracker").mockResolvedValue({ success: true, state: liveTrackerState });
        vi.spyOn(liveTrackerService, "getSeriesData").mockResolvedValue({
          seriesId: { guildId: "fake-guild-id", queueNumber: 1 },
          teams: [],
          seriesScore: "0:0",
          matchIds: [match.MatchId],
          discoveredMatches: {},
          rawMatches: [match],
          playersAssociationData: {},
          substitutions: [],
          startTime: new Date().toISOString(),
          lastUpdateTime: new Date().toISOString(),
        });
        vi.spyOn(haloService, "updateDiscordAssociations").mockResolvedValue();
        vi.spyOn(discordService, "getTeamsFromQueueResult").mockResolvedValue(discordNeatQueueData);
        vi.spyOn(discordService, "getUsers").mockResolvedValue([guildMember]);
        vi.spyOn(discordService, "getGuildPreferredLocale").mockRejectedValue(new Error("discord unavailable"));

        const { jobToComplete } = neatQueueService.handleRequest(matchCompletedRequest, neatQueueConfig);
        await expect(jobToComplete?.()).rejects.toThrow("discord unavailable");

        expect(nudgeTrackersSpy).toHaveBeenCalledWith([], anEndedPayload(matchCompletedRequest, [match.MatchId]));
        expect(cleanupWarningSpy).toHaveBeenCalledWith(cleanupError, expect.any(Map));
      });

      it("runs cleanup when series resolution and error posting both fail", async () => {
        const matchCompletedRequest = getFakeNeatQueueData("matchCompleted");
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(aFakeNeatQueueStateWith());
        const appDataDeleteSpy = vi.spyOn(env.APP_DATA, "delete").mockResolvedValue();
        const resolutionError = new Error("series resolution failed");
        vi.spyOn(liveTrackerService, "getTrackerStatus").mockRejectedValue(resolutionError);
        const errorPostingError = new Error("error posting failed");
        vi.spyOn(discordService, "getTeamsFromQueueResult").mockResolvedValue(discordNeatQueueData);
        vi.spyOn(discordService, "getTimestamp").mockImplementation(() => {
          throw errorPostingError;
        });
        vi.spyOn(haloService, "updateDiscordAssociations").mockResolvedValue();

        const { jobToComplete } = neatQueueService.handleRequest(matchCompletedRequest, neatQueueConfig);
        await expect(jobToComplete?.()).rejects.toThrow("error posting failed");

        expect(appDataDeleteSpy).toHaveBeenCalled();
        expect(nudgeTrackersSpy).toHaveBeenCalledWith([], anEndedPayload(matchCompletedRequest));
      });

      it("nudges with empty array when no players have XUIDs", async () => {
        const matchCompletedRequest = getFakeNeatQueueData("matchCompleted");
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(aFakeNeatQueueStateWith());
        vi.spyOn(env.APP_DATA, "delete").mockResolvedValue();
        vi.spyOn(liveTrackerService, "getTrackerStatus").mockResolvedValue({
          state: aFakeLiveTrackerStateWith({ status: "stopped" }),
        });
        vi.spyOn(haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(haloService, "updateDiscordAssociations").mockResolvedValue();
        vi.spyOn(discordService, "getTeamsFromQueueResult").mockResolvedValue(discordNeatQueueData);
        vi.spyOn(discordService, "getUsers").mockResolvedValue([guildMember]);

        const { jobToComplete } = neatQueueService.handleRequest(matchCompletedRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).toHaveBeenCalledOnce();
        expect(nudgeTrackersSpy).toHaveBeenCalledWith([], anEndedPayload(matchCompletedRequest));
      });

      it("falls back to active linked Xbox identities when completion association xboxId is missing", async () => {
        const matchCompletedRequest = getFakeNeatQueueData("matchCompleted");
        const playersAssociationData = {
          discord_user_01: {
            ...createSamplePlayerAssociationData("discord_user_01", "soundmanD", "SoundmanD"),
            xboxId: null,
          },
          discord_user_02: {
            ...createSamplePlayerAssociationData("discord_user_02", "discord_user_02", "User02"),
            xboxId: null,
          },
        };
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(
          aFakeNeatQueueStateWith({
            playersAssociationData,
            timeline: [{ timestamp: new Date().toISOString(), event: getFakeNeatQueueData("teamsCreated") }],
          }),
        );
        vi.spyOn(env.APP_DATA, "delete").mockResolvedValue();
        vi.spyOn(databaseService, "findLinkedIdentitiesByUserId").mockImplementation(async (userId) => {
          if (userId === "discord_user_01") {
            return Promise.resolve([
              aFakeLinkedIdentitiesRow({
                UserId: "discord_user_01",
                Provider: "xbox",
                ProviderUserId: "xuid_linked_01",
                IsActive: 1,
              }),
            ]);
          }

          if (userId === "discord_user_02") {
            return Promise.resolve([
              aFakeLinkedIdentitiesRow({
                UserId: "discord_user_02",
                Provider: "xbox",
                ProviderUserId: "xuid_linked_02",
                IsActive: 1,
              }),
            ]);
          }

          return Promise.resolve([]);
        });
        vi.spyOn(liveTrackerService, "getTrackerStatus").mockResolvedValue({
          state: aFakeLiveTrackerStateWith({ status: "stopped" }),
        });
        vi.spyOn(haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(haloService, "updateDiscordAssociations").mockResolvedValue();
        vi.spyOn(discordService, "getTeamsFromQueueResult").mockResolvedValue(discordNeatQueueData);
        vi.spyOn(discordService, "getUsers").mockResolvedValue([guildMember]);

        const { jobToComplete } = neatQueueService.handleRequest(matchCompletedRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).toHaveBeenCalledOnce();
        const [xuids, payload] = nudgeTrackersSpy.mock.calls[0] as [string[], { type: "ended" }];
        expect(xuids).toContain("xuid_linked_01");
        expect(xuids).toContain("xuid_linked_02");
        expect(payload).toEqual(anEndedPayload(matchCompletedRequest));
      });

      it("continues match completion cleanup when one fallback linked identity lookup fails", async () => {
        const matchCompletedRequest = getFakeNeatQueueData("matchCompleted");
        const playersAssociationData = {
          discord_user_01: {
            ...createSamplePlayerAssociationData("discord_user_01", "soundmanD", "SoundmanD"),
            xboxId: null,
          },
          discord_user_02: {
            ...createSamplePlayerAssociationData("discord_user_02", "discord_user_02", "User02"),
            xboxId: null,
          },
        };
        (vi.spyOn(env.APP_DATA, "get") as MockInstance).mockResolvedValue(
          aFakeNeatQueueStateWith({
            playersAssociationData,
            timeline: [{ timestamp: new Date().toISOString(), event: getFakeNeatQueueData("teamsCreated") }],
          }),
        );
        const appDataDeleteSpy = vi.spyOn(env.APP_DATA, "delete").mockResolvedValue();
        const haloUpdateDiscordAssociationsSpy = vi.spyOn(haloService, "updateDiscordAssociations").mockResolvedValue();
        const logWarnSpy = vi.spyOn(logService, "warn");
        vi.spyOn(databaseService, "findLinkedIdentitiesByUserId").mockImplementation(async (userId) => {
          if (userId === "discord_user_01") {
            throw new Error("temporary d1 error");
          }

          if (userId === "discord_user_02") {
            return Promise.resolve([
              aFakeLinkedIdentitiesRow({
                UserId: "discord_user_02",
                Provider: "xbox",
                ProviderUserId: "xuid_linked_02",
                IsActive: 1,
              }),
            ]);
          }

          return Promise.resolve([]);
        });
        vi.spyOn(liveTrackerService, "getTrackerStatus").mockResolvedValue({
          state: aFakeLiveTrackerStateWith({ status: "stopped" }),
        });
        vi.spyOn(haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);
        vi.spyOn(discordService, "getTeamsFromQueueResult").mockResolvedValue(discordNeatQueueData);
        vi.spyOn(discordService, "getUsers").mockResolvedValue([guildMember]);

        const { jobToComplete } = neatQueueService.handleRequest(matchCompletedRequest, neatQueueConfig);
        await jobToComplete?.();

        expect(nudgeTrackersSpy).toHaveBeenCalledOnce();
        expect(nudgeTrackersSpy).toHaveBeenCalledWith(["xuid_linked_02"], anEndedPayload(matchCompletedRequest));
        expect(haloUpdateDiscordAssociationsSpy).toHaveBeenCalledOnce();
        expect(appDataDeleteSpy).toHaveBeenCalledOnce();
        expect(logWarnSpy).toHaveBeenCalledWith(
          "Failed to resolve fallback Xbox identity for player, continuing without fallback XUID",
          expect.any(Map),
        );
      });
    });
  });
});

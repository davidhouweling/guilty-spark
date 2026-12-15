import type { MockInstance } from "vitest";
import { describe, beforeEach, vi, it, expect } from "vitest";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import type { LiveTrackerStartResponse } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/lifecycle";
import type {
  LiveTrackerStatusResponse,
  LiveTrackerSubstitutionResponse,
  LiveTrackerRefreshResponse,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/management";
import { NeatQueueService } from "../neatqueue";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import {
  aFakeDatabaseServiceWith,
  aFakeGuildConfigRow,
  aFakeNeatQueueConfigRow,
} from "../../database/fakes/database.fake";
import { getFakeNeatQueueData, aFakeNeatQueueStateWith, createSamplePlayerAssociationData } from "../fakes/data";

import type { DatabaseService } from "../../database/database";
import type { LogService } from "../../log/types";
import type { DiscordService } from "../../discord/discord";
import type { HaloService } from "../../halo/halo";
import { aFakeLogServiceWith } from "../../log/fakes/log.fake";
import { aFakeDiscordServiceWith } from "../../discord/fakes/discord.fake";
import { guild, textChannel, guildMember } from "../../discord/fakes/data";
import { aFakeHaloServiceWith } from "../../halo/fakes/halo.fake";
import { aFakeLeaderboardServiceWith } from "../../leaderboard/fakes/leaderboard.fake";
import { noMatchesInDateRangeError } from "../../halo/types";
import { getMatchStats } from "../../halo/fakes/data";
import { aFakeLiveTrackerServiceWith } from "../../live-tracker/fakes/live-tracker.fake";
import type { LiveTrackerService } from "../../live-tracker/live-tracker";
import { aFakeIndividualTrackerServiceWith } from "../../individual-tracker/fakes/individual-tracker.fake";
import type {
  NeatQueueMatchCompletedRequest,
  NeatQueueSubstitutionRequest,
  NeatQueueTeamsCreatedRequest,
} from "../types";
import { aFakeLiveTrackerStateWith } from "../../../durable-objects/live-tracker/fakes/live-tracker-do.fake";

describe("NeatQueueService Live Tracker Integration", () => {
  // align this with time just after ctf.json match completed
  const now = new Date("2024-11-26T10:48:00.000Z").getTime();

  let env: Env;
  let logService: LogService;
  let databaseService: DatabaseService;
  let discordService: DiscordService;
  let haloService: HaloService;
  let leaderboardService: ReturnType<typeof aFakeLeaderboardServiceWith>;
  let liveTrackerService: LiveTrackerService;
  let neatQueueService: NeatQueueService;

  let startTrackerSpy: MockInstance<LiveTrackerService["startTracker"]>;
  let getTrackerStatusSpy: MockInstance<LiveTrackerService["getTrackerStatus"]>;
  let recordSubstitutionSpy: MockInstance<LiveTrackerService["recordSubstitution"]>;
  let stopTrackerSpy: MockInstance<LiveTrackerService["stopTracker"]>;
  let getGuildConfigSpy: MockInstance<DatabaseService["getGuildConfig"]>;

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

    neatQueueService = new NeatQueueService({
      env,
      logService,
      databaseService,
      discordService,
      haloService,
      leaderboardService,
      liveTrackerService,
      individualTrackerService: aFakeIndividualTrackerServiceWith(),
    });

    // Mock LiveTrackerService methods
    startTrackerSpy = vi.spyOn(liveTrackerService, "startTracker");
    getTrackerStatusSpy = vi.spyOn(liveTrackerService, "getTrackerStatus");
    recordSubstitutionSpy = vi.spyOn(liveTrackerService, "recordSubstitution");
    stopTrackerSpy = vi.spyOn(liveTrackerService, "stopTracker");

    getGuildConfigSpy = vi.spyOn(databaseService, "getGuildConfig").mockResolvedValue(
      aFakeGuildConfigRow({
        NeatQueueInformerLiveTracking: "Y",
      }),
    );

    // Mock Discord service for permission checks
    vi.spyOn(discordService, "getGuild").mockResolvedValue(guild);
    vi.spyOn(discordService, "getChannel").mockResolvedValue(textChannel);
    vi.spyOn(discordService, "getGuildMember").mockResolvedValue(guildMember);
    vi.spyOn(discordService, "hasPermissions").mockReturnValue({
      hasAll: true,
      missing: [],
    });
  });

  describe("TEAMS_CREATED event", () => {
    const mockRequest = getFakeNeatQueueData("teamsCreated");
    const callTeamsCreatedJob = async (
      request: NeatQueueTeamsCreatedRequest,
      neatQueueConfig = aFakeNeatQueueConfigRow(),
    ): Promise<void> => {
      const { jobToComplete } = neatQueueService.handleRequest(request, neatQueueConfig);
      return jobToComplete?.();
    };

    it("starts live tracking when enabled in guild config", async () => {
      const mockStartResponse: LiveTrackerStartResponse = {
        success: true,
        state: {
          userId: "DISCORD_APP_ID",
          guildId: mockRequest.guild,
          channelId: mockRequest.channel,
          queueNumber: mockRequest.match_number,
          isPaused: false,
          status: "active",
          startTime: "2024-11-26T10:48:00.000Z",
          lastUpdateTime: "2024-11-26T10:48:00.000Z",
          searchStartTime: "2024-11-26T10:48:00.000Z",
          checkCount: 0,
          players: {},
          teams: [],
          substitutions: [],
          errorState: {
            consecutiveErrors: 0,
            backoffMinutes: 1,
            lastSuccessTime: "2024-11-26T10:48:00.000Z",
          },
          discoveredMatches: {},
          matchIds: [],
          seriesScore: "D83eDd85 0:0 D83dDc0d",
          lastMessageState: {
            matchCount: 0,
            substitutionCount: 0,
          },
          playersAssociationData: {},
        },
      };

      startTrackerSpy.mockResolvedValue(mockStartResponse);

      await callTeamsCreatedJob(mockRequest);

      expect(getGuildConfigSpy).toHaveBeenCalledWith(mockRequest.guild);
      expect(startTrackerSpy).toHaveBeenCalledWith({
        userId: "DISCORD_APP_ID",
        guildId: mockRequest.guild,
        channelId: mockRequest.channel,
        queueNumber: mockRequest.match_number,
        players: {
          discord_user_01: guildMember,
        },
        teams: [
          {
            name: "",
            playerIds: ["discord_user_01"],
          },
          {
            name: "",
            playerIds: ["discord_user_02"],
          },
        ],
        queueStartTime: "2024-11-26T10:48:00.000Z",
        playersAssociationData: {},
      });
    });

    it("fetches player association data from KV and passes it to startTracker", async () => {
      const playerData = {
        discord_user_01: createSamplePlayerAssociationData("discord_user_01", "TestPlayer1", "Gamertag1"),
      };

      const queueState = aFakeNeatQueueStateWith({
        playersAssociationData: playerData,
      });

      // Mock KV to return queue state with player data (as parsed JSON)
      const kvGetSpy = vi.spyOn(env.APP_DATA, "get").mockImplementation(() => queueState as never);

      const mockStartResponse: LiveTrackerStartResponse = {
        success: true,
        state: aFakeLiveTrackerStateWith({
          playersAssociationData: playerData,
        }),
      };

      startTrackerSpy.mockResolvedValue(mockStartResponse);

      await callTeamsCreatedJob(mockRequest);

      // Verify KV was read to fetch player data
      expect(kvGetSpy).toHaveBeenCalledWith(
        `neatqueue:state:${mockRequest.guild}:${mockRequest.match_number.toString()}`,
        { type: "json" },
      );

      // Verify player data was passed to startTracker
      expect(startTrackerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          playersAssociationData: playerData,
        }),
      );
    });

    it("does not start live tracking when disabled in guild config", async () => {
      getGuildConfigSpy.mockResolvedValue(
        aFakeGuildConfigRow({
          NeatQueueInformerLiveTracking: "N",
        }),
      );

      await callTeamsCreatedJob(mockRequest);

      expect(getGuildConfigSpy).toHaveBeenCalledWith(mockRequest.guild);
      expect(startTrackerSpy).not.toHaveBeenCalled();
    });

    it("handles missing guild config gracefully", async () => {
      const mockGuildConfig = aFakeGuildConfigRow({
        NeatQueueInformerLiveTracking: "N",
      });
      getGuildConfigSpy.mockResolvedValue(mockGuildConfig);

      await callTeamsCreatedJob(mockRequest);

      expect(getGuildConfigSpy).toHaveBeenCalledWith(mockRequest.guild);
      expect(startTrackerSpy).not.toHaveBeenCalled();
    });

    it("logs errors when live tracking fails to start", async () => {
      const logWarnSpy = vi.spyOn(logService, "warn");
      startTrackerSpy.mockRejectedValue(new Error("LiveTracker start failed"));

      await callTeamsCreatedJob(mockRequest);

      expect(logWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to auto-start live tracking"),
        expect.any(Map),
      );
    });

    it("continues normal operation if live tracking fails", async () => {
      startTrackerSpy.mockRejectedValue(new Error("LiveTracker start failed"));

      // Should not throw error, just log it
      await expect(callTeamsCreatedJob(mockRequest)).resolves.toBeUndefined();
    });

    it("generates consistent DO IDs for same guild/channel/queue", async () => {
      const mockStartResponse: LiveTrackerStartResponse = {
        success: true,
        state: aFakeLiveTrackerStateWith(),
      };
      startTrackerSpy.mockResolvedValue(mockStartResponse);

      const testRequest = getFakeNeatQueueData("teamsCreated");

      await callTeamsCreatedJob(testRequest);

      expect(startTrackerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          guildId: testRequest.guild,
          channelId: testRequest.channel,
          queueNumber: testRequest.match_number,
        }),
      );
    });

    it("generates different DO IDs for different parameters", async () => {
      const mockStartResponse: LiveTrackerStartResponse = {
        success: true,
        state: aFakeLiveTrackerStateWith(),
      };
      startTrackerSpy.mockResolvedValue(mockStartResponse);

      const testRequest = {
        ...getFakeNeatQueueData("teamsCreated"),
        guild: "guild456",
        channel: "channel789",
        match_number: 100,
      };

      await callTeamsCreatedJob(testRequest);

      expect(startTrackerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          guildId: "guild456",
          channelId: "channel789",
          queueNumber: 100,
        }),
      );
    });

    it("handles database service errors gracefully", async () => {
      const logWarnSpy = vi.spyOn(logService, "warn");
      getGuildConfigSpy.mockRejectedValue(new Error("Database error"));

      const testRequest = getFakeNeatQueueData("teamsCreated");
      await callTeamsCreatedJob(testRequest);

      expect(logWarnSpy).toHaveBeenCalled();
      expect(startTrackerSpy).not.toHaveBeenCalled();
    });

    it("handles Durable Object namespace errors gracefully", async () => {
      const logWarnSpy = vi.spyOn(logService, "warn");
      startTrackerSpy.mockRejectedValue(new Error("DO namespace error"));

      const testRequest = getFakeNeatQueueData("teamsCreated");
      await callTeamsCreatedJob(testRequest);

      expect(logWarnSpy).toHaveBeenCalled();
    });
  });

  describe("SUBSTITUTION event", () => {
    const mockRequest = getFakeNeatQueueData("substitution");
    const callSubstitutionJob = async (
      request: NeatQueueSubstitutionRequest,
      neatQueueConfig = aFakeNeatQueueConfigRow(),
    ): Promise<void> => {
      const { jobToComplete } = neatQueueService.handleRequest(request, neatQueueConfig);
      return jobToComplete?.();
    };

    it("updates live tracker when active tracker exists", async () => {
      const mockStatusResponse: LiveTrackerStatusResponse = {
        state: {
          status: "active",
          queueNumber: mockRequest.match_number ?? 1,
          // Include other required properties
          userId: "DISCORD_APP_ID",
          guildId: mockRequest.guild,
          channelId: mockRequest.channel,
          isPaused: false,
          startTime: "2024-11-26T10:48:00.000Z",
          lastUpdateTime: "2024-11-26T10:48:00.000Z",
          searchStartTime: "2024-11-26T10:48:00.000Z",
          checkCount: 0,
          players: {},
          teams: [],
          substitutions: [],
          errorState: {
            consecutiveErrors: 0,
            backoffMinutes: 1,
            lastSuccessTime: "2024-11-26T10:48:00.000Z",
          },
          discoveredMatches: {},
          matchIds: [],
          seriesScore: "D83eDd85 0:0 D83dDc0d",
          lastMessageState: {
            matchCount: 0,
            substitutionCount: 0,
          },
          playersAssociationData: {},
        },
      };

      const mockSubstitutionResponse: LiveTrackerSubstitutionResponse = {
        success: true,
        substitution: {
          playerOutId: mockRequest.player_subbed_out.id,
          playerInId: mockRequest.player_subbed_in.id,
          teamIndex: 0,
        },
      };

      getTrackerStatusSpy.mockResolvedValue(mockStatusResponse);
      recordSubstitutionSpy.mockResolvedValue(mockSubstitutionResponse);

      await callSubstitutionJob(mockRequest);

      expect(getTrackerStatusSpy).toHaveBeenCalledWith({
        userId: "",
        guildId: mockRequest.guild,
        channelId: mockRequest.channel,
        queueNumber: mockRequest.match_number ?? 1,
      });
      expect(recordSubstitutionSpy).toHaveBeenCalledWith({
        context: {
          userId: "",
          guildId: mockRequest.guild,
          channelId: mockRequest.channel,
          queueNumber: mockRequest.match_number ?? 1,
        },
        playerOutId: mockRequest.player_subbed_out.id,
        playerInId: mockRequest.player_subbed_in.id,
        playerAssociationData: {
          allTimePeakRank: null,
          currentRank: null,
          currentRankInitialMeasurementMatches: null,
          currentRankMeasurementMatchesRemaining: null,
          currentRankSubTier: null,
          currentRankTier: null,
          discordId: "discord_user_03",
          discordName: "discord_user_03",
          esra: null,
          gamertag: null,
          lastRankedGamePlayed: null,
          xboxId: null,
        },
      });
    });

    it("skips update when no match number is provided", async () => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { match_number, ...requestWithoutMatchNumber } = mockRequest;

      await callSubstitutionJob(requestWithoutMatchNumber);

      expect(getTrackerStatusSpy).not.toHaveBeenCalled();
      expect(recordSubstitutionSpy).not.toHaveBeenCalled();
    });

    it("skips update when live tracker is not active", async () => {
      getTrackerStatusSpy.mockResolvedValue(null);

      await callSubstitutionJob(mockRequest);

      expect(getTrackerStatusSpy).toHaveBeenCalled();
      expect(recordSubstitutionSpy).not.toHaveBeenCalled();
    });

    it("logs warning when substitution update fails", async () => {
      const logWarnSpy = vi.spyOn(logService, "warn");
      const mockStatusResponse: LiveTrackerStatusResponse = {
        state: {
          status: "active",
          queueNumber: Preconditions.checkExists(mockRequest.match_number),
          // Include other required properties
          userId: "DISCORD_APP_ID",
          guildId: mockRequest.guild,
          channelId: mockRequest.channel,
          isPaused: false,
          startTime: "2024-11-26T10:48:00.000Z",
          lastUpdateTime: "2024-11-26T10:48:00.000Z",
          searchStartTime: "2024-11-26T10:48:00.000Z",
          checkCount: 0,
          players: {},
          teams: [],
          substitutions: [],
          errorState: {
            consecutiveErrors: 0,
            backoffMinutes: 1,
            lastSuccessTime: "2024-11-26T10:48:00.000Z",
          },
          discoveredMatches: {},
          matchIds: [],
          seriesScore: "D83eDd85 0:0 D83dDc0d",
          lastMessageState: {
            matchCount: 0,
            substitutionCount: 0,
          },
          playersAssociationData: {},
        },
      };

      getTrackerStatusSpy.mockResolvedValue(mockStatusResponse);
      recordSubstitutionSpy.mockRejectedValue(new Error("Substitution failed"));

      await callSubstitutionJob(mockRequest);

      expect(logWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to update live tracker with substitution"),
        expect.any(Map),
      );
    });

    it("continues normal operation if live tracker update fails", async () => {
      const mockStatusResponse: LiveTrackerStatusResponse = {
        state: {
          status: "active",
          queueNumber: Preconditions.checkExists(mockRequest.match_number),
          // Include other required properties
          userId: "DISCORD_APP_ID",
          guildId: mockRequest.guild,
          channelId: mockRequest.channel,
          isPaused: false,
          startTime: "2024-11-26T10:48:00.000Z",
          lastUpdateTime: "2024-11-26T10:48:00.000Z",
          searchStartTime: "2024-11-26T10:48:00.000Z",
          checkCount: 0,
          players: {},
          teams: [],
          substitutions: [],
          errorState: {
            consecutiveErrors: 0,
            backoffMinutes: 1,
            lastSuccessTime: "2024-11-26T10:48:00.000Z",
          },
          discoveredMatches: {},
          matchIds: [],
          seriesScore: "D83eDd85 0:0 D83dDc0d",
          lastMessageState: {
            matchCount: 0,
            substitutionCount: 0,
          },
          playersAssociationData: {},
        },
      };

      getTrackerStatusSpy.mockResolvedValue(mockStatusResponse);
      recordSubstitutionSpy.mockRejectedValue(new Error("DO substitution failed"));

      // Should not throw error, just log it
      await expect(callSubstitutionJob(mockRequest)).resolves.toBeUndefined();
    });

    it("sends correct substitution data to live tracker", async () => {
      const mockStatusResponse: LiveTrackerStatusResponse = {
        state: {
          status: "active",
          queueNumber: Preconditions.checkExists(mockRequest.match_number),
          // Include other required properties
          userId: "DISCORD_APP_ID",
          guildId: mockRequest.guild,
          channelId: mockRequest.channel,
          isPaused: false,
          startTime: "2024-11-26T10:48:00.000Z",
          lastUpdateTime: "2024-11-26T10:48:00.000Z",
          searchStartTime: "2024-11-26T10:48:00.000Z",
          checkCount: 0,
          players: {},
          teams: [],
          substitutions: [],
          errorState: {
            consecutiveErrors: 0,
            backoffMinutes: 1,
            lastSuccessTime: "2024-11-26T10:48:00.000Z",
          },
          discoveredMatches: {},
          matchIds: [],
          seriesScore: "D83eDd85 0:0 D83dDc0d",
          lastMessageState: {
            matchCount: 0,
            substitutionCount: 0,
          },
          playersAssociationData: {},
        },
      };

      const mockSubstitutionResponse: LiveTrackerSubstitutionResponse = {
        success: true,
        substitution: {
          playerOutId: mockRequest.player_subbed_out.id,
          playerInId: mockRequest.player_subbed_in.id,
          teamIndex: 0,
        },
      };

      getTrackerStatusSpy.mockResolvedValue(mockStatusResponse);
      recordSubstitutionSpy.mockResolvedValue(mockSubstitutionResponse);

      await callSubstitutionJob(mockRequest);

      expect(getTrackerStatusSpy).toHaveBeenCalledWith({
        userId: "",
        guildId: mockRequest.guild,
        channelId: mockRequest.channel,
        queueNumber: mockRequest.match_number ?? 1,
      });
      expect(recordSubstitutionSpy).toHaveBeenCalledWith({
        context: {
          userId: "",
          guildId: mockRequest.guild,
          channelId: mockRequest.channel,
          queueNumber: mockRequest.match_number ?? 1,
        },
        playerOutId: mockRequest.player_subbed_out.id,
        playerInId: mockRequest.player_subbed_in.id,
        playerAssociationData: {
          allTimePeakRank: null,
          currentRank: null,
          currentRankInitialMeasurementMatches: null,
          currentRankMeasurementMatchesRemaining: null,
          currentRankSubTier: null,
          currentRankTier: null,
          discordId: "discord_user_03",
          discordName: "discord_user_03",
          esra: null,
          gamertag: null,
          lastRankedGamePlayed: null,
          xboxId: null,
        },
      });
    });

    it("logs successful substitution update", async () => {
      const logInfoSpy = vi.spyOn(logService, "info");
      const mockStatusResponse: LiveTrackerStatusResponse = {
        state: {
          status: "active",
          queueNumber: mockRequest.match_number ?? 1,
          // Include other required properties
          userId: "DISCORD_APP_ID",
          guildId: mockRequest.guild,
          channelId: mockRequest.channel,
          isPaused: false,
          startTime: "2024-11-26T10:48:00.000Z",
          lastUpdateTime: "2024-11-26T10:48:00.000Z",
          searchStartTime: "2024-11-26T10:48:00.000Z",
          checkCount: 0,
          players: {},
          teams: [],
          substitutions: [],
          errorState: {
            consecutiveErrors: 0,
            backoffMinutes: 1,
            lastSuccessTime: "2024-11-26T10:48:00.000Z",
          },
          discoveredMatches: {},
          matchIds: [],
          seriesScore: "D83eDd85 0:0 D83dDc0d",
          lastMessageState: {
            matchCount: 0,
            substitutionCount: 0,
          },
          playersAssociationData: {},
        },
      };

      const mockSubstitutionResponse: LiveTrackerSubstitutionResponse = {
        success: true,
        substitution: {
          playerOutId: mockRequest.player_subbed_out.id,
          playerInId: mockRequest.player_subbed_in.id,
          teamIndex: 0,
        },
      };

      getTrackerStatusSpy.mockResolvedValue(mockStatusResponse);
      recordSubstitutionSpy.mockResolvedValue(mockSubstitutionResponse);

      await callSubstitutionJob(mockRequest);

      expect(logInfoSpy).toHaveBeenCalledWith(
        expect.stringContaining("Updated live tracker with substitution for queue"),
        expect.any(Map),
      );
    });
  });

  describe("MATCH_COMPLETED event", () => {
    const mockMatchCompletedRequest = getFakeNeatQueueData("matchCompleted");
    const callMatchCompletedJob = async (
      request: NeatQueueMatchCompletedRequest,
      neatQueueConfig = aFakeNeatQueueConfigRow(),
    ): Promise<void> => {
      const { jobToComplete } = neatQueueService.handleRequest(request, neatQueueConfig);
      return jobToComplete?.();
    };

    it("defers source completion when final discovery fails", async () => {
      const mockStatusResponse: LiveTrackerStatusResponse = {
        state: {
          status: "active",
          queueNumber: Preconditions.checkExists(mockMatchCompletedRequest.match_number),
          userId: "DISCORD_APP_ID",
          guildId: mockMatchCompletedRequest.guild,
          channelId: mockMatchCompletedRequest.channel,
          isPaused: false,
          startTime: "2024-11-26T10:48:00.000Z",
          lastUpdateTime: "2024-11-26T10:48:00.000Z",
          searchStartTime: "2024-11-26T10:48:00.000Z",
          checkCount: 0,
          players: {},
          teams: [],
          substitutions: [],
          errorState: {
            consecutiveErrors: 0,
            backoffMinutes: 1,
            lastSuccessTime: "2024-11-26T10:48:00.000Z",
          },
          discoveredMatches: {},
          matchIds: [],
          seriesScore: "D83eDd85 0:0 D83dDc0d",
          lastMessageState: {
            matchCount: 0,
            substitutionCount: 0,
          },
          playersAssociationData: {},
        },
      };

      getTrackerStatusSpy.mockResolvedValue(mockStatusResponse);
      const refreshTrackerSpy = vi
        .spyOn(liveTrackerService, "refreshTracker")
        .mockRejectedValue(new Error("History unavailable"));
      const deferCompletionSpy = vi
        .spyOn(liveTrackerService, "deferTrackerCompletion")
        .mockResolvedValue({ success: true, deferred: true, state: mockStatusResponse.state });

      // Simulate match completion event processing
      await callMatchCompletedJob(mockMatchCompletedRequest);

      expect(getTrackerStatusSpy).toHaveBeenCalledWith({
        userId: "",
        guildId: mockMatchCompletedRequest.guild,
        channelId: mockMatchCompletedRequest.channel,
        queueNumber: mockMatchCompletedRequest.match_number,
      });
      const completionEndDateTime = refreshTrackerSpy.mock.calls[0]?.[3];
      expect(completionEndDateTime).toEqual(expect.any(String));
      expect(deferCompletionSpy).toHaveBeenCalledWith(
        {
          userId: "",
          guildId: mockMatchCompletedRequest.guild,
          channelId: mockMatchCompletedRequest.channel,
          queueNumber: mockMatchCompletedRequest.match_number,
        },
        mockStatusResponse.state.startTime,
        { matchIds: [], knownResultsIncomplete: true },
        completionEndDateTime,
      );
    });

    it("refreshes live tracker with matchCompleted flag when active", async () => {
      const refreshTrackerSpy = vi.spyOn(liveTrackerService, "refreshTracker");
      const match1 = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      const match2 = Preconditions.checkExists(getMatchStats("e20900f9-4c6c-4003-a175-00000000koth"));
      const mockMatchIds = [match1.MatchId, match2.MatchId];

      const mockStatusResponse: LiveTrackerStatusResponse = {
        state: aFakeLiveTrackerStateWith({
          status: "active",
          queueNumber: Preconditions.checkExists(mockMatchCompletedRequest.match_number),
          guildId: mockMatchCompletedRequest.guild,
          channelId: mockMatchCompletedRequest.channel,
          matchIds: mockMatchIds,
        }),
      };

      const mockRefreshResponse: LiveTrackerRefreshResponse = {
        success: true as const,
        state: mockStatusResponse.state,
      };

      getTrackerStatusSpy.mockResolvedValue(mockStatusResponse);
      refreshTrackerSpy.mockResolvedValue(mockRefreshResponse);
      stopTrackerSpy.mockResolvedValue({ success: true, state: mockStatusResponse.state });

      vi.spyOn(liveTrackerService, "getSeriesData").mockResolvedValue({
        seriesId: { guildId: mockMatchCompletedRequest.guild, queueNumber: mockMatchCompletedRequest.match_number },
        teams: [],
        seriesScore: "0:0",
        matchIds: mockMatchIds,
        discoveredMatches: {},
        rawMatches: [match1, match2],
        playersAssociationData: {},
        substitutions: [],
        startTime: mockStatusResponse.state.startTime,
        lastUpdateTime: new Date().toISOString(),
      });
      await callMatchCompletedJob(mockMatchCompletedRequest);

      expect(refreshTrackerSpy).toHaveBeenCalledWith(
        {
          userId: "",
          guildId: mockMatchCompletedRequest.guild,
          channelId: mockMatchCompletedRequest.channel,
          queueNumber: mockMatchCompletedRequest.match_number,
        },
        true,
        mockStatusResponse.state.startTime,
        expect.any(String),
      );
      expect(stopTrackerSpy).toHaveBeenCalledWith(expect.anything(), mockStatusResponse.state.startTime, {
        matchIds: mockMatchIds,
        knownResultsIncomplete: false,
      });
    });

    it("uses refreshed raw matches when available", async () => {
      const refreshTrackerSpy = vi.spyOn(liveTrackerService, "refreshTracker");
      const getSeriesFromDiscordQueueSpy = vi.spyOn(haloService, "getSeriesFromDiscordQueue");
      const match1 = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      const match2 = Preconditions.checkExists(getMatchStats("e20900f9-4c6c-4003-a175-00000000koth"));
      const mockMatchIds = [match1.MatchId, match2.MatchId];

      const mockStatusResponse: LiveTrackerStatusResponse = {
        state: aFakeLiveTrackerStateWith({
          status: "active",
          queueNumber: Preconditions.checkExists(mockMatchCompletedRequest.match_number),
          guildId: mockMatchCompletedRequest.guild,
          channelId: mockMatchCompletedRequest.channel,
          matchIds: [],
          seriesScore: "D83eDd85 0:0 D83dDc0d",
        }),
      };

      const mockRefreshResponse: LiveTrackerRefreshResponse = {
        success: true as const,
        state: {
          ...mockStatusResponse.state,
          matchIds: mockMatchIds,
        },
      };

      getTrackerStatusSpy.mockResolvedValue(mockStatusResponse);
      refreshTrackerSpy.mockResolvedValue(mockRefreshResponse);
      stopTrackerSpy.mockResolvedValue({ success: true, state: mockStatusResponse.state });

      vi.spyOn(liveTrackerService, "getSeriesData").mockResolvedValue({
        seriesId: { guildId: mockMatchCompletedRequest.guild, queueNumber: mockMatchCompletedRequest.match_number },
        teams: [],
        seriesScore: "0:0",
        matchIds: mockMatchIds,
        discoveredMatches: {},
        rawMatches: [match1, match2],
        playersAssociationData: {},
        substitutions: [],
        startTime: mockStatusResponse.state.startTime,
        lastUpdateTime: new Date().toISOString(),
      });
      // Mock the series data fetching to verify it wasn't called
      getSeriesFromDiscordQueueSpy.mockResolvedValue([]);

      await callMatchCompletedJob(mockMatchCompletedRequest);

      expect(refreshTrackerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          queueNumber: mockMatchCompletedRequest.match_number,
        }),
        true,
        mockStatusResponse.state.startTime,
        expect.any(String),
      );

      // Verify that getSeriesFromDiscordQueue was NOT called since we used the refreshed data
      // (Note: It may be called for other purposes, so we check it wasn't called with the timeline params)
      expect(getSeriesFromDiscordQueueSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({
          teams: expect.any(Array) as Parameters<HaloService["getSeriesFromDiscordQueue"]>[0]["teams"],
        }),
        expect.any(Boolean),
      );
    });

    it("does not mark an empty successful final discovery incomplete", async () => {
      const state = aFakeLiveTrackerStateWith({ status: "active", matchIds: [] });
      getTrackerStatusSpy.mockResolvedValue({ state });
      vi.spyOn(liveTrackerService, "refreshTracker").mockResolvedValue({ success: true, state });
      vi.spyOn(liveTrackerService, "getSeriesData").mockResolvedValue({
        seriesId: { guildId: mockMatchCompletedRequest.guild, queueNumber: mockMatchCompletedRequest.match_number },
        teams: [],
        seriesScore: "0:0",
        matchIds: [],
        discoveredMatches: {},
        rawMatches: [],
        playersAssociationData: {},
        substitutions: [],
        startTime: state.startTime,
        lastUpdateTime: state.lastUpdateTime,
      });
      vi.spyOn(haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      await callMatchCompletedJob({ ...mockMatchCompletedRequest, teams: [] });

      expect(stopTrackerSpy).toHaveBeenCalledWith(expect.anything(), state.startTime, {
        matchIds: [],
        knownResultsIncomplete: false,
      });
    });

    it("uses successful timeline discovery for a paused source tracker", async () => {
      const state = aFakeLiveTrackerStateWith({ status: "paused", matchIds: [] });
      getTrackerStatusSpy.mockResolvedValue({ state });
      const refreshTrackerSpy = vi.spyOn(liveTrackerService, "refreshTracker");
      vi.spyOn(haloService, "getSeriesFromDiscordQueue").mockResolvedValue([]);

      await callMatchCompletedJob({ ...mockMatchCompletedRequest, teams: [] });

      expect(refreshTrackerSpy).not.toHaveBeenCalled();
      expect(stopTrackerSpy).toHaveBeenCalledWith(expect.anything(), state.startTime, {
        matchIds: [],
        knownResultsIncomplete: false,
      });
    });

    it("marks final discovery incomplete when the completion refresh fails", async () => {
      const state = aFakeLiveTrackerStateWith({ status: "active", matchIds: ["known-match"] });
      getTrackerStatusSpy.mockResolvedValue({ state });
      vi.spyOn(liveTrackerService, "refreshTracker").mockRejectedValue(
        new Error("Failed to refresh live tracker: 500"),
      );
      const deferCompletionSpy = vi
        .spyOn(liveTrackerService, "deferTrackerCompletion")
        .mockResolvedValue({ success: true, deferred: true, state });

      await callMatchCompletedJob(mockMatchCompletedRequest);

      expect(deferCompletionSpy).toHaveBeenCalledWith(
        expect.objectContaining({ queueNumber: mockMatchCompletedRequest.match_number }),
        state.startTime,
        { matchIds: [], knownResultsIncomplete: true },
        expect.any(String),
      );
      expect(stopTrackerSpy).not.toHaveBeenCalled();
    });

    it.each([
      { lookupError: new Error("Historical segment lookup failed"), expectedIncomplete: true },
      { lookupError: noMatchesInDateRangeError, expectedIncomplete: false },
    ])(
      "records partial timeline discovery as incomplete: $expectedIncomplete",
      async ({ lookupError, expectedIncomplete }) => {
        const state = aFakeLiveTrackerStateWith({ status: "active", matchIds: [] });
        getTrackerStatusSpy.mockResolvedValue({ state });
        vi.spyOn(liveTrackerService, "refreshTracker").mockResolvedValue({ success: true, state });
        vi.spyOn(liveTrackerService, "getSeriesData").mockResolvedValue({
          seriesId: { guildId: mockMatchCompletedRequest.guild, queueNumber: mockMatchCompletedRequest.match_number },
          teams: [],
          seriesScore: "0:0",
          matchIds: [],
          discoveredMatches: {},
          rawMatches: [],
          playersAssociationData: {},
          substitutions: [],
          startTime: state.startTime,
          lastUpdateTime: state.lastUpdateTime,
        });
        const queueState = aFakeNeatQueueStateWith({
          timeline: [
            {
              timestamp: "2024-11-26T10:40:00.000Z",
              event: { ...getFakeNeatQueueData("teamsCreated"), teams: [] },
            },
            {
              timestamp: "2024-11-26T10:45:00.000Z",
              event: getFakeNeatQueueData("substitution"),
            },
          ],
        });
        vi.spyOn(env.APP_DATA, "get").mockImplementation(() => queueState as never);
        vi.spyOn(discordService, "getUsers").mockResolvedValue([]);
        vi.spyOn(haloService, "getSeriesFromDiscordQueue").mockRejectedValueOnce(lookupError).mockResolvedValue([]);

        await callMatchCompletedJob({ ...mockMatchCompletedRequest, teams: [] });

        expect(stopTrackerSpy).toHaveBeenCalledWith(expect.anything(), state.startTime, {
          matchIds: [],
          knownResultsIncomplete: expectedIncomplete,
        });
      },
    );

    it("preserves substitution matches when final timeline discovery fails", async () => {
      const state = aFakeLiveTrackerStateWith({ status: "active", matchIds: [] });
      getTrackerStatusSpy.mockResolvedValue({ state });
      vi.spyOn(liveTrackerService, "refreshTracker").mockResolvedValue({ success: true, state });
      vi.spyOn(liveTrackerService, "getSeriesData").mockResolvedValue({
        seriesId: { guildId: mockMatchCompletedRequest.guild, queueNumber: mockMatchCompletedRequest.match_number },
        teams: [],
        seriesScore: "0:0",
        matchIds: [],
        discoveredMatches: {},
        rawMatches: [],
        playersAssociationData: {},
        substitutions: [],
        startTime: state.startTime,
        lastUpdateTime: state.lastUpdateTime,
      });
      const queueState = aFakeNeatQueueStateWith({
        timeline: [
          {
            timestamp: "2024-11-26T10:40:00.000Z",
            event: { ...getFakeNeatQueueData("teamsCreated"), teams: [] },
          },
          {
            timestamp: "2024-11-26T10:45:00.000Z",
            event: getFakeNeatQueueData("substitution"),
          },
        ],
      });
      vi.spyOn(env.APP_DATA, "get").mockImplementation(() => queueState as never);
      vi.spyOn(discordService, "getUsers").mockResolvedValue([]);
      const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      const finalSegmentError = new Error("Final timeline lookup failed");
      vi.spyOn(haloService, "getSeriesFromDiscordQueue")
        .mockResolvedValueOnce([match])
        .mockRejectedValueOnce(finalSegmentError);
      const warnSpy = vi.spyOn(logService, "warn");

      await callMatchCompletedJob({ ...mockMatchCompletedRequest, teams: [] });

      expect(stopTrackerSpy).toHaveBeenCalledWith(expect.anything(), state.startTime, {
        matchIds: [match.MatchId],
        knownResultsIncomplete: true,
      });
      expect(warnSpy).toHaveBeenCalledWith(finalSegmentError, expect.any(Map));
    });

    it("does not use a replacement session's series data", async () => {
      const state = aFakeLiveTrackerStateWith({ status: "active", startTime: "original-session" });
      getTrackerStatusSpy.mockResolvedValue({ state });
      vi.spyOn(liveTrackerService, "refreshTracker").mockResolvedValue({ success: true, state });
      const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      vi.spyOn(liveTrackerService, "getSeriesData").mockResolvedValue({
        seriesId: { guildId: mockMatchCompletedRequest.guild, queueNumber: mockMatchCompletedRequest.match_number },
        teams: [],
        seriesScore: "0:0",
        matchIds: [match.MatchId],
        discoveredMatches: {},
        rawMatches: [match],
        playersAssociationData: {},
        substitutions: [],
        startTime: "replacement-session",
        lastUpdateTime: new Date().toISOString(),
      });
      const validateSpy = vi.spyOn(haloService, "validateDiscordAssociationsFromMatches");
      const deferCompletionSpy = vi
        .spyOn(liveTrackerService, "deferTrackerCompletion")
        .mockResolvedValue({ success: true, deferred: true, state });

      await callMatchCompletedJob(mockMatchCompletedRequest);

      expect(validateSpy).not.toHaveBeenCalled();
      expect(deferCompletionSpy).toHaveBeenCalledWith(
        expect.anything(),
        "original-session",
        {
          matchIds: [],
          knownResultsIncomplete: true,
        },
        expect.any(String),
      );
    });

    it("stops the observed tracker even when another completion cleanup fails", async () => {
      const state = aFakeLiveTrackerStateWith({ status: "active", startTime: "original-session" });
      getTrackerStatusSpy.mockResolvedValue({ state });
      vi.spyOn(haloService, "updateDiscordAssociations").mockRejectedValue(new Error("cleanup failed"));
      const deferCompletionSpy = vi
        .spyOn(liveTrackerService, "deferTrackerCompletion")
        .mockResolvedValue({ success: true, deferred: true, state });

      await expect(callMatchCompletedJob(mockMatchCompletedRequest)).rejects.toThrow("cleanup failed");

      expect(deferCompletionSpy).toHaveBeenCalledWith(
        expect.anything(),
        "original-session",
        {
          matchIds: [],
          knownResultsIncomplete: true,
        },
        expect.any(String),
      );
    });

    it("stops a cancelled queue without reporting completion", async () => {
      const state = aFakeLiveTrackerStateWith({ status: "active", startTime: "original-session" });
      getTrackerStatusSpy.mockResolvedValue({ state });

      await callMatchCompletedJob({ ...mockMatchCompletedRequest, winning_team_index: -1 });

      expect(stopTrackerSpy).toHaveBeenCalledWith(expect.anything(), "original-session", undefined);
    });

    it("does not stop a tracker that appeared after the completion job checked", async () => {
      getTrackerStatusSpy.mockResolvedValue(null);

      await callMatchCompletedJob(mockMatchCompletedRequest);

      expect(stopTrackerSpy).not.toHaveBeenCalled();
    });
  });
});

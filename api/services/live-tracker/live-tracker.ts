import type { APIGuildMember, APIMessageComponentButtonInteraction, APIEmbed } from "discord-api-types/v10";
import type { PlayerAssociationData } from "@guilty-spark/shared/live-tracker/types";
import type {
  LiveTrackerStartRequest,
  LiveTrackerStartResponse,
  LiveTrackerPauseResponse,
  LiveTrackerResumeResponse,
  LiveTrackerStopResponse,
  LiveTrackerDeferCompletionResponse,
  LiveTrackerCompletion,
  LiveTrackerEmbedData,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/lifecycle";
import {
  liveTrackerStartContract,
  liveTrackerPauseContract,
  liveTrackerResumeContract,
  liveTrackerStopContract,
  liveTrackerDeferCompletionContract,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/lifecycle";
import type {
  LiveTrackerRefreshResponse,
  LiveTrackerRefreshRequest,
  LiveTrackerSubstitutionRequest,
  LiveTrackerSubstitutionResponse,
  LiveTrackerStatusResponse,
  LiveTrackerRepostRequest,
  LiveTrackerRepostResponse,
  LiveTrackerMapsRequest,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/management";
import type { LiveTrackerMap } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/maps";
import {
  liveTrackerRefreshContract,
  liveTrackerSubstitutionContract,
  liveTrackerStatusContract,
  liveTrackerRepostContract,
  liveTrackerMapsContract,
  liveTrackerMapsRequestSchema,
  liveTrackerMapsUpdateContract,
  liveTrackerMapsClearContract,
  liveTrackerMapsClearRequestSchema,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/management";
import type { LiveTrackerSeriesDataResponse } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/series-data";
import { liveTrackerSeriesDataContract } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/series-data";
import { liveTrackerObserverSnapshotContract } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-snapshot";
import type { LiveTrackerObserverSnapshot } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-snapshot";
import {
  liveTrackerObserverFollowerContract,
  liveTrackerObserverFollowerRequestSchema,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-followers";
import type { LiveTrackerObserverFollowerRequest } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-followers";
import type { LiveTrackerDO } from "../../durable-objects/live-tracker/live-tracker-do";
import type {
  LiveTrackerState,
  LiveTrackerRefreshCooldownErrorResponse,
} from "../../durable-objects/live-tracker/types";
import type { LogService } from "../log/types";
import type { DiscordService } from "../discord/discord";
import { LiveTrackerEmbed } from "../../embeds/live-tracker-embed";

export interface LiveTrackerContext {
  userId: string;
  guildId: string;
  channelId: string;
  queueNumber: number;
}

export interface LiveTrackerServiceOpts {
  env: Env;
  logService: LogService;
  discordService: DiscordService;
}

interface StartTrackerOpts {
  userId: string;
  guildId: string;
  channelId: string;
  queueNumber: number;
  interactionToken?: string;
  players: Record<string, APIGuildMember>;
  teams: { name: string; playerIds: string[] }[];
  queueStartTime: string;
  playersAssociationData: Record<string, PlayerAssociationData>;
}

interface RecordSubstitutionOpts {
  context: LiveTrackerContext;
  playerOutId: string;
  playerInId: string;
  playerAssociationData: PlayerAssociationData;
}

interface RepostTrackerOpts {
  context: LiveTrackerContext;
  newMessageId: string;
}

interface DiscoverActiveTrackerOpts {
  guildId: string;
  channelId: string;
}

interface SafeStopIfActiveOpts {
  guildId: string;
  channelId: string;
  queueNumber: number;
}

interface SafeRecordSubstitutionOpts {
  guildId: string;
  channelId: string;
  queueNumber: number;
  playerOutId: string;
  playerInId: string;
  playerAssociationData: PlayerAssociationData;
}

interface HandleRefreshCooldownOpts {
  interaction: APIMessageComponentButtonInteraction;
  response: LiveTrackerRefreshCooldownErrorResponse;
}

interface CreateLiveTrackerEmbedFromResultOpts {
  context: LiveTrackerContext;
  embedData: LiveTrackerEmbedData | undefined;
  defaultStatus: "active" | "paused";
  additionalTime?: Date;
}

export class LiveTrackerService {
  private readonly env: Env;
  private readonly logService: LogService;
  private readonly discordService: DiscordService;

  constructor({ env, logService, discordService }: LiveTrackerServiceOpts) {
    this.env = env;
    this.logService = logService;
    this.discordService = discordService;
  }

  /**
   * Starts a new live tracker for a NeatQueue series
   */
  async startTracker({
    userId,
    guildId,
    channelId,
    queueNumber,
    players,
    queueStartTime,
    teams,
    interactionToken,
    playersAssociationData,
  }: StartTrackerOpts): Promise<LiveTrackerStartResponse> {
    const context: LiveTrackerContext = {
      userId,
      guildId,
      channelId,
      queueNumber,
    };

    this.logService.info("LiveTrackerService: Starting live tracker", this.createLogParams(context));

    const doStub = this.getDurableObjectStub(context);
    const startData: LiveTrackerStartRequest = {
      userId,
      guildId,
      channelId,
      queueNumber,
      players,
      teams,
      queueStartTime,
      playersAssociationData,
    };

    if (interactionToken != null && interactionToken !== "") {
      startData.interactionToken = interactionToken;
    }

    const response = await doStub.fetch("http://do/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(startData),
    });

    if (!response.ok) {
      const error = `Failed to start live tracker: ${response.status.toString()}`;
      this.logService.error(error, this.createLogParams(context));
      throw new Error(error);
    }

    const result = await liveTrackerStartContract.fromResponse(response);
    this.logService.info("LiveTrackerService: Live tracker started successfully", this.createLogParams(context));
    return result;
  }

  /**
   * Pauses an active live tracker
   */
  async pauseTracker(context: LiveTrackerContext): Promise<LiveTrackerPauseResponse> {
    this.logService.info("LiveTrackerService: Pausing live tracker", this.createLogParams(context));

    const doStub = this.getDurableObjectStub(context);
    const response = await doStub.fetch("http://do/pause", {
      method: "POST",
    });

    if (!response.ok) {
      const error = `Failed to pause live tracker: ${response.status.toString()}`;
      this.logService.error(error, this.createLogParams(context));
      throw new Error(error);
    }

    const result = await liveTrackerPauseContract.fromResponse(response);
    this.logService.info("LiveTrackerService: Live tracker paused successfully", this.createLogParams(context));
    return result;
  }

  /**
   * Resumes a paused live tracker
   */
  async resumeTracker(context: LiveTrackerContext): Promise<LiveTrackerResumeResponse> {
    this.logService.info("LiveTrackerService: Resuming live tracker", this.createLogParams(context));

    const doStub = this.getDurableObjectStub(context);
    const response = await doStub.fetch("http://do/resume", {
      method: "POST",
    });

    if (!response.ok) {
      const error = `Failed to resume live tracker: ${response.status.toString()}`;
      this.logService.error(error, this.createLogParams(context));
      throw new Error(error);
    }

    const result = await liveTrackerResumeContract.fromResponse(response);
    this.logService.info("LiveTrackerService: Live tracker resumed successfully", this.createLogParams(context));
    return result;
  }

  /**
   * Stops an active live tracker
   */
  async stopTracker(
    context: LiveTrackerContext,
    expectedStartTime?: string,
    completion?: LiveTrackerCompletion,
  ): Promise<LiveTrackerStopResponse> {
    this.logService.info("LiveTrackerService: Stopping live tracker", this.createLogParams(context));

    if (completion != null && expectedStartTime == null) {
      throw new Error("A completion outcome requires the expected tracker session");
    }
    const doStub = this.getDurableObjectStub(context);
    const response = await doStub.fetch("http://do/stop", {
      method: "POST",
      ...(expectedStartTime == null
        ? {}
        : { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedStartTime, completion }) }),
    });

    if (!response.ok) {
      const error = `Failed to stop live tracker: ${response.status.toString()}`;
      this.logService.error(error, this.createLogParams(context));
      throw new Error(error);
    }

    const result = await liveTrackerStopContract.fromResponse(response);
    this.logService.info("LiveTrackerService: Live tracker stopped successfully", this.createLogParams(context));
    return result;
  }

  async deferTrackerCompletion(
    context: LiveTrackerContext,
    expectedStartTime: string,
    completion: LiveTrackerCompletion,
    endDateTime: string,
  ): Promise<LiveTrackerDeferCompletionResponse> {
    this.logService.info("LiveTrackerService: Deferring tracker completion", this.createLogParams(context));

    const doStub = this.getDurableObjectStub(context);
    const response = await doStub.fetch("http://do/defer-completion", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedStartTime, endDateTime, completion }),
    });

    if (!response.ok) {
      const error = `Failed to defer live tracker completion: ${response.status.toString()}`;
      this.logService.error(error, this.createLogParams(context));
      throw new Error(error);
    }

    return await liveTrackerDeferCompletionContract.fromResponse(response);
  }

  /**
   * Refreshes a live tracker manually
   */
  async refreshTracker(
    context: LiveTrackerContext,
    matchCompleted?: boolean,
    expectedStartTime?: string,
    endDateTime?: string  ,
  ): Promise<LiveTrackerRefreshResponse> {
    this.logService.info("LiveTrackerService: Refreshing live tracker", this.createLogParams(context));

    const doStub = this.getDurableObjectStub(context);
    const request: LiveTrackerRefreshRequest = {
      matchCompleted: matchCompleted === true,
      ...(expectedStartTime == null ? {} : { expectedStartTime }),
      ...(endDateTime == null ? {} : { endDateTime }),
    };
    const response = await doStub.fetch("http://do/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });

    if (!response.ok && response.status !== 429 && response.status !== 409) {
      const error = `Failed to refresh live tracker: ${response.status.toString()}`;
      this.logService.error(error, this.createLogParams(context));
      throw new Error(error);
    }

    let responseBody: unknown;
    try {
      responseBody = await response.json();
    } catch {
      const error = `Failed to parse refresh response body (status ${response.status.toString()})`;
      this.logService.error(error, this.createLogParams(context));
      throw new Error(error);
    }
    const parsed = liveTrackerRefreshContract.safeParse(responseBody);
    if (!parsed.success) {
      const error = `Unexpected refresh response shape (status ${response.status.toString()})`;
      this.logService.error(error, this.createLogParams(context));
      throw new Error(error);
    }
    const result = parsed.data;

    if (!response.ok) {
      const message =
        "error" in result && result.error === "session_changed"
          ? "Refresh tracker session changed"
          : response.status === 409
            ? "Refresh already in progress"
            : "Refresh cooldown active";
      this.logService.warn(message, this.createLogParams(context));
      return result;
    }

    this.logService.info("LiveTrackerService: Live tracker refreshed successfully", this.createLogParams(context));
    return result;
  }

  /**
   * Records a substitution in the live tracker
   */
  async recordSubstitution({
    context,
    playerOutId,
    playerInId,
    playerAssociationData,
  }: RecordSubstitutionOpts): Promise<LiveTrackerSubstitutionResponse> {
    this.logService.info(
      "LiveTrackerService: Recording substitution",
      this.createLogParams(
        context,
        new Map([
          ["playerOut", playerOutId],
          ["playerIn", playerInId],
        ]),
      ),
    );

    const doStub = this.getDurableObjectStub(context);
    const substitutionData: LiveTrackerSubstitutionRequest = {
      playerOutId,
      playerInId,
      playerAssociationData: playerAssociationData as unknown as Record<string, unknown>,
    };

    const response = await doStub.fetch("http://do/substitution", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(substitutionData),
    });

    if (!response.ok) {
      const error = `Failed to record substitution: ${response.status.toString()}`;
      this.logService.error(error, this.createLogParams(context));
      throw new Error(error);
    }

    const result = await liveTrackerSubstitutionContract.fromResponse(response);
    this.logService.info("LiveTrackerService: Substitution recorded successfully", this.createLogParams(context));
    return result;
  }

  /**
   * Gets the status of a live tracker
   */
  async getTrackerStatus(context: LiveTrackerContext): Promise<LiveTrackerStatusResponse | null> {
    const doStub = this.getDurableObjectStub(context);
    const response = await doStub.fetch("http://do/status", {
      method: "GET",
    });

    if (!response.ok) {
      return null;
    }

    return liveTrackerStatusContract.fromResponse(response);
  }

  async getPlannedMaps(context: LiveTrackerContext): Promise<LiveTrackerMap[]> {
    return this.getPlannedMapsForQueue(context.guildId, context.queueNumber);
  }

  async getPlannedMapsForQueue(guildId: string, queueNumber: number): Promise<LiveTrackerMap[]> {
    const response = await this.getDurableObjectStubForQueue(guildId, queueNumber).fetch("http://do/maps", {
      method: "GET",
    });
    if (!response.ok) {
      throw new Error(`Failed to get planned maps: ${response.status.toString()}`);
    }

    const result = await liveTrackerMapsContract.fromResponse(response);
    return result.maps;
  }

  async setPlannedMaps(context: LiveTrackerContext, maps: LiveTrackerMap[], token: string): Promise<boolean> {
    const request: LiveTrackerMapsRequest = liveTrackerMapsRequestSchema.parse({ maps, token });
    const response = await this.getDurableObjectStub(context).fetch("http://do/maps", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    if (!response.ok) {
      throw new Error(`Failed to set planned maps: ${response.status.toString()}`);
    }

    return (await liveTrackerMapsUpdateContract.fromResponse(response)).wasClearedByUser;
  }

  async clearPlannedMaps(context: LiveTrackerContext, token: string, markClearedByUser = false): Promise<boolean> {
    const request = liveTrackerMapsClearRequestSchema.parse({
      token,
      ...(markClearedByUser ? { markClearedByUser } : {}),
    });
    const response = await this.getDurableObjectStub(context).fetch("http://do/maps", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    if (!response.ok) {
      throw new Error(`Failed to clear planned maps: ${response.status.toString()}`);
    }

    return (await liveTrackerMapsClearContract.fromResponse(response)).cleared;
  }

  /**
   * Reposts a live tracker message to a new message
   */
  async repostTracker({ context, newMessageId }: RepostTrackerOpts): Promise<LiveTrackerRepostResponse> {
    this.logService.info(
      "LiveTrackerService: Reposting live tracker",
      this.createLogParams(context, new Map([["newMessageId", newMessageId]])),
    );

    const doStub = this.getDurableObjectStub(context);
    const repostData: LiveTrackerRepostRequest = {
      newMessageId,
    };

    const response = await doStub.fetch("http://do/repost", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(repostData),
    });

    if (!response.ok) {
      const error = `Failed to repost live tracker: ${response.status.toString()}`;
      this.logService.error(error, this.createLogParams(context));
      throw new Error(error);
    }

    const result = await liveTrackerRepostContract.fromResponse(response);
    this.logService.info("LiveTrackerService: Live tracker reposted successfully", this.createLogParams(context));
    return result;
  }

  /**
   * Discovers an active tracker for a guild/channel by checking for active queue data
   */
  async discoverActiveTracker({ guildId, channelId }: DiscoverActiveTrackerOpts): Promise<LiveTrackerState | null> {
    try {
      const queueNumber = await this.discordService.getActiveQueueNumber(guildId, channelId);
      if (queueNumber == null) {
        return null;
      }

      const context: LiveTrackerContext = {
        userId: "", // Not needed for status check
        guildId,
        channelId,
        queueNumber,
      };

      const statusResponse = await this.getTrackerStatus(context);
      return (statusResponse?.state as LiveTrackerState | undefined) ?? null;
    } catch (error) {
      this.logService.error(
        "LiveTrackerService: Failed to discover active tracker",
        new Map([["error", String(error)]]),
      );
      return null;
    }
  }

  /**
   * Safely stops a tracker if it exists and is active
   */
  async safeStopIfActive({ guildId, channelId, queueNumber }: SafeStopIfActiveOpts): Promise<boolean> {
    const context: LiveTrackerContext = {
      userId: "",
      guildId,
      channelId,
      queueNumber,
    };

    try {
      const statusResponse = await this.getTrackerStatus(context);
      if (!statusResponse) {
        this.logService.debug("No tracker found to stop", this.createLogParams(context));
        return false;
      }

      const { state } = statusResponse;
      if (state.status !== "active" && state.status !== "paused") {
        this.logService.debug(
          "Tracker not in stoppable state",
          this.createLogParams(context, new Map([["status", state.status]])),
        );
        return false;
      }

      await this.stopTracker(context);
      this.logService.info("LiveTrackerService: Tracker stopped successfully", this.createLogParams(context));
      return true;
    } catch (error) {
      this.logService.warn(
        "LiveTrackerService: Failed to safely stop tracker",
        this.createLogParams(context, new Map([["error", String(error)]])),
      );
      return false;
    }
  }

  /**
   * Safely records a substitution if a tracker exists and is active
   */
  async safeRecordSubstitution({
    guildId,
    channelId,
    queueNumber,
    playerOutId,
    playerInId,
    playerAssociationData,
  }: SafeRecordSubstitutionOpts): Promise<boolean> {
    const context: LiveTrackerContext = {
      userId: "",
      guildId,
      channelId,
      queueNumber,
    };

    try {
      const statusResponse = await this.getTrackerStatus(context);
      if (!statusResponse) {
        this.logService.debug("LiveTrackerService: No tracker found for substitution", this.createLogParams(context));
        return false;
      }

      await this.recordSubstitution({ context, playerOutId, playerInId, playerAssociationData });
      return true;
    } catch (error) {
      this.logService.warn(
        "LiveTrackerService: Failed to safely record substitution",
        this.createLogParams(context, new Map([["error", String(error)]])),
      );
      return false;
    }
  }

  /**
   * Creates a fallback embed for error states
   */
  createErrorFallbackEmbed(context: LiveTrackerContext, status: "active" | "paused" | "stopped"): LiveTrackerEmbed {
    return new LiveTrackerEmbed(
      { discordService: this.discordService, pagesUrl: this.env.PAGES_URL },
      {
        userId: context.userId,
        guildId: context.guildId,
        channelId: context.channelId,
        queueNumber: context.queueNumber,
        status,
        isPaused: false,
        lastUpdated: undefined,
        nextCheck: undefined,
        enrichedMatches: undefined,
        seriesScore: undefined,
        errorState: undefined,
      },
    );
  }

  /**
   * Handles refresh cooldown by updating the message embed
   */
  async handleRefreshCooldown({ interaction, response }: HandleRefreshCooldownOpts): Promise<void> {
    const [currentEmbed] = interaction.message.embeds;
    if (currentEmbed) {
      const updatedEmbed: APIEmbed = {
        ...currentEmbed,
        footer: {
          text: response.message,
        },
        timestamp: new Date().toISOString(),
      };

      await this.discordService.editMessage(interaction.channel.id, interaction.message.id, {
        embeds: [updatedEmbed],
        components: interaction.message.components,
      });
    }
  }

  /**
   * Creates a LiveTrackerEmbed from result data with fallback handling
   */
  createLiveTrackerEmbedFromResult({
    context,
    embedData,
    defaultStatus,
    additionalTime,
  }: CreateLiveTrackerEmbedFromResultOpts): LiveTrackerEmbed {
    if (embedData != null) {
      return new LiveTrackerEmbed({ discordService: this.discordService, pagesUrl: this.env.PAGES_URL }, embedData);
    }

    const currentTime = new Date();
    return new LiveTrackerEmbed(
      { discordService: this.discordService, pagesUrl: this.env.PAGES_URL },
      {
        userId: context.userId,
        guildId: context.guildId,
        channelId: context.channelId,
        queueNumber: context.queueNumber,
        status: defaultStatus,
        isPaused: defaultStatus === "paused",
        lastUpdated: currentTime,
        nextCheck: additionalTime,
        enrichedMatches: undefined,
        seriesScore: undefined,
        errorState: undefined,
      },
    );
  }

  /**
   * Gets series data including rawMatches loaded from KV
   */
  async getSeriesData(context: LiveTrackerContext): Promise<LiveTrackerSeriesDataResponse | null> {
    this.logService.debug("LiveTrackerService: Getting series data", this.createLogParams(context));

    const doStub = this.getDurableObjectStub(context);
    const response = await doStub.fetch("http://do/series-data", {
      method: "GET",
    });

    if (!response.ok) {
      this.logService.warn(
        "LiveTrackerService: Failed to get series data",
        this.createLogParams(context, new Map([["status", response.status.toString()]])),
      );
      return null;
    }

    return liveTrackerSeriesDataContract.fromResponse(response);
  }

  /**
   * Gets the status of a live tracker by its queue identity, without requiring a full context
   */
  async getTrackerStatusByQueue(guildId: string, queueNumber: number): Promise<LiveTrackerStatusResponse | null> {
    const doStub = this.getDurableObjectStubForQueue(guildId, queueNumber);
    const response = await doStub.fetch("http://do/status", {
      method: "GET",
    });

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      throw new Error(`Failed to get live tracker status: ${response.status.toString()}`);
    }

    return liveTrackerStatusContract.fromResponse(response);
  }

  async getObserverSnapshot(guildId: string, queueNumber: number): Promise<LiveTrackerObserverSnapshot | null> {
    const response = await this.getDurableObjectStubForQueue(guildId, queueNumber).fetch(
      "http://do/observer-snapshot",
      {
        method: "GET",
      },
    );
    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      throw new Error(`Failed to get live tracker observer snapshot: ${response.status.toString()}`);
    }
    return liveTrackerObserverSnapshotContract.fromResponse(response);
  }

  async updateObserverFollower(
    guildId: string,
    queueNumber: number,
    follower: LiveTrackerObserverFollowerRequest,
    action: "register" | "unregister",
  ): Promise<void> {
    const payload = liveTrackerObserverFollowerRequestSchema.parse(follower);
    const response = await this.getDurableObjectStubForQueue(guildId, queueNumber).fetch(
      "http://do/observer-followers",
      {
        method: action === "register" ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
    );
    if (!response.ok) {
      throw new Error(`Failed to ${action} live tracker follower: ${response.status.toString()}`);
    }
    await liveTrackerObserverFollowerContract.fromResponse(response);
  }

  private getDurableObjectStub(context: LiveTrackerContext): DurableObjectStub<LiveTrackerDO> {
    return this.getDurableObjectStubForQueue(context.guildId, context.queueNumber);
  }

  private getDurableObjectStubForQueue(guildId: string, queueNumber: number): DurableObjectStub<LiveTrackerDO> {
    const doId = this.env.LIVE_TRACKER_DO.idFromName(`${guildId}:${queueNumber.toString()}`);

    return this.env.LIVE_TRACKER_DO.get(doId);
  }

  private createLogParams(
    context: LiveTrackerContext,
    additionalParams = new Map<string, string>(),
  ): Map<string, string> {
    const params = new Map([
      ["guildId", context.guildId],
      ["channelId", context.channelId],
      ["queueNumber", context.queueNumber.toString()],
      ["userId", context.userId],
    ]);

    for (const [key, value] of additionalParams) {
      params.set(key, value);
    }

    return params;
  }
}

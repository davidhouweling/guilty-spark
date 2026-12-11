import { inspect } from "node:util";
import { getUnixTime } from "date-fns";
import type { verifyKey as discordInteractionsVerifyKey } from "discord-interactions";
import type {
  APIApplicationCommandInteraction,
  APIApplicationCommandInteractionDataBasicOption,
  APIApplicationCommandSubcommandOption,
  APIChannel,
  APIGuild,
  APIGuildChannel,
  APIGuildMember,
  APIInteraction,
  APIInteractionResponseChannelMessageWithSource,
  APIMessage,
  APIMessageComponentButtonInteraction,
  APIMessageTopLevelComponent,
  APIModalSubmitInteraction,
  APIUser,
  RESTError,
  RESTGetAPIGuildMemberResult,
  RESTGetAPIGuildMessagesSearchQuery,
  RESTGetAPIGuildMembersSearchResult,
  RESTGetAPIGuildMessagesSearchResult,
  RESTGetAPIWebhookWithTokenMessageResult,
  RESTPatchAPIChannelMessageResult,
  RESTPostAPIChannelMessageJSONBody,
  RESTPostAPIChannelMessageResult,
  RESTPostAPIChannelMessagesThreadsJSONBody,
  RESTPostAPIChannelThreadsResult,
  RESTPostAPIWebhookWithTokenJSONBody,
} from "discord-api-types/v10";
import {
  ComponentType,
  ChannelType,
  MessageSearchAuthorType,
  MessageSearchSortMode,
  MessageFlags,
  APIVersion,
  ApplicationCommandType,
  InteractionResponseType,
  InteractionType,
  Locale,
  Routes,
  PermissionFlagsBits,
  OverwriteType,
  GuildMemberFlags,
  ThreadAutoArchiveDuration,
} from "discord-api-types/v10";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { UnreachableError } from "@guilty-spark/shared/base/unreachable-error";
import { discordSeriesStatsContract } from "@guilty-spark/shared/contracts/stats/discord-series";
import type {
  DiscordSeriesStats,
  DiscordSeriesStatsForbidden,
  DiscordSeriesStatsNotFound,
  DiscordSeriesStatsPending,
  DiscordSeriesStatsResolved,
} from "@guilty-spark/shared/contracts/stats/discord-series";
import type { BaseCommand, BaseInteraction } from "../../commands/base/base-command";
import type { DiscordAssociationsRow } from "../database/types/discord_associations";
import { AssociationReason } from "../database/types/discord_associations";
import type { JsonAny, LogService } from "../log/types";
import { EndUserError, EndUserErrorType } from "../../base/end-user-error";
import { TimeInSeconds } from "../halo/types";
import { JsonResponse } from "./json-response";
import { AppEmojis, LOADING_EMOJI_ID } from "./emoji";
import { DiscordError } from "./discord-error";
import {
  DISCORD_SERIES_STATS_RESOLVED_CACHE_TTL_SECONDS,
  extractDiscordSeriesMatchIdsFromEmbeds,
  extractQueueNumberFromSeriesOverviewEmbed,
  extractTeamsFromSeriesOverviewEmbed,
  getDiscordSeriesOverviewEmbed,
  getDiscordSeriesStatsCacheKey,
  getDiscordSeriesStatsMatchIdsKey,
  isDiscordSeriesErrorMessage,
} from "./discord-series-stats";

export const NEAT_QUEUE_BOT_USER_ID = "857633321064595466";

const DISCORD_UNKNOWN_MEMBER_ERROR_CODE = 10007;

// GuildMemberFlags is a bit field with no named empty value.
const NO_GUILD_MEMBER_FLAGS: GuildMemberFlags = GuildMemberFlags.DidRejoin & ~GuildMemberFlags.DidRejoin;

export interface QueueData {
  message: APIMessage;
  queue: number;
  timestamp: Date;
  teams: {
    name: string;
    players: APIGuildMember[];
    unlinkedGamertags?: string[] | undefined;
  }[];
}

export interface ExistingSeriesStatsThreadLocation {
  threadId: string;
  parentOverviewMessage?: { channelId: string; messageId: string } | undefined;
}

export interface SeriesErrorMessageQuery {
  queueNumber: number;
  resultsChannelId: string;
  afterMessageId: string;
}

/**
 * Content kept above an error embed when reporting a partial failure. An `APIMessage` satisfies this shape.
 */
export interface PreservedMessageContent {
  id?: string;
  embeds: APIMessage["embeds"];
  components?: APIMessage["components"];
}

export interface DiscordServiceOpts {
  env: Env;
  logService: LogService;
  fetch: typeof fetch;
  verifyKey: typeof discordInteractionsVerifyKey;
}

export interface SubcommandData {
  name: string;
  options: APIApplicationCommandInteractionDataBasicOption[] | undefined;
  mappedOptions: Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>;
}

export type DiscordSeriesLookupResult =
  | {
      status: "lookup-resolved";
      guildId: string;
      queueNumber: number;
      matchIds: string[];
      isManualSeries?: boolean | undefined;
    }
  | DiscordSeriesStatsPending
  | DiscordSeriesStatsNotFound;

function getForbiddenDiscordSeriesStats(guildId: string, queueNumber: number): DiscordSeriesStatsForbidden {
  return {
    status: "forbidden",
    guildId,
    queueNumber,
    reason: "Missing Discord permissions or message content access",
  };
}

const DEFAULT_PENDING_RETRY_SECONDS = 2;
const PENDING_CACHE_TTL_SECONDS = 60 * 5;
const NOT_FOUND_CACHE_TTL_SECONDS = 60 * 5;
const ACTIVE_QUEUE_LOOKUP_CACHE_TTL_SECONDS = 60 * 5;
const ALL_PERMISSIONS_BITMASK = Object.values(PermissionFlagsBits).reduce((acc, bit) => acc | bit, 0n);
const DISCORD_MAX_ACTION_ROWS = 5;
const SEARCH_RESULT_PAGE_SIZE = 25;
const MAX_SEARCH_RESULT_PAGES = 10;
const SEARCH_INDEXING_MESSAGE =
  "Discord is still indexing recent messages for search. Please try again in a few seconds.";
const SEARCH_RATE_LIMIT_MESSAGE = "Discord is rate limiting message search. Please try again in a few seconds.";

function getDiscordSeriesStatsLookupCacheKey(guildId: string, queueNumber: number): string {
  return `${getDiscordSeriesStatsCacheKey(guildId, queueNumber)}:lookup`;
}

function getActiveQueueLookupCacheKey(guildId: string, channelId: string): string {
  return `live-tracker:active-queue:${guildId}:${channelId}`;
}

function sanitizeRetryAfterSeconds(retryAfterValue: unknown): number {
  if (typeof retryAfterValue !== "number") {
    return DEFAULT_PENDING_RETRY_SECONDS;
  }

  if (!Number.isFinite(retryAfterValue) || retryAfterValue <= 0) {
    return DEFAULT_PENDING_RETRY_SECONDS;
  }

  return retryAfterValue;
}

type VerifyDiscordResponse =
  | { isValid: boolean; rawBody: string; interaction?: never; error?: never }
  | { interaction: APIInteraction; isValid: boolean; rawBody: string; error?: never }
  | { isValid: boolean; rawBody: string; error: string; interaction?: never };

interface InteractionResponse {
  response: JsonResponse;
  jobToComplete?: (() => Promise<void>) | undefined;
}

/**
 * Rate limit information for a specific path
 * https://github.com/discord/discord-api-docs/blob/main/docs/topics/Rate_Limits.md
 *
 * For most API requests made, we return optional HTTP response headers containing the rate limit encountered during your request.
 */
interface RateLimit {
  /**
   * The number of requests that can be made
   */
  limit: number | undefined;

  /**
   * The number of remaining requests that can be made
   */
  remaining: number | undefined;

  /**
   * Epoch time (seconds since 00:00:00 UTC on January 1, 1970) at which the rate limit resets
   */
  reset: number | undefined;

  /**
   * Total time (in seconds) of when the current rate limit bucket will reset. Can have decimals to match previous millisecond ratelimit precision
   */
  resetAfter: number | undefined;

  /**
   * A unique string denoting the rate limit being encountered (non-inclusive of top-level resources in the path)
   */
  bucket: number | undefined;
}

// originally this was built to wrap discord.js and use the provided client
// but in a move to make it work with Cloud Workers (such as Cloudflare Workers or AWS Lambda)
// replacing the outer workings with the expectations of discord HTTP interactions
// but keep the underlying logic the same, so this acts to transform between the two
export class DiscordService {
  private readonly env: Env;
  private readonly logService: LogService;
  private readonly globalFetch: typeof fetch;
  private readonly verifyKey: typeof discordInteractionsVerifyKey;
  private commands: Map<string, BaseCommand> | undefined = undefined;
  private readonly guildMemberCache = new Map<string, APIGuildMember>();
  private readonly rateLimitDebounceMap = new Map<string, { timeout: NodeJS.Timeout; data: string }>();

  constructor({ env, logService, fetch, verifyKey }: DiscordServiceOpts) {
    this.env = env;
    this.logService = logService;
    this.globalFetch = fetch;
    this.verifyKey = verifyKey;
  }

  setCommands(commands: Map<string, BaseCommand>): void {
    this.commands = commands;
  }

  async verifyDiscordRequest(request: Request): Promise<VerifyDiscordResponse> {
    const signature = request.headers.get("x-signature-ed25519");
    const timestamp = request.headers.get("x-signature-timestamp");
    const body = await request.text();
    const isValidRequest =
      signature != null &&
      timestamp != null &&
      (await this.verifyKey(body, signature, timestamp, this.env.DISCORD_PUBLIC_KEY));

    if (!isValidRequest) {
      return { isValid: false, rawBody: body };
    }

    try {
      const parsedInteraction = JSON.parse(body) as APIInteraction;
      return { interaction: parsedInteraction, isValid: true, rawBody: body };
    } catch (error) {
      this.logService.error(error, new Map([["body", body]]));

      return { isValid: false, error: "Invalid JSON", rawBody: body };
    }
  }

  handleInteraction(interaction: APIInteraction): InteractionResponse {
    this.logService.info(
      inspect(interaction, {
        depth: null,
        colors: this.env.MODE === "development",
        compact: this.env.MODE !== "development",
      }),
    );

    const { type } = interaction;
    switch (type) {
      case InteractionType.Ping: {
        return {
          response: new JsonResponse({
            type: InteractionResponseType.Pong,
          }),
        };
      }
      case InteractionType.ApplicationCommand: {
        return this.getCommandToExecute(interaction.data.name, interaction);
      }
      case InteractionType.MessageComponent: {
        return this.getCommandToExecute(
          interaction.data.custom_id,
          interaction as APIMessageComponentButtonInteraction,
        );
      }
      case InteractionType.ModalSubmit: {
        return this.getCommandToExecute(interaction.data.custom_id, interaction);
      }
      case InteractionType.ApplicationCommandAutocomplete: {
        return {
          response: new JsonResponse({
            type: InteractionResponseType.ChannelMessageWithSource,
            data: { content: "Autocomplete not implemented", flags: MessageFlags.Ephemeral },
          } satisfies APIInteractionResponseChannelMessageWithSource),
        };
      }
      default: {
        throw new UnreachableError(type);
      }
    }
  }

  private getCommandToExecute(name: string, interaction: BaseInteraction): InteractionResponse {
    if (!this.commands) {
      this.logService.error("No commands found");

      return {
        response: new JsonResponse({ error: "No commands found" }, { status: 500 }),
      };
    }

    this.logService.info("getCommandToExecute", new Map([["name", name]]));
    const command = this.commands.get(name) ?? this.commands.get(name.split(":", 1)[0] ?? "");
    if (!command) {
      this.logService.warn("Command not found", new Map([["name", name]]));

      return {
        response: new JsonResponse({ error: "Command not found" }, { status: 400 }),
      };
    }

    const { response, jobToComplete } = command.execute(interaction);

    return {
      response: new JsonResponse(response),
      jobToComplete,
    };
  }

  extractSubcommand(interaction: APIApplicationCommandInteraction, name: string): SubcommandData {
    if (interaction.data.type !== ApplicationCommandType.ChatInput) {
      throw new Error("Unexpected interaction type");
    }
    if (interaction.data.name !== name) {
      throw new Error("Unexpected interaction name");
    }

    const subcommand = interaction.data.options?.[0] as APIApplicationCommandSubcommandOption | undefined;
    if (!subcommand) {
      throw new Error("No subcommand found");
    }

    const options = subcommand.options as APIApplicationCommandInteractionDataBasicOption[] | undefined;
    return {
      name: subcommand.name,
      options: options,
      mappedOptions:
        options?.reduce((acc, option) => {
          acc.set(option.name, option.value);
          return acc;
        }, new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>()) ??
        new Map<string, APIApplicationCommandInteractionDataBasicOption["value"]>(),
    };
  }

  extractModalSubmitData(interaction: APIModalSubmitInteraction): Map<string, string> {
    const data = new Map<string, string>();
    for (const component of interaction.data.components) {
      if (component.type === ComponentType.ActionRow) {
        for (const subComponent of component.components) {
          data.set(subComponent.custom_id, subComponent.value);
        }
      } else if (component.type === ComponentType.Label && component.component.type === ComponentType.TextInput) {
        data.set(component.component.custom_id, component.component.value);
      }
    }
    return data;
  }

  async getTeamsFromQueueResult(guildId: string, channelId: string, queue: number | undefined): Promise<QueueData> {
    const messages = await this.fetch<APIMessage[]>(Routes.channelMessages(channelId), {
      method: "GET",
      queryParameters: { limit: 100 },
    });

    const queueTitlePattern = new RegExp(`Winner For Queue#${queue != null ? `${queue.toString()}(?!\\d)` : ""}`);
    const queueMessage = this.findNeatQueueMessage(
      messages,
      (message) => message.embeds.find((embed) => queueTitlePattern.test(embed.title ?? "")) != null,
    );

    if (!queueMessage) {
      this.logService.debug(
        "No queue message found",
        new Map([
          ["channel", channelId],
          ["queue", queue ?? ""],
        ]),
      );
      throw new EndUserError(
        `No queue found within the last 100 messages of <#${channelId}>${queue != null ? `, with queue number ${queue.toString()}` : ""}. If the results are in a different channel to this one, please specify the channel with the \`/stats neatqueue channel:\` option.`,
        {
          errorType: EndUserErrorType.WARNING,
          handled: true,
        },
      );
    }

    this.logService.debug("Found queue message", new Map([["queueMessage", JSON.stringify(queueMessage)]]));

    const embed = Preconditions.checkExists(queueMessage.embeds[0], "No embed found");
    const extractedQueueNumber = embed.title != null ? Number(/\b#(\d+)\b/.exec(embed.title)?.[1] ?? 0) : 0;

    const queueData = this.buildQueueDataFromMessage(
      guildId,
      queueMessage,
      embed,
      queue ?? extractedQueueNumber,
      false,
    );
    this.logService.debug("Found queue data", new Map([["queueData", JSON.stringify(queueData)]]));
    return queueData;
  }

  async getSeriesStatsLookup(
    guildId: string,
    queueNumber: number,
  ): Promise<DiscordSeriesStats | DiscordSeriesLookupResult | DiscordSeriesStatsForbidden> {
    try {
      const cached = await this.getCachedDiscordSeriesStats(guildId, queueNumber);
      if (cached != null) {
        return cached;
      }

      const manualMatchIds = await this.getManualSeriesMatchIds(guildId, queueNumber);
      if (manualMatchIds != null) {
        return { status: "lookup-resolved", guildId, queueNumber, matchIds: manualMatchIds, isManualSeries: true };
      }

      const cachedLookup = await this.getCachedDiscordSeriesLookupResult(guildId, queueNumber);
      if (cachedLookup != null) {
        return cachedLookup;
      }

      const lookupResult = await this.findDiscordSeriesLookupResult(guildId, queueNumber);
      await this.cacheDiscordSeriesLookupResult(lookupResult);
      return lookupResult;
    } catch (error) {
      if (error instanceof DiscordError && error.httpStatus === 429) {
        return await this.cacheDiscordSeriesPending(
          guildId,
          queueNumber,
          (error.restError as { retry_after?: unknown }).retry_after,
        );
      }

      if (error instanceof DiscordError && error.httpStatus === 403) {
        return getForbiddenDiscordSeriesStats(guildId, queueNumber);
      }

      throw error;
    }
  }

  async getSeriesStatsDetailLookup(
    guildId: string,
    queueNumber: number,
  ): Promise<DiscordSeriesLookupResult | DiscordSeriesStatsForbidden> {
    const lookup = await this.getSeriesStatsLookup(guildId, queueNumber);
    if (lookup.status === "forbidden") {
      return lookup;
    }

    const manualMatchIds = await this.getManualSeriesMatchIds(guildId, queueNumber);
    if (manualMatchIds != null) {
      return { status: "lookup-resolved", guildId, queueNumber, matchIds: manualMatchIds, isManualSeries: true };
    }

    if (lookup.status !== "resolved") {
      return lookup;
    }

    return { status: "lookup-resolved", guildId, queueNumber, matchIds: lookup.matchIds, isManualSeries: false };
  }

  async getSeriesStats({
    guildId,
    queueNumber,
    resolveRenderData,
  }: {
    guildId: string;
    queueNumber: number;
    resolveRenderData: (
      matchIds: string[],
      isManualSeries: boolean,
    ) => Promise<DiscordSeriesStatsResolved["renderData"]>;
  }): Promise<DiscordSeriesStats | DiscordSeriesStatsForbidden> {
    const lookupOrCached = await this.getSeriesStatsLookup(guildId, queueNumber);

    if (lookupOrCached.status === "pending-index") {
      return lookupOrCached;
    }

    if (lookupOrCached.status === "not-found") {
      return lookupOrCached;
    }

    if (lookupOrCached.status === "forbidden") {
      return lookupOrCached;
    }

    if (lookupOrCached.status === "resolved") {
      return lookupOrCached;
    }

    const renderData = await resolveRenderData(lookupOrCached.matchIds, lookupOrCached.isManualSeries === true);
    const resolvedResponse: DiscordSeriesStats = {
      status: "resolved",
      guildId,
      queueNumber,
      matchIds: lookupOrCached.matchIds,
      renderData,
    };

    await this.cacheResolvedDiscordSeriesStats({
      guildId,
      queueNumber,
      matchIds: lookupOrCached.matchIds,
      renderData,
    });

    return resolvedResponse;
  }

  private async getCachedDiscordSeriesStats(guildId: string, queueNumber: number): Promise<DiscordSeriesStats | null> {
    const cacheKey = getDiscordSeriesStatsCacheKey(guildId, queueNumber);
    const cached = await this.env.APP_DATA.get<DiscordSeriesStats>(cacheKey, { type: "json" });
    if (cached == null || typeof cached !== "object") {
      return null;
    }

    const cachedParseResult = discordSeriesStatsContract.safeParse(cached);
    if (cachedParseResult.success) {
      return cachedParseResult.data;
    }

    this.logService.warn(
      "Invalid cached discord series stats payload, treating as cache miss",
      new Map([["cacheKey", cacheKey]]),
    );
    return null;
  }

  private async findDiscordSeriesLookupResult(
    guildId: string,
    queueNumber: number,
  ): Promise<DiscordSeriesLookupResult> {
    const searchResponse = await this.searchGuildMessages(guildId, {
      content: `Series stats for queue #${queueNumber.toString()}`,
      author_id: [this.env.DISCORD_APP_ID],
      author_type: [MessageSearchAuthorType.Bot],
      sort_by: MessageSearchSortMode.Timestamp,
      sort_order: "desc",
      limit: 25,
    });

    if ("retry_after" in searchResponse) {
      return {
        status: "pending-index",
        guildId,
        queueNumber,
        retryAfterSeconds: sanitizeRetryAfterSeconds(searchResponse.retry_after),
      };
    }

    const flattenedMessages = searchResponse.messages.flatMap((messages: APIMessage[]): APIMessage[] => messages);
    const blueOverviewCandidates = flattenedMessages.filter(
      (message: APIMessage) => getDiscordSeriesOverviewEmbed(message, queueNumber) != null,
    );

    if (blueOverviewCandidates.length === 0) {
      return {
        status: "not-found",
        guildId,
        queueNumber,
        reason: "No matching series overview embeds found",
      };
    }

    const selectedOverviewMessage = Preconditions.checkExists(blueOverviewCandidates[0]);
    const matchIds = extractDiscordSeriesMatchIdsFromEmbeds(selectedOverviewMessage.embeds);

    if (matchIds.length === 0) {
      return {
        status: "not-found",
        guildId,
        queueNumber,
        reason: "Series overview embed found but no match IDs were discoverable",
      };
    }

    return {
      status: "lookup-resolved",
      guildId,
      queueNumber,
      matchIds,
    };
  }

  private async cacheDiscordSeriesPending(
    guildId: string,
    queueNumber: number,
    retryAfterValue: unknown,
  ): Promise<DiscordSeriesStatsPending> {
    const pendingResponse: DiscordSeriesStatsPending = {
      status: "pending-index",
      guildId,
      queueNumber,
      retryAfterSeconds: sanitizeRetryAfterSeconds(retryAfterValue),
    };
    const cacheKey = getDiscordSeriesStatsCacheKey(guildId, queueNumber);
    await this.env.APP_DATA.put(cacheKey, JSON.stringify(pendingResponse), {
      expirationTtl: PENDING_CACHE_TTL_SECONDS,
    });

    return pendingResponse;
  }

  private async cacheDiscordSeriesLookupResult(lookupResult: DiscordSeriesLookupResult): Promise<void> {
    const cacheKey = getDiscordSeriesStatsCacheKey(lookupResult.guildId, lookupResult.queueNumber);
    const lookupCacheKey = getDiscordSeriesStatsLookupCacheKey(lookupResult.guildId, lookupResult.queueNumber);

    if (lookupResult.status === "pending-index") {
      await this.env.APP_DATA.put(cacheKey, JSON.stringify(lookupResult), {
        expirationTtl: PENDING_CACHE_TTL_SECONDS,
      });
      return;
    }

    if (lookupResult.status === "not-found") {
      await this.env.APP_DATA.put(cacheKey, JSON.stringify(lookupResult), {
        expirationTtl: NOT_FOUND_CACHE_TTL_SECONDS,
      });
      return;
    }

    await this.env.APP_DATA.put(lookupCacheKey, JSON.stringify(lookupResult), {
      expirationTtl: DISCORD_SERIES_STATS_RESOLVED_CACHE_TTL_SECONDS,
    });
  }

  private async getCachedDiscordSeriesLookupResult(
    guildId: string,
    queueNumber: number,
  ): Promise<DiscordSeriesLookupResult | null> {
    const lookupCacheKey = getDiscordSeriesStatsLookupCacheKey(guildId, queueNumber);
    const cached = await this.env.APP_DATA.get<DiscordSeriesLookupResult>(lookupCacheKey, { type: "json" });
    if (cached == null || typeof cached !== "object") {
      return null;
    }

    if (cached.status !== "lookup-resolved") {
      return null;
    }

    if (cached.guildId !== guildId || cached.queueNumber !== queueNumber) {
      this.logService.warn(
        "Invalid cached discord series lookup payload, treating as cache miss",
        new Map([
          ["cacheKey", lookupCacheKey],
          ["reason", "Mismatched guildId or queueNumber"],
        ]),
      );
      return null;
    }

    const hasValidManualMarker = cached.isManualSeries == null || typeof cached.isManualSeries === "boolean";
    const hasValidMatchIds =
      Array.isArray(cached.matchIds) && cached.matchIds.every((matchId) => typeof matchId === "string");
    if (!hasValidMatchIds || !hasValidManualMarker) {
      this.logService.warn(
        "Invalid cached discord series lookup payload, treating as cache miss",
        new Map([
          ["cacheKey", lookupCacheKey],
          ["reason", "matchIds must be strings and isManualSeries must be a boolean when present"],
        ]),
      );
      return null;
    }

    return cached;
  }

  async cacheResolvedDiscordSeriesStats({
    guildId,
    queueNumber,
    matchIds,
    renderData,
  }: {
    guildId: string;
    queueNumber: number;
    matchIds: string[];
    renderData: DiscordSeriesStatsResolved["renderData"];
  }): Promise<void> {
    const cacheKey = getDiscordSeriesStatsCacheKey(guildId, queueNumber);
    const resolvedResponse: DiscordSeriesStatsResolved = {
      status: "resolved",
      guildId,
      queueNumber,
      matchIds,
      renderData,
    };

    await this.env.APP_DATA.put(cacheKey, JSON.stringify(resolvedResponse), {
      expirationTtl: DISCORD_SERIES_STATS_RESOLVED_CACHE_TTL_SECONDS,
    });
  }

  async cacheDiscordSeriesMatchIds(guildId: string, queueNumber: number, matchIds: string[]): Promise<void> {
    const key = getDiscordSeriesStatsMatchIdsKey(guildId, queueNumber);
    await this.env.APP_DATA.put(key, JSON.stringify(matchIds));
    await Promise.all([
      this.env.APP_DATA.delete(getDiscordSeriesStatsCacheKey(guildId, queueNumber)),
      this.env.APP_DATA.delete(getDiscordSeriesStatsLookupCacheKey(guildId, queueNumber)),
    ]);
  }

  private async getManualSeriesMatchIds(guildId: string, queueNumber: number): Promise<string[] | null> {
    const key = getDiscordSeriesStatsMatchIdsKey(guildId, queueNumber);
    const matchIds = await this.env.APP_DATA.get(key, { type: "json" });
    if (matchIds == null) {
      return null;
    }

    if (
      !Array.isArray(matchIds) ||
      matchIds.length === 0 ||
      !matchIds.every((matchId) => typeof matchId === "string")
    ) {
      this.logService.warn(
        "Invalid manual discord series match IDs, treating as not found",
        new Map([["cacheKey", key]]),
      );
      return null;
    }

    return matchIds;
  }

  async getTeamsFromMessage(guildId: string, message: APIMessage): Promise<QueueData> {
    if (!(message.author.bot ?? false) || message.author.id !== NEAT_QUEUE_BOT_USER_ID) {
      throw new EndUserError("This message is not from NeatQueue.", {
        errorType: EndUserErrorType.ERROR,
        handled: true,
      });
    }

    const [embed] = message.embeds;
    if (!embed) {
      throw new EndUserError("This NeatQueue message doesn't contain team information.", {
        errorType: EndUserErrorType.ERROR,
        handled: true,
      });
    }

    const isResultMessage = /Winner For Queue#\d+/.test(embed.title ?? "");
    if (!isResultMessage) {
      throw new EndUserError("This NeatQueue message doesn't contain series results.", {
        errorType: EndUserErrorType.ERROR,
        handled: true,
      });
    }

    const queueNumber = embed.title != null ? Number(/Queue#(\d+)/.exec(embed.title)?.[1] ?? 0) : 0;
    if (queueNumber === 0) {
      throw new EndUserError("Could not extract queue number from message.", {
        errorType: EndUserErrorType.ERROR,
        handled: true,
      });
    }

    return this.buildQueueDataFromMessage(guildId, message, embed, queueNumber, false);
  }

  /**
   * Manual series have no NeatQueue result, so their teams are recovered from the overview's team lines instead.
   */
  async getTeamsFromSeriesOverview(guildId: string, message: APIMessage, queueNumber: number): Promise<QueueData> {
    const embed = getDiscordSeriesOverviewEmbed(message, queueNumber);
    const teams = embed == null ? [] : extractTeamsFromSeriesOverviewEmbed(embed);
    if (teams.length !== 2) {
      throw new EndUserError(`Could not read the teams from the series stats for queue #${queueNumber.toString()}.`, {
        errorType: EndUserErrorType.ERROR,
        handled: true,
      });
    }

    const members = new Map<string, APIGuildMember>();
    for (const playerId of teams.flatMap((team) => team.playerIds)) {
      members.set(playerId, await this.getGuildMemberOrFormerMember(guildId, playerId));
    }

    return {
      message,
      timestamp: new Date(message.timestamp),
      queue: queueNumber,
      teams: teams.map((team) => ({
        name: team.name,
        players: team.playerIds.map((playerId) => Preconditions.checkExists(members.get(playerId))),
        unlinkedGamertags: [...team.unlinkedGamertags],
      })),
    };
  }

  async getTeamsFromQueueChannel(guildId: string, channelId: string): Promise<QueueData | null> {
    const messages = await this.fetch<APIMessage[]>(Routes.channelMessages(channelId), {
      method: "GET",
      queryParameters: { limit: 100 },
    });

    const neatQueueMessages = messages.filter(
      (message) => (message.author.bot ?? false) && message.author.id === NEAT_QUEUE_BOT_USER_ID,
    );

    if (neatQueueMessages.length === 0) {
      throw new EndUserError(
        "This channel doesn't appear to be a NeatQueue channel. No messages from NeatQueue found.",
        {
          errorType: EndUserErrorType.WARNING,
          handled: true,
        },
      );
    }

    // Look for active teams message (format: "⚔️ Queue#4680")
    const activeTeamsMessage = this.findNeatQueueMessage(
      neatQueueMessages,
      (message) => message.embeds.find((embed) => /^⚔️ Queue#\d+/.test(embed.title ?? "")) != null,
    );

    if (!activeTeamsMessage) {
      throw new EndUserError("No active queue found in this channel. Try again after teams have been assigned.", {
        errorType: EndUserErrorType.WARNING,
        handled: true,
      });
    }

    this.logService.debug(
      "Found active teams message",
      new Map([["activeTeamsMessage", JSON.stringify(activeTeamsMessage)]]),
    );

    const embed = Preconditions.checkExists(activeTeamsMessage.embeds[0], "No embed found");

    // Extract queue number from title (e.g., "⚔️ Queue#4680" → 4680)
    const queueNumber = embed.title != null ? Number(/Queue#(\d+)/.exec(embed.title)?.[1] ?? 0) : 0;
    if (queueNumber === 0) {
      throw new EndUserError("Could not extract queue number from active teams message.", {
        errorType: EndUserErrorType.WARNING,
        handled: true,
      });
    }

    this.cacheActiveQueueNumber(guildId, channelId, queueNumber);

    return this.buildQueueDataFromMessage(
      guildId,
      activeTeamsMessage,
      embed,
      queueNumber,
      true, // Clean team names for active queue messages
    );
  }

  async getActiveQueueNumber(guildId: string, channelId: string): Promise<number | null> {
    const cachedQueueNumber = await this.getCachedActiveQueueNumber(guildId, channelId);
    if (cachedQueueNumber != null) {
      return cachedQueueNumber;
    }

    try {
      const activeQueueData = Preconditions.checkExists(
        await this.getTeamsFromQueueChannel(guildId, channelId),
        "No active queue data found",
      );
      return activeQueueData.queue;
    } catch (error) {
      if (error instanceof EndUserError && error.errorType === EndUserErrorType.WARNING) {
        return null;
      }
      throw error;
    }
  }

  private cacheActiveQueueNumber(guildId: string, channelId: string, queueNumber: number): void {
    void this.cacheActiveQueueNumberAsync(guildId, channelId, queueNumber);
  }

  private async cacheActiveQueueNumberAsync(guildId: string, channelId: string, queueNumber: number): Promise<void> {
    const cacheKey = getActiveQueueLookupCacheKey(guildId, channelId);
    const payload = { guildId, channelId, queueNumber };

    try {
      await this.env.APP_DATA.put(cacheKey, JSON.stringify(payload), {
        expirationTtl: ACTIVE_QUEUE_LOOKUP_CACHE_TTL_SECONDS,
      });
    } catch (error) {
      this.logService.warn(
        error,
        new Map([
          ["cacheKey", cacheKey],
          ["reason", "Failed to cache active queue number"],
        ]),
      );
    }
  }

  private async getCachedActiveQueueNumber(guildId: string, channelId: string): Promise<number | null> {
    const cacheKey = getActiveQueueLookupCacheKey(guildId, channelId);
    let cached: { guildId: string; channelId: string; queueNumber: number } | null;
    try {
      cached = await this.env.APP_DATA.get<{ guildId: string; channelId: string; queueNumber: number }>(cacheKey, {
        type: "json",
      });
    } catch (error) {
      this.logService.warn(
        error,
        new Map([
          ["cacheKey", cacheKey],
          ["reason", "Failed to read cached active queue number"],
        ]),
      );
      return null;
    }

    if (cached == null || typeof cached !== "object") {
      return null;
    }

    if (cached.guildId !== guildId || cached.channelId !== channelId) {
      this.logService.warn(
        "Invalid cached active queue payload, treating as cache miss",
        new Map([
          ["cacheKey", cacheKey],
          ["reason", "Mismatched guildId or channelId"],
        ]),
      );
      return null;
    }

    if (typeof cached.queueNumber !== "number" || !Number.isFinite(cached.queueNumber) || cached.queueNumber <= 0) {
      this.logService.warn(
        "Invalid cached active queue payload, treating as cache miss",
        new Map([
          ["cacheKey", cacheKey],
          ["reason", "queueNumber must be a positive number"],
        ]),
      );
      return null;
    }

    return cached.queueNumber;
  }

  private findNeatQueueMessage(messages: APIMessage[], predicate: (message: APIMessage) => boolean): APIMessage | null {
    const neatQueueMessages = messages.filter(
      (message) => (message.author.bot ?? false) && message.author.id === NEAT_QUEUE_BOT_USER_ID,
    );

    return neatQueueMessages.find(predicate) ?? null;
  }

  private async buildQueueDataFromMessage(
    guildId: string,
    message: APIMessage,
    embed: APIMessage["embeds"][0],
    queueNumber: number,
    cleanTeamNames: boolean,
  ): Promise<QueueData> {
    const fields = Preconditions.checkExists(embed.fields, "No fields found");
    const playerIds = fields.flatMap((field) => this.extractUserIds(field.value));
    this.logService.debug("Extracted player IDs", new Map([["playerIds", playerIds.map((id) => id).join(", ")]]));

    // Fetch full player data for all players
    const playerIdToUserMap = new Map<string, APIGuildMember>();
    for (const playerId of playerIds) {
      const user = await this.getGuildMemberOrFormerMember(guildId, playerId);
      playerIdToUserMap.set(playerId, user);
    }

    return {
      message,
      timestamp: new Date(Preconditions.checkExists(embed.timestamp ?? message.timestamp, "No timestamp found")),
      queue: queueNumber,
      teams: fields.map((field) => ({
        name: cleanTeamNames ? field.name.replace(/__/g, "").trim() : field.name,
        players: this.extractUserIds(field.value).map((id) => Preconditions.checkExists(playerIdToUserMap.get(id))),
      })),
    };
  }

  async updateDeferredReply(
    interactionToken: string,
    data: RESTPostAPIWebhookWithTokenJSONBody,
  ): Promise<RESTPatchAPIChannelMessageResult> {
    const response = await this.fetch<RESTPatchAPIChannelMessageResult>(
      Routes.webhookMessage(this.env.DISCORD_APP_ID, interactionToken),
      { method: "PATCH", body: JSON.stringify(data) },
    );
    return response;
  }

  private handleError(error: unknown, logService: LogService, options?: { suppressLogging?: boolean }): EndUserError {
    const isHandled = error instanceof EndUserError && error.handled;
    if (!isHandled && options?.suppressLogging !== true) {
      logService[error instanceof EndUserError && error.errorType === EndUserErrorType.WARNING ? "warn" : "error"](
        error,
      );
    }

    if (error instanceof Error && error.message === "Too many subrequests.") {
      throw new Error("Too many subrequests.");
    }

    return error instanceof EndUserError
      ? error
      : new EndUserError("An unexpected error has occurred. It has been logged. Sorry for the inconvenience.");
  }

  async updateDeferredReplyWithError(
    interactionToken: string,
    error: unknown,
    options?: {
      preserveMessage?: PreservedMessageContent | undefined;
      errorEmbedFooter?: string;
      suppressErrorLogging?: boolean;
    },
  ): Promise<APIMessage | undefined> {
    try {
      const endUserError =
        options?.suppressErrorLogging === true
          ? this.handleError(error, this.logService, { suppressLogging: true })
          : this.handleError(error, this.logService);
      const preservedMessage = options?.preserveMessage;
      const errorEmbedFooter = options?.errorEmbedFooter;
      const errorEmbed = {
        ...endUserError.discordEmbed,
        ...(errorEmbedFooter != null ? { footer: { text: errorEmbedFooter } } : {}),
      };

      return await this.updateDeferredReply(interactionToken, {
        embeds: this.getEmbedsForErrorUpdate(preservedMessage, errorEmbed, errorEmbedFooter),
        components: this.getComponentsForErrorUpdate(preservedMessage, endUserError),
      });
    } catch (updateError) {
      this.logService.error(updateError, this.getErrorUpdateFailureContext(error, options?.preserveMessage));
      return undefined;
    }
  }

  async updateMessageWithError(
    channelId: string,
    messageId: string,
    error: unknown,
    options?: { preserveMessage?: PreservedMessageContent; errorEmbedFooter?: string; suppressErrorLogging?: boolean },
  ): Promise<APIMessage | undefined> {
    try {
      const endUserError =
        options?.suppressErrorLogging === true
          ? this.handleError(error, this.logService, { suppressLogging: true })
          : this.handleError(error, this.logService);
      const preservedMessage = options?.preserveMessage;
      const errorEmbedFooter = options?.errorEmbedFooter;
      const errorEmbed = {
        ...endUserError.discordEmbed,
        ...(errorEmbedFooter != null ? { footer: { text: errorEmbedFooter } } : {}),
      };
      return await this.fetch<APIMessage>(Routes.channelMessage(channelId, messageId), {
        method: "PATCH",
        body: JSON.stringify({
          embeds: this.getEmbedsForErrorUpdate(preservedMessage, errorEmbed, errorEmbedFooter),
        }),
      });
    } catch (updateError) {
      this.logService.error(
        updateError,
        new Map([
          ...this.getErrorUpdateFailureContext(error, options?.preserveMessage),
          ["channelId", channelId],
          ["messageId", messageId],
        ]),
      );
      return undefined;
    }
  }

  /**
   * The interaction token is deliberately omitted: it grants edit access to the message.
   */
  private getErrorUpdateFailureContext(
    originalError: unknown,
    preserveMessage: PreservedMessageContent | undefined,
  ): Map<string, JsonAny> {
    return new Map<string, JsonAny>([
      ["reason", "Failed to deliver error embed, leaving the user without feedback"],
      ["originalError", originalError instanceof Error ? originalError.message : String(originalError)],
      ["preservedMessageId", preserveMessage?.id ?? null],
    ]);
  }

  private getEmbedsForErrorUpdate(
    preservedMessage: PreservedMessageContent | undefined,
    errorEmbed: APIMessage["embeds"][number],
    errorEmbedFooter: string | undefined,
  ): APIMessage["embeds"] {
    if (preservedMessage == null) {
      return [errorEmbed];
    }

    const preservedEmbeds =
      errorEmbedFooter == null
        ? preservedMessage.embeds
        : preservedMessage.embeds.filter((embed) => embed.footer?.text !== errorEmbedFooter);
    return [...preservedEmbeds.slice(-9), errorEmbed];
  }

  private getComponentsForErrorUpdate(
    preservedMessage: PreservedMessageContent | undefined,
    endUserError: EndUserError,
  ): APIMessageTopLevelComponent[] {
    const errorActions = endUserError.discordActions;
    if (preservedMessage == null) {
      return errorActions;
    }

    const preservedComponents = preservedMessage.components ?? [];
    return errorActions.length === 0
      ? [...preservedComponents]
      : [...preservedComponents.slice(-(DISCORD_MAX_ACTION_ROWS - errorActions.length)), ...errorActions];
  }

  async getGuild(guildId: string): Promise<APIGuild> {
    return this.fetch<APIGuild>(Routes.guild(guildId), {
      method: "GET",
      cf: { cacheTtlByStatus: { "200-299": TimeInSeconds["1_MINUTE"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 } },
    });
  }

  async getGuildPreferredLocale(guildId: string): Promise<Locale> {
    try {
      const { preferred_locale } = await this.getGuild(guildId);

      return preferred_locale;
    } catch (error) {
      this.logService.warn(
        error,
        new Map([
          ["guildId", guildId],
          ["reason", "Failed to load guild preferred locale"],
        ]),
      );
      return Locale.EnglishUS;
    }
  }

  getGuildIconUrl(id: string, icon: string | null): string | null {
    if (icon != null && icon !== "") {
      return `https://cdn.discordapp.com/icons/${id}/${icon}.webp?animated=true`;
    }
    return null;
  }

  async getChannel(channelId: string): Promise<APIChannel> {
    return this.fetch<APIChannel>(Routes.channel(channelId), {
      method: "GET",
      cf: { cacheTtlByStatus: { "200-299": TimeInSeconds["1_MINUTE"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 } },
    });
  }

  async getGuildChannels(guildId: string): Promise<APIChannel[]> {
    return this.fetch<APIChannel[]>(Routes.guildChannels(guildId), {
      method: "GET",
      cf: { cacheTtlByStatus: { "200-299": TimeInSeconds["1_MINUTE"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 } },
    });
  }

  async searchGuildMessages(
    guildId: string,
    query: RESTGetAPIGuildMessagesSearchQuery,
  ): Promise<RESTGetAPIGuildMessagesSearchResult> {
    const queryParameters: Record<string, string | number | boolean | (string | number | boolean)[]> = {
      ...query,
    };

    return this.fetch<RESTGetAPIGuildMessagesSearchResult>(Routes.guildMessagesSearch(guildId), {
      method: "GET",
      queryParameters,
    });
  }

  async searchGuildMembers(guildId: string, query: string): Promise<RESTGetAPIGuildMembersSearchResult> {
    return this.fetch<RESTGetAPIGuildMembersSearchResult>(Routes.guildMembersSearch(guildId), {
      method: "GET",
      queryParameters: { query, limit: 1000 },
    });
  }

  async getGuildMember(
    guildId: string,
    userId: string,
    options?: { useEdgeCache: boolean },
  ): Promise<RESTGetAPIGuildMemberResult> {
    const cacheKey = this.getGuildMemberCacheKey(guildId, userId);
    const useEdgeCache = options?.useEdgeCache ?? true;

    if (!useEdgeCache) {
      const user = await this.fetch<RESTGetAPIGuildMemberResult>(Routes.guildMember(guildId, userId), {
        method: "GET",
      });
      this.guildMemberCache.set(cacheKey, user);
      return user;
    }

    if (!this.guildMemberCache.has(cacheKey)) {
      const user = await this.fetch<RESTGetAPIGuildMemberResult>(Routes.guildMember(guildId, userId), {
        method: "GET",
        cf: {
          cacheTtlByStatus: {
            "200-299": TimeInSeconds["5_MINUTES"],
            404: TimeInSeconds["1_MINUTE"],
            "500-599": 0,
          },
        },
      });
      this.guildMemberCache.set(cacheKey, user);
    }

    return Preconditions.checkExists(this.guildMemberCache.get(cacheKey));
  }

  async computeMemberPermissions(guildId: string, userId: string): Promise<bigint> {
    const guild = await this.getGuild(guildId);

    if (guild.owner_id === userId) {
      return ALL_PERMISSIONS_BITMASK;
    }

    const guildMember = await this.getGuildMember(guildId, userId, { useEdgeCache: false });

    const everyoneRole = guild.roles.find((role) => role.id === guild.id);
    let permissions = BigInt(everyoneRole?.permissions ?? "0");

    for (const roleId of guildMember.roles) {
      if (roleId === guild.id) {
        continue;
      }

      const role = guild.roles.find((guildRole) => guildRole.id === roleId);
      if (role == null) {
        continue;
      }

      permissions |= BigInt(role.permissions);
    }

    if ((permissions & PermissionFlagsBits.Administrator) !== 0n) {
      return ALL_PERMISSIONS_BITMASK;
    }

    return permissions;
  }

  async setInteractionMetadata(key: string, data: Record<string, unknown>): Promise<void> {
    await this.env.APP_DATA.put(`interactionMetadata:${key}`, JSON.stringify(data), {
      expirationTtl: TimeInSeconds["1_HOUR"],
    });
  }

  async getInteractionMetadata<T extends Record<string, unknown>>(key: string): Promise<T | null> {
    return this.env.APP_DATA.get<T>(`interactionMetadata:${key}`, "json");
  }

  async getMessage(channelId: string, messageId: string): Promise<APIMessage> {
    return this.fetch<APIMessage>(Routes.channelMessage(channelId, messageId), {
      method: "GET",
      cf: { cacheTtlByStatus: { "200-299": TimeInSeconds["1_MINUTE"], 404: TimeInSeconds["1_MINUTE"], "500-599": 0 } },
    });
  }

  async getMessageFromInteractionToken(interactionToken: string): Promise<RESTGetAPIWebhookWithTokenMessageResult> {
    return this.fetch<RESTGetAPIWebhookWithTokenMessageResult>(
      Routes.webhookMessage(this.env.DISCORD_APP_ID, interactionToken),
    );
  }

  async getMessages(channelId: string): Promise<APIMessage[]> {
    return this.fetch<APIMessage[]>(Routes.channelMessages(channelId), {
      method: "GET",
    });
  }

  private flattenSearchMessages(searchResponse: RESTGetAPIGuildMessagesSearchResult): APIMessage[] {
    return this.getSearchResultGroups(searchResponse).flatMap((group) => {
      const searchResult = group.at(-1);
      return searchResult != null ? [searchResult] : [];
    });
  }

  private getSearchResultGroups(searchResponse: RESTGetAPIGuildMessagesSearchResult): APIMessage[][] {
    if ("retry_after" in searchResponse) {
      const isSearchIndexNotReady =
        searchResponse.code === 110000 ||
        (typeof searchResponse.message === "string" && searchResponse.message.includes("search index is not ready"));
      if (isSearchIndexNotReady) {
        throw new EndUserError(SEARCH_INDEXING_MESSAGE, { errorType: EndUserErrorType.WARNING, handled: true });
      }

      throw new EndUserError(SEARCH_RATE_LIMIT_MESSAGE, { errorType: EndUserErrorType.WARNING, handled: true });
    }

    return searchResponse.messages;
  }

  async findSeriesOverviewMessage(guildId: string, queueNumber: number): Promise<APIMessage | undefined> {
    const searchResponse = await this.searchGuildMessages(guildId, {
      content: `Series stats for queue #${queueNumber.toString()}`,
      author_id: [this.env.DISCORD_APP_ID],
      author_type: [MessageSearchAuthorType.Bot],
      sort_by: MessageSearchSortMode.Timestamp,
      sort_order: "desc",
      limit: SEARCH_RESULT_PAGE_SIZE,
    });

    const messages = this.flattenSearchMessages(searchResponse);
    return messages.find((message) => getDiscordSeriesOverviewEmbed(message, queueNumber) != null);
  }

  async findExistingSeriesStatsThreadLocation(
    guildId: string,
    queueNumber: number,
  ): Promise<ExistingSeriesStatsThreadLocation | undefined> {
    const message = await this.findSeriesOverviewMessage(guildId, queueNumber);
    if (message == null) {
      return undefined;
    }

    if (message.thread != null) {
      return {
        threadId: message.thread.id,
        parentOverviewMessage: { channelId: message.channel_id, messageId: message.id },
      };
    }

    const channel = await this.getChannel(message.channel_id);
    const isThreadChannel = [
      ChannelType.PublicThread,
      ChannelType.PrivateThread,
      ChannelType.AnnouncementThread,
    ].includes(channel.type);

    return isThreadChannel ? { threadId: channel.id } : undefined;
  }

  async findBotMessagesInThread(guildId: string, threadId: string): Promise<APIMessage[]> {
    const allMessages: APIMessage[] = [];

    for (let page = 0; page < MAX_SEARCH_RESULT_PAGES; page++) {
      const searchResponse = await this.searchGuildMessages(guildId, {
        channel_id: [threadId],
        author_id: [this.env.DISCORD_APP_ID],
        author_type: [MessageSearchAuthorType.Bot],
        sort_by: MessageSearchSortMode.Timestamp,
        sort_order: "desc",
        limit: SEARCH_RESULT_PAGE_SIZE,
        offset: page * SEARCH_RESULT_PAGE_SIZE,
      });

      const messages = this.flattenSearchMessages(searchResponse);
      allMessages.push(...messages);

      if (messages.length < SEARCH_RESULT_PAGE_SIZE) {
        return allMessages;
      }
    }

    this.logService.warn(
      "findBotMessagesInThread: reached page limit while paging through search results",
      new Map([
        ["threadId", threadId],
        ["maxPages", MAX_SEARCH_RESULT_PAGES.toString()],
      ]),
    );

    return allMessages;
  }

  async findSeriesErrorMessagesInChannel(
    guildId: string,
    channelId: string,
    { queueNumber, resultsChannelId, afterMessageId }: SeriesErrorMessageQuery,
  ): Promise<APIMessage[]> {
    const errorMessages: APIMessage[] = [];

    for (let page = 0; page < MAX_SEARCH_RESULT_PAGES; page++) {
      const searchResponse = await this.searchGuildMessages(guildId, {
        channel_id: [channelId],
        author_id: [this.env.DISCORD_APP_ID],
        author_type: [MessageSearchAuthorType.Bot],
        min_id: afterMessageId,
        sort_by: MessageSearchSortMode.Timestamp,
        sort_order: "asc",
        limit: SEARCH_RESULT_PAGE_SIZE,
        offset: page * SEARCH_RESULT_PAGE_SIZE,
      });

      const messageGroups = this.getSearchResultGroups(searchResponse);
      const messages = this.flattenSearchMessages(searchResponse);
      errorMessages.push(
        ...messages.filter((message) => isDiscordSeriesErrorMessage(message, queueNumber, resultsChannelId)),
      );

      if (messageGroups.length < SEARCH_RESULT_PAGE_SIZE) {
        return errorMessages;
      }
    }

    this.logService.warn(
      "findSeriesErrorMessagesInChannel: reached page limit while paging through search results",
      new Map([
        ["channelId", channelId],
        ["maxPages", MAX_SEARCH_RESULT_PAGES.toString()],
      ]),
    );

    return errorMessages;
  }

  private getGuildMemberCacheKey(guildId: string, userId: string): string {
    return `${guildId}:${userId}`;
  }

  async findQueueNumberForThread(guildId: string, threadId: string): Promise<number | undefined> {
    for (let page = 0; page < MAX_SEARCH_RESULT_PAGES; page++) {
      const searchResponse = await this.searchGuildMessages(guildId, {
        channel_id: [threadId],
        author_id: [this.env.DISCORD_APP_ID],
        author_type: [MessageSearchAuthorType.Bot],
        sort_by: MessageSearchSortMode.Timestamp,
        sort_order: "desc",
        limit: SEARCH_RESULT_PAGE_SIZE,
        offset: page * SEARCH_RESULT_PAGE_SIZE,
      });

      const messages = this.flattenSearchMessages(searchResponse);
      for (const message of messages) {
        const queueNumber = extractQueueNumberFromSeriesOverviewEmbed(message);
        if (queueNumber != null) {
          return queueNumber;
        }
      }

      if (messages.length < SEARCH_RESULT_PAGE_SIZE) {
        return undefined;
      }
    }

    this.logService.warn(
      "findQueueNumberForThread: reached page limit without finding an overview embed",
      new Map([
        ["threadId", threadId],
        ["maxPages", MAX_SEARCH_RESULT_PAGES.toString()],
      ]),
    );

    return undefined;
  }

  async createMessage(
    channelId: string,
    data: RESTPostAPIChannelMessageJSONBody,
  ): Promise<RESTPostAPIChannelMessageResult> {
    return this.fetch<RESTPostAPIChannelMessageResult>(Routes.channelMessages(channelId), {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async startThreadFromMessage(
    channelId: string,
    message: string,
    name: string,
    autoArchiveDuration: ThreadAutoArchiveDuration = ThreadAutoArchiveDuration.OneHour,
  ): Promise<RESTPostAPIChannelThreadsResult> {
    if (name.length > 100) {
      return Promise.reject(new Error("Thread name must be 100 characters or fewer"));
    }

    const data: RESTPostAPIChannelMessagesThreadsJSONBody = {
      name,
      auto_archive_duration: autoArchiveDuration,
    };

    return this.fetch<RESTPostAPIChannelThreadsResult>(Routes.threads(channelId, message), {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async editMessage(
    channelId: string,
    messageId: string,
    data: RESTPostAPIChannelMessageJSONBody,
  ): Promise<RESTPatchAPIChannelMessageResult> {
    return this.fetch<RESTPatchAPIChannelMessageResult>(Routes.channelMessage(channelId, messageId), {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  async deleteMessage(channelId: string, messageId: string, reason: string): Promise<void> {
    await this.fetch(Routes.channelMessage(channelId, messageId), {
      method: "DELETE",
      headers: {
        "X-Audit-Log-Reason": reason,
      },
    });
  }

  async deleteChannel(channelId: string, reason: string): Promise<void> {
    await this.fetch(Routes.channel(channelId), {
      method: "DELETE",
      headers: {
        "X-Audit-Log-Reason": reason,
      },
    });
  }

  async bulkDeleteMessages(channelId: string, messageIds: string[], reason: string): Promise<void> {
    if (messageIds.length === 0) {
      return;
    }
    if (messageIds.length < 2 && messageIds[0] != null) {
      return this.deleteMessage(channelId, messageIds[0], reason);
    }
    if (messageIds.length < 2 || messageIds.length > 100) {
      throw new Error("Message IDs length must be between 2 and 100 for bulk delete.");
    }

    await this.fetch(Routes.channelBulkDelete(channelId), {
      method: "POST",
      body: JSON.stringify({ messages: messageIds }),
      headers: {
        "X-Audit-Log-Reason": reason,
      },
    });
  }

  async updateChannel(channelId: string, data: { name?: string; reason?: string }): Promise<APIChannel> {
    const headers: Record<string, string> = {};
    if (data.reason != null && data.reason !== "") {
      headers["X-Audit-Log-Reason"] = data.reason;
    }

    return this.fetch<APIChannel>(Routes.channel(channelId), {
      method: "PATCH",
      body: JSON.stringify({ name: data.name }),
      headers,
    });
  }

  /**
   * Best-effort thread rename: never throws, and fails fast on rate limits
   * (Discord only allows a couple of renames per channel every 10 minutes).
   */
  async trySetThreadName(threadId: string, name: string, currentName?: string | null): Promise<void> {
    if (name === currentName) {
      return;
    }

    if (name.length > 100) {
      this.logService.info(
        "Skipping thread rename, name exceeds 100 characters",
        new Map([
          ["threadId", threadId],
          ["name", name],
        ]),
      );
      return;
    }

    try {
      await this.fetch<APIChannel>(
        Routes.channel(threadId),
        { method: "PATCH", body: JSON.stringify({ name }) },
        true,
        true,
      );
    } catch (error) {
      this.logService.info(
        "Failed to rename thread",
        new Map([
          ["threadId", threadId],
          ["name", name],
          ["error", String(error)],
        ]),
      );
    }
  }

  async getUsers(guildId: string, discordIds: string[]): Promise<APIGuildMember[]> {
    // doing it sequentially to better handle rate limit
    const users: APIGuildMember[] = [];
    for (const discordId of discordIds) {
      const user = await this.getGuildMemberOrFormerMember(guildId, discordId);
      users.push(user);
    }

    return users;
  }

  // Players can leave the server before the series result is processed.
  async getGuildMemberOrFormerMember(guildId: string, userId: string): Promise<APIGuildMember> {
    try {
      return await this.getGuildMember(guildId, userId);
    } catch (error) {
      if (!(error instanceof DiscordError) || error.restError.code !== DISCORD_UNKNOWN_MEMBER_ERROR_CODE) {
        throw error;
      }

      this.logService.info(
        "Guild member not found, falling back to Discord user",
        new Map([
          ["guildId", guildId],
          ["userId", userId],
        ]),
      );
      const user = await this.fetch<APIUser>(Routes.user(userId), { method: "GET" });
      return { user, roles: [], joined_at: null, deaf: false, mute: false, flags: NO_GUILD_MEMBER_FLAGS };
    }
  }

  hasPermissions(
    guild: APIGuild,
    channel: APIChannel,
    guildMember: APIGuildMember,
    requiredPermissions: bigint[],
  ): { hasAll: boolean; missing: bigint[] } {
    try {
      if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
        throw new Error("Channel is not a text channel or announcement channel");
      }

      const effectivePermissions = this.calculateEffectivePermissions(guild, guildMember, channel);

      const missing: bigint[] = [];
      for (const flag of requiredPermissions) {
        const hasPermission = (effectivePermissions & flag) !== 0n;
        if (!hasPermission) {
          missing.push(flag);
        }
      }

      return { hasAll: missing.length === 0, missing };
    } catch (error) {
      this.logService.warn(error);
      return { hasAll: false, missing: requiredPermissions };
    }
  }

  permissionToString(permission: bigint): string {
    // lifted from node_modules/discord-api-types/payloads/common.d.ts
    const permissionFlagsBits = {
      [PermissionFlagsBits.CreateInstantInvite.toString()]: "Create Instant Invite",
      [PermissionFlagsBits.KickMembers.toString()]: "Kick Members",
      [PermissionFlagsBits.BanMembers.toString()]: "Ban Members",
      [PermissionFlagsBits.Administrator.toString()]: "Administrator",
      [PermissionFlagsBits.ManageChannels.toString()]: "Manage Channels",
      [PermissionFlagsBits.ManageGuild.toString()]: "Manage Guild",
      [PermissionFlagsBits.AddReactions.toString()]: "Add Reactions",
      [PermissionFlagsBits.ViewAuditLog.toString()]: "View Audit Log",
      [PermissionFlagsBits.PrioritySpeaker.toString()]: "Priority Speaker",
      [PermissionFlagsBits.Stream.toString()]: "Stream",
      [PermissionFlagsBits.ViewChannel.toString()]: "View Channel",
      [PermissionFlagsBits.SendMessages.toString()]: "Send Messages",
      [PermissionFlagsBits.SendTTSMessages.toString()]: "Send TTS Messages",
      [PermissionFlagsBits.ManageMessages.toString()]: "Manage Messages",
      [PermissionFlagsBits.EmbedLinks.toString()]: "Embed Links",
      [PermissionFlagsBits.AttachFiles.toString()]: "Attach Files",
      [PermissionFlagsBits.ReadMessageHistory.toString()]: "Read Message History",
      [PermissionFlagsBits.MentionEveryone.toString()]: "Mention Everyone",
      [PermissionFlagsBits.UseExternalEmojis.toString()]: "Use External Emojis",
      [PermissionFlagsBits.ViewGuildInsights.toString()]: "View Guild Insights",
      [PermissionFlagsBits.Connect.toString()]: "Connect",
      [PermissionFlagsBits.Speak.toString()]: "Speak",
      [PermissionFlagsBits.MuteMembers.toString()]: "Mute Members",
      [PermissionFlagsBits.DeafenMembers.toString()]: "Deafen Members",
      [PermissionFlagsBits.MoveMembers.toString()]: "Move Members",
      [PermissionFlagsBits.UseVAD.toString()]: "Use VAD",
      [PermissionFlagsBits.ChangeNickname.toString()]: "Change Nickname",
      [PermissionFlagsBits.ManageNicknames.toString()]: "Manage Nicknames",
      [PermissionFlagsBits.ManageRoles.toString()]: "Manage Roles",
      [PermissionFlagsBits.ManageWebhooks.toString()]: "Manage Webhooks",
      [PermissionFlagsBits.ManageGuildExpressions.toString()]: "Manage Guild Expressions",
      [PermissionFlagsBits.UseApplicationCommands.toString()]: "Use Application Commands",
      [PermissionFlagsBits.RequestToSpeak.toString()]: "Request to Speak",
      [PermissionFlagsBits.ManageEvents.toString()]: "Manage Events",
      [PermissionFlagsBits.ManageThreads.toString()]: "Manage Threads",
      [PermissionFlagsBits.CreatePublicThreads.toString()]: "Create Public Threads",
      [PermissionFlagsBits.CreatePrivateThreads.toString()]: "Create Private Threads",
      [PermissionFlagsBits.UseExternalStickers.toString()]: "Use External Stickers",
      [PermissionFlagsBits.SendMessagesInThreads.toString()]: "Send Messages in Threads",
      [PermissionFlagsBits.UseEmbeddedActivities.toString()]: "Use Embedded Activities",
      [PermissionFlagsBits.ModerateMembers.toString()]: "Moderate Members",
      [PermissionFlagsBits.ViewCreatorMonetizationAnalytics.toString()]: "View Creator Monetization Analytics",
      [PermissionFlagsBits.UseSoundboard.toString()]: "Use Soundboard",
      [PermissionFlagsBits.CreateGuildExpressions.toString()]: "Create Guild Expressions",
      [PermissionFlagsBits.CreateEvents.toString()]: "Create Events",
      [PermissionFlagsBits.UseExternalSounds.toString()]: "Use External Sounds",
      [PermissionFlagsBits.SendVoiceMessages.toString()]: "Send Voice Messages",
      [PermissionFlagsBits.SendPolls.toString()]: "Send Polls",
      [PermissionFlagsBits.UseExternalApps.toString()]: "Use External Apps",
    };

    return Preconditions.checkExists(
      permissionFlagsBits[permission.toString()],
      `Unknown permission: ${permission.toString()}`,
    );
  }

  private calculateEffectivePermissions(
    guild: APIGuild,
    member: APIGuildMember,
    channel: APIGuildChannel<ChannelType.GuildText | ChannelType.GuildAnnouncement>,
  ): bigint {
    const everyoneRole = guild.roles.find((role) => role.id === guild.id);
    let permissions = BigInt(everyoneRole?.permissions ?? "0");

    // Apply role-specific overwrites
    for (const roleId of member.roles) {
      if (roleId === guild.id) {
        continue;
      }

      const role = guild.roles.find((r) => r.id === roleId);
      if (role) {
        permissions |= BigInt(role.permissions);
      }
    }

    if ((permissions & PermissionFlagsBits.Administrator) !== 0n) {
      return ~0n; // All permissions
    }

    if (channel.permission_overwrites && channel.permission_overwrites.length > 0) {
      const everyoneOverwrite = channel.permission_overwrites.find(
        (overwrite) => overwrite.id === guild.id && overwrite.type === OverwriteType.Role,
      );
      if (everyoneOverwrite) {
        permissions &= ~BigInt(everyoneOverwrite.deny);
        permissions |= BigInt(everyoneOverwrite.allow);
      }

      // Apply role-specific overwrites
      for (const roleId of member.roles) {
        const roleOverwrite = channel.permission_overwrites.find(
          (overwrite) => overwrite.id === roleId && overwrite.type === OverwriteType.Role,
        );
        if (roleOverwrite) {
          permissions &= ~BigInt(roleOverwrite.deny);
          permissions |= BigInt(roleOverwrite.allow);
        }
      }

      // Apply member-specific overwrite (highest priority)
      const memberOverwrite = channel.permission_overwrites.find(
        (overwrite) => overwrite.id === member.user.id && overwrite.type === OverwriteType.Member,
      );
      if (memberOverwrite) {
        permissions &= ~BigInt(memberOverwrite.deny);
        permissions |= BigInt(memberOverwrite.allow);
      }
    }

    return permissions;
  }

  getDiscordUserId(interaction: BaseInteraction): string {
    if ("member" in interaction) {
      return Preconditions.checkExists(interaction.member.user, "No user found on interaction").id;
    }
    if ("user" in interaction) {
      return interaction.user.id;
    }

    throw new Error("No user found on interaction");
  }

  getEmojiFromName(name: string): string {
    const appEmojiName = name.replace(/[^a-z0-9_]/gi, "");
    const emojiId = Preconditions.checkExists(AppEmojis.get(appEmojiName), `Emoji not found: ${name}`);

    return `<:${appEmojiName}:${emojiId}>`;
  }

  /**
   * Animated application emojis use Discord's `<a:name:id>` syntax, unlike `getEmojiFromName`'s
   * static `<:name:id>` format.
   */
  getLoadingEmoji(): string {
    return `<a:loading:${LOADING_EMOJI_ID}>`;
  }

  getRankEmoji({
    rankTier,
    subTier,
    measurementMatchesRemaining,
    initialMeasurementMatches,
  }: {
    rankTier: string;
    subTier: number;
    measurementMatchesRemaining: number;
    initialMeasurementMatches: number;
  }): string {
    if (rankTier === "Onyx") {
      return this.getEmojiFromName(`Onyx`);
    }

    if (rankTier === "") {
      return this.getEmojiFromName(
        `Unranked_${(initialMeasurementMatches - measurementMatchesRemaining).toString()}of${initialMeasurementMatches.toString()}`,
      );
    }

    // subTier is 0 indexed, so we add 1 to it
    return this.getEmojiFromName(`${rankTier}${(subTier + 1).toString()}`);
  }

  getTimestamp(isoDate: string, format: "F" | "f" | "D" | "d" | "T" | "t" | "R" = "f"): string {
    const unixTime = getUnixTime(new Date(isoDate));

    return `<t:${unixTime.toString()}:${format}>`;
  }

  getDateFromTimestamp(timestamp: string): Date {
    const match = /<t:(\d+):[FfDdTtR]>/.exec(timestamp);
    if (!match) {
      throw new Error(`Invalid timestamp format: ${timestamp}`);
    }

    const unixTime = Number(match[1]);
    return new Date(unixTime * 1000);
  }

  getReadableAssociationReason(association: DiscordAssociationsRow): string {
    const { AssociationReason: associationReason } = association;
    switch (associationReason) {
      case AssociationReason.CONNECTED: {
        return "Connected Halo account";
      }
      case AssociationReason.MANUAL: {
        return "Manually claimed Halo account";
      }
      case AssociationReason.USERNAME_SEARCH: {
        return "Matched Discord Username to Halo account";
      }
      case AssociationReason.DISPLAY_NAME_SEARCH: {
        return `Matched Discord Display Name to Halo account${
          association.DiscordDisplayNameSearched != null ? ` "${association.DiscordDisplayNameSearched}"` : ""
        }`;
      }
      case AssociationReason.GAME_SIMILARITY: {
        return "Fuzzy matched Discord Username / Display name from a previous series";
      }
      case AssociationReason.UNKNOWN: {
        return "Unknown";
      }
      default: {
        throw new UnreachableError(associationReason);
      }
    }
  }

  private async fetch<T>(
    path: string,
    options: RequestInit &
      (
        | {
            method: "GET";
            queryParameters?: Record<string, string | number | boolean | null | (string | number | boolean | null)[]>;
            body?: never;
          }
        | { method: "PUT" | "POST" | "PATCH" | "DELETE"; body?: RequestInit["body"]; queryParameters?: never }
      ) = {
      method: "GET",
    },
    retry = false,
    bestEffort = false,
  ): Promise<T> {
    // Best-effort requests (e.g. thread renames) have their own tighter Discord limits, so track them
    // separately to avoid making regular requests on the same path wait on them.
    const rateLimitPath = bestEffort ? `${path}#${options.method}` : path;
    const rateLimit = await this.getRateLimitFromAppConfig(rateLimitPath);

    if (rateLimit?.remaining === 0 && rateLimit.reset != null) {
      const now = Date.now();
      const resetTimeMs = rateLimit.reset * 1000;
      if (now < resetTimeMs) {
        const timeUntilReset = resetTimeMs - now;
        if (bestEffort) {
          throw new Error(`Discord rate limit active for ${path}, resets in ${timeUntilReset.toString()}ms`);
        }
        const maxWaitTime = 90 * 1000;
        const waitTime = Math.min(timeUntilReset, maxWaitTime);
        // Warn level: long waits here can push waitUntil jobs past the runtime's post-response limit.
        this.logService.warn(
          "Discord rate limit pre-emptive wait",
          new Map<string, JsonAny>([
            ["path", path],
            ["waitMs", waitTime],
            ["timeUntilResetMs", timeUntilReset],
            ["rateLimit", JSON.stringify(rateLimit)],
          ]),
        );
        await new Promise((resolve) => setTimeout(resolve, waitTime));
      }
    }

    const url = new URL(`/api/v${APIVersion}${path}`, "https://discord.com");
    if (options.method === "GET" && options.queryParameters) {
      for (const [key, value] of Object.entries(options.queryParameters)) {
        if (value == null) {
          continue;
        }

        if (Array.isArray(value)) {
          for (const item of value) {
            if (item == null) {
              continue;
            }
            url.searchParams.append(key, item.toString());
          }
          continue;
        }

        url.searchParams.set(key, value.toString());
      }
    }

    const headers = new Headers(options.headers);
    headers.set("Authorization", `Bot ${this.env.DISCORD_TOKEN}`);
    headers.set("content-type", "application/json;charset=UTF-8");

    const fetchOptions: RequestInit = {
      ...options,
      body: options.body ?? null,
      headers: headers,
    };

    this.logService[retry ? "debug" : "info"](
      "Discord API request",
      new Map([
        ["method", fetchOptions.method],
        ["url", url.toString()],
        ["rateLimit", JSON.stringify(rateLimit ? { ...rateLimit } : null)],
        ["body", JSON.stringify(fetchOptions.body)],
      ]),
    );

    // having to rebind back to global fetch due to Cloudflare Workers
    // https://developers.cloudflare.com/workers/observability/errors/#illegal-invocation-errors
    const boundFetch = this.globalFetch.bind(null);
    const response = await boundFetch(url.toString(), fetchOptions);
    if (!response.ok) {
      if (response.status === 429 && bestEffort) {
        this.setRateLimitInAppConfig(rateLimitPath, this.getRateLimitFromRejection(response));
      }

      if (response.status === 429 && !retry) {
        const rateLimitFromResponse = this.getRateLimitFromResponse(response);
        this.logService.warn(
          "Discord API rate limit hit",
          new Map([
            ["path", path],
            ["status", response.status.toString()],
            ["rateLimit", JSON.stringify(rateLimitFromResponse)],
          ]),
        );
        this.logService.info("Response headers", new Map(response.headers.entries()));

        if (rateLimitFromResponse.reset != null) {
          this.setRateLimitInAppConfig(rateLimitPath, rateLimitFromResponse);

          return this.fetch<T>(path, options, true);
        }
      }

      const body = await response.text();
      let error: DiscordError | Error;
      try {
        error = new DiscordError(response.status, JSON.parse(body) as RESTError);
      } catch {
        error = new Error(`Failed to fetch data from Discord API (HTTP ${response.status.toString()}): ${body}`);
      }
      if (!bestEffort) {
        this.logService.warn(error);
      }

      if (error instanceof DiscordError && error.httpStatus === 429 && error.restError.code === 1015 && !retry) {
        this.setRateLimitInAppConfig(rateLimitPath, {
          limit: 0,
          remaining: 0,
          reset: Date.now() / 1000 + 10,
          resetAfter: 10,
          bucket: undefined,
        });

        return this.fetch<T>(path, options, true);
      }

      throw error;
    }

    const rateLimitFromResponse = this.getRateLimitFromResponse(response);
    this.setRateLimitInAppConfig(rateLimitPath, rateLimitFromResponse);

    if (response.status === 204) {
      return {} as T;
    }

    const data = await response.json();
    // Log only the first 500 characters of the response data to avoid excessive logging, especially for large responses
    const truncatedData = JSON.stringify(data).substring(0, 500);
    this.logService.debug("Discord API response", new Map([["data", truncatedData]]));
    return data as T;
  }

  private extractUserIds(message: string): string[] {
    const regex = /<@(\d+)>/g;
    const ids: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = regex.exec(message)) !== null) {
      if (match[1] != null) {
        ids.push(match[1]);
      }
    }

    return ids;
  }

  private getRateLimitFromHeader(headers: Headers, key: string): number | undefined {
    const value = headers.get(key);
    if (value == null) {
      return undefined;
    }

    return Number(value);
  }

  private getRateLimitFromResponse(response: Response): RateLimit {
    const { headers } = response;
    const limit = this.getRateLimitFromHeader(headers, "X-RateLimit-Limit");
    const remaining = this.getRateLimitFromHeader(headers, "X-RateLimit-Remaining");
    const reset = this.getRateLimitFromHeader(headers, "X-RateLimit-Reset");
    const resetAfter = this.getRateLimitFromHeader(headers, "X-RateLimit-Reset-After");
    const bucket = this.getRateLimitFromHeader(headers, "X-RateLimit-Bucket");

    return { limit, remaining, reset, resetAfter, bucket };
  }

  private getRateLimitFromRejection(response: Response): RateLimit {
    const rateLimit = this.getRateLimitFromResponse(response);
    const retryAfter = this.getRateLimitFromHeader(response.headers, "Retry-After");
    if (retryAfter == null) {
      return { ...rateLimit, remaining: 0 };
    }

    // Retry-After can exceed the bucket reset (e.g. per-resource sub-limits like thread renames).
    const retryAt = Date.now() / 1000 + retryAfter;
    if (rateLimit.reset != null && rateLimit.reset >= retryAt) {
      return { ...rateLimit, remaining: 0 };
    }

    return { ...rateLimit, remaining: 0, reset: retryAt, resetAfter: retryAfter };
  }

  private getRateLimitKey(path: string): string {
    const prefix = "rateLimit";
    if (path.startsWith(Routes.user("*").replace("*", ""))) {
      return `${prefix}./users/*`;
    }

    const matchesGuildMember = (): string | null => {
      const guildMemberPattern = Routes.guildMember("GUILD_ID", "USER_ID")
        .replace("GUILD_ID", "([^/]+)")
        .replace("USER_ID", "([^/]+)");

      const regex = new RegExp(`^${guildMemberPattern}$`);
      const matches = regex.exec(path);

      if (matches) {
        const [, guildId, memberId] = matches;

        Preconditions.checkExists(guildId, "guildId");
        const validMemberId = Preconditions.checkExists(memberId, "memberId");

        // Extract the base path: "/guilds/{guildId}/members"
        return path.replace(`/${validMemberId}`, "");
      }

      return null;
    };
    const guildMemberKey = matchesGuildMember();

    if (guildMemberKey != null) {
      return `${prefix}.${guildMemberKey}/*`;
    }

    return `${prefix}.${path}`;
  }

  private async getRateLimitFromAppConfig(path: string): Promise<RateLimit | null> {
    const key = this.getRateLimitKey(path);
    const existing = this.rateLimitDebounceMap.get(key);
    if (existing) {
      return JSON.parse(existing.data) as RateLimit;
    }

    const rateLimit = await this.env.APP_DATA.get<RateLimit>(key, { type: "json" });
    return rateLimit;
  }

  private setRateLimitInAppConfig(path: string, rateLimit: RateLimit): void {
    if (rateLimit.reset == null) {
      return;
    }
    const key = this.getRateLimitKey(path);
    const rateLimitData = JSON.stringify(rateLimit);

    const scheduleWrite = (data: string): void => {
      const timeout = setTimeout(() => {
        void this.env.APP_DATA.put(key, data, {
          expirationTtl: rateLimit.resetAfter != null && rateLimit.resetAfter > 60 ? rateLimit.resetAfter : 60,
        });
        this.rateLimitDebounceMap.delete(key);
      }, 1000);

      this.rateLimitDebounceMap.set(key, { timeout, data });
    };

    const existing = this.rateLimitDebounceMap.get(key);
    if (existing) {
      clearTimeout(existing.timeout);
      existing.data = rateLimitData;
      scheduleWrite(existing.data);
    } else {
      scheduleWrite(rateLimitData);
    }
  }
}

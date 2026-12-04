import type { MatchStats } from "halo-infinite-api";
import type { APIEmbed, APIMessage } from "discord-api-types/v10";
import { EmbedType } from "discord-api-types/v10";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { getReadableDuration } from "@guilty-spark/shared/halo/duration";
import { getTeamName } from "@guilty-spark/shared/halo/team";
import { getPlayerXuid } from "@guilty-spark/shared/halo/match-stats";
import type { DiscordSeriesStatsResolved } from "@guilty-spark/shared/contracts/stats/discord-series";
import type { TeamMapping } from "@guilty-spark/shared/live-tracker/series-types";
import { mapManualSeriesToStableTeams, resolveManualSeriesTeamMappings } from "../halo/manual-series-team-mapping";
import { resolveMatchDerivedSeriesTeams } from "../halo/match-derived-series-team-mapping";
import { EmbedColors } from "../../embeds/colors";
import { EndUserError } from "../../base/end-user-error";
import type { HaloService } from "../halo/halo";
import type { LogService } from "../log/types";
import type { DiscordService } from "./discord";
import { getDiscordSeriesScore, getVerifiedManualScore } from "./discord-series-score";

const MATCH_ID_REGEX = /https:\/\/halodatahive\.com\/Infinite\/Match\/([a-zA-Z0-9-]+)/g;

export const DISCORD_SERIES_STATS_RESOLVED_CACHE_TTL_SECONDS = 60 * 60 * 24;
export const DISCORD_SERIES_STATS_RESOLVED_STALE_WHILE_REVALIDATE_SECONDS = 60 * 5;
export const DISCORD_SERIES_STATS_RESOLVED_CACHE_CONTROL_HEADER = `public, s-maxage=${DISCORD_SERIES_STATS_RESOLVED_CACHE_TTL_SECONDS.toString()}, stale-while-revalidate=${DISCORD_SERIES_STATS_RESOLVED_STALE_WHILE_REVALIDATE_SECONDS.toString()}`;

export function getDiscordSeriesStatsCacheKey(guildId: string, queueNumber: number): string {
  return `stats:discord:series:${guildId}:${queueNumber.toString()}`;
}

export function getDiscordSeriesStatsMatchIdsKey(guildId: string, queueNumber: number): string {
  return `${getDiscordSeriesStatsCacheKey(guildId, queueNumber)}:match-ids`;
}

export function getDiscordSeriesOverviewEmbed(message: APIMessage, queueNumber: number): APIEmbed | null {
  for (const embed of message.embeds) {
    if (embed.type !== EmbedType.Rich) {
      continue;
    }
    if (embed.color !== EmbedColors.INFO) {
      continue;
    }

    const match = embed.title?.match(/^Series stats for queue #(\d+)\b/);
    if (match?.[1] !== queueNumber.toString()) {
      continue;
    }

    return embed;
  }

  return null;
}

interface SeriesOverviewTeamMapping extends TeamMapping {
  readonly unlinkedGamertags: readonly string[];
}

export function extractTeamsFromSeriesOverviewEmbed(embed: APIEmbed): SeriesOverviewTeamMapping[] {
  const teams: SeriesOverviewTeamMapping[] = [];
  for (const line of (embed.description ?? "").split("\n")) {
    const match = /^\*\*(.+?):\*\*(.*)$/.exec(line);
    if (match?.[1] == null) {
      continue;
    }

    const playerText = match[2] ?? "";
    const playerIds = Array.from(playerText.matchAll(/<@!?(\d+)>/g), (mention) =>
      Preconditions.checkExists(mention[1]),
    );
    const unlinkedGamertagText = playerText
      .replaceAll(/<@!?\d+>/g, "")
      .replaceAll(/\\([\\*_~`|])/g, "$1")
      .trim();
    teams.push({
      name: match[1],
      playerIds,
      unlinkedGamertags: unlinkedGamertagText === "" ? [] : [unlinkedGamertagText],
    });
  }

  return teams;
}

export function extractQueueNumberFromSeriesOverviewEmbed(message: APIMessage): number | undefined {
  for (const embed of message.embeds) {
    if (embed.type !== EmbedType.Rich || embed.color !== EmbedColors.INFO) {
      continue;
    }

    const match = embed.title?.match(/^Series stats for queue #(\d+)\b/);
    if (match?.[1] != null) {
      return Number(match[1]);
    }
  }

  return undefined;
}

export function isDiscordSeriesErrorMessage(
  message: APIMessage,
  queueNumber: number,
  resultsChannelId: string,
): boolean {
  return message.embeds.some((embed) => {
    const endUserError = EndUserError.fromDiscordEmbed(embed);
    return (
      endUserError?.data["Queue"] === queueNumber.toString() &&
      endUserError.data["Channel"] === `<#${resultsChannelId}>`
    );
  });
}

export function extractDiscordSeriesMatchIdsFromEmbeds(embeds: readonly APIEmbed[]): string[] {
  const matchIds = new Set<string>();

  for (const embed of embeds) {
    const gameFieldValue = embed.fields?.find((field) => field.name === "Game")?.value;
    if (gameFieldValue == null) {
      continue;
    }

    const matches = gameFieldValue.matchAll(MATCH_ID_REGEX);
    for (const match of matches) {
      const [, matchId] = match;
      if (matchId != null) {
        matchIds.add(matchId);
      }
    }
  }

  return [...matchIds];
}

function splitGameTypeAndMap(gameTypeAndMap: string): { gameType: string; gameMap: string } {
  const colonSplit = gameTypeAndMap.split(":");
  if (colonSplit.length > 1) {
    const gameType = (colonSplit[0] ?? "*Unknown Game Type*").trim() || "*Unknown Game Type*";
    const gameMap = colonSplit.slice(1).join(":").trim() || "*Unknown Map*";
    return { gameType, gameMap };
  }

  const separator = " on ";
  const onIndex = gameTypeAndMap.indexOf(separator);
  if (onIndex > 0) {
    const gameType = gameTypeAndMap.slice(0, onIndex).trim();
    const gameMap = gameTypeAndMap.slice(onIndex + separator.length).trim();
    return {
      gameType: gameType || "*Unknown Game Type*",
      gameMap: gameMap || "*Unknown Map*",
    };
  }

  return { gameType: "*Unknown Game Type*", gameMap: "*Unknown Map*" };
}

function getTeamPlayersFromMatch(match: MatchStats, teamId: number): MatchStats["Players"] {
  return match.Players.filter((player) => {
    if (!player.ParticipationInfo.PresentAtBeginning) {
      return false;
    }

    return player.PlayerTeamStats.some((teamStats) => teamStats.TeamId === teamId);
  });
}

export async function getDiscordGuildDisplayInfo(
  guildId: string,
  discordService: DiscordService,
  logService: LogService,
): Promise<{ subtitle: string; guildIconUrl: string | null }> {
  let subtitle = `Guild ${guildId}`;
  let guildIconUrl: string | null = null;
  try {
    const guild = await discordService.getGuild(guildId);
    const guildName = guild.name.trim();
    subtitle = guildName === "" ? `Guild ${guildId}` : guildName;
    guildIconUrl = discordService.getGuildIconUrl(guild.id, guild.icon);
  } catch (error) {
    logService.warn(
      error,
      new Map([
        ["guildId", guildId],
        ["reason", "Failed to fetch guild name for discord series subtitle, falling back to guild id"],
      ]),
    );
  }
  return { subtitle, guildIconUrl };
}

export async function buildDiscordSeriesRenderDataFromMatches({
  discordService,
  logService,
  haloService,
  guildId,
  queueNumber,
  matches,
  locale,
  isManualSeries,
  seriesScore,
}: {
  discordService: DiscordService;
  logService: LogService;
  haloService: HaloService;
  guildId: string;
  queueNumber: number;
  matches: MatchStats[];
  locale?: string;
  isManualSeries?: boolean | undefined;
  seriesScore?: string | undefined;
}): Promise<DiscordSeriesStatsResolved["renderData"]> {
  if (matches.length === 0) {
    throw new Error("No Halo match details were found for discovered match IDs");
  }

  const sortedMatches = [...matches].sort((left, right) =>
    left.MatchInfo.StartTime.localeCompare(right.MatchInfo.StartTime),
  );
  const teamMappings = isManualSeries === true ? resolveManualSeriesTeamMappings(sortedMatches) : null;
  const displayMatches =
    teamMappings == null ? sortedMatches : mapManualSeriesToStableTeams(sortedMatches, teamMappings);

  const [playerXuidToGametagMap, resolvedLocale] = await Promise.all([
    haloService.getPlayerXuidsToGametags(sortedMatches, { presentAtBeginningOnly: true }),
    locale ?? discordService.getGuildPreferredLocale(guildId),
  ]);

  const renderMatches = await Promise.all(
    sortedMatches.map(async (match, index) => {
      const [gameTypeAndMap, mapThumbnailUrl] = await Promise.all([
        haloService.getGameTypeAndMap(match.MatchInfo),
        haloService.getMapThumbnailUrl(match.MatchInfo.MapVariant.AssetId, match.MatchInfo.MapVariant.VersionId),
      ]);
      const { gameType, gameMap } = splitGameTypeAndMap(gameTypeAndMap);
      const displayMatch = Preconditions.checkExists(displayMatches[index], "Expected mapped series match");
      const { gameScore, gameSubScore } = haloService.getMatchScore(displayMatch, resolvedLocale, displayMatches);

      const playerXuidToGametag: Record<string, string> = {};
      for (const player of match.Players) {
        if (!player.ParticipationInfo.PresentAtBeginning || player.PlayerType !== 1) {
          continue;
        }

        const xuid = getPlayerXuid(player);
        playerXuidToGametag[xuid] = playerXuidToGametagMap.get(xuid) ?? "*Unknown*";
      }

      return {
        matchId: match.MatchId,
        gameTypeAndMap,
        gameVariantCategory: match.MatchInfo.GameVariantCategory,
        gameType,
        gameMap,
        gameMapThumbnailUrl: mapThumbnailUrl ?? "data:,",
        duration: getReadableDuration(match.MatchInfo.Duration, resolvedLocale),
        gameScore,
        gameSubScore,
        startTime: new Date(match.MatchInfo.StartTime).toISOString(),
        endTime: new Date(match.MatchInfo.EndTime).toISOString(),
        playerXuidToGametag,
        rawMatch: match,
        ...(teamMappings == null ? {} : { seriesMatch: displayMatch }),
      };
    }),
  );

  const lastMatch = Preconditions.checkExists(displayMatches[displayMatches.length - 1]);
  const override =
    isManualSeries === true
      ? getVerifiedManualScore(
          seriesScore,
          [...lastMatch.Teams].sort((a, b) => a.TeamId - b.TeamId).map((team) => getTeamName(team.TeamId)),
        )
      : null;
  const derivedScore = getDiscordSeriesScore(sortedMatches, haloService, resolvedLocale);
  const rawLastMatch = Preconditions.checkExists(sortedMatches[sortedMatches.length - 1]);
  const finalMapping = resolveMatchDerivedSeriesTeams(sortedMatches)[sortedMatches.length - 1];
  const useDerivedTeams = finalMapping?.status === "resolved" && (override != null || derivedScore != null);
  const teamMatch = useDerivedTeams ? rawLastMatch : lastMatch;
  const teamSlots = teamMatch.Teams.map((team) => ({
    teamId: team.TeamId,
    seriesTeamId: useDerivedTeams
      ? Preconditions.checkExists(finalMapping.matchTeamIdToSeriesTeamId.get(team.TeamId), "Expected mapped team")
      : team.TeamId,
  }));
  if (useDerivedTeams || override != null) {
    teamSlots.sort((a, b) => a.seriesTeamId - b.seriesTeamId);
  }
  const teams = teamSlots.map(({ teamId, seriesTeamId }) => ({
    name: getTeamName(seriesTeamId),
    players: getTeamPlayersFromMatch(teamMatch, teamId).map((player) => {
      if (player.PlayerType !== 1) {
        return "Bot";
      }

      const xuid = getPlayerXuid(player);
      return playerXuidToGametagMap.get(xuid) ?? "*Unknown*";
    }),
  }));

  const { subtitle } = await getDiscordGuildDisplayInfo(guildId, discordService, logService);

  return {
    title: `Queue #${queueNumber.toString()} Series Stats`,
    subtitle,
    seriesScore: override ?? derivedScore,
    teams,
    matches: renderMatches,
  };
}

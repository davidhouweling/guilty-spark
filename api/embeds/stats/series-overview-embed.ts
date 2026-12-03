import type { APIEmbed, APIMessageTopLevelComponent } from "discord-api-types/v10";
import { ButtonStyle, ComponentType } from "discord-api-types/v10";
import type { MatchStats } from "halo-infinite-api";
import type { TeamMapping } from "@guilty-spark/shared/live-tracker/series-types";
import { isBefore } from "date-fns";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { getReadableDuration } from "@guilty-spark/shared/halo/duration";
import type { DiscordService } from "../../services/discord/discord";
import type { HaloService } from "../../services/halo/halo";
import { getDiscordSeriesScore, getVerifiedManualScore } from "../../services/discord/discord-series-score";
import { EmbedColors } from "../colors";

interface SeriesOverviewEmbedOpts {
  discordService: DiscordService;
  haloService: HaloService;
}

export interface SeriesOverviewEmbedSubstitution {
  date: Date;
  playerOut: string;
  playerIn: string;
  team: string;
}

export interface SeriesOverviewEmbedOutput {
  embeds: APIEmbed[];
  components: APIMessageTopLevelComponent[];
}

export interface SeriesOverviewTeam extends TeamMapping {
  readonly unlinkedGamertags?: readonly string[] | undefined;
}

export class SeriesOverviewEmbed {
  private readonly discordService: DiscordService;
  private readonly haloService: HaloService;

  constructor({ discordService, haloService }: SeriesOverviewEmbedOpts) {
    this.discordService = discordService;
    this.haloService = haloService;
  }

  async getEmbed({
    guildId,
    channelId,
    messageId,
    sourceUrl,
    pagesUrl,
    locale,
    queue,
    series,
    finalTeams,
    substitutions,
    hideTeamsDescription,
    seriesScore,
  }: {
    guildId: string;
    channelId: string;
    messageId?: string | undefined;
    sourceUrl?: string | undefined;
    pagesUrl?: string;
    locale: string;
    queue: number;
    series: MatchStats[];
    finalTeams: readonly SeriesOverviewTeam[];
    substitutions: SeriesOverviewEmbedSubstitution[];
    hideTeamsDescription: boolean;
    seriesScore?: string | undefined;
  }): Promise<SeriesOverviewEmbedOutput> {
    const titles = ["Game", "Duration", `Score${finalTeams.length === 2 ? " (🦅:🐍)" : ""}`];
    const tableData = [titles];
    const seriesMatches = [...series].sort((a, b) => (isBefore(a.MatchInfo.StartTime, b.MatchInfo.StartTime) ? -1 : 1));
    const subs = [...substitutions].sort((a, b) => a.date.getTime() - b.date.getTime());

    for (const seriesMatch of seriesMatches) {
      const gameTypeAndMap = await this.haloService.getGameTypeAndMap(seriesMatch.MatchInfo);
      const gameDuration = getReadableDuration(seriesMatch.MatchInfo.Duration, locale);
      const { gameScore, gameSubScore } = this.haloService.getMatchScore(seriesMatch, locale, seriesMatches);

      while (subs[0]) {
        const [substitution] = subs;

        if (isBefore(substitution.date, seriesMatch.MatchInfo.StartTime)) {
          if (tableData.length > 1) {
            tableData.push([
              `*<@${substitution.playerIn}> subbed in for <@${substitution.playerOut}> (${substitution.team})*`,
              "",
              "",
            ]);
          }
          subs.shift();
        } else {
          break;
        }
      }

      const gameResult = gameSubScore != null ? `${gameScore} (${gameSubScore})` : gameScore;
      tableData.push([
        `[${gameTypeAndMap}](https://halodatahive.com/Infinite/Match/${seriesMatch.MatchId})`,
        gameDuration,
        gameResult,
      ]);
    }

    const teamsDescription = finalTeams
      .map((team) => {
        const players = [
          ...team.playerIds.map((playerId) => `<@${playerId}>`),
          ...(team.unlinkedGamertags ?? []).map((gamertag) => gamertag.replaceAll(/[\\*_~`|]/g, "\\$&")),
        ];
        return `**${team.name}:** ${players.join(" ")}`;
      })
      .join("\n");
    const startTime = this.discordService.getTimestamp(
      Preconditions.checkExists(seriesMatches[0]?.MatchInfo.StartTime),
    );
    const endTime = this.discordService.getTimestamp(
      Preconditions.checkExists(seriesMatches[seriesMatches.length - 1]?.MatchInfo.EndTime),
    );
    const internalStatsLink = pagesUrl != null ? `${pagesUrl}/stats/discord/${guildId}/${queue.toString()}` : null;

    const embeds: APIEmbed[] = [];
    const dataRows = tableData.slice(1); // All rows except titles

    let currentRowIndex = 0;
    while (currentRowIndex < dataRows.length) {
      const isFirstEmbed = embeds.length === 0;

      // Initialize field values for each column
      const fieldValues: string[] = Array.from({ length: titles.length }).fill("") as string[];

      // Determine how many rows can fit in this embed
      while (currentRowIndex < dataRows.length) {
        const row = Preconditions.checkExists(dataRows[currentRowIndex]);

        // Check if adding this row would exceed the 1024 character limit for any column
        let canAddRow = true;
        for (let col = 0; col < titles.length; col++) {
          const currentValue = Preconditions.checkExists(fieldValues[col]);
          const rowValue = Preconditions.checkExists(row[col]);
          const newValue = currentValue + (currentValue.length > 0 ? "\n" : "") + rowValue;
          if (newValue.length > 1024) {
            canAddRow = false;
            break;
          }
        }

        if (!canAddRow) {
          break;
        }

        // Add the row to all columns
        for (let col = 0; col < titles.length; col++) {
          const rowValue = Preconditions.checkExists(row[col]);
          const currentFieldValue = Preconditions.checkExists(fieldValues[col]);
          fieldValues[col] = currentFieldValue + (currentFieldValue.length > 0 ? "\n" : "") + rowValue;
        }
        currentRowIndex++;
      }

      // Create the embed
      const embed: APIEmbed = {
        color: EmbedColors.INFO,
      };

      if (isFirstEmbed) {
        const score =
          getVerifiedManualScore(
            seriesScore,
            finalTeams.map((team) => team.name),
          ) ?? getDiscordSeriesScore(series, this.haloService, locale, true);
        embed.title = `Series stats for queue #${queue.toString()}${score == null ? "" : ` (${score})`}`;
        embed.description = `${!hideTeamsDescription ? `${teamsDescription}\n\n` : ""}-# Start time: ${startTime} | End time: ${endTime}`;
        if (sourceUrl != null) {
          embed.url = sourceUrl;
        } else if (messageId != null) {
          embed.url = `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
        }
      }

      // Add fields
      embed.fields = [];
      for (let col = 0; col < titles.length; col++) {
        const fieldValue = Preconditions.checkExists(fieldValues[col]);
        embed.fields.push({
          name: Preconditions.checkExists(titles[col]),
          value: fieldValue.length > 0 ? fieldValue : "-",
          inline: true,
        });
      }

      embeds.push(embed);
    }

    const components: APIMessageTopLevelComponent[] =
      internalStatsLink != null
        ? [
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.Button,
                  label: "View stats in browser",
                  style: ButtonStyle.Link,
                  emoji: {
                    name: "📈",
                  },
                  url: internalStatsLink,
                },
              ],
            },
          ]
        : [];

    return {
      embeds,
      components,
    };
  }
}

import { describe, it, expect, beforeEach, vi } from "vitest";
import { MatchOutcome } from "halo-infinite-api";
import type { MatchStats } from "halo-infinite-api";
import { ButtonStyle, ComponentType } from "discord-api-types/v10";
import type { TeamMapping } from "@guilty-spark/shared/live-tracker/series-types";
import * as haloDuration from "@guilty-spark/shared/halo/duration";
import { SeriesOverviewEmbed } from "../series-overview-embed";
import type { SeriesOverviewEmbedSubstitution } from "../series-overview-embed";
import type { DiscordService } from "../../../services/discord/discord";
import type { HaloService } from "../../../services/halo/halo";
import { aFakeDiscordServiceWith } from "../../../services/discord/fakes/discord.fake";
import { aFakeHaloServiceWith } from "../../../services/halo/fakes/halo.fake";
import { getMatchStats, aMatchWithSwappableRosters } from "../../../services/halo/fakes/data";

describe("SeriesOverviewEmbed", () => {
  let discordService: DiscordService;
  let haloService: HaloService;
  let seriesOverviewEmbed: SeriesOverviewEmbed;
  let sampleMatchStats: MatchStats;

  beforeEach(() => {
    discordService = aFakeDiscordServiceWith();
    haloService = aFakeHaloServiceWith();
    seriesOverviewEmbed = new SeriesOverviewEmbed({ discordService, haloService });

    // Get a sample match from the fake data
    const firstMatch = getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf");
    if (!firstMatch) {
      throw new Error("No match stats available for testing");
    }
    sampleMatchStats = firstMatch;

    vi.spyOn(haloService, "getGameTypeAndMap").mockResolvedValue("CTF on Bazaar");
    vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("10m 30s");
    vi.spyOn(haloService, "getMatchScore").mockReturnValue({ gameScore: "3-1", gameSubScore: null });
    vi.spyOn(discordService, "getTimestamp").mockReturnValue("<t:1700000000:f>");
  });

  describe("getEmbed", () => {
    it("creates an embed with final teams data", async () => {
      const finalTeams: TeamMapping[] = [
        {
          name: "Team Alpha",
          playerIds: ["user1", "user2"],
        },
        {
          name: "Team Beta",
          playerIds: ["user3", "user4"],
        },
      ];

      const output = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        messageId: "message123",
        locale: "en-US",
        queue: 1,
        series: [sampleMatchStats],
        finalTeams,
        substitutions: [],
        hideTeamsDescription: false,
      });

      expect(output.embeds).toBeDefined();
      expect(output.embeds.length).toBeGreaterThan(0);
      const [firstEmbed] = output.embeds;
      expect(firstEmbed?.title).toContain("Series stats for queue #1");
      expect(firstEmbed?.fields).toBeDefined();
      expect(firstEmbed?.description).toContain("Team Alpha");
      expect(firstEmbed?.description).toContain("Team Beta");
    });

    it("links the embed title to the source message when a message id is provided", async () => {
      const output = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        messageId: "message123",
        locale: "en-US",
        queue: 1,
        series: [sampleMatchStats],
        finalTeams: [],
        substitutions: [],
        hideTeamsDescription: false,
      });

      expect(output.embeds[0]?.url).toBe("https://discord.com/channels/guild123/channel123/message123");
    });

    it("lists unlinked gamertags after Discord mentions, escaping markdown", async () => {
      const output = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        locale: "en-US",
        queue: 1,
        series: [sampleMatchStats],
        finalTeams: [{ name: "Eagle", playerIds: ["user1"], unlinkedGamertags: ["Some_Player", "Other"] }],
        substitutions: [],
        hideTeamsDescription: false,
      });

      expect(output.embeds[0]?.description).toContain("**Eagle:** <@user1> Some\\_Player Other");
    });

    it("uses the provided series score in the title instead of the computed one", async () => {
      const output = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        locale: "en-US",
        queue: 1,
        series: [sampleMatchStats],
        finalTeams: [
          { name: "Eagle", playerIds: [] },
          { name: "Cobra", playerIds: [] },
        ],
        substitutions: [],
        hideTeamsDescription: false,
        seriesScore: "🦅 3:1 🐍",
      });

      expect(output.embeds[0]?.title).toBe("Series stats for queue #1 (🦅 3:1 🐍)");
    });

    it("omits an ambiguous total without removing game scores", async () => {
      const makeMatch = (matchId: string, startTime: string, left: string[], right: string[]): MatchStats =>
        aMatchWithSwappableRosters({
          matchId,
          startTime,
          mapAssetId: matchId,
          team0PlayerIds: left,
          team1PlayerIds: right,
          team0Outcome: MatchOutcome.Win,
          team1Outcome: MatchOutcome.Loss,
        });
      const series = [
        makeMatch("first", "2026-10-03T10:00:00Z", ["1", "2"], ["3", "4"]),
        makeMatch("second", "2026-10-03T10:15:00Z", ["1", "3"], ["2", "4"]),
      ];
      const output = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        locale: "en-US",
        queue: 1,
        series,
        finalTeams: [],
        substitutions: [],
        hideTeamsDescription: false,
      });
      expect(output.embeds[0]?.title).toBe("Series stats for queue #1");
      expect(output.embeds[0]?.fields?.find((field) => field.name === "Score")?.value).toContain("3-1");
    });

    it("does not apply an override to unverified team labels", async () => {
      const output = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        locale: "en-US",
        queue: 1,
        series: [sampleMatchStats],
        finalTeams: [
          { name: "Hades", playerIds: [] },
          { name: "Valkyrie", playerIds: [] },
        ],
        substitutions: [],
        hideTeamsDescription: false,
        seriesScore: "🦅 9:8 🐍",
      });
      expect(output.embeds[0]?.title).not.toContain("9:8");
    });

    it("retains team emojis with the match-derived score across side swaps and substitutions", async () => {
      const match = aMatchWithSwappableRosters({
        matchId: "first",
        startTime: "2026-10-03T10:00:00Z",
        mapAssetId: "map",
        team0PlayerIds: ["1"],
        team1PlayerIds: ["2"],
        team0Outcome: MatchOutcome.Win,
        team1Outcome: MatchOutcome.Loss,
      });
      const output = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        locale: "en-US",
        queue: 1,
        series: [match],
        finalTeams: [],
        substitutions: [],
        hideTeamsDescription: false,
      });
      expect(output.embeds[0]?.title).toBe("Series stats for queue #1 (🦅 1:0 🐍)");
      const swapped = aMatchWithSwappableRosters({
        matchId: "second",
        startTime: "2026-10-03T10:15:00Z",
        mapAssetId: "other",
        team0PlayerIds: ["2"],
        team1PlayerIds: ["1", "3"],
        team0Outcome: MatchOutcome.Loss,
        team1Outcome: MatchOutcome.Win,
      });
      const updated = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        locale: "en-US",
        queue: 1,
        series: [match, swapped],
        finalTeams: [],
        substitutions: [],
        hideTeamsDescription: false,
      });
      expect(updated.embeds[0]?.title).toBe("Series stats for queue #1 (🦅 2:0 🐍)");
    });

    it("omits the embed title link when no message id is provided", async () => {
      const output = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        locale: "en-US",
        queue: 1,
        series: [sampleMatchStats],
        finalTeams: [],
        substitutions: [],
        hideTeamsDescription: false,
      });

      expect(output.embeds[0]?.url).toBeUndefined();
    });

    it("creates an embed with substitutions", async () => {
      const finalTeams: TeamMapping[] = [
        {
          name: "Team Alpha",
          playerIds: ["user1", "user5"], // user5 substituted for user2
        },
        {
          name: "Team Beta",
          playerIds: ["user3", "user4"],
        },
      ];

      const substitutions: SeriesOverviewEmbedSubstitution[] = [
        {
          playerIn: "user5",
          playerOut: "user2",
          date: new Date("2024-01-01T10:05:00Z"), // Before match start
          team: "Team Alpha",
        },
      ];

      const output = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        messageId: "message123",
        locale: "en-US",
        queue: 1,
        series: [sampleMatchStats],
        finalTeams,
        substitutions,
        hideTeamsDescription: false,
      });

      expect(output.embeds).toBeDefined();
      expect(output.embeds.length).toBeGreaterThan(0);
      const [firstEmbed] = output.embeds;
      expect(firstEmbed?.title).toContain("Series stats for queue #1");
      // The substitution should appear in the embed since it happened before the match
    });

    it("handles hidden teams description", async () => {
      const finalTeams: TeamMapping[] = [
        {
          name: "Team Alpha",
          playerIds: ["user1", "user2"],
        },
        {
          name: "Team Beta",
          playerIds: ["user3", "user4"],
        },
      ];

      const output = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        messageId: "message123",
        locale: "en-US",
        queue: 1,
        series: [sampleMatchStats],
        finalTeams,
        substitutions: [],
        hideTeamsDescription: true,
      });

      expect(output.embeds).toBeDefined();
      expect(output.embeds.length).toBeGreaterThan(0);
      const [firstEmbed] = output.embeds;
      expect(firstEmbed?.description).not.toContain("Team Alpha");
      expect(firstEmbed?.description).not.toContain("Team Beta");
      expect(firstEmbed?.description).toContain("Start time:");
    });

    it("handles empty substitutions array", async () => {
      const finalTeams: TeamMapping[] = [
        {
          name: "Team Alpha",
          playerIds: ["user1", "user2"],
        },
        {
          name: "Team Beta",
          playerIds: ["user3", "user4"],
        },
      ];

      const output = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        messageId: "message123",
        locale: "en-US",
        queue: 1,
        series: [sampleMatchStats],
        finalTeams,
        substitutions: [],
        hideTeamsDescription: false,
      });

      expect(output.embeds).toBeDefined();
      expect(output.embeds.length).toBeGreaterThan(0);
      const [firstEmbed] = output.embeds;
      expect(firstEmbed?.fields).toBeDefined();
      expect(firstEmbed?.fields?.length).toBeGreaterThan(0);
    });

    it("includes correct game information in fields", async () => {
      const finalTeams: TeamMapping[] = [
        {
          name: "Team Alpha",
          playerIds: ["user1", "user2"],
        },
        {
          name: "Team Beta",
          playerIds: ["user3", "user4"],
        },
      ];

      const getGameTypeAndMapSpy = vi.spyOn(haloService, "getGameTypeAndMap");
      const getReadableDurationSpy = vi.spyOn(haloDuration, "getReadableDuration");
      const getMatchScoreSpy = vi.spyOn(haloService, "getMatchScore");

      const output = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        messageId: "message123",
        locale: "en-US",
        queue: 1,
        series: [sampleMatchStats],
        finalTeams,
        substitutions: [],
        hideTeamsDescription: false,
      });

      expect(getGameTypeAndMapSpy).toHaveBeenCalledWith(sampleMatchStats.MatchInfo);
      expect(getReadableDurationSpy).toHaveBeenCalledWith(sampleMatchStats.MatchInfo.Duration, "en-US");
      expect(getMatchScoreSpy).toHaveBeenCalledWith(sampleMatchStats, "en-US", [sampleMatchStats]);

      expect(output.embeds.length).toBeGreaterThan(0);
      const [firstEmbed] = output.embeds;
      expect(firstEmbed?.fields).toBeDefined();
      expect(firstEmbed?.fields?.some((field) => field.name === "Game")).toBe(true);
      expect(firstEmbed?.fields?.some((field) => field.name === "Duration")).toBe(true);
      expect(firstEmbed?.fields?.some((field) => field.name === "Score (🦅:🐍)")).toBe(true);
    });

    it("includes internal web stats link when pagesUrl is provided", async () => {
      const finalTeams: TeamMapping[] = [
        {
          name: "Team Alpha",
          playerIds: ["user1", "user2"],
        },
        {
          name: "Team Beta",
          playerIds: ["user3", "user4"],
        },
      ];

      const output = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        messageId: "message123",
        pagesUrl: "https://guilty-spark.app",
        locale: "en-US",
        queue: 1,
        series: [sampleMatchStats],
        finalTeams,
        substitutions: [],
        hideTeamsDescription: false,
      });

      const [firstEmbed] = output.embeds;
      expect(firstEmbed?.description).not.toContain("View web stats");
      expect(output.components).toEqual([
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
              url: "https://guilty-spark.app/stats/discord/guild123/1",
            },
          ],
        },
      ]);
    });

    it("splits into multiple embeds when data exceeds field character limits", async () => {
      const finalTeams: TeamMapping[] = [
        {
          name: "Team Alpha",
          playerIds: ["user1", "user2"],
        },
        {
          name: "Team Beta",
          playerIds: ["user3", "user4"],
        },
      ];

      // Create a very long game type/map string that will force splitting
      const longGameType = "A".repeat(100);
      vi.spyOn(haloService, "getGameTypeAndMap").mockResolvedValue(longGameType);
      vi.spyOn(haloDuration, "getReadableDuration").mockReturnValue("10m 30s");
      vi.spyOn(haloService, "getMatchScore").mockReturnValue({ gameScore: "3-1", gameSubScore: null });

      // Create enough matches to exceed the 1024 character limit for a single field
      // With 100 characters per game + markdown link, we need about 12 matches to exceed the limit
      const manyMatches = Array.from({ length: 15 }).fill(sampleMatchStats) as MatchStats[];

      const output = await seriesOverviewEmbed.getEmbed({
        guildId: "guild123",
        channelId: "channel123",
        messageId: "message123",
        locale: "en-US",
        queue: 1,
        series: manyMatches,
        finalTeams,
        substitutions: [],
        hideTeamsDescription: false,
      });

      // Should have multiple embeds due to character limit
      expect(output.embeds.length).toBeGreaterThan(1);

      // First embed should have title, description, and URL
      const [firstEmbed] = output.embeds;
      expect(firstEmbed?.title).toBeDefined();
      expect(firstEmbed?.description).toBeDefined();
      expect(firstEmbed?.url).toBeDefined();
      expect(firstEmbed?.color).toBeDefined();

      // Subsequent embeds should only have color, not title/description/URL
      const [, secondEmbed] = output.embeds;
      expect(secondEmbed?.title).toBeUndefined();
      expect(secondEmbed?.description).toBeUndefined();
      expect(secondEmbed?.url).toBeUndefined();
      expect(secondEmbed?.color).toBeDefined();

      // All embeds should have fields
      for (const embed of output.embeds) {
        expect(embed.fields).toBeDefined();
        expect(embed.fields?.length).toBe(3); // Game, Duration, Score
      }

      // Verify no field value exceeds 1024 characters
      for (const embed of output.embeds) {
        for (const field of embed.fields ?? []) {
          expect(field.value.length).toBeLessThanOrEqual(1024);
        }
      }
    });
  });
});

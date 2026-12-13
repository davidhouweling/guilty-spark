import type { MockInstance } from "vitest";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { ButtonStyle, ComponentType } from "discord-api-types/v10";
import type { LiveTrackerMatchSummary } from "@guilty-spark/shared/live-tracker/types";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import type { LiveTrackerEmbedData } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/lifecycle";
import type { LiveTrackerMap } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/maps";
import { LiveTrackerEmbed } from "../live-tracker-embed";
import type { DiscordService } from "../../services/discord/discord";
import { aFakeDiscordServiceWith } from "../../services/discord/fakes/discord.fake";
describe("LiveTrackerEmbed", () => {
  let discordService: DiscordService;
  let getTimestampSpy: MockInstance<DiscordService["getTimestamp"]>;

  const testEnrichedMatches: LiveTrackerMatchSummary[] = [
    {
      matchId: "match-1",
      gameTypeAndMap: "Slayer on Aquarius",
      gameType: "Slayer",
      gameMap: "Aquarius",
      gameMapThumbnailUrl: "https://example.com/aquarius-thumb.png",
      duration: "8m 45s",
      gameScore: "50:42",
      gameSubScore: null,
      startTime: "2024-01-01T10:06:15Z",
      endTime: "2024-01-01T10:15:00Z",
      playerXuidToGametag: {},
    },
    {
      matchId: "match-2",
      gameTypeAndMap: "CTF on Catalyst",
      gameType: "CTF",
      gameMap: "Catalyst",
      gameMapThumbnailUrl: "https://example.com/catalyst-thumb.png",
      duration: "12m 30s",
      gameScore: "3:2",
      gameSubScore: null,
      startTime: "2024-01-01T10:17:30Z",
      endTime: "2024-01-01T10:30:00Z",
      playerXuidToGametag: {},
    },
  ];

  const baseEmbedData: LiveTrackerEmbedData = {
    userId: "user123",
    guildId: "123456789012345678",
    channelId: "channel123",
    queueNumber: 42,
    status: "active",
    isPaused: false,
    seriesScore: "Team Alpha 0 - 0 Team Beta",
    enrichedMatches: [],
    lastUpdated: new Date("2024-12-06T12:00:00Z"),
    nextCheck: new Date("2024-12-06T12:03:00Z"),
    errorState: undefined,
  };

  const createLiveTrackerEmbed = (overrides: Partial<LiveTrackerEmbedData> = {}): LiveTrackerEmbed => {
    return new LiveTrackerEmbed(
      { discordService, pagesUrl: "https://test.example.com" },
      { ...baseEmbedData, ...overrides },
    );
  };

  beforeEach(() => {
    discordService = aFakeDiscordServiceWith();
    getTimestampSpy = vi.spyOn(discordService, "getTimestamp").mockImplementation((timestamp, format) => {
      const epochSeconds = Math.floor(Date.parse(timestamp) / 1000);
      return `<t:${epochSeconds.toString()}:${format ?? "f"}>`;
    });
  });

  describe("initial state (no matches)", () => {
    it("creates embed with waiting message", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        queueNumber: 42,
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 0 - 0 Team Beta",
        enrichedMatches: [],
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      expect(embed.title).toContain("Live Tracker - Queue #42");
      expect(embed.description).toBe("**Live Tracking Active**");
      expect(embed.color).toBe(0x28a745); // Green for active
      expect(embed.fields).toBeDefined();

      const statusField = embed.fields?.find((field: { value: string }) =>
        field.value.includes("⏳ *Waiting for first match"),
      );
      expect(statusField).toBeDefined();

      expect(getTimestampSpy).toHaveBeenCalled();
    });
  });

  describe("active state with matches", () => {
    it("creates embed with match data", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        queueNumber: 777,
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 2 - 1 Team Beta (🦅:🐍)",
        enrichedMatches: testEnrichedMatches,
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      expect(embed.title).toContain("Live Tracker - Queue #777");
      expect(embed.description).toBe("**Live Tracking Active**");
      expect(embed.color).toBe(0x28a745); // Green for active

      expect(embed.fields).toBeDefined();
      expect(embed.fields?.length).toBeGreaterThan(0);

      const gameField = embed.fields?.find((field: { name: string }) => field.name === "Game");
      expect(gameField).toBeDefined();
      expect(gameField?.value).toContain("Slayer on Aquarius");
    });
  });

  describe("upcoming maps", () => {
    const plannedMaps: LiveTrackerMap[] = [
      { mode: "Slayer", map: "Live Fire" },
      { mode: "Strongholds", map: "Recharge" },
      { mode: "Oddball", map: "Streets" },
    ];

    it("shows every planned map in a second embed before the first match", () => {
      const { embeds } = createLiveTrackerEmbed({ plannedMaps, enrichedMatches: [] });

      expect(embeds).toHaveLength(2);
      const upcomingMaps = Preconditions.checkExists(embeds[1]);
      expect(upcomingMaps.title).toBe("Upcoming maps");
      expect(upcomingMaps.fields?.map((field) => field.name)).toEqual(["#", "Mode", "Map"]);
      expect(upcomingMaps.fields?.[0]?.value).toBe("1\n2\n3");
      expect(upcomingMaps.fields?.[1]?.value).toBe("Slayer\nStrongholds\nOddball");
      expect(upcomingMaps.fields?.[2]?.value).toContain("[Live Fire ");
      expect(upcomingMaps.fields?.[2]?.value).toContain("https://gamecoach.gg/esports/haloinfinite/livefire");
      expect(upcomingMaps.fields?.[2]?.value).toContain("https://gamecoach.gg/esports/haloinfinite/recharge");
      expect(upcomingMaps.fields?.[2]?.value).toContain("https://gamecoach.gg/esports/haloinfinite/streets");
    });

    it("removes played slots by game number even when the played map differs", () => {
      const { embeds } = createLiveTrackerEmbed({
        plannedMaps,
        completedGameCount: 1,
        enrichedMatches: testEnrichedMatches.slice(0, 1),
      });

      expect(embeds).toHaveLength(2);
      expect(embeds[1]?.fields?.[0]?.value).toBe("2\n3");
      expect(embeds[1]?.fields?.[1]?.value).toBe("Strongholds\nOddball");
      expect(embeds[1]?.fields?.[2]?.value).toContain("https://gamecoach.gg/esports/haloinfinite/recharge");
      expect(embeds[1]?.fields?.[2]?.value).toContain("https://gamecoach.gg/esports/haloinfinite/streets");
    });

    it("keeps the next planned slot when two match records belong to one resumed game", () => {
      const { embeds } = createLiveTrackerEmbed({
        plannedMaps,
        completedGameCount: 1,
        enrichedMatches: testEnrichedMatches,
      });

      expect(embeds[1]?.fields?.[0]?.value).toBe("2\n3");
      expect(embeds[1]?.fields?.[1]?.value).toBe("Strongholds\nOddball");
      expect(embeds[1]?.fields?.[2]?.value).toContain("https://gamecoach.gg/esports/haloinfinite/recharge");
      expect(embeds[1]?.fields?.[2]?.value).toContain("https://gamecoach.gg/esports/haloinfinite/streets");
    });

    it("omits the upcoming embed after every planned slot is played or cleared", () => {
      const [, finalUpcomingEmbed] = createLiveTrackerEmbed({
        plannedMaps,
        completedGameCount: 2,
        enrichedMatches: testEnrichedMatches,
      }).embeds;
      const [gameNumberField, modeField, mapField] = finalUpcomingEmbed?.fields ?? [];
      expect(gameNumberField?.value).toBe("3");
      expect(modeField?.value).toBe("Oddball");
      expect(mapField?.value).toContain("https://gamecoach.gg/esports/haloinfinite/streets");
      expect(
        createLiveTrackerEmbed({
          plannedMaps,
          completedGameCount: 3,
          enrichedMatches: [...testEnrichedMatches, Preconditions.checkExists(testEnrichedMatches[0])],
        }).embeds,
      ).toHaveLength(1);
      expect(createLiveTrackerEmbed({ plannedMaps: [], enrichedMatches: [] }).embeds).toHaveLength(1);
    });
  });

  describe("paused state", () => {
    it("creates embed with paused styling", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: true,
        seriesScore: "Team Alpha 1 - 1 Team Beta",
        enrichedMatches: testEnrichedMatches.slice(0, 1),
        nextCheck: undefined,
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      expect(embed.title).toContain("Live Tracker - Queue #42");
      expect(embed.description).toBe("**Live Tracking Paused**");
      expect(embed.color).toBe(0xffa500); // Orange for paused
    });
  });

  describe("stopped state", () => {
    it("creates embed with stopped styling", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "stopped",
        seriesScore: "Team Alpha 3 - 2 Team Beta (🦅:🐍)",
        enrichedMatches: testEnrichedMatches,
        nextCheck: undefined,
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      expect(embed.title).toContain("Live Tracker - Queue #42");
      expect(embed.description).toBe("**Live Tracking Stopped**");
      expect(embed.color).toBe(0x808080); // Gray for stopped
    });
  });

  describe("error state", () => {
    it("creates embed with error message", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        seriesScore: "Team Alpha 1 - 0 Team Beta",
        enrichedMatches: [],
        nextCheck: new Date("2024-12-06T12:05:00Z"),
        errorState: {
          consecutiveErrors: 2,
          backoffMinutes: 5,
          lastSuccessTime: "2024-12-06T11:55:00Z",
          lastErrorMessage: "API temporarily unavailable",
        },
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      expect(embed.title).toContain("Live Tracker - Queue #42");
      expect(embed.description).toBeDefined();
      expect(embed.description).not.toBe("**Active**");
    });
  });

  describe("action components", () => {
    it("creates buttons for active state", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 1 - 0 Team Beta",
        enrichedMatches: [],
      });

      const { actions } = liveTrackerEmbed;

      expect(actions[0]).toMatchObject({
        type: ComponentType.ActionRow,
        components: [{ custom_id: "btn_track_refresh" }],
      });
    });

    it("appends Maps to the first action row when enabled", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        showGenerateMapsButton: true,
        enrichedMatches: [],
      });

      const [firstRow] = liveTrackerEmbed.actions;
      expect(firstRow?.type).toBe(ComponentType.ActionRow);
      if (firstRow?.type === ComponentType.ActionRow) {
        expect(firstRow.components.at(-1)).toEqual({
          type: ComponentType.Button,
          custom_id: "btn_maps_initiate",
          label: "Maps",
          style: ButtonStyle.Secondary,
          emoji: { name: "🗺️" },
        });
      }
    });

    it("creates buttons for paused state", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: true,
        seriesScore: "Team Alpha 1 - 0 Team Beta",
        enrichedMatches: [],
        nextCheck: undefined,
      });

      const { actions } = liveTrackerEmbed;

      expect(actions[0]).toMatchObject({
        type: ComponentType.ActionRow,
        components: [{ custom_id: "btn_track_refresh" }, { custom_id: "btn_track_resume" }],
      });
    });

    it("creates no buttons for stopped state", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "stopped",
        seriesScore: "Team Alpha 3 - 2 Team Beta",
        enrichedMatches: testEnrichedMatches,
        nextCheck: undefined,
      });

      const { actions } = liveTrackerEmbed;

      expect(actions).toHaveLength(0);
    });

    describe("repost button", () => {
      it("includes repost button for active state", () => {
        const liveTrackerEmbed = createLiveTrackerEmbed({
          status: "active",
          isPaused: false,
          seriesScore: "Team Alpha 1 - 0 Team Beta",
          enrichedMatches: [],
        });

        const { actions } = liveTrackerEmbed;

        expect(actions).toHaveLength(2);
        expect(actions[1]).toEqual({
          type: ComponentType.ActionRow,
          components: [
            {
              type: ComponentType.Button,
              custom_id: "btn_track_repost",
              label: "Move to bottom of chat",
              style: ButtonStyle.Secondary,
              emoji: { name: "⏬" },
            },
            {
              type: ComponentType.Button,
              label: "View live stats",
              style: ButtonStyle.Link,
              emoji: { name: "📈" },
              url: `https://test.example.com/stats/discord/123456789012345678/42`,
            },
          ],
        });
      });

      it("includes repost button for paused state", () => {
        const liveTrackerEmbed = createLiveTrackerEmbed({
          status: "active",
          isPaused: true,
          seriesScore: "Team Alpha 1 - 0 Team Beta",
          enrichedMatches: [],
          nextCheck: undefined,
        });

        const { actions } = liveTrackerEmbed;

        expect(actions).toHaveLength(2);
        expect(actions[1]).toEqual({
          type: ComponentType.ActionRow,
          components: [
            {
              type: ComponentType.Button,
              custom_id: "btn_track_repost",
              label: "Move to bottom of chat",
              style: ButtonStyle.Secondary,
              emoji: { name: "⏬" },
            },
            {
              type: ComponentType.Button,
              label: "View live stats",
              style: ButtonStyle.Link,
              emoji: { name: "📈" },
              url: `https://test.example.com/stats/discord/123456789012345678/42`,
            },
          ],
        });
      });

      it("does not include repost button for stopped state", () => {
        const liveTrackerEmbed = createLiveTrackerEmbed({
          status: "stopped",
          seriesScore: "Team Alpha 3 - 2 Team Beta",
          enrichedMatches: testEnrichedMatches,
          nextCheck: undefined,
        });

        const { actions } = liveTrackerEmbed;

        expect(actions).toHaveLength(0);
      });
    });
  });

  describe("series score formatting", () => {
    it("handles series score with emojis", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 2 - 1 Team Beta (🦅:🐍)",
        enrichedMatches: testEnrichedMatches,
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      const scoreField = embed.fields?.find((field: { name: string }) => field.name.includes("Score"));
      expect(scoreField).toBeDefined();
      expect(scoreField?.name).toContain("🦅:🐍");
    });

    it("handles series score without emojis", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 1 - 0 Team Beta",
        enrichedMatches: testEnrichedMatches.slice(0, 1),
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      const scoreField = embed.fields?.find((field: { name: string }) => field.name.includes("Score"));
      expect(scoreField).toBeDefined();
      expect(scoreField?.name).not.toContain("🦅:🐍");
    });
  });

  describe("timestamp formatting", () => {
    it("handles missing timestamps gracefully", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 0 - 0 Team Beta",
        enrichedMatches: [],
        lastUpdated: undefined,
        nextCheck: undefined,
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      expect(embed.description).toBeDefined();
      expect(embed.description).toBe("**Live Tracking Active**");
    });
  });

  describe("substitutions", () => {
    it("interleaves substitutions with matches chronologically", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        seriesScore: "🦅 1:1 🐍",
        enrichedMatches: testEnrichedMatches,
        substitutions: [
          {
            playerOutId: "player-out-1",
            playerInId: "player-in-1",
            teamIndex: 0,
            teamName: "Team Alpha",
            timestamp: "2024-12-06T12:00:00Z",
          },
        ],
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      const gameField = embed.fields?.find((field: { name: string }) => field.name === "Game");
      expect(gameField).toBeDefined();
      expect(gameField?.value).toContain("*<@player-in-1> subbed in for <@player-out-1> (Team Alpha)*");
      expect(gameField?.value).toContain("[Slayer on Aquarius]");
      expect(gameField?.value).toContain("[CTF on Catalyst]");
    });

    it("shows substitutions before first match when no matches yet", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        seriesScore: "🦅 0:0 🐍",
        enrichedMatches: [],
        substitutions: [
          {
            playerOutId: "player-out-1",
            playerInId: "player-in-1",
            teamIndex: 0,
            teamName: "Team Alpha",
            timestamp: "2024-12-06T12:00:00Z",
          },
        ],
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      const statusField = embed.fields?.find((field: { name: string }) => field.name === "Status");
      expect(statusField).toBeDefined();
      expect(statusField?.value).toContain("*<@player-in-1> subbed in for <@player-out-1> (Team Alpha)*");
      expect(statusField?.value).toContain("⏳ *Waiting for first match to complete...*");
    });

    it("orders substitutions chronologically relative to match end times", () => {
      const enrichedMatches: LiveTrackerMatchSummary[] = [
        {
          matchId: "match-1",
          gameTypeAndMap: "Slayer on Aquarius",
          gameType: "Slayer",
          gameMap: "Aquarius",
          gameMapThumbnailUrl: "https://example.com/aquarius-thumb.png",
          duration: "8m 45s",
          gameScore: "50:42",
          gameSubScore: null,
          startTime: "2024-01-01T10:06:15Z",
          endTime: "2024-01-01T10:15:00Z",
          playerXuidToGametag: {},
        },
        {
          matchId: "match-2",
          gameTypeAndMap: "CTF on Catalyst",
          gameType: "CTF",
          gameMap: "Catalyst",
          gameMapThumbnailUrl: "https://example.com/catalyst-thumb.png",
          duration: "12m 30s",
          gameScore: "3:2",
          gameSubScore: null,
          startTime: "2024-01-01T10:17:30Z",
          endTime: "2024-01-01T10:30:00Z",
          playerXuidToGametag: {},
        },
        {
          matchId: "match-3",
          gameTypeAndMap: "Strongholds on Streets",
          gameType: "Strongholds",
          gameMap: "Streets",
          gameMapThumbnailUrl: "https://example.com/streets-thumb.png",
          duration: "15m 12s",
          gameScore: "250:200",
          gameSubScore: null,
          startTime: "2024-01-01T10:29:48Z",
          endTime: "2024-01-01T10:45:00Z",
          playerXuidToGametag: {},
        },
      ];

      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        seriesScore: "🦅 2:1 🐍",
        enrichedMatches,
        substitutions: [
          {
            playerOutId: "player-out-1",
            playerInId: "player-in-1",
            teamIndex: 0,
            teamName: "Team Alpha",
            timestamp: "2024-01-01T10:10:00Z", // Before all matches
          },
          {
            playerOutId: "player-out-2",
            playerInId: "player-in-2",
            teamIndex: 1,
            teamName: "Team Beta",
            timestamp: "2024-01-01T10:20:00Z", // Between match 1 and 2
          },
          {
            playerOutId: "player-out-3",
            playerInId: "player-in-3",
            teamIndex: 0,
            teamName: "Team Alpha",
            timestamp: "2024-01-01T10:50:00Z", // After all matches
          },
        ],
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      const gameField = embed.fields?.find((field: { name: string }) => field.name === "Game");
      expect(gameField).toBeDefined();

      const fieldValue = gameField?.value;
      expect(fieldValue).toBeDefined();

      // Verify all substitutions and matches are present
      expect(fieldValue).toContain("*<@player-in-1> subbed in for <@player-out-1> (Team Alpha)*");
      expect(fieldValue).toContain("*<@player-in-2> subbed in for <@player-out-2> (Team Beta)*");
      expect(fieldValue).toContain("*<@player-in-3> subbed in for <@player-out-3> (Team Alpha)*");
      expect(fieldValue).toContain("[Slayer on Aquarius]");
      expect(fieldValue).toContain("[CTF on Catalyst]");
      expect(fieldValue).toContain("[Strongholds on Streets]");

      // Verify chronological ordering
      const checkedFieldValue = Preconditions.checkExists(fieldValue);
      const sub1Index = checkedFieldValue.indexOf("*<@player-in-1> subbed in for <@player-out-1> (Team Alpha)*");
      const match1Index = checkedFieldValue.indexOf("[Slayer on Aquarius]");
      const sub2Index = checkedFieldValue.indexOf("*<@player-in-2> subbed in for <@player-out-2> (Team Beta)*");
      const match2Index = checkedFieldValue.indexOf("[CTF on Catalyst]");
      const match3Index = checkedFieldValue.indexOf("[Strongholds on Streets]");
      const sub3Index = checkedFieldValue.indexOf("*<@player-in-3> subbed in for <@player-out-3> (Team Alpha)*");

      // Expected order: sub1 -> match1 -> sub2 -> match2 -> match3 -> sub3
      expect(sub1Index).toBeLessThan(match1Index);
      expect(match1Index).toBeLessThan(sub2Index);
      expect(sub2Index).toBeLessThan(match2Index);
      expect(match2Index).toBeLessThan(match3Index);
      expect(match3Index).toBeLessThan(sub3Index);
    });
  });

  describe("multi-embed splitting", () => {
    it("returns single embed when data is small", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 1 - 0 Team Beta",
        enrichedMatches: testEnrichedMatches.slice(0, 1),
      });

      const { embeds } = liveTrackerEmbed;

      expect(embeds).toHaveLength(1);
      expect(embeds[0]?.title).toBeDefined();
      expect(embeds[0]?.description).toBeDefined();
    });

    it("splits into multiple embeds when many matches exceed character limit", () => {
      // Create many matches to force splitting
      const manyMatches: LiveTrackerMatchSummary[] = Array.from({ length: 20 }, (_, i) => ({
        matchId: `match-${(i + 1).toString()}`,
        gameTypeAndMap: `Slayer on Map ${(i + 1).toString()} with a very long name that adds characters`,
        gameType: "Slayer",
        gameMap: `Map ${(i + 1).toString()}`,
        gameMapThumbnailUrl: `https://example.com/map-${(i + 1).toString()}-thumb.png`,
        duration: "10m 00s",
        gameScore: "50:49",
        gameSubScore: null,
        startTime: new Date(2024, 0, 1, 10 + i, 0, 0).toISOString(),
        endTime: new Date(2024, 0, 1, 10 + i, 10, 0).toISOString(),
        playerXuidToGametag: {},
      }));

      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 10 - 10 Team Beta",
        enrichedMatches: manyMatches,
      });

      const { embeds } = liveTrackerEmbed;

      expect(embeds.length).toBeGreaterThan(1);
    });

    it("first embed has title and description, continuation embeds have only color", () => {
      const manyMatches: LiveTrackerMatchSummary[] = Array.from({ length: 20 }, (_, i) => ({
        matchId: `match-${(i + 1).toString()}`,
        gameTypeAndMap: `Slayer on Map ${(i + 1).toString()} with a very long name that adds characters`,
        gameType: "Slayer",
        gameMap: `Map ${(i + 1).toString()}`,
        gameMapThumbnailUrl: `https://example.com/map-${(i + 1).toString()}-thumb.png`,
        duration: "10m 00s",
        gameScore: "50:49",
        gameSubScore: null,
        startTime: new Date(2024, 0, 1, 10 + i, 0, 0).toISOString(),
        endTime: new Date(2024, 0, 1, 10 + i, 10, 0).toISOString(),
        playerXuidToGametag: {},
      }));

      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 10 - 10 Team Beta",
        enrichedMatches: manyMatches,
      });

      const [firstEmbed, secondEmbed] = liveTrackerEmbed.embeds;
      const firstEmbedChecked = Preconditions.checkExists(firstEmbed);
      const secondEmbedChecked = Preconditions.checkExists(secondEmbed);

      // First embed should have title, description
      expect(firstEmbedChecked.title).toBeDefined();
      expect(firstEmbedChecked.title).toContain("Live Tracker - Queue #42");
      expect(firstEmbedChecked.description).toBeDefined();
      expect(firstEmbedChecked.color).toBe(0x28a745);

      // Continuation embed should only have color, no title/description
      expect(secondEmbedChecked.title).toBeUndefined();
      expect(secondEmbedChecked.description).toBeUndefined();
      expect(secondEmbedChecked.color).toBe(0x28a745);
    });

    it("post-table metadata fields stay together on last embed", () => {
      const manyMatches: LiveTrackerMatchSummary[] = Array.from({ length: 20 }, (_, i) => ({
        matchId: `match-${(i + 1).toString()}`,
        gameTypeAndMap: `Slayer on Map ${(i + 1).toString()} with a very long name that adds characters`,
        gameType: "Slayer",
        gameMap: `Map ${(i + 1).toString()}`,
        gameMapThumbnailUrl: `https://example.com/map-${(i + 1).toString()}-thumb.png`,
        duration: "10m 00s",
        gameScore: "50:49",
        gameSubScore: null,
        startTime: new Date(2024, 0, 1, 10 + i, 0, 0).toISOString(),
        endTime: new Date(2024, 0, 1, 10 + i, 10, 0).toISOString(),
        playerXuidToGametag: {},
      }));

      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 10 - 10 Team Beta (🦅:🐍)",
        enrichedMatches: manyMatches,
      });

      const { embeds } = liveTrackerEmbed;
      const lastEmbed = Preconditions.checkExists(embeds[embeds.length - 1]);

      // Verify post-table metadata fields are on last embed
      const hasSeriesScore = lastEmbed.fields?.some((field: { name: string }) => field.name.includes("score"));
      const hasLastUpdated = lastEmbed.fields?.some((field: { name: string }) => field.name.includes("Last updated"));
      const hasNextCheck = lastEmbed.fields?.some((field: { name: string }) => field.name.includes("Next check"));

      expect(hasSeriesScore).toBe(true);
      expect(hasLastUpdated).toBe(true);
      expect(hasNextCheck).toBe(true);
    });

    it("each embed field stays under 1024 character limit", () => {
      const manyMatches: LiveTrackerMatchSummary[] = Array.from({ length: 30 }, (_, i) => ({
        matchId: `match-${(i + 1).toString()}`,
        gameTypeAndMap: `Slayer on Map ${(i + 1).toString()} with a very long name that adds characters`,
        gameType: "Slayer",
        gameMap: `Map ${(i + 1).toString()}`,
        gameMapThumbnailUrl: `https://example.com/map-${(i + 1).toString()}-thumb.png`,
        duration: "10m 00s",
        gameScore: "50:49",
        gameSubScore: null,
        startTime: new Date(2024, 0, 1, 10 + i, 0, 0).toISOString(),
        endTime: new Date(2024, 0, 1, 10 + i, 10, 0).toISOString(),
        playerXuidToGametag: {},
      }));

      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 15 - 15 Team Beta",
        enrichedMatches: manyMatches,
      });

      const { embeds } = liveTrackerEmbed;

      for (const embed of embeds) {
        const gameField = embed.fields?.find((field: { name: string }) => field.name === "Game");
        if (gameField?.value != null) {
          expect(gameField.value.length).toBeLessThanOrEqual(1024);
        }
      }
    });

    it("handles mix of matches and substitutions across multiple embeds", () => {
      const manyMatches: LiveTrackerMatchSummary[] = Array.from({ length: 15 }, (_, i) => ({
        matchId: `match-${(i + 1).toString()}`,
        gameTypeAndMap: `Slayer on Map ${(i + 1).toString()} with a very long name that adds characters`,
        gameType: "Slayer",
        gameMap: `Map ${(i + 1).toString()}`,
        gameMapThumbnailUrl: `https://example.com/map-${(i + 1).toString()}-thumb.png`,
        duration: "10m 00s",
        gameScore: "50:49",
        gameSubScore: null,
        startTime: new Date(2024, 0, 1, 10 + i, 0, 0).toISOString(),
        endTime: new Date(2024, 0, 1, 10 + i, 10, 0).toISOString(),
        playerXuidToGametag: {},
      }));

      const substitutions = Array.from({ length: 10 }, (_, i) => ({
        playerOutId: `player-out-${(i + 1).toString()}`,
        playerInId: `player-in-${(i + 1).toString()}`,
        teamIndex: i % 2,
        teamName: i % 2 === 0 ? "Team Alpha" : "Team Beta",
        timestamp: new Date(2024, 0, 1, 10 + i, 5, 0).toISOString(),
      }));

      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 8 - 7 Team Beta",
        enrichedMatches: manyMatches,
        substitutions,
      });

      const { embeds } = liveTrackerEmbed;

      // Should create multiple embeds
      expect(embeds.length).toBeGreaterThan(1);

      // Find all Game fields across embeds
      let totalMatches = 0;
      let totalSubstitutions = 0;

      for (const embed of embeds) {
        const gameField = embed.fields?.find((field: { name: string }) => field.name === "Game");
        if (gameField?.value != null) {
          // Count matches (links)
          const matchCount = (gameField.value.match(/\[Slayer on Map/g) ?? []).length;
          totalMatches += matchCount;

          // Count substitutions
          const subCount = (gameField.value.match(/subbed in for/g) ?? []).length;
          totalSubstitutions += subCount;
        }
      }

      expect(totalMatches).toBe(15);
      expect(totalSubstitutions).toBe(10);
    });

    it("does not split when error state with no matches", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 0 - 0 Team Beta",
        enrichedMatches: [],
        errorState: {
          consecutiveErrors: 3,
          backoffMinutes: 10,
          lastSuccessTime: "2024-12-06T11:50:00Z",
          lastErrorMessage: "API temporarily unavailable - long error message here",
        },
      });

      const { embeds } = liveTrackerEmbed;

      expect(embeds).toHaveLength(1);
    });
  });

  describe("series data integration", () => {
    it("omits an unavailable score without using a stale top-level score", () => {
      expect.assertions(8);
      const seriesData = {
        seriesId: { guildId: "guild-123", queueNumber: 5 },
        teams: [],
        seriesScore: null,
        matchIds: [],
        startTime: "2024-01-01T10:00:00Z",
        lastUpdateTime: "2024-01-01T10:30:00Z",
      };
      for (const overrides of [{ seriesScore: null }, { seriesScore: "🦅 9:1 🐍", seriesData }]) {
        const { embeds } = createLiveTrackerEmbed({ ...overrides, enrichedMatches: testEnrichedMatches });
        const fields = embeds.flatMap((embed) => embed.fields ?? []);
        expect(fields.some((field) => /series score/i.test(field.name))).toBe(false);
        expect(fields.some((field) => field.name === "Score")).toBe(true);
        expect(JSON.stringify(embeds)).not.toContain("9:1");
        expect(JSON.stringify(embeds)).not.toContain("0:0");
      }
    });

    it("preserves resolved emoji scores and the absent-score default", () => {
      expect.assertions(2);
      for (const [seriesScore, expected] of [
        ["🦅 2:1 🐍", "🦅 2:1 🐍"],
        [undefined, "🦅 0:0 🐍"],
      ]) {
        const fields = createLiveTrackerEmbed({ seriesScore }).embeds.flatMap((embed) => embed.fields ?? []);
        expect(fields.find((field) => field.name === "Series score")?.value).toBe(expected);
      }
    });

    it("displays series data from NeatQueue in embed title", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        queueNumber: 42,
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 0 - 0 Team Beta",
        enrichedMatches: [],
        seriesData: {
          seriesId: { guildId: "guild-123", queueNumber: 5 },
          teams: [
            { name: "Team Alpha", playerIds: ["xuid1", "xuid2"] },
            { name: "Team Beta", playerIds: ["xuid3", "xuid4"] },
          ],
          seriesScore: "Team Alpha 2 - 1 Team Beta",
          matchIds: ["match1", "match2", "match3"],
          startTime: "2024-01-01T10:00:00Z",
          lastUpdateTime: "2024-01-01T10:30:00Z",
        },
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      expect(embed.title).toContain("NeatQueue Series");
      expect(embed.title).toContain("Queue #5");
    });

    it("uses series score from NeatQueue data when available", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        queueNumber: 42,
        status: "active",
        isPaused: false,
        seriesScore: "0:0",
        enrichedMatches: [],
        seriesData: {
          seriesId: { guildId: "guild-123", queueNumber: 5 },
          teams: [
            { name: "Team Alpha", playerIds: ["xuid1", "xuid2"] },
            { name: "Team Beta", playerIds: ["xuid3", "xuid4"] },
          ],
          seriesScore: "Team Alpha 2 - 1 Team Beta",
          matchIds: ["match1", "match2", "match3"],
          startTime: "2024-01-01T10:00:00Z",
          lastUpdateTime: "2024-01-01T10:30:00Z",
        },
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      const seriesScoreField = embed.fields?.find((field: { name: string }) => field.name.includes("Series Score"));

      expect(seriesScoreField).toBeDefined();
      expect(seriesScoreField?.value).toContain("Team Alpha 2 - 1 Team Beta");
    });

    it("shows NeatQueue series attribution footer", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        queueNumber: 42,
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 0 - 0 Team Beta",
        enrichedMatches: testEnrichedMatches,
        seriesData: {
          seriesId: { guildId: "guild-123", queueNumber: 5 },
          teams: [
            { name: "Team Alpha", playerIds: ["xuid1", "xuid2"] },
            { name: "Team Beta", playerIds: ["xuid3", "xuid4"] },
          ],
          seriesScore: "Team Alpha 2 - 1 Team Beta",
          matchIds: ["match1", "match2", "match3"],
          startTime: "2024-01-01T10:00:00Z",
          lastUpdateTime: "2024-01-01T10:30:00Z",
        },
      });

      const embedsString = JSON.stringify(liveTrackerEmbed.embeds);

      expect(embedsString).toContain("Series data from NeatQueue");
      expect(embedsString).toContain("guild-123");
    });

    it("displays team names from series data", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        queueNumber: 42,
        status: "active",
        isPaused: false,
        seriesScore: "Custom Team A 0 - 0 Custom Team B",
        enrichedMatches: [],
        seriesData: {
          seriesId: { guildId: "guild-123", queueNumber: 5 },
          teams: [
            { name: "Custom Team A", playerIds: ["xuid1", "xuid2"] },
            { name: "Custom Team B", playerIds: ["xuid3", "xuid4"] },
          ],
          seriesScore: "Custom Team A 1 - 0 Custom Team B",
          matchIds: ["match1"],
          startTime: "2024-01-01T10:00:00Z",
          lastUpdateTime: "2024-01-01T10:15:00Z",
        },
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      expect(embed.description).toContain("Custom Team A vs Custom Team B");
    });

    it("works without series data (fallback behavior)", () => {
      const liveTrackerEmbed = createLiveTrackerEmbed({
        queueNumber: 42,
        status: "active",
        isPaused: false,
        seriesScore: "Team Alpha 2 - 1 Team Beta",
        enrichedMatches: testEnrichedMatches,
        seriesData: undefined,
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      expect(embed.title).toContain("Live Tracker - Queue #42");
      expect(embed.title).not.toContain("NeatQueue");

      const seriesScoreField = embed.fields?.find((field: { name: string }) => field.name.includes("score"));
      expect(seriesScoreField?.value).toContain("Team Alpha 2 - 1 Team Beta");
    });

    it("handles series data with completed series", () => {
      const completedMatches: LiveTrackerMatchSummary[] = Array.from({ length: 5 }, (_, i) => ({
        matchId: `match-${(i + 1).toString()}`,
        gameTypeAndMap: `Slayer on Map ${(i + 1).toString()}`,
        gameType: "Slayer",
        gameMap: `Map ${(i + 1).toString()}`,
        gameMapThumbnailUrl: `https://example.com/map-${(i + 1).toString()}-thumb.png`,
        duration: "10m 00s",
        gameScore: i % 2 === 0 ? "50:40" : "40:50",
        gameSubScore: null,
        startTime: new Date(2024, 0, 1, 10 + i, 0, 0).toISOString(),
        endTime: new Date(2024, 0, 1, 10 + i, 10, 0).toISOString(),
        playerXuidToGametag: {},
      }));

      const liveTrackerEmbed = createLiveTrackerEmbed({
        queueNumber: 42,
        status: "stopped",
        isPaused: false,
        seriesScore: "Team Alpha 3 - 2 Team Beta",
        enrichedMatches: completedMatches,
        seriesData: {
          seriesId: { guildId: "guild-123", queueNumber: 5 },
          teams: [
            { name: "Team Alpha", playerIds: ["xuid1", "xuid2"] },
            { name: "Team Beta", playerIds: ["xuid3", "xuid4"] },
          ],
          seriesScore: "Team Alpha 3 - 2 Team Beta",
          matchIds: ["match1", "match2", "match3", "match4", "match5"],
          startTime: "2024-01-01T10:00:00Z",
          lastUpdateTime: "2024-01-01T11:00:00Z",
        },
      });

      const [firstEmbed] = liveTrackerEmbed.embeds;
      const embed = Preconditions.checkExists(firstEmbed);

      expect(embed.title).toContain("NeatQueue Series");
      expect(embed.description).toContain("Team Alpha vs Team Beta");

      const seriesScoreField = embed.fields?.find((field: { name: string }) => field.name.includes("Series Score"));
      expect(seriesScoreField?.value).toContain("Team Alpha 3 - 2 Team Beta");
    });
  });
});

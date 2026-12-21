import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import type { MockedFunction, MockInstance } from "vitest";
import type { MockProxy } from "vitest-mock-extended";
import { AssetKind, GameVariantCategory, MatchOutcome, RequestError, MatchType } from "halo-infinite-api";
import type {
  PlaylistCsr,
  HaloInfiniteClient,
  UserInfo,
  MatchSkill,
  Asset,
  MatchStats,
  UgcGameVariantAsset,
} from "halo-infinite-api";
import { sub } from "date-fns";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { getDurationInSeconds, getReadableDuration } from "@guilty-spark/shared/halo/duration";
import { getPlayerXuid } from "@guilty-spark/shared/halo/match-stats";
import { decodeMapCode, encodeMapCode } from "@guilty-spark/shared/halo/map-code/codec";
import { CURRENT_HCS_MAPS, HISTORICAL_HCS_MAPS } from "@guilty-spark/shared/halo/hcs";
import type { generateRoundRobinMapsFn } from "@guilty-spark/shared/halo/round-robin";
import { HaloService } from "../halo";
import type { CachedUserInfo, MatchPlayer } from "../types";
import { FetchablePlaylist, noMatchesInDateRangeError } from "../types";
import type { DatabaseService } from "../../database/database";
import { aFakeDatabaseServiceWith, aFakeDiscordAssociationsRow } from "../../database/fakes/database.fake";
import {
  getMatchStats,
  aMatchWithRosterScores,
  aMatchWithSwappableRosters,
  getPlayerMatches,
  getNeatQueueSeriesData,
  aFakeServiceRecordWith,
  aFakePlayerMatchHistoryWith,
  getMatchSkillData,
  aFakeMapAssetWith,
} from "../fakes/data";
import { AssociationReason, GamesRetrievable } from "../../database/types/discord_associations";
import { aFakeHaloInfiniteClient } from "../fakes/infinite-client.fake";
import type { LogService } from "../../log/types";
import { aFakeLogServiceWith } from "../../log/fakes/log.fake";
import { EndUserError, EndUserErrorType } from "../../../base/end-user-error";
import { MapsFormatType, MapsPlaylistType } from "../../database/types/guild_config";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import { aFakePlayerMatchesRateLimiterWith } from "../fakes/player-matches-rate-limiter.fake";
import type { XboxService } from "../../xbox/xbox";
import { aFakeXboxServiceWith } from "../../xbox/fakes/xbox.fake";

describe("HCS map-code compatibility", () => {
  const combinations = Object.entries({ current: CURRENT_HCS_MAPS, historical: HISTORICAL_HCS_MAPS }).flatMap(
    ([pool, modes]) => Object.entries(modes).flatMap(([mode, maps]) => maps.map((map) => ({ pool, mode, map }))),
  );

  it.each(combinations)("round-trips $pool $mode on $map", ({ mode, map }) => {
    expect(decodeMapCode(encodeMapCode([{ mode, map }]))).toEqual([{ mode, map }]);
  });
});

describe("Halo service", () => {
  let env: Env;
  let logService: LogService;
  let databaseService: DatabaseService;
  let xboxService: XboxService;
  let infiniteClient: MockProxy<HaloInfiniteClient>;
  let haloService: HaloService;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime("2024-11-26T12:00:00.000Z");

    env = aFakeEnvWith();
    logService = aFakeLogServiceWith();
    databaseService = aFakeDatabaseServiceWith();
    xboxService = aFakeXboxServiceWith();
    infiniteClient = aFakeHaloInfiniteClient();

    haloService = new HaloService({
      env,
      logService,
      databaseService,
      xboxService,
      infiniteClient,
      playerMatchesRateLimiter: aFakePlayerMatchesRateLimiterWith(),
    });
    haloService.clearUserCache(); // Clear cache between tests
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("getSeriesFromDiscordQueue()", () => {
    it("uses fresh player history for completion without bypassing immutable match details", async () => {
      const getPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");
      const getMatchStatsSpy = vi.spyOn(infiniteClient, "getMatchStats");
      const series = await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData(), true, {
        bypassHistoryCache: true,
      });

      expect(series.length).toBeGreaterThan(0);
      expect(getPlayerMatchesSpy).toHaveBeenCalled();
      for (const [, , , , init] of getPlayerMatchesSpy.mock.calls) {
        expect(init).toEqual({ cache: "no-store" });
      }
      expect(getMatchStatsSpy).toHaveBeenCalled();
      for (const [, init] of getMatchStatsSpy.mock.calls) {
        expect(init).toHaveProperty("cf.cacheTtlByStatus");
      }
    });

    it("identifies history outside the queue window as an empty result", async () => {
      await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
      const queueData = getNeatQueueSeriesData();
      queueData.startDateTime = new Date("2030-01-01T00:00:00.000Z");
      queueData.endDateTime = new Date("2030-01-02T00:00:00.000Z");

      await expect(haloService.getSeriesFromDiscordQueue(queueData)).rejects.toBe(noMatchesInDateRangeError);
    });

    it("identifies a cold empty history response for cached users as an empty result", async () => {
      const queueData = getNeatQueueSeriesData();
      const players = queueData.teams.flat();
      vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue(
        players.map((player) =>
          aFakeDiscordAssociationsRow({
            DiscordId: player.id,
            XboxId: `xuid-${player.id}`,
            GamesRetrievable: GamesRetrievable.YES,
            AssociationReason: AssociationReason.CONNECTED,
          }),
        ),
      );
      const getPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches").mockResolvedValue([]);

      await expect(haloService.getSeriesFromDiscordQueue(queueData, true, { bypassHistoryCache: true })).rejects.toBe(
        noMatchesInDateRangeError,
      );
      expect(getPlayerMatchesSpy).toHaveBeenCalled();
    });

    it("keeps each game similarity association on its own xuid when cached and fetched users are reordered", async () => {
      vi.spyOn(databaseService, "getDiscordAssociations").mockImplementation(async (discordIds: string[]) =>
        Promise.resolve(
          discordIds.map((id) => {
            if (id === "000000000000000001") {
              return aFakeDiscordAssociationsRow({
                DiscordId: id,
                XboxId: "0000000000001",
                GamesRetrievable: GamesRetrievable.YES,
                AssociationReason: AssociationReason.USERNAME_SEARCH,
              });
            }
            const xuid =
              id === "000000000000000002"
                ? "0200000000000000"
                : id === "000000000000000003"
                  ? "0500000000000000"
                  : null;
            return xuid == null
              ? aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                })
              : aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: xuid,
                  GamesRetrievable: GamesRetrievable.UNKNOWN,
                  AssociationReason: AssociationReason.GAME_SIMILARITY,
                });
          }),
        ),
      );
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation((key, type) =>
        type === "json" && key === "cache.halo.xuid.0500000000000000"
          ? { xuid: "0500000000000000", gamertag: "user_03", fetchedAt: Date.now() - 3600000 * 2 }
          : null,
      );
      const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

      await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
      await haloService.updateDiscordAssociations();

      expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ DiscordId: "000000000000000002", XboxId: "0200000000000000" }),
          expect.objectContaining({ DiscordId: "000000000000000003", XboxId: "0500000000000000" }),
        ]),
      );
    });

    it.each([false, true])(
      "discards a lone bot warm-up with bot PresentAtBeginning=%s",
      async (botPresentAtBeginning) => {
        const infiniteClientGetMatchStatsSpy = vi.spyOn(infiniteClient, "getMatchStats");
        const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
        infiniteClient.getPlayerMatches.mockImplementation(async (_xuid, _type, _count, start) =>
          Promise.resolve(start === 0 ? getPlayerMatches().filter((entry) => entry.MatchId === match.MatchId) : []),
        );
        const player = Preconditions.checkExists(match.Players[0]);
        infiniteClient.getMatchStats.mockResolvedValue({
          ...match,
          Players: [
            player,
            {
              ...player,
              PlayerId: "bid(9.0)",
              PlayerType: 2,
              LastTeamId: 1,
              ParticipationInfo: { ...player.ParticipationInfo, PresentAtBeginning: botPresentAtBeginning },
            },
          ],
        });

        const series = await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

        expect(series).toEqual([]);
        expect(infiniteClientGetMatchStatsSpy).toHaveBeenCalledOnce();
      },
    );

    it("discards free-for-all matches even when they expose two team records", async () => {
      const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      infiniteClient.getMatchStats.mockResolvedValue({
        ...match,
        MatchInfo: { ...match.MatchInfo, TeamsEnabled: false },
      });

      const series = await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

      expect(series).toEqual([]);
    });

    it("returns the series from the discord queue", async () => {
      const series = await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

      expect(series.map((s) => s.MatchId)).toEqual([
        "d81554d7-ddfe-44da-a6cb-000000000ctf",
        "e20900f9-4c6c-4003-a175-00000000koth",
        "9535b946-f30c-4a43-b852-000000slayer",
      ]);
    });

    it("fetches possible users from database service", async () => {
      const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");

      await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

      expect(getDiscordAssociationsSpy).toHaveBeenCalledOnce();
      expect(getDiscordAssociationsSpy).toHaveBeenCalledWith([
        "000000000000000001",
        "000000000000000002",
        "000000000000000003",
        "000000000000000004",
        "000000000000000005",
        "000000000000000006",
        "000000000000000007",
        "000000000000000008",
      ]);
    });

    it("retries display name search when previous search was unsuccessful and display name has changed", async () => {
      const infiniteClientGetUserSpy = vi.spyOn(infiniteClient, "getUser");
      const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");

      getDiscordAssociationsSpy.mockImplementation(async (discordIds) => {
        return Promise.resolve(
          discordIds.map((id) => {
            if (id === "000000000000000004") {
              return aFakeDiscordAssociationsRow({
                DiscordId: id,
                XboxId: "",
                GamesRetrievable: GamesRetrievable.NO,
                DiscordDisplayNameSearched: "oldDisplayName",
                AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
              });
            }

            return aFakeDiscordAssociationsRow({
              DiscordId: id,
            });
          }),
        );
      });

      await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

      expect(infiniteClientGetUserSpy).toHaveBeenCalledWith("gamertag0000000000004", {
        cf: {
          cacheTtlByStatus: { "200-299": 86400, 404: 60, "500-599": 0 },
        },
      });
    });

    it("searches for matches across all possible users", async () => {
      const infiniteClientGetPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");
      const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");

      getDiscordAssociationsSpy.mockImplementation(async (discordIds) => {
        return Promise.resolve(
          discordIds.map((id) => {
            return aFakeDiscordAssociationsRow({
              DiscordId: id,
              XboxId: ["000000000000000001", "000000000000000003"].includes(id) ? id.substring(5) : "",
              GamesRetrievable: ["000000000000000001", "000000000000000003"].includes(id)
                ? GamesRetrievable.YES
                : GamesRetrievable.NO,
            });
          }),
        );
      });
      infiniteClient.getPlayerMatches.mockImplementation(async (xboxUserId, _matchType, _count, start) => {
        if (xboxUserId === "0000000000001" && start === 0) {
          return Promise.resolve(getPlayerMatches());
        }
        if (xboxUserId === "0000000000003" && start === 0) {
          return Promise.resolve(getPlayerMatches().slice(0, 3));
        }

        return Promise.resolve([]);
      });

      await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

      expect(infiniteClientGetPlayerMatchesSpy).toHaveBeenCalledTimes(5);
      expect(infiniteClient.getPlayerMatches.mock.calls).toMatchInlineSnapshot(`
        [
          [
            "0000000000004",
            2,
            25,
            0,
            {
              "cf": {
                "cacheTtlByStatus": {
                  "200-299": 60,
                  "404": 60,
                  "500-599": 0,
                },
              },
            },
          ],
          [
            "0000000000001",
            2,
            25,
            0,
            {
              "cf": {
                "cacheTtlByStatus": {
                  "200-299": 60,
                  "404": 60,
                  "500-599": 0,
                },
              },
            },
          ],
          [
            "0000000000001",
            2,
            25,
            5,
            {
              "cf": {
                "cacheTtlByStatus": {
                  "200-299": 60,
                  "404": 60,
                  "500-599": 0,
                },
              },
            },
          ],
          [
            "0000000000003",
            2,
            25,
            0,
            {
              "cf": {
                "cacheTtlByStatus": {
                  "200-299": 60,
                  "404": 60,
                  "500-599": 0,
                },
              },
            },
          ],
          [
            "0000000000003",
            2,
            25,
            3,
            {
              "cf": {
                "cacheTtlByStatus": {
                  "200-299": 60,
                  "404": 60,
                  "500-599": 0,
                },
              },
            },
          ],
        ]
      `);
    });

    it("throws an error when all users from database are not game retrievable", async () => {
      const discordIds = [
        "000000000000000001",
        "000000000000000002",
        "000000000000000003",
        "000000000000000004",
        "000000000000000005",
        "000000000000000006",
        "000000000000000007",
        "000000000000000008",
      ];
      vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue(
        discordIds.map((id) =>
          aFakeDiscordAssociationsRow({
            DiscordId: id,
            XboxId: "",
            GamesRetrievable: GamesRetrievable.NO,
          }),
        ),
      );

      return expect(haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData())).rejects.toThrow(
        "Unable to match any of the Discord users to their Xbox accounts.\n**How to fix**: Players from the series, click the connect button below to connect your Discord account to your Xbox account.",
      );
    });

    it("throws an error when no users could be found for all users", async () => {
      infiniteClient.getUser.mockClear();
      infiniteClient.getUser.mockRejectedValue(new Error("User not found"));

      return expect(haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData())).rejects.toThrow(
        "Unable to match any of the Discord users to their Xbox accounts.\n**How to fix**: Players from the series, click the connect button below to connect your Discord account to your Xbox account.",
      );
    });

    it("throws an error when no matches could be found for all users", async () => {
      infiniteClient.getPlayerMatches.mockClear();
      infiniteClient.getPlayerMatches.mockResolvedValue([]);

      return expect(haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData())).rejects.toThrow(
        "Unable to match any of the Discord users to their Xbox accounts.\n**How to fix**: Players from the series, click the connect button below to connect your Discord account to your Xbox account.",
      );
    });

    describe("fuzzy matching", () => {
      const expectGameSimilarityAssociation = (discordId: string): ReturnType<typeof expect.objectContaining> =>
        expect.objectContaining({
          DiscordId: discordId,
          AssociationReason: AssociationReason.GAME_SIMILARITY,
          GamesRetrievable: GamesRetrievable.UNKNOWN,
        });

      const expectUserNameSearchAssociation = (
        discordId: string,
        xboxId: string,
      ): ReturnType<typeof expect.objectContaining> =>
        expect.objectContaining({
          DiscordId: discordId,
          XboxId: xboxId,
          AssociationReason: AssociationReason.USERNAME_SEARCH,
          GamesRetrievable: GamesRetrievable.YES,
        });

      const expectMultipleGameSimilarityAssociations = (
        discordIds: string[],
        // eslint-disable-next-line @typescript-eslint/no-unsafe-return
      ): ReturnType<typeof expect.objectContaining>[] => discordIds.map((id) => expectGameSimilarityAssociation(id));

      // Helper functions for creating Xbox user objects
      const createXboxGamerpic = (xuid: string): UserInfo["gamerpic"] => ({
        small: `small${xuid}.png`,
        medium: `medium${xuid}.png`,
        large: `large${xuid}.png`,
        xlarge: `xlarge${xuid}.png`,
      });

      const createXboxUser = (xuid: string, gamertag: string): UserInfo => ({
        xuid,
        gamertag,
        gamerpic: createXboxGamerpic(xuid),
      });

      const createDefaultXboxUser = (xuid: string, index: number, prefix = "OtherGamertag"): UserInfo =>
        createXboxUser(xuid, `${prefix}${String(index + 1).padStart(2, "0")}`);

      // Helper function for creating getUsersSpy mocks
      const mockGetUsersWithCustomUsers = (
        customUsers: { index: number; gamertag: string }[],
        defaultPrefix = "OtherGamertag",
      ) => {
        return async (xuids: string[]): ReturnType<HaloInfiniteClient["getUsers"]> => {
          return Promise.resolve(
            xuids.map((xuid, index) => {
              const customUser = customUsers.find((user) => user.index === index);
              if (customUser) {
                return createXboxUser(xuid, customUser.gamertag);
              }
              return createDefaultXboxUser(xuid, index, defaultPrefix);
            }),
          );
        };
      };

      const mockGetUsersWithPatternedUsers = (pattern: (index: number) => string) => {
        return async (xuids: string[]): ReturnType<HaloInfiniteClient["getUsers"]> => {
          return Promise.resolve(xuids.map((xuid, index) => createXboxUser(xuid, pattern(index))));
        };
      };

      describe("when Discord users have no existing Xbox associations", () => {
        beforeEach(() => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id, index) => {
                if (index === 0) {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001",
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });

          getUsersSpy.mockImplementation(
            mockGetUsersWithPatternedUsers((index) => `DiscordUser${String(index + 1).padStart(2, "0")}`),
          );
        });

        it("attempts fuzzy matching between Discord usernames and Xbox gamertags", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(getUsersSpy).toHaveBeenCalled();
          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledOnce();
          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([expectGameSimilarityAssociation("000000000000000002")]),
          );
        });

        it("creates associations with GAME_SIMILARITY reason when matches are found", async () => {
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([expectGameSimilarityAssociation("000000000000000002")]),
          );
        });

        it("returns series matches when fuzzy matching succeeds", async () => {
          const result = await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          expect(result).toHaveLength(3);
        });
      });

      describe("when Discord users have partial Xbox associations", () => {
        beforeEach(() => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id, index) => {
                if (index < 3) {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: `000000000000${String(index + 1)}`,
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });

          getUsersSpy.mockImplementation(
            mockGetUsersWithPatternedUsers((index) => `PartialUser${String(index + 1).padStart(2, "0")}`),
          );
        });

        it("only attempts fuzzy matching for unassociated Discord users", async () => {
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining(
              expectMultipleGameSimilarityAssociations([
                "000000000000000004",
                "000000000000000005",
                "000000000000000006",
                "000000000000000007",
                "000000000000000008",
              ]),
            ),
          );

          expect(upsertDiscordAssociationsSpy).not.toHaveBeenCalledWith(
            expect.arrayContaining(
              expectMultipleGameSimilarityAssociations([
                "000000000000000001",
                "000000000000000002",
                "000000000000000003",
              ]),
            ),
          );
        });

        it("preserves some existing associations while creating new fuzzy matches for others", async () => {
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([
              expectUserNameSearchAssociation("000000000000000001", "0000000000001"),
              expectGameSimilarityAssociation("000000000000000002"),
              expectGameSimilarityAssociation("000000000000000003"),
              expectGameSimilarityAssociation("000000000000000004"),
              expectGameSimilarityAssociation("000000000000000005"),
              expectGameSimilarityAssociation("000000000000000006"),
              expectGameSimilarityAssociation("000000000000000007"),
              expectGameSimilarityAssociation("000000000000000008"),
            ]),
          );
        });

        it("successfully finds series matches using both existing associations and fuzzy-matched users", async () => {
          const getPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");

          const result = await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          expect(result).toHaveLength(3);
          expect(result.map((match) => match.MatchId)).toEqual([
            "d81554d7-ddfe-44da-a6cb-000000000ctf",
            "e20900f9-4c6c-4003-a175-00000000koth",
            "9535b946-f30c-4a43-b852-000000slayer",
          ]);

          expect(getPlayerMatchesSpy).toHaveBeenCalledTimes(5);
          expect(getPlayerMatchesSpy.mock.calls).toMatchInlineSnapshot(`
            [
              [
                "0000000000004",
                2,
                25,
                0,
                {
                  "cf": {
                    "cacheTtlByStatus": {
                      "200-299": 60,
                      "404": 60,
                      "500-599": 0,
                    },
                  },
                },
              ],
              [
                "0000000000001",
                2,
                25,
                0,
                {
                  "cf": {
                    "cacheTtlByStatus": {
                      "200-299": 60,
                      "404": 60,
                      "500-599": 0,
                    },
                  },
                },
              ],
              [
                "0000000000001",
                2,
                25,
                5,
                {
                  "cf": {
                    "cacheTtlByStatus": {
                      "200-299": 60,
                      "404": 60,
                      "500-599": 0,
                    },
                  },
                },
              ],
              [
                "0000000000002",
                2,
                25,
                0,
                {
                  "cf": {
                    "cacheTtlByStatus": {
                      "200-299": 60,
                      "404": 60,
                      "500-599": 0,
                    },
                  },
                },
              ],
              [
                "0000000000003",
                2,
                25,
                0,
                {
                  "cf": {
                    "cacheTtlByStatus": {
                      "200-299": 60,
                      "404": 60,
                      "500-599": 0,
                    },
                  },
                },
              ],
            ]
          `);
        });
      });

      describe("exact username matching scenarios", () => {
        beforeEach(() => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id, index) => {
                if (index === 0) {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001",
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });

          getUsersSpy.mockImplementation(
            mockGetUsersWithPatternedUsers((index) => `discord_user_0${String(index + 2)}`),
          );
        });

        it("creates perfect score associations when Discord username exactly matches Xbox gamertag", async () => {
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([expectGameSimilarityAssociation("000000000000000002")]),
          );
        });

        it("handles case-insensitive exact matches", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(
            mockGetUsersWithPatternedUsers((index) => `DISCORD_USER_0${String(index + 2)}`),
          );

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([expectGameSimilarityAssociation("000000000000000002")]),
          );
        });

        it("prioritizes exact matches over partial matches when multiple candidates exist", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(
            mockGetUsersWithCustomUsers([
              { index: 1, gamertag: "discord_user_02" },
              { index: 2, gamertag: "discord_user_02_similar" },
            ]),
          );

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([expectGameSimilarityAssociation("000000000000000002")]),
          );
        });
      });

      describe("partial username matching scenarios", () => {
        beforeEach(() => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                if (id === "000000000000000001") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001",
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });
        });

        it("creates associations when Discord username is substring of Xbox gamertag", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(
            mockGetUsersWithCustomUsers([{ index: 1, gamertag: "Pro_discord_user_02_Gaming" }]),
          );

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([expectGameSimilarityAssociation("000000000000000002")]),
          );
        });

        it("creates associations when Xbox gamertag is substring of Discord username", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(mockGetUsersWithCustomUsers([{ index: 1, gamertag: "user_02" }]));

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([expectGameSimilarityAssociation("000000000000000002")]),
          );
        });

        it("selects best matching Discord name variant for association", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(mockGetUsersWithCustomUsers([{ index: 1, gamertag: "DiscordUser02_Gaming" }]));

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([
              expect.objectContaining({
                DiscordId: "000000000000000002",
                DiscordDisplayNameSearched: "discord_user_02", // Algorithm uses the name variant that actually matched
                AssociationReason: AssociationReason.GAME_SIMILARITY,
                GamesRetrievable: GamesRetrievable.UNKNOWN,
              }),
            ]),
          );
        });
      });

      describe("complex fuzzy matching scenarios", () => {
        beforeEach(() => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                if (id === "000000000000000001") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001",
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });
        });

        it("handles multiple Discord users with similar names to same Xbox gamertag", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(
            mockGetUsersWithCustomUsers([
              { index: 1, gamertag: "discord_user_02" }, // Exact match for discord_user_02
              { index: 2, gamertag: "discord_user_02_alt" }, // Close match for discord_user_02
              { index: 3, gamertag: "discord_user_03" }, // Exact match for discord_user_03
            ]),
          );

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([
              expectGameSimilarityAssociation("000000000000000002"), // discord_user_02 gets exact match
              expectGameSimilarityAssociation("000000000000000003"), // discord_user_03 gets exact match
            ]),
          );
        });

        it("prevents duplicate assignments using greedy algorithm", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(
            mockGetUsersWithCustomUsers([
              { index: 1, gamertag: "disc_user_02" }, // Similar to discord_user_02
              { index: 2, gamertag: "discord_user_03_pro" }, // Similar to discord_user_03
              { index: 3, gamertag: "discord_user_04_gamer" }, // Similar to discord_user_04
            ]),
          );

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          const allAssociations = upsertDiscordAssociationsSpy.mock.calls.flat().flat();
          const xboxIds = allAssociations.map((association) => association.XboxId).filter((id) => id !== "");
          const uniqueXboxIds = new Set(xboxIds);

          expect(xboxIds.length).toBe(uniqueXboxIds.size);
        });

        it("assigns remaining single Discord user to remaining single Xbox player as low confidence match", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(
            mockGetUsersWithCustomUsers([
              { index: 1, gamertag: "discord_user_02_v2" }, // Moderately similar to discord_user_02
            ]),
          );

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([expectGameSimilarityAssociation("000000000000000002")]),
          );
        });

        it("filters out matches below minimum confidence threshold", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(
            mockGetUsersWithPatternedUsers((index) => `CompletelyUnrelated${String(index + 1).padStart(3, "0")}`),
          );

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          const allAssociations = upsertDiscordAssociationsSpy.mock.calls.flat().flat();
          const gameSimilarityAssociations = allAssociations.filter(
            (association) => association.AssociationReason === AssociationReason.GAME_SIMILARITY,
          );

          expect(gameSimilarityAssociations.length).toBe(0);
        });
      });

      describe("team-based fuzzy matching", () => {
        beforeEach(() => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                if (id === "000000000000000001") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001",
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });
        });

        it("performs fuzzy matching within each team separately", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(
            mockGetUsersWithCustomUsers([
              { index: 1, gamertag: "discord_user_02" }, // Team 1 user
              { index: 4, gamertag: "discord_user_05" }, // Team 2 user
            ]),
          );

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([
              expectGameSimilarityAssociation("000000000000000002"), // Team 1
              expectGameSimilarityAssociation("000000000000000005"), // Team 2
            ]),
          );
        });

        it("only matches Discord users to Xbox players on same team", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(
            mockGetUsersWithCustomUsers([
              { index: 1, gamertag: "discord_user_05" }, // Team 1 Xbox user similar to Team 2 Discord user
              { index: 4, gamertag: "discord_user_02" }, // Team 2 Xbox user similar to Team 1 Discord user
            ]),
          );

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([
              expectGameSimilarityAssociation("000000000000000002"), // discord_user_02 matches team 2 Xbox user
              expectGameSimilarityAssociation("000000000000000005"), // discord_user_05 matches team 1 Xbox user
            ]),
          );
        });

        it.each([
          {
            scenario: "new link",
            savedXboxId: "",
            candidateGamertag: "QzxVw1",
            expectedXboxId: "0900000000000000",
          },
          {
            scenario: "existing link with low similarity",
            savedXboxId: "1400000000000000",
            candidateGamertag: "QzxVw1",
            expectedXboxId: "1400000000000000",
            lookupReturnsUnknown: true,
          },
          {
            scenario: "existing link with matching name",
            savedXboxId: "1400000000000000",
            candidateGamertag: "discord_user_04",
            expectedXboxId: "0900000000000000",
          },
        ])(
          "handles a single candidate correctly for $scenario",
          async ({ savedXboxId, candidateGamertag, expectedXboxId, lookupReturnsUnknown }) => {
            const knownXboxIds = new Map([
              ["000000000000000001", "0100000000000000"],
              ["000000000000000002", "0200000000000000"],
              ["000000000000000003", "0500000000000000"],
              ["000000000000000005", "0400000000000000"],
              ["000000000000000006", "0800000000000000"],
              ["000000000000000007", "1100000000000000"],
              ["000000000000000008", "1200000000000000"],
            ]);
            const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
            const getPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");
            const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
            const getUserSpy = vi.spyOn(infiniteClient, "getUser");
            const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");
            const unrelatedMatches = getPlayerMatches().map((match) => ({ ...match, MatchId: "unrelated-match" }));
            getDiscordAssociationsSpy.mockResolvedValue([
              ...Array.from(knownXboxIds, ([discordId, xboxId]) =>
                aFakeDiscordAssociationsRow({
                  DiscordId: discordId,
                  XboxId: xboxId,
                  GamesRetrievable: GamesRetrievable.YES,
                  AssociationReason: AssociationReason.USERNAME_SEARCH,
                }),
              ),
              aFakeDiscordAssociationsRow({
                DiscordId: "000000000000000004",
                XboxId: savedXboxId,
                GamesRetrievable: GamesRetrievable.NO,
                AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
              }),
            ]);
            getPlayerMatchesSpy.mockImplementation(async (xuid, _matchType, _count, start) => {
              if (savedXboxId !== "" && xuid === savedXboxId) {
                return await Promise.resolve(start === 0 || start == null ? unrelatedMatches : []);
              }
              const matches = start === 0 || start == null ? getPlayerMatches() : [];
              return await Promise.resolve(matches);
            });
            getUserSpy.mockImplementation(async () => {
              const response =
                lookupReturnsUnknown === true
                  ? Promise.resolve(createXboxUser("1500000000000000", "Unknown"))
                  : Promise.reject(new Error("Display-name lookup failed"));
              return await response;
            });
            const queueData = getNeatQueueSeriesData();
            const unresolvedDiscordUser = Preconditions.checkExists(queueData.teams[0]?.[3]);
            unresolvedDiscordUser.globalName = "newDisplayName";
            getUsersSpy.mockImplementation(
              async (xuids) =>
                await Promise.resolve(
                  xuids.map((xuid, index) =>
                    createXboxUser(
                      xuid,
                      xuid === "0100000000000000"
                        ? unresolvedDiscordUser.username
                        : xuid === "0900000000000000"
                          ? candidateGamertag
                          : `QzxVw${(index + 1).toString()}`,
                    ),
                  ),
                ),
            );

            await haloService.getSeriesFromDiscordQueue(queueData);
            await haloService.updateDiscordAssociations();

            expect(getUserSpy).toHaveBeenCalledWith("newDisplayName", expect.anything());
            expect(getPlayerMatchesSpy.mock.calls.some(([xuid]) => xuid === savedXboxId)).toBe(false);
            expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
              expect.arrayContaining([
                expect.objectContaining({
                  DiscordId: "000000000000000004",
                  XboxId: expectedXboxId,
                }),
              ]),
            );
            if (savedXboxId !== "" && expectedXboxId === savedXboxId) {
              const savedAssociation = upsertDiscordAssociationsSpy.mock.lastCall?.[0].find(
                ({ DiscordId }) => DiscordId === "000000000000000004",
              );
              expect(savedAssociation?.GamesRetrievable).toBe(GamesRetrievable.NO);
            }
          },
        );

        it("refreshes shared confirmed Xbox history once", async () => {
          const sharedXboxId = "1400000000000000";
          const knownXboxIds = new Map([
            ["000000000000000001", sharedXboxId],
            ["000000000000000002", sharedXboxId],
            ["000000000000000003", "0500000000000000"],
            ["000000000000000004", "0900000000000000"],
            ["000000000000000005", "0400000000000000"],
            ["000000000000000006", "0800000000000000"],
            ["000000000000000007", "1100000000000000"],
            ["000000000000000008", "1200000000000000"],
          ]);
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const getPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");
          getDiscordAssociationsSpy.mockResolvedValue(
            Array.from(knownXboxIds, ([discordId, xboxId]) =>
              aFakeDiscordAssociationsRow({
                DiscordId: discordId,
                XboxId: xboxId,
                GamesRetrievable:
                  discordId === "000000000000000001" || discordId === "000000000000000002"
                    ? GamesRetrievable.NO
                    : GamesRetrievable.YES,
                AssociationReason:
                  discordId === "000000000000000001" || discordId === "000000000000000002"
                    ? AssociationReason.MANUAL
                    : AssociationReason.USERNAME_SEARCH,
                DiscordDisplayNameSearched: "oldDisplayName",
              }),
            ),
          );
          getPlayerMatchesSpy.mockImplementation(async (_xuid, _matchType, _count, start) => {
            return await Promise.resolve(start === 0 || start == null ? getPlayerMatches() : []);
          });
          const queueData = getNeatQueueSeriesData();
          Preconditions.checkExists(queueData.teams[0]?.[0]).globalName = "newDisplayNameOne";
          Preconditions.checkExists(queueData.teams[0]?.[1]).globalName = "newDisplayNameTwo";

          await haloService.getSeriesFromDiscordQueue(queueData);

          const sharedXboxHistoryRequests = getPlayerMatchesSpy.mock.calls.filter(([xuid]) => xuid === sharedXboxId);
          expect(sharedXboxHistoryRequests.filter(([, , , start]) => start === 0)).toHaveLength(1);
        });

        it("does not directly assign when only one gamertag resolves for multiple remaining Xbox identities", async () => {
          const knownXboxIds = new Map([
            ["000000000000000001", "0100000000000000"],
            ["000000000000000002", "0200000000000000"],
            ["000000000000000003", "1300000000000000"],
            ["000000000000000005", "0400000000000000"],
            ["000000000000000006", "0800000000000000"],
            ["000000000000000007", "1100000000000000"],
            ["000000000000000008", "1200000000000000"],
          ]);
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const getPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");
          getDiscordAssociationsSpy.mockResolvedValue([
            ...Array.from(knownXboxIds, ([discordId, xboxId]) =>
              aFakeDiscordAssociationsRow({
                DiscordId: discordId,
                XboxId: xboxId,
                GamesRetrievable: GamesRetrievable.YES,
                AssociationReason: AssociationReason.USERNAME_SEARCH,
              }),
            ),
            aFakeDiscordAssociationsRow({
              DiscordId: "000000000000000004",
              XboxId: "",
              GamesRetrievable: GamesRetrievable.NO,
              AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
            }),
          ]);
          getPlayerMatchesSpy.mockImplementation(async (_xuid, _matchType, _count, start) => {
            const matches = start === 0 || start == null ? getPlayerMatches() : [];
            return await Promise.resolve(matches);
          });
          getUsersSpy.mockImplementation(
            async (xuids) =>
              await Promise.resolve(
                xuids.filter((xuid) => xuid === "0900000000000000").map((xuid) => createXboxUser(xuid, "QzxVw1")),
              ),
          );
          const queueData = getNeatQueueSeriesData();
          Preconditions.checkExists(queueData.teams[0]?.[3]).globalName = null;

          await haloService.getSeriesFromDiscordQueue(queueData);
          await haloService.updateDiscordAssociations();

          const requestedXboxXuids = getUsersSpy.mock.calls[0]?.[0];
          expect(requestedXboxXuids).toHaveLength(2);
          expect(requestedXboxXuids).toEqual(expect.arrayContaining(["0500000000000000", "0900000000000000"]));
          expect(upsertDiscordAssociationsSpy).not.toHaveBeenCalledWith(
            expect.arrayContaining([
              expect.objectContaining({
                DiscordId: "000000000000000004",
                XboxId: "0900000000000000",
              }),
            ]),
          );
        });

        const associationHistoryScenarios = [
          { associationReason: AssociationReason.MANUAL, historyScenario: "primary" },
          { associationReason: AssociationReason.CONNECTED, historyScenario: "primary" },
          { associationReason: AssociationReason.MANUAL, historyScenario: "fallback" },
          { associationReason: AssociationReason.MANUAL, historyScenario: "conflict" },
        ];
        it.each(associationHistoryScenarios)(
          "preserves $associationReason links ($historyScenario)",
          async ({ associationReason, historyScenario }) => {
            const knownXboxIds = new Map([
              ["000000000000000001", "0100000000000000"],
              ["000000000000000002", "0200000000000000"],
              ["000000000000000003", "0500000000000000"],
              ["000000000000000005", "0400000000000000"],
              ["000000000000000006", "0800000000000000"],
              ["000000000000000007", "1100000000000000"],
              ["000000000000000008", "1200000000000000"],
            ]);
            const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
            const getPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");
            const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
            const getUserSpy = vi.spyOn(infiniteClient, "getUser");
            const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");
            getDiscordAssociationsSpy.mockResolvedValue([
              ...Array.from(knownXboxIds, ([discordId, xboxId]) =>
                aFakeDiscordAssociationsRow({
                  DiscordId: discordId,
                  XboxId: xboxId,
                  GamesRetrievable: GamesRetrievable.YES,
                  AssociationReason: AssociationReason.USERNAME_SEARCH,
                }),
              ),
              aFakeDiscordAssociationsRow({
                DiscordId: "000000000000000004",
                XboxId: "1400000000000000",
                GamesRetrievable: GamesRetrievable.NO,
                AssociationReason: associationReason,
              }),
            ]);
            getPlayerMatchesSpy.mockImplementation(async (xuid, _matchType, _count, start) => {
              const matches = start === 0 || start == null ? getPlayerMatches() : [];
              if (historyScenario === "primary" && xuid === "1400000000000000") {
                return await Promise.resolve(matches.map((match) => ({ ...match, MatchId: "unrelated-match" })));
              }
              if (historyScenario === "fallback" && xuid !== "1400000000000000") {
                return await Promise.resolve([]);
              }
              if (historyScenario === "conflict" && xuid === "0100000000000000") {
                return await Promise.resolve(matches.map((match) => ({ ...match, MatchId: "different-match" })));
              }
              return await Promise.resolve(matches);
            });
            getUsersSpy.mockImplementation(
              async (xuids) => await Promise.resolve(xuids.map((xuid) => createXboxUser(xuid, "QzxVw1"))),
            );
            getUserSpy.mockRejectedValue(new Error("Display-name lookup failed"));
            const queueData = getNeatQueueSeriesData();
            Preconditions.checkExists(queueData.teams[0]?.[3]).globalName = "newDisplayName";

            if (historyScenario === "conflict") {
              return expect(haloService.getSeriesFromDiscordQueue(queueData)).rejects.toThrow(
                "Unable to match any of the Discord users",
              );
            }

            await haloService.getSeriesFromDiscordQueue(queueData);
            await haloService.updateDiscordAssociations();

            expect(getUserSpy).not.toHaveBeenCalledWith("newDisplayName", expect.anything());
            expect(getPlayerMatchesSpy).toHaveBeenCalledWith(
              "1400000000000000",
              MatchType.Custom,
              25,
              0,
              expect.anything(),
            );
            expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
              expect.arrayContaining([
                expect.objectContaining({
                  DiscordId: "000000000000000004",
                  XboxId: "1400000000000000",
                  AssociationReason: associationReason,
                  GamesRetrievable: GamesRetrievable.NO,
                }),
              ]),
            );
          },
        );

        it("does not assign an Xbox profile with an unknown gamertag", async () => {
          const knownXboxIds = new Map([
            ["000000000000000001", "0100000000000000"],
            ["000000000000000002", "0200000000000000"],
            ["000000000000000005", "0400000000000000"],
            ["000000000000000006", "0800000000000000"],
            ["000000000000000007", "1100000000000000"],
            ["000000000000000008", "1200000000000000"],
          ]);
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const getPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");
          getDiscordAssociationsSpy.mockResolvedValue([
            ...Array.from(knownXboxIds, ([discordId, xboxId]) =>
              aFakeDiscordAssociationsRow({
                DiscordId: discordId,
                XboxId: xboxId,
                GamesRetrievable: GamesRetrievable.YES,
                AssociationReason: AssociationReason.USERNAME_SEARCH,
              }),
            ),
            aFakeDiscordAssociationsRow({
              DiscordId: "000000000000000003",
              XboxId: "",
              GamesRetrievable: GamesRetrievable.NO,
              AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
            }),
            aFakeDiscordAssociationsRow({
              DiscordId: "000000000000000004",
              XboxId: "",
              GamesRetrievable: GamesRetrievable.NO,
              AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
            }),
          ]);
          getPlayerMatchesSpy.mockImplementation(async (_xuid, _matchType, _count, start) => {
            const matches = start === 0 || start == null ? getPlayerMatches() : [];
            return await Promise.resolve(matches);
          });
          getUsersSpy.mockResolvedValueOnce([]);
          getUsersSpy.mockImplementation(
            async (xuids) =>
              await Promise.resolve(
                xuids
                  .filter((xuid) => xuid === "0500000000000000" || xuid === "0900000000000000")
                  .map((xuid) => createXboxUser(xuid, xuid === "0900000000000000" ? "discord_user_04" : "Unknown")),
              ),
          );

          await haloService.getPlayerXuidsToGametags(
            Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
          );
          const queueData = getNeatQueueSeriesData();
          Preconditions.checkExists(
            queueData.teams.flat().find((user) => user.id === "000000000000000003"),
          ).globalName = null;
          Preconditions.checkExists(queueData.teams[0]?.[3]).globalName = null;

          await haloService.getSeriesFromDiscordQueue(queueData);
          await haloService.updateDiscordAssociations();

          expect(getUsersSpy.mock.calls[1]?.[0]).toEqual(
            expect.arrayContaining(["0500000000000000", "0900000000000000"]),
          );
          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([
              expect.objectContaining({
                DiscordId: "000000000000000004",
                XboxId: "0900000000000000",
              }),
            ]),
          );
          expect(upsertDiscordAssociationsSpy).not.toHaveBeenCalledWith(
            expect.arrayContaining([
              expect.objectContaining({
                DiscordId: "000000000000000003",
                XboxId: "0500000000000000",
              }),
            ]),
          );
        });

        it.each([
          { scenario: "low similarity", gamertag: "QzxVw1", shouldAssign: false },
          { scenario: "strong similarity", gamertag: "discord_user_04", shouldAssign: true },
        ])(
          "guards score-free assignments while allowing scored matches with mismatched rosters ($scenario)",
          async ({ gamertag, shouldAssign }) => {
            expect.assertions(shouldAssign ? 3 : 1);
            const knownXboxIds = new Map([
              ["000000000000000001", "0100000000000000"],
              ["000000000000000002", "0200000000000000"],
              ["000000000000000003", "0500000000000000"],
              ["000000000000000005", "0400000000000000"],
              ["000000000000000006", "0800000000000000"],
              ["000000000000000007", "1100000000000000"],
              ["000000000000000008", "1200000000000000"],
            ]);
            const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
            infiniteClient.getMatchStats.mockResolvedValue({
              ...match,
              Players: match.Players.map((player) =>
                getPlayerXuid(player) === "0500000000000000"
                  ? {
                      ...player,
                      ParticipationInfo: { ...player.ParticipationInfo, PresentAtBeginning: false },
                    }
                  : player,
              ),
            });
            const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
            const getPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");
            const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
            const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");
            const debugSpy = vi.spyOn(logService, "debug");
            getDiscordAssociationsSpy.mockResolvedValue([
              ...Array.from(knownXboxIds, ([discordId, xboxId]) =>
                aFakeDiscordAssociationsRow({
                  DiscordId: discordId,
                  XboxId: xboxId,
                  GamesRetrievable: GamesRetrievable.YES,
                  AssociationReason: AssociationReason.USERNAME_SEARCH,
                }),
              ),
              aFakeDiscordAssociationsRow({
                DiscordId: "000000000000000004",
                XboxId: "",
                GamesRetrievable: GamesRetrievable.NO,
                AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
              }),
            ]);
            getPlayerMatchesSpy.mockImplementation(async (_xuid, _matchType, _count, start) => {
              const matches = start === 0 || start == null ? getPlayerMatches() : [];
              return await Promise.resolve(matches);
            });
            getUsersSpy.mockImplementation(
              async (xuids) =>
                await Promise.resolve(
                  xuids.filter((xuid) => xuid === "0900000000000000").map((xuid) => createXboxUser(xuid, gamertag)),
                ),
            );
            const queueData = getNeatQueueSeriesData();
            Preconditions.checkExists(queueData.teams[0]?.[3]).globalName = null;

            await haloService.getSeriesFromDiscordQueue(queueData);
            await haloService.updateDiscordAssociations();

            if (shouldAssign) {
              expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
                expect.arrayContaining([
                  expect.objectContaining({
                    DiscordId: "000000000000000004",
                    XboxId: "0900000000000000",
                    AssociationReason: AssociationReason.GAME_SIMILARITY,
                  }),
                ]),
              );
              expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("Fuzzy match - Discord user"));
              expect(debugSpy).not.toHaveBeenCalledWith(expect.stringContaining("Direct assignment:"));
            } else {
              expect(upsertDiscordAssociationsSpy).not.toHaveBeenCalledWith(
                expect.arrayContaining([
                  expect.objectContaining({
                    DiscordId: "000000000000000004",
                    XboxId: "0900000000000000",
                  }),
                ]),
              );
            }
          },
        );

        it("handles mismatched team sizes gracefully", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(
            mockGetUsersWithCustomUsers([
              { index: 1, gamertag: "discord_user_02" },

              { index: 4, gamertag: "discord_user_05" },
            ]),
          );

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([
              expectGameSimilarityAssociation("000000000000000002"),
              expectGameSimilarityAssociation("000000000000000005"),
            ]),
          );
        });
      });

      describe("edge cases and error handling", () => {
        it("returns original series when no unassociated Discord users exist", async () => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id, index) => {
                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: `000000000000${String(index + 1)}`,
                  GamesRetrievable: GamesRetrievable.YES,
                  AssociationReason: AssociationReason.USERNAME_SEARCH,
                });
              }),
            );
          });

          const result = await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          expect(getUsersSpy).toHaveBeenCalled();
          expect(result).toHaveLength(3);
        });

        it("continues processing when Xbox gamertag lookup fails", async () => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                if (id === "000000000000000001") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001",
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });

          getUsersSpy.mockRejectedValue(new Error("Xbox API failed"));

          const result = await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          // getUsersByXuids now returns empty array on failure instead of throwing
          expect(result).toHaveLength(3);
        });

        it("skips fuzzy matching when gamertag fetch fails and returns empty gamertags", async () => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const logInfoSpy = vi.spyOn(logService, "info");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                if (id === "000000000000000001") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001",
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });

          getUsersSpy.mockRejectedValue(new Error("Network timeout"));

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          // Should not call fuzzy match logging since gamertags are empty
          expect(logInfoSpy).not.toHaveBeenCalledWith(expect.stringMatching(/Fuzzy match:/));
          expect(logInfoSpy).not.toHaveBeenCalledWith(expect.stringMatching(/Direct assignment:/));
        });

        it("handles empty series matches gracefully", async () => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });

          infiniteClient.getPlayerMatches.mockResolvedValue([]);

          await expect(haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData())).rejects.toThrow(
            "Unable to match any of the Discord users to their Xbox accounts",
          );
        });

        it("handles malformed Discord user data", async () => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });

          getUsersSpy.mockImplementation(mockGetUsersWithPatternedUsers((index) => `TestUser${String(index)}`));

          const malformedSeriesData = {
            ...getNeatQueueSeriesData(),
            teams: [
              [
                {
                  id: "000000000000000001",
                  username: "", // Empty username
                  globalName: null,
                  guildNickname: null,
                },
                {
                  id: "000000000000000002",
                  username: "discord_user_02",
                  globalName: "DiscordUser02",
                  guildNickname: null,
                },
              ],
              [
                {
                  id: "000000000000000003",
                  username: "discord_user_03",
                  globalName: null,
                  guildNickname: null,
                },
              ],
            ],
          };

          await expect(haloService.getSeriesFromDiscordQueue(malformedSeriesData)).rejects.toThrow(
            "Unable to match any of the Discord users to their Xbox accounts",
          );
        });

        it("handles Xbox players without gamertags", async () => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });

          getUsersSpy.mockImplementation(async (xuids: string[]) => {
            return Promise.resolve(
              xuids.map((xuid, index) => ({
                xuid,
                gamertag: index === 1 ? "" : `GameTag${String(index)}`, // Empty gamertag for one user
                gamerpic: createXboxGamerpic(xuid),
              })),
            );
          });

          await expect(haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData())).rejects.toThrow(
            "Unable to match any of the Discord users to their Xbox accounts",
          );
        });
      });

      describe("caching and performance", () => {
        beforeEach(() => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                if (id === "000000000000000001") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001",
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });
        });

        it("reuses cached Xbox gamertags when available", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          getUsersSpy.mockImplementation(mockGetUsersWithCustomUsers([{ index: 1, gamertag: "discord_user_02" }]));

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          expect(getUsersSpy).toHaveBeenCalledTimes(2);
        });

        it("skips fetching when partial gamertags are cached", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          getUsersSpy.mockImplementation(mockGetUsersWithCustomUsers([{ index: 1, gamertag: "discord_user_02" }]));

          // First call populates cache for one user
          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          // Clear cache but manually add just one xuid back
          haloService.clearUserCache();
          const firstMatchStats = await haloService.getMatchDetails(["d81554d7-ddfe-44da-a6cb-000000000ctf"]);
          await haloService.getPlayerXuidsToGametags(Preconditions.checkExists(firstMatchStats[0]));

          getUsersSpy.mockClear();

          // Second call should skip fetching since at least one gamertag is cached
          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          // Should not call getUsers since cache has partial data (relies on existing cached xuids)
          expect(getUsersSpy).not.toHaveBeenCalled();
        });

        it("caches newly fetched Xbox gamertags for future use", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          getUsersSpy.mockImplementation(mockGetUsersWithCustomUsers([{ index: 1, gamertag: "discord_user_02" }]));

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          expect(getUsersSpy).toHaveBeenCalled();
        });

        it("updates user cache with fuzzy match associations", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(mockGetUsersWithCustomUsers([{ index: 1, gamertag: "discord_user_02" }]));

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([expectGameSimilarityAssociation("000000000000000002")]),
          );
        });

        it("preserves existing cache entries while adding new ones", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          getUsersSpy.mockImplementation(mockGetUsersWithCustomUsers([{ index: 1, gamertag: "discord_user_02" }]));

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          getUsersSpy.mockImplementation(mockGetUsersWithCustomUsers([{ index: 2, gamertag: "discord_user_03" }]));

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          expect(getUsersSpy).toHaveBeenCalledTimes(2);
        });
      });

      describe("database interaction", () => {
        beforeEach(() => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                if (id === "000000000000000001") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001",
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });
        });

        it("calls updateDiscordAssociations with fuzzy match data when series duration > 10 minutes", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(mockGetUsersWithCustomUsers([{ index: 1, gamertag: "discord_user_02" }]));

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledOnce();
        });

        it("includes fuzzy match associations in database update", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(
            mockGetUsersWithCustomUsers([
              { index: 1, gamertag: "discord_user_02" },
              { index: 2, gamertag: "discord_user_03" },
            ]),
          );

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([
              expectGameSimilarityAssociation("000000000000000002"),
              expectGameSimilarityAssociation("000000000000000003"),
            ]),
          );
        });

        it("preserves GamesRetrievable status from previous GAME_SIMILARITY associations", async () => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                if (id === "000000000000000001") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001",
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }
                if (id === "000000000000000002") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000002",
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.GAME_SIMILARITY,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });

          getUsersSpy.mockImplementation(
            mockGetUsersWithCustomUsers([{ index: 1, gamertag: "discord_user_02_updated" }]),
          );

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([
              expect.objectContaining({
                DiscordId: "000000000000000002",
                AssociationReason: AssociationReason.GAME_SIMILARITY,
                GamesRetrievable: GamesRetrievable.NO,
              }),
            ]),
          );
        });

        it("sets GamesRetrievable to UNKNOWN for new fuzzy match associations", async () => {
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getUsersSpy.mockImplementation(mockGetUsersWithCustomUsers([{ index: 1, gamertag: "discord_user_02" }]));

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([
              expect.objectContaining({
                DiscordId: "000000000000000002",
                AssociationReason: AssociationReason.GAME_SIMILARITY,
                GamesRetrievable: GamesRetrievable.UNKNOWN,
              }),
            ]),
          );
        });
      });

      describe("historical match boost", () => {
        it("applies boost when Discord user was previously matched to same Xbox xuid", async () => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const logDebugSpy = vi.spyOn(logService, "debug");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          getUsersSpy.mockImplementation(
            mockGetUsersWithPatternedUsers((index) => {
              // Provide gamertags that generally match Discord usernames
              const gamertags = [
                "discord_user_01", // xuid 0100000000000000
                "ChangedGamertag02", // xuid 0200000000000000 - name changed but same xuid
                "discord_user_03", // xuid 0300000000000000
                "gamertag0000000000004", // xuid 0400000000000000
                "discord_user_05", // xuid 0500000000000000
                "discord_user_06", // xuid 0600000000000000
                "discord_user_07", // xuid 0700000000000000
                "discord_user_08", // xuid 0800000000000000
              ];
              return gamertags[index] ?? `gamertag${String(index + 1).padStart(2, "0")}`;
            }),
          );

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                if (id === "000000000000000001") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001", // Use 13-character xuid that mock supports
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }
                if (id === "000000000000000002") {
                  // Previously matched via game similarity to xuid 0200000000000000
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0200000000000000",
                    GamesRetrievable: GamesRetrievable.UNKNOWN,
                    AssociationReason: AssociationReason.GAME_SIMILARITY,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          expect(logDebugSpy).toHaveBeenCalledWith(
            expect.stringMatching(/Historical match boost applied: Discord user 000000000000000002.*0200000000000000/),
          );
        });

        it("does not apply boost when Discord user has no previous xuid association", async () => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const logDebugSpy = vi.spyOn(logService, "debug");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          getUsersSpy.mockImplementation(
            mockGetUsersWithPatternedUsers((index) => {
              const gamertags = [
                "discord_user_01",
                "discord_user_02",
                "discord_user_03",
                "gamertag0000000000004",
                "discord_user_05",
                "discord_user_06",
                "discord_user_07",
                "discord_user_08",
              ];
              return gamertags[index] ?? `gamertag${String(index + 1).padStart(2, "0")}`;
            }),
          );

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                if (id === "000000000000000001") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001", // Use 13-character xuid that mock supports
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          expect(logDebugSpy).not.toHaveBeenCalledWith(expect.stringMatching(/Historical match boost applied/));
        });

        it("does not apply boost when previous xuid is not in current series", async () => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const logDebugSpy = vi.spyOn(logService, "debug");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          getUsersSpy.mockImplementation(
            mockGetUsersWithPatternedUsers((index) => {
              const gamertags = [
                "discord_user_01",
                "discord_user_02",
                "discord_user_03",
                "gamertag0000000000004",
                "discord_user_05",
                "discord_user_06",
                "discord_user_07",
                "discord_user_08",
              ];
              return gamertags[index] ?? `gamertag${String(index + 1).padStart(2, "0")}`;
            }),
          );

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                if (id === "000000000000000001") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001", // Use 13-character xuid that mock supports
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }
                if (id === "000000000000000002") {
                  // Previously matched to a different xuid not in this series
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "9999999999999999",
                    GamesRetrievable: GamesRetrievable.UNKNOWN,
                    AssociationReason: AssociationReason.GAME_SIMILARITY,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          expect(logDebugSpy).not.toHaveBeenCalledWith(
            expect.stringMatching(/Historical match boost applied.*9999999999999999/),
          );
        });

        it("boosts score enough to win over competing similar names", async () => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
          const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                if (id === "000000000000000001") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001", // Use 13-character xuid that mock supports
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }
                if (id === "000000000000000002") {
                  // Previously matched to xuid 0200000000000000 (Team 0)
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0200000000000000",
                    GamesRetrievable: GamesRetrievable.UNKNOWN,
                    AssociationReason: AssociationReason.GAME_SIMILARITY,
                  });
                }
                if (id === "000000000000000003") {
                  // Previously matched to xuid 0500000000000000 (Team 0)
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0500000000000000",
                    GamesRetrievable: GamesRetrievable.UNKNOWN,
                    AssociationReason: AssociationReason.GAME_SIMILARITY,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });

          // Map specific xuids to specific gamertags - similar enough to users but less than historical boost
          getUsersSpy.mockImplementation(async (xuids: string[]) => {
            return Promise.resolve(
              xuids.map((xuid) => {
                const gamertag = ((): string => {
                  if (xuid === "0200000000000000") {
                    return "user_02_modified";
                  } // Similar to discord_user_02 but different
                  if (xuid === "0500000000000000") {
                    return "user_03_modified";
                  } // Similar to discord_user_03 but different
                  if (xuid === "0100000000000000") {
                    return "completely_different_01";
                  }
                  if (xuid === "0400000000000000") {
                    return "completely_different_04";
                  }
                  if (xuid === "0800000000000000") {
                    return "completely_different_05";
                  }
                  if (xuid === "0900000000000000") {
                    return "completely_different_06";
                  }
                  if (xuid === "1100000000000000") {
                    return "completely_different_07";
                  }
                  if (xuid === "1200000000000000") {
                    return "completely_different_08";
                  }
                  return `gamertag${xuid.slice(-2)}`;
                })();
                return createXboxUser(xuid, gamertag);
              }),
            );
          });

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
          await haloService.updateDiscordAssociations();

          // With historical boost, each user should match back to their previous xuid
          expect(upsertDiscordAssociationsSpy).toHaveBeenCalledWith(
            expect.arrayContaining([
              expect.objectContaining({
                DiscordId: "000000000000000002",
                XboxId: "0200000000000000", // Matched back to historical xuid
                AssociationReason: AssociationReason.GAME_SIMILARITY,
              }),
              expect.objectContaining({
                DiscordId: "000000000000000003",
                XboxId: "0500000000000000", // Matched back to historical xuid
                AssociationReason: AssociationReason.GAME_SIMILARITY,
              }),
            ]),
          );
        });

        it("applies boost to multiple users with historical associations", async () => {
          const getDiscordAssociationsSpy = vi.spyOn(databaseService, "getDiscordAssociations");
          const logDebugSpy = vi.spyOn(logService, "debug");
          const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

          // Map specific xuids to gamertags that are similar but not exact matches
          getUsersSpy.mockImplementation(async (xuids: string[]) => {
            return Promise.resolve(
              xuids.map((xuid) => {
                const gamertag = ((): string => {
                  if (xuid === "0200000000000000") {
                    return "ChangedName02";
                  } // Changed from discord_user_02
                  if (xuid === "0500000000000000") {
                    return "ChangedName03";
                  } // Changed from discord_user_03
                  if (xuid === "0100000000000000") {
                    return "completely_different_01";
                  }
                  if (xuid === "0400000000000000") {
                    return "completely_different_04";
                  }
                  if (xuid === "0800000000000000") {
                    return "completely_different_05";
                  }
                  if (xuid === "0900000000000000") {
                    return "completely_different_06";
                  }
                  if (xuid === "1100000000000000") {
                    return "completely_different_07";
                  }
                  if (xuid === "1200000000000000") {
                    return "completely_different_08";
                  }
                  return `gamertag${xuid.slice(-2)}`;
                })();
                return createXboxUser(xuid, gamertag);
              }),
            );
          });

          getDiscordAssociationsSpy.mockImplementation(async (discordIds: string[]) => {
            return Promise.resolve(
              discordIds.map((id) => {
                if (id === "000000000000000001") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0000000000001", // Use 13-character xuid that mock supports
                    GamesRetrievable: GamesRetrievable.YES,
                    AssociationReason: AssociationReason.USERNAME_SEARCH,
                  });
                }
                if (id === "000000000000000002") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0200000000000000",
                    GamesRetrievable: GamesRetrievable.UNKNOWN,
                    AssociationReason: AssociationReason.GAME_SIMILARITY,
                  });
                }
                if (id === "000000000000000003") {
                  return aFakeDiscordAssociationsRow({
                    DiscordId: id,
                    XboxId: "0500000000000000",
                    GamesRetrievable: GamesRetrievable.UNKNOWN,
                    AssociationReason: AssociationReason.GAME_SIMILARITY,
                  });
                }

                return aFakeDiscordAssociationsRow({
                  DiscordId: id,
                  XboxId: "",
                  GamesRetrievable: GamesRetrievable.NO,
                  AssociationReason: AssociationReason.DISPLAY_NAME_SEARCH,
                });
              }),
            );
          });

          await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());

          expect(logDebugSpy).toHaveBeenCalledWith(
            expect.stringMatching(/Historical match boost applied: Discord user 000000000000000002/),
          );
          expect(logDebugSpy).toHaveBeenCalledWith(
            expect.stringMatching(/Historical match boost applied: Discord user 000000000000000003/),
          );
        });
      });
    });
  });

  describe("clearPlayerMatchesCache()", () => {
    it("allows getSeriesFromDiscordQueue to re-fetch page 0 after a call that found no matches", async () => {
      // First call: no custom games exist yet (e.g. series not started).
      infiniteClient.getPlayerMatches.mockResolvedValue([]);
      await expect(haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData())).rejects.toThrow();
      const firstCallCount = infiniteClient.getPlayerMatches.mock.calls.length;
      expect(firstCallCount).toBeGreaterThan(0);

      // After clearing both caches: page 0 is fetched fresh and matches are found.
      // clearUserCache is needed so users are not stuck with GamesRetrievable.NO
      // from the first call; clearPlayerMatchesCache resets the match fetch history.
      haloService.clearUserCache();
      haloService.clearPlayerMatchesCache();
      infiniteClient.getPlayerMatches.mockClear();
      // Restore the default fake implementation that returns real match data.
      infiniteClient.getPlayerMatches.mockImplementation(async (xboxUserId, _matchType, _count, start) => {
        if (xboxUserId === "0000000000001" && (start === 0 || start == null)) {
          return Promise.resolve(getPlayerMatches());
        }
        return Promise.resolve([]);
      });

      await expect(haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData())).resolves.toBeDefined();
      expect(infiniteClient.getPlayerMatches.mock.calls.length).toBeGreaterThan(0);
    });
  });

  describe("getMatchDetails()", () => {
    it("bypasses previously cached missing responses when requested", async () => {
      const matchId = "d81554d7-ddfe-44da-a6cb-000000000ctf";
      await haloService.getMatchDetails([matchId], undefined, { bypassCache: true });
      expect(infiniteClient.getMatchStats.mock.calls).toContainEqual([matchId, { cache: "no-store" }]);
    });

    it("returns the match details", async () => {
      const matchDetails = await haloService.getMatchDetails(["d81554d7-ddfe-44da-a6cb-000000000ctf"]);

      expect(matchDetails.map((s) => s.MatchId)).toEqual(["d81554d7-ddfe-44da-a6cb-000000000ctf"]);
    });

    it("uses the supplied filter", async () => {
      const filterMock = vi.fn().mockReturnValue(true);
      const matchDetails = await haloService.getMatchDetails(["d81554d7-ddfe-44da-a6cb-000000000ctf"], filterMock);

      expect(filterMock).toHaveBeenCalledOnce();
      expect(filterMock).toHaveBeenCalledWith(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"), 0);
      expect(matchDetails.map((s) => s.MatchId)).toEqual(["d81554d7-ddfe-44da-a6cb-000000000ctf"]);
    });

    it('sorts the matches by "MatchStartTime" in ascending order', async () => {
      const matchDetails = await haloService.getMatchDetails([
        "e20900f9-4c6c-4003-a175-00000000koth",
        "d81554d7-ddfe-44da-a6cb-000000000ctf",
        "9535b946-f30c-4a43-b852-000000slayer",
      ]);

      expect(matchDetails.map((s) => s.MatchId)).toEqual([
        "d81554d7-ddfe-44da-a6cb-000000000ctf",
        "e20900f9-4c6c-4003-a175-00000000koth",
        "9535b946-f30c-4a43-b852-000000slayer",
      ]);
    });
  });

  describe("getGameTypeAndMap()", () => {
    it.each([
      {
        matchId: "d81554d7-ddfe-44da-a6cb-000000000ctf",
        gameTypeAndMap: "Capture the Flag: Empyrean",
      },
    ])("returns the game type and map for match $matchId", async ({ matchId, gameTypeAndMap }) => {
      const result = await haloService.getGameTypeAndMap(Preconditions.checkExists(getMatchStats(matchId)).MatchInfo);

      expect(result).toBe(gameTypeAndMap);
    });

    it("caches the asset data for the map and game type", async () => {
      const infiniteClientGetSpecificAssetVersionSpy = vi.spyOn(infiniteClient, "getSpecificAssetVersion");
      const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      await haloService.getGameTypeAndMap(match.MatchInfo);
      await haloService.getGameTypeAndMap(match.MatchInfo);

      // Should be called once for map and once for game type
      expect(infiniteClientGetSpecificAssetVersionSpy).toHaveBeenCalledTimes(2);
      // Should not call again on repeated invocation (cache hit)
      await haloService.getGameTypeAndMap(match.MatchInfo);
      expect(infiniteClientGetSpecificAssetVersionSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe("getMatchOutcome()", () => {
    it.each([
      [MatchOutcome.Tie, "Tie"],
      [MatchOutcome.Win, "Win"],
      [MatchOutcome.Loss, "Loss"],
      [MatchOutcome.DidNotFinish, "DNF"],
    ])("returns the outcome for outcome %s", (outcome, expectedOutcome) => {
      const result = haloService.getMatchOutcome(outcome);

      expect(result).toBe(expectedOutcome);
    });
  });

  describe("getMatchScore()", () => {
    it.each([
      { matchId: "d81554d7-ddfe-44da-a6cb-000000000ctf", matchScore: { gameScore: "3:0", gameSubScore: null } },
      { matchId: "e20900f9-4c6c-4003-a175-00000000koth", matchScore: { gameScore: "3:2", gameSubScore: null } },
      { matchId: "9535b946-f30c-4a43-b852-000000slayer", matchScore: { gameScore: "44:50", gameSubScore: null } },
      { matchId: "cf0fb794-2df1-4ba1-9415-00000oddball", matchScore: { gameScore: "1:2", gameSubScore: "198:256" } },
      { matchId: "099deb74-3f60-48cf-8784-0strongholds", matchScore: { gameScore: "175:250", gameSubScore: null } },
    ])("returns the score for match $matchId", ({ matchId, matchScore: score }) => {
      const result = haloService.getMatchScore(Preconditions.checkExists(getMatchStats(matchId)), "en-US");

      expect(result).toEqual(score);
    });

    it("orders shuffled games by inferred rosters through substitutions and a player trade", () => {
      const anchor = aMatchWithRosterScores({
        matchId: "series-score-game-1",
        startTime: "2024-11-26T10:00:00.000Z",
        team0PlayerIds: ["1", "2", "3", "4"],
        team1PlayerIds: ["5", "6", "7", "8"],
        team0Score: 50,
        team1Score: 30,
      });
      const swapped = aMatchWithRosterScores({
        matchId: "series-score-game-2",
        startTime: "2024-11-26T11:00:00.000Z",
        team0PlayerIds: ["5", "6", "1", "9"],
        team1PlayerIds: ["2", "3", "4", "7"],
        team0Score: 40,
        team1Score: 20,
      });

      for (const seriesMatches of [
        [anchor, swapped],
        [swapped, anchor],
      ]) {
        expect(haloService.getMatchScore(swapped, "en-US", seriesMatches)).toEqual({
          gameScore: "20:40",
          gameSubScore: null,
        });
      }
    });

    it("resolves shared team ordering once for a batch of game scores", () => {
      const anchor = aMatchWithRosterScores({
        matchId: "series-score-game-1",
        startTime: "2024-11-26T10:00:00.000Z",
        team0PlayerIds: ["1", "2", "3", "4"],
        team1PlayerIds: ["5", "6", "7", "8"],
        team0Score: 50,
        team1Score: 30,
      });
      const swapped = aMatchWithRosterScores({
        matchId: "series-score-game-2",
        startTime: "2024-11-26T11:00:00.000Z",
        team0PlayerIds: ["5", "6", "1", "9"],
        team1PlayerIds: ["2", "3", "4", "7"],
        team0Score: 40,
        team1Score: 20,
      });

      expect(haloService.getMatchScores([anchor, swapped], "en-US")).toEqual([
        { gameScore: "50:30", gameSubScore: null },
        { gameScore: "20:40", gameSubScore: null },
      ]);
    });

    it("uses bridge matches for continuity and falls back to raw order when continuity is ambiguous", () => {
      const first = aMatchWithRosterScores({
        matchId: "turnover-game-1",
        startTime: "2024-11-26T10:00:00.000Z",
        team0PlayerIds: ["1", "2"],
        team1PlayerIds: ["3", "4"],
        team0Score: 10,
        team1Score: 20,
      });
      const bridge = aMatchWithRosterScores({
        matchId: "turnover-game-2",
        startTime: "2024-11-26T10:30:00.000Z",
        team0PlayerIds: ["1", "5"],
        team1PlayerIds: ["3", "6"],
        team0Score: 11,
        team1Score: 21,
      });
      const laterBridge = aMatchWithRosterScores({
        matchId: "turnover-game-3",
        startTime: "2024-11-26T11:00:00.000Z",
        team0PlayerIds: ["5", "7"],
        team1PlayerIds: ["6", "8"],
        team0Score: 12,
        team1Score: 22,
      });
      const later = aMatchWithRosterScores({
        matchId: "turnover-game-4",
        startTime: "2024-11-26T11:30:00.000Z",
        team0PlayerIds: ["8", "6"],
        team1PlayerIds: ["7", "5"],
        team0Score: 29,
        team1Score: 17,
      });

      expect(haloService.getMatchScore(later, "en-US", [later, first, bridge, laterBridge]).gameScore).toBe("17:29");
      expect(haloService.getMatchScore(later, "en-US", [first, later]).gameScore).toBe("29:17");
      expect(haloService.getMatchScore(later, "en-US", [first, later, later]).gameScore).toBe("29:17");
      expect(haloService.getMatchScore(later, "en-US", [first, bridge]).gameScore).toBe("29:17");
      expect(haloService.getMatchScores([first, later], "en-US")).toEqual([
        { gameScore: "10:20", gameSubScore: null },
        { gameScore: "29:17", gameSubScore: null },
      ]);
      const invalid = {
        ...later,
        MatchId: "invalid-score-game",
        MatchInfo: { ...later.MatchInfo, StartTime: "not-a-date" },
      };
      expect(haloService.getMatchScore(invalid, "en-US", [first, invalid]).gameScore).toBe("29:17");
    });

    it("orders Oddball rounds and points using the same stable team mapping", () => {
      const anchor = aMatchWithRosterScores({
        matchId: "oddball-game-1",
        startTime: "2024-11-26T10:00:00.000Z",
        team0PlayerIds: ["1", "2"],
        team1PlayerIds: ["3", "4"],
        team0Score: 198,
        team1Score: 256,
        team0RoundsWon: 1,
        team1RoundsWon: 2,
        gameVariantCategory: GameVariantCategory.MultiplayerOddball,
      });
      const swapped = aMatchWithRosterScores({
        matchId: "oddball-game-2",
        startTime: "2024-11-26T11:00:00.000Z",
        team0PlayerIds: ["3", "4"],
        team1PlayerIds: ["1", "2"],
        team0Score: 144,
        team1Score: 222,
        team0RoundsWon: 3,
        team1RoundsWon: 4,
        gameVariantCategory: GameVariantCategory.MultiplayerOddball,
      });

      expect(haloService.getMatchScore(swapped, "en-US", [anchor, swapped])).toEqual({
        gameScore: "4:3",
        gameSubScore: "222:144",
      });
    });

    it("preserves standalone raw order and non-two-team fallback", () => {
      const match = aMatchWithRosterScores({
        matchId: "standalone-score",
        startTime: "2024-11-26T10:00:00.000Z",
        team0PlayerIds: ["1", "2"],
        team1PlayerIds: ["3", "4"],
        team0Score: 35,
        team1Score: 21,
      });
      match.Teams.reverse();

      expect(haloService.getMatchScore(match, "en-US")).toEqual({ gameScore: "21:35", gameSubScore: null });
      expect(haloService.getMatchScore(match, "en-US", [match])).toEqual({ gameScore: "21:35", gameSubScore: null });
      expect(haloService.getMatchScore({ ...match, Teams: match.Teams.slice(0, 1) }, "en-US")).toEqual({
        gameScore: "21",
        gameSubScore: null,
      });
    });
  });

  describe("getSeriesScore()", () => {
    it("uses chronological continuity through side swaps and player trades", () => {
      const makeMatch = (index: number, left: string[], right: string[], leftWins: boolean): MatchStats =>
        aMatchWithSwappableRosters({
          matchId: `continuity-${String(index)}`,
          startTime: `2026-10-03T10:0${String(index)}:00Z`,
          mapAssetId: `continuity-map-${String(index)}`,
          team0PlayerIds: left,
          team1PlayerIds: right,
          team0Outcome: leftWins ? MatchOutcome.Win : MatchOutcome.Loss,
          team1Outcome: leftWins ? MatchOutcome.Loss : MatchOutcome.Win,
        });
      const first = makeMatch(0, ["1", "2", "3", "4"], ["5", "6", "7", "8"], true);
      const swapped = makeMatch(1, ["5", "6", "7", "9"], ["1", "2", "3", "10"], false);
      const traded = makeMatch(2, ["1", "2", "3", "5"], ["4", "6", "7", "8"], false);
      expect(haloService.getSeriesScore([traded, first, swapped], "en-US", true)).toBe("🦅 2:1 🐍");
      const offset = (match: MatchStats): MatchStats => ({
        ...match,
        Teams: match.Teams.map((team) => ({ ...team, TeamId: team.TeamId + 7 })),
        Players: match.Players.map((player) => ({ ...player, LastTeamId: player.LastTeamId + 7 })),
      });
      expect(haloService.getSeriesScore([first, swapped, traded].map(offset), "en-US", true)).toBe("2:1");
    });

    it("returns null for ambiguous or disconnected teams and mixed team counts", () => {
      const makeMatch = (index: number, left: string[], right: string[]): MatchStats =>
        aMatchWithSwappableRosters({
          matchId: `unknown-${String(index)}`,
          startTime: `2026-10-03T10:0${String(index)}:00Z`,
          mapAssetId: `unknown-map-${String(index)}`,
          team0PlayerIds: left,
          team1PlayerIds: right,
          team0Outcome: MatchOutcome.Win,
          team1Outcome: MatchOutcome.Loss,
        });
      const first = makeMatch(0, ["1", "2"], ["3", "4"]);
      const ambiguous = makeMatch(1, ["1", "3"], ["2", "4"]);
      const disconnected = makeMatch(2, ["5", "6"], ["7", "8"]);
      expect(haloService.getSeriesScore([first, ambiguous], "en-US")).toBeNull();
      expect(haloService.getSeriesScore([first, disconnected], "en-US", true)).toBeNull();
      expect(
        haloService.getSeriesScore([first, { ...disconnected, Teams: disconnected.Teams.slice(0, 1) }], "en-US"),
      ).toBeNull();
    });

    it("returns default score for empty matches array", () => {
      const result = haloService.getSeriesScore([], "en-US");

      expect(result).toBe("0:0");
    });

    it("calculates series score from single match", () => {
      const matches = [Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"))];
      const result = haloService.getSeriesScore(matches, "en-US");

      expect(result).toBe("1:0");
    });

    it("calculates series score from multiple matches regardless of input order", () => {
      const matches = [
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")), // Team 1 wins (latest)
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")), // Team 0 wins (earliest)
        Preconditions.checkExists(getMatchStats("e20900f9-4c6c-4003-a175-00000000koth")), // Team 0 wins (middle)
      ];
      const result = haloService.getSeriesScore(matches, "en-US");

      expect(result).toBe("2:1");
    });

    it("skips duplicate matches of same map and game type", () => {
      const ctfMatch = Preconditions.checkExists(
        getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"),
      ) as MatchStats<GameVariantCategory.MultiplayerCtf>;
      const duplicateCtfMatch: MatchStats<GameVariantCategory.MultiplayerCtf> = {
        ...ctfMatch,
        MatchId: "duplicate-ctf-match",
        MatchInfo: {
          ...ctfMatch.MatchInfo,
          StartTime: new Date("2024-11-26T10:37:00.000Z").toISOString(), // 1 minute after CTF, sorts second
        },
      };

      const matches = [duplicateCtfMatch, ctfMatch]; // intentionally out of order
      const result = haloService.getSeriesScore(matches, "en-US");

      // Should only count the first match (by time), skip the duplicate
      expect(result).toBe("1:0");
    });

    it("counts separate matches of different maps or game types", () => {
      const matches = [
        Preconditions.checkExists(getMatchStats("e20900f9-4c6c-4003-a175-00000000koth")), // Team 0 wins (KOTH, later)
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")), // Team 0 wins (CTF, earlier)
      ];
      const result = haloService.getSeriesScore(matches, "en-US");

      expect(result).toBe("2:0");
    });

    it("formats score with locale", () => {
      const matches = [
        Preconditions.checkExists(getMatchStats("e20900f9-4c6c-4003-a175-00000000koth")), // Team 0 wins (later)
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")), // Team 0 wins (earlier)
      ];
      const result = haloService.getSeriesScore(matches, "de-DE");

      expect(result).toBe("2:0");
    });

    it("handles more than 2 teams", () => {
      // Create a mock match with 3 teams where team 1 wins
      const multiTeamMatch = {
        ...Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        Teams: [
          {
            ...Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")?.Teams[0]),
            Outcome: MatchOutcome.Loss,
          },
          {
            ...Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")?.Teams[1]),
            Outcome: MatchOutcome.Win,
          },
          {
            ...Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")?.Teams[0]),
            Outcome: MatchOutcome.Loss,
          },
        ],
      };

      const result = haloService.getSeriesScore([multiTeamMatch], "en-US");

      expect(result).toBe("0:1:0");
    });

    it("attributes series wins to the correct roster when a team swaps sides between matches", () => {
      const baseMatch = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      const basePlayer = Preconditions.checkExists(baseMatch.Players[0]);

      function aMatchWithRosters(overrides: {
        matchId: string;
        startTime: string;
        mapAssetId: string;
        team0PlayerIds: string[];
        team1PlayerIds: string[];
        team0Outcome: MatchOutcome;
        team1Outcome: MatchOutcome;
      }): MatchStats {
        const makePlayer = (playerId: string, teamId: number): MatchStats["Players"][0] => ({
          ...basePlayer,
          PlayerId: playerId,
          LastTeamId: teamId,
          PlayerTeamStats: [{ TeamId: teamId, Stats: Preconditions.checkExists(basePlayer.PlayerTeamStats[0]).Stats }],
        });

        return {
          ...baseMatch,
          MatchId: overrides.matchId,
          MatchInfo: {
            ...baseMatch.MatchInfo,
            StartTime: overrides.startTime,
            MapVariant: { ...baseMatch.MatchInfo.MapVariant, AssetId: overrides.mapAssetId },
          },
          Players: [
            ...overrides.team0PlayerIds.map((playerId) => makePlayer(playerId, 0)),
            ...overrides.team1PlayerIds.map((playerId) => makePlayer(playerId, 1)),
          ],
          Teams: [
            { ...Preconditions.checkExists(baseMatch.Teams[0]), TeamId: 0, Outcome: overrides.team0Outcome },
            { ...Preconditions.checkExists(baseMatch.Teams[1]), TeamId: 1, Outcome: overrides.team1Outcome },
          ],
        };
      }

      const rosterAWinsAsTeam0 = aMatchWithRosters({
        matchId: "series-swap-game-1",
        startTime: "2024-11-26T10:00:00.000Z",
        mapAssetId: "map-a",
        team0PlayerIds: ["xuid(1)", "xuid(2)"],
        team1PlayerIds: ["xuid(3)", "xuid(4)"],
        team0Outcome: MatchOutcome.Win,
        team1Outcome: MatchOutcome.Loss,
      });
      // Same two rosters, but roster A (xuid 1/2) is now on TeamId 1 and loses
      const rosterALosesAsTeam1 = aMatchWithRosters({
        matchId: "series-swap-game-2",
        startTime: "2024-11-26T11:00:00.000Z",
        mapAssetId: "map-b",
        team0PlayerIds: ["xuid(3)", "xuid(4)"],
        team1PlayerIds: ["xuid(1)", "xuid(2)"],
        team0Outcome: MatchOutcome.Win,
        team1Outcome: MatchOutcome.Loss,
      });

      const result = haloService.getSeriesScore([rosterAWinsAsTeam0, rosterALosesAsTeam1], "en-US");

      // Roster A won game 1, lost game 2 -> 1 win. Roster B lost game 1, won game 2 -> 1 win.
      // A raw TeamId-indexed count would incorrectly report "2:0" (TeamId 0 won both games).
      expect(result).toBe("1:1");
    });
  });

  describe("getSeriesScore() with emoji parameter", () => {
    it("returns score without emojis by default", () => {
      const result = haloService.getSeriesScore([], "en-US");

      expect(result).toBe("0:0");
    });

    it("returns score with emojis when includeEmojis is true", () => {
      const result = haloService.getSeriesScore([], "en-US", true);

      expect(result).toBe("🦅 0:0 🐍");
    });

    it("calculates series score from multiple matches without emoji wrappers by default", () => {
      const matches = [
        Preconditions.checkExists(getMatchStats("9535b946-f30c-4a43-b852-000000slayer")),
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        Preconditions.checkExists(getMatchStats("e20900f9-4c6c-4003-a175-00000000koth")),
      ];
      const result = haloService.getSeriesScore(matches, "en-US");

      expect(result).toBe("2:1");
    });

    it("calculates series score with emojis when includeEmojis is true", () => {
      const matches = [
        Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        Preconditions.checkExists(getMatchStats("e20900f9-4c6c-4003-a175-00000000koth")),
      ];
      const result = haloService.getSeriesScore(matches, "en-US", true);

      expect(result).toBe("🦅 2:0 🐍");
    });

    it("handles more than 2 teams without emojis", () => {
      const multiTeamMatch = {
        ...Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")),
        Teams: [
          {
            ...Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")?.Teams[0]),
            Outcome: MatchOutcome.Loss,
          },
          {
            ...Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")?.Teams[1]),
            Outcome: MatchOutcome.Win,
          },
          {
            ...Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf")?.Teams[0]),
            Outcome: MatchOutcome.Loss,
          },
        ],
      };

      const result = haloService.getSeriesScore([multiTeamMatch], "en-US");

      expect(result).toBe("0:1:0");
    });
  });

  describe("getPlayerXuidsToGametags()", () => {
    it("returns the xuids to gamertags map for the specified players", async () => {
      const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));

      const result = await haloService.getPlayerXuidsToGametags(match);
      expect(result).toEqual(
        new Map([
          ["0100000000000000", "gamertag0100000000000000"],
          ["0200000000000000", "gamertag0200000000000000"],
          ["0500000000000000", "gamertag0500000000000000"],
          ["0400000000000000", "gamertag0400000000000000"],
          ["0900000000000000", "gamertag0900000000000000"],
          ["0800000000000000", "gamertag0800000000000000"],
          ["1100000000000000", "gamertag1100000000000000"],
          ["1200000000000000", "gamertag1200000000000000"],
        ]),
      );
    });

    it("caches xuids and does not call infiniteClient.getUsers if all users are cache hits", async () => {
      const infiniteClientGetUsersSpy = vi.spyOn(infiniteClient, "getUsers");
      const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));

      await haloService.getPlayerXuidsToGametags(match);
      await haloService.getPlayerXuidsToGametags(match);

      expect(infiniteClientGetUsersSpy).toHaveBeenCalledTimes(1);
    });

    it("only calls infiniteClient.getUsers for cache misses", async () => {
      const infiniteClientGetUsersSpy = vi.spyOn(infiniteClient, "getUsers");
      const match1 = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      const match2 = Preconditions.checkExists(getMatchStats("cf0fb794-2df1-4ba1-9415-00000oddball"));

      await haloService.getPlayerXuidsToGametags(match1);
      await haloService.getPlayerXuidsToGametags(match2);

      expect(infiniteClientGetUsersSpy).toHaveBeenCalledTimes(2);
      expect(infiniteClientGetUsersSpy).toHaveBeenNthCalledWith(
        1,
        [
          "0100000000000000",
          "0200000000000000",
          "0500000000000000",
          "0400000000000000",
          "0900000000000000",
          "0800000000000000",
          "1100000000000000",
          "1200000000000000",
        ],
        {
          cf: {
            cacheTtlByStatus: { "200-299": 3600, 404: 3600, "500-599": 0 },
          },
        },
      );
      expect(infiniteClientGetUsersSpy).toHaveBeenNthCalledWith(
        2,
        ["0600000000000000", "0300000000000000", "0700000000000000"],
        {
          cf: {
            cacheTtlByStatus: { "200-299": 3600, 404: 3600, "500-599": 0 },
          },
        },
      );
    });

    it('filters out "Bot" players', async () => {
      const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      Preconditions.checkExists(match.Players[0]).PlayerType = 2;

      const result = await haloService.getPlayerXuidsToGametags(match);
      expect(result).toEqual(
        new Map([
          ["0200000000000000", "gamertag0200000000000000"],
          ["0500000000000000", "gamertag0500000000000000"],
          ["0400000000000000", "gamertag0400000000000000"],
          ["0900000000000000", "gamertag0900000000000000"],
          ["0800000000000000", "gamertag0800000000000000"],
          ["1100000000000000", "gamertag1100000000000000"],
          ["1200000000000000", "gamertag1200000000000000"],
        ]),
      );
    });

    it("includes players not present at beginning", async () => {
      const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      Preconditions.checkExists(match.Players[0]).ParticipationInfo.PresentAtBeginning = false;

      const result = await haloService.getPlayerXuidsToGametags(match);
      expect(result).toEqual(
        new Map([
          ["0100000000000000", "gamertag0100000000000000"],
          ["0200000000000000", "gamertag0200000000000000"],
          ["0500000000000000", "gamertag0500000000000000"],
          ["0400000000000000", "gamertag0400000000000000"],
          ["0900000000000000", "gamertag0900000000000000"],
          ["0800000000000000", "gamertag0800000000000000"],
          ["1100000000000000", "gamertag1100000000000000"],
          ["1200000000000000", "gamertag1200000000000000"],
        ]),
      );
    });

    it("can limit to players present at beginning", async () => {
      const match = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      Preconditions.checkExists(match.Players[0]).ParticipationInfo.PresentAtBeginning = false;

      const result = await haloService.getPlayerXuidsToGametags(match, { presentAtBeginningOnly: true });
      expect(result).toEqual(
        new Map([
          ["0200000000000000", "gamertag0200000000000000"],
          ["0500000000000000", "gamertag0500000000000000"],
          ["0400000000000000", "gamertag0400000000000000"],
          ["0900000000000000", "gamertag0900000000000000"],
          ["0800000000000000", "gamertag0800000000000000"],
          ["1100000000000000", "gamertag1100000000000000"],
          ["1200000000000000", "gamertag1200000000000000"],
        ]),
      );
    });
  });

  describe("getUsersByXuids()", () => {
    it("logs the xuids it fetches when they are not cached", async () => {
      const logDebugSpy = vi.spyOn(logService, "debug");
      const xuids = ["0100000000000000", "0200000000000000"];

      await haloService.getUsersByXuids(xuids);

      expect(logDebugSpy).toHaveBeenCalledWith(
        "HaloService: Fetching 2 users by xuid",
        new Map([
          ["missingXuids", "0100000000000000, 0200000000000000"],
          ["cachedCount", "0"],
          ["staleCount", "0"],
        ]),
      );
    });

    it("calls infiniteClient.getUsers and returns the UserInfo for the given xuids", async () => {
      const infiniteClientGetUsersSpy = vi.spyOn(infiniteClient, "getUsers");
      const xuids = ["0100000000000000", "0200000000000000", "0500000000000000"];
      const result = await haloService.getUsersByXuids(xuids);

      expect(infiniteClientGetUsersSpy).toHaveBeenCalledTimes(1);
      expect(infiniteClientGetUsersSpy).toHaveBeenCalledWith(xuids, {
        cf: {
          cacheTtlByStatus: { "200-299": 3600, 404: 3600, "500-599": 0 },
        },
      });
      expect(result).toEqual([
        {
          gamerpic: {
            large: "large0100000000000000.png",
            medium: "medium0100000000000000.png",
            small: "small0100000000000000.png",
            xlarge: "xlarge0100000000000000.png",
          },
          gamertag: "gamertag0100000000000000",
          xuid: "0100000000000000",
        },
        {
          gamerpic: {
            large: "large0200000000000000.png",
            medium: "medium0200000000000000.png",
            small: "small0200000000000000.png",
            xlarge: "xlarge0200000000000000.png",
          },
          gamertag: "gamertag0200000000000000",
          xuid: "0200000000000000",
        },
        {
          gamerpic: {
            large: "large0500000000000000.png",
            medium: "medium0500000000000000.png",
            small: "small0500000000000000.png",
            xlarge: "xlarge0500000000000000.png",
          },
          gamertag: "gamertag0500000000000000",
          xuid: "0500000000000000",
        },
      ]);
    });

    it("stores users in KV cache after API call", async () => {
      const xuids = ["0100000000000000", "0200000000000000"];
      const kvPutSpy = vi.spyOn(env.APP_DATA, "put");

      await haloService.getUsersByXuids(xuids);

      expect(kvPutSpy).toHaveBeenCalledTimes(4);
      expect(kvPutSpy).toHaveBeenCalledWith(
        "cache.halo.gamertag.gamertag0100000000000000",
        expect.stringContaining('"xuid":"0100000000000000"'),
        { expirationTtl: 2592000 },
      );
      expect(kvPutSpy).toHaveBeenCalledWith(
        "cache.halo.xuid.0100000000000000",
        expect.stringContaining('"xuid":"0100000000000000"'),
        { expirationTtl: 2592000 },
      );
    });

    it("retries cached Unknown profiles without persisting unresolved responses", async () => {
      const xuid = "cachedUnknown";
      const cachedUnknown: CachedUserInfo = { xuid, gamertag: "Unknown", fetchedAt: Date.now() };
      const profile = (gamertag: string): UserInfo => ({
        xuid,
        gamertag,
        gamerpic: { small: "small.png", medium: "medium.png", large: "large.png", xlarge: "xlarge.png" },
      });
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation((key, type) =>
        type === "json" && key === `cache.halo.xuid.${xuid}` ? cachedUnknown : null,
      );
      const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");
      getUsersSpy.mockResolvedValueOnce([profile("Unknown")]).mockResolvedValueOnce([profile("RecoveredGamertag")]);
      const kvPutSpy = vi.spyOn(env.APP_DATA, "put");

      const unresolvedUsers = await haloService.getUsersByXuids([xuid]);

      expect(unresolvedUsers).toEqual([]);
      expect(kvPutSpy).not.toHaveBeenCalled();

      const recoveredUsers = await haloService.getUsersByXuids([xuid]);

      expect(recoveredUsers).toEqual([profile("RecoveredGamertag")]);
      expect(getUsersSpy).toHaveBeenCalledTimes(2);
      expect(kvPutSpy).toHaveBeenCalledWith(
        `cache.halo.xuid.${xuid}`,
        expect.stringContaining('"gamertag":"RecoveredGamertag"'),
        { expirationTtl: 2592000 },
      );
    });

    it("returns cached users without calling API when all are cache hits", async () => {
      const xuids = ["cached1", "cached2"];
      const cachedUsers: CachedUserInfo[] = [
        {
          xuid: "cached1",
          gamertag: "CachedUser1",
          fetchedAt: Date.now(),
        },
        {
          xuid: "cached2",
          gamertag: "CachedUser2",
          fetchedAt: Date.now(),
        },
      ];

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation((key, type) => {
        if (type === "json") {
          if (key === "cache.halo.xuid.cached1") {
            return cachedUsers[0];
          }
          if (key === "cache.halo.xuid.cached2") {
            return cachedUsers[1];
          }
        }
        return null;
      });

      const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

      const result = await haloService.getUsersByXuids(xuids);

      expect(result).toEqual(cachedUsers);
      expect(getUsersSpy).not.toHaveBeenCalled();
    });

    it("only fetches missing xuids when some are cached", async () => {
      const xuids = ["cached1", "missing1", "missing2"];
      const cachedUser: CachedUserInfo = {
        xuid: "cached1",
        gamertag: "CachedUser1",
        fetchedAt: Date.now(),
      };

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation((key, type) => {
        if (key === "cache.halo.xuid.cached1" && type === "json") {
          return cachedUser;
        }
        return null;
      });

      const getUsersSpy = vi.spyOn(infiniteClient, "getUsers");

      await haloService.getUsersByXuids(xuids);

      // Should only call API for missing xuids
      expect(getUsersSpy).toHaveBeenCalledWith(["missing1", "missing2"], {
        cf: {
          cacheTtlByStatus: { "200-299": 3600, 404: 3600, "500-599": 0 },
        },
      });
    });

    it("returns empty array when no xuids provided", async () => {
      const infiniteClientGetUsersSpy = vi.spyOn(infiniteClient, "getUsers");
      const result = await haloService.getUsersByXuids([]);

      expect(result).toEqual([]);
      expect(infiniteClientGetUsersSpy).not.toHaveBeenCalled();
    });

    it("combines cached and fetched users in correct order", async () => {
      const xuids = ["cached1", "fetch1", "cached2"];

      const cachedUser1: CachedUserInfo = {
        xuid: "cached1",
        gamertag: "CachedUser1",
        fetchedAt: Date.now(),
      };
      const cachedUser2: CachedUserInfo = {
        xuid: "cached2",
        gamertag: "CachedUser2",
        fetchedAt: Date.now(),
      };

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation((key, type) => {
        if (type === "json") {
          if (key === "cache.halo.xuid.cached1") {
            return cachedUser1;
          }
          if (key === "cache.halo.xuid.cached2") {
            return cachedUser2;
          }
        }
        return null;
      });

      const result = await haloService.getUsersByXuids(xuids);

      // Should return cached users first, then fetched users
      expect(result.length).toBe(3);
      expect(result[0]).toEqual(cachedUser1);
      expect(result[1]).toEqual(cachedUser2);
      expect(result[2]?.xuid).toBe("fetch1");
    });

    it("falls back to Xbox service on 500 error and logs info", async () => {
      const xuids = ["xuid1", "xuid2"];
      const response500 = new Response("Internal Server Error", { status: 500, statusText: "Internal Server Error" });
      infiniteClient.getUsers.mockRejectedValueOnce(new RequestError(new URL("https://example.com"), response500));

      const xboxUsers = [
        { xuid: "xuid1", gamertag: "XboxPlayer1" },
        { xuid: "xuid2", gamertag: "XboxPlayer2" },
      ];
      const xboxServiceSpy = vi.spyOn(xboxService, "getUsersByXuids");
      xboxServiceSpy.mockResolvedValueOnce(xboxUsers);

      const logInfoSpy = vi.spyOn(logService, "info");

      const result = await haloService.getUsersByXuids(xuids);

      expect(xboxServiceSpy).toHaveBeenCalledWith(xuids);
      expect(logInfoSpy).toHaveBeenCalledWith(
        expect.any(RequestError),
        expect.objectContaining({
          size: 1,
        }),
      );
      const [logCallArgs] = logInfoSpy.mock.calls;
      const contextMap = logCallArgs?.[1] as Map<string, string>;
      expect(contextMap.get("context")).toContain("Halo Infinite API returned 500 for 2 xuids");
      expect(contextMap.get("context")).toContain("falling back to Xbox Live API");
      expect(result).toEqual(xboxUsers);
    });

    it.each([502, 503, 504])("falls back to Xbox service when Halo returns %i", async (status) => {
      const xuids = ["xuid1"];
      infiniteClient.getUsers.mockRejectedValueOnce(
        new RequestError(new URL("https://example.com"), new Response("", { status })),
      );
      const xboxUsers = [{ xuid: "xuid1", gamertag: "XboxPlayer1" }];
      const xboxServiceSpy = vi.spyOn(xboxService, "getUsersByXuids").mockResolvedValueOnce(xboxUsers);
      const logInfoSpy = vi.spyOn(logService, "info");

      const result = await haloService.getUsersByXuids(xuids);

      expect(xboxServiceSpy).toHaveBeenCalledWith(xuids);
      expect(logInfoSpy).toHaveBeenCalledWith(
        expect.any(RequestError),
        new Map([
          ["context", `Halo Infinite API returned ${status.toString()} for 1 xuids, falling back to Xbox Live API`],
        ]),
      );
      expect(result).toEqual(xboxUsers);
    });

    it("falls back to Xbox service when the Halo request times out", async () => {
      const xuids = ["xuid1"];
      const timeoutError = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      infiniteClient.getUsers.mockRejectedValueOnce(timeoutError);
      const xboxUsers = [{ xuid: "xuid1", gamertag: "XboxPlayer1" }];
      const xboxServiceSpy = vi.spyOn(xboxService, "getUsersByXuids").mockResolvedValueOnce(xboxUsers);
      const logInfoSpy = vi.spyOn(logService, "info");

      const result = await haloService.getUsersByXuids(xuids);

      expect(xboxServiceSpy).toHaveBeenCalledWith(xuids);
      expect(logInfoSpy).toHaveBeenCalledWith(
        timeoutError,
        new Map([["context", "Halo Infinite API timed out for 1 xuids, falling back to Xbox Live API"]]),
      );
      expect(result).toEqual(xboxUsers);
    });

    it("uses leaderboard gamertag snapshots for xuids no other source resolved", async () => {
      const xuids = ["resolved1", "snapshot1", "unknown1"];
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockResolvedValue(null);
      const resolvedUser: UserInfo = {
        xuid: "resolved1",
        gamertag: "Resolved1",
        gamerpic: { small: "s.png", medium: "m.png", large: "l.png", xlarge: "xl.png" },
      };
      infiniteClient.getUsers.mockResolvedValueOnce([resolvedUser]);
      const snapshotSpy = vi
        .spyOn(databaseService, "getLatestGamertagSnapshotsByXuids")
        .mockResolvedValueOnce(new Map([["snapshot1", "Snapshot1"]]));
      const logInfoSpy = vi.spyOn(logService, "info");

      const result = await haloService.getUsersByXuids(xuids);

      expect(snapshotSpy).toHaveBeenCalledWith(["snapshot1", "unknown1"]);
      expect(result).toEqual([resolvedUser, { xuid: "snapshot1", gamertag: "Snapshot1" }]);
      expect(logInfoSpy).toHaveBeenCalledWith(
        "HaloService: Using 1 leaderboard gamertag snapshot(s) as fallback",
        new Map([["xuids", "snapshot1"]]),
      );
    });

    it("does not load leaderboard gamertag snapshots when every xuid is resolved", async () => {
      const snapshotSpy = vi.spyOn(databaseService, "getLatestGamertagSnapshotsByXuids");

      await haloService.getUsersByXuids(["0100000000000000"]);

      expect(snapshotSpy).not.toHaveBeenCalled();
    });

    it("returns the resolved users when the leaderboard gamertag snapshot lookup fails", async () => {
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockResolvedValue(null);
      infiniteClient.getUsers.mockResolvedValueOnce([]);
      const snapshotError = new Error("D1 unavailable");
      vi.spyOn(databaseService, "getLatestGamertagSnapshotsByXuids").mockRejectedValueOnce(snapshotError);
      const logWarnSpy = vi.spyOn(logService, "warn");

      const result = await haloService.getUsersByXuids(["xuid1"]);

      expect(result).toEqual([]);
      expect(logWarnSpy).toHaveBeenCalledWith(
        snapshotError,
        new Map([["context", "Failed to load leaderboard gamertag snapshots"]]),
      );
    });

    it("returns empty array for non-500 errors when no stale cache exists", async () => {
      const xuids = ["xuid1"];
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockResolvedValue(null);

      const response404 = new Response("Not Found", { status: 404, statusText: "Not Found" });
      infiniteClient.getUsers.mockRejectedValueOnce(new RequestError(new URL("https://example.com"), response404));

      const xboxServiceSpy = vi.spyOn(xboxService, "getUsersByXuids");

      const result = await haloService.getUsersByXuids(xuids);
      expect(result).toEqual([]);
      expect(xboxServiceSpy).not.toHaveBeenCalled();
    });

    it("returns empty array when both APIs fail and no stale cache exists", async () => {
      const xuids = ["fail1"];

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockResolvedValue(null);

      const response500 = new Response("Internal Server Error", { status: 500, statusText: "Internal Server Error" });
      infiniteClient.getUsers.mockRejectedValueOnce(new RequestError(new URL("https://example.com"), response500));
      const xboxServiceSpy = vi.spyOn(xboxService, "getUsersByXuids");
      xboxServiceSpy.mockRejectedValueOnce(new Error("Xbox API also failed"));

      const result = await haloService.getUsersByXuids(xuids);
      expect(result).toEqual([]);
      expect(xboxServiceSpy).toHaveBeenCalledWith(xuids);
    });

    describe("stale cached users", () => {
      const twoHoursAgo = (): number => Date.now() - 3600000 * 2;
      let staleUsers: CachedUserInfo[];

      beforeEach(() => {
        staleUsers = [
          { xuid: "stale1", gamertag: "OldUser1", fetchedAt: twoHoursAgo() },
          { xuid: "stale2", gamertag: "OldUser2", fetchedAt: twoHoursAgo() },
        ];
        const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
        kvGetSpy.mockImplementation((key, type) => {
          if (type !== "json") {
            return null;
          }
          return staleUsers.find((user) => key === `cache.halo.xuid.${user.xuid}`) ?? null;
        });
      });

      it("returns stale cached users without waiting for the network", async () => {
        infiniteClient.getUsers.mockReturnValueOnce(new Promise(() => undefined));

        const result = await haloService.getUsersByXuids(["stale1", "stale2"]);

        expect(result).toEqual(staleUsers);
      });

      it("refreshes stale cached users in the background and updates the KV cache", async () => {
        const infiniteClientGetUsersSpy = vi.spyOn(infiniteClient, "getUsers");
        const freshUsers: UserInfo[] = [
          {
            xuid: "stale1",
            gamertag: "NewUser1",
            gamerpic: { small: "s1.png", medium: "m1.png", large: "l1.png", xlarge: "xl1.png" },
          },
        ];
        infiniteClient.getUsers.mockResolvedValueOnce(freshUsers);
        const kvPutSpy = vi.spyOn(env.APP_DATA, "put");

        await haloService.getUsersByXuids(["stale1", "stale2"]);

        expect(infiniteClientGetUsersSpy).toHaveBeenCalledWith(["stale1", "stale2"], {
          cf: {
            cacheTtlByStatus: { "200-299": 3600, 404: 3600, "500-599": 0 },
          },
        });
        await vi.waitFor(() => {
          expect(kvPutSpy).toHaveBeenCalledWith(
            "cache.halo.xuid.stale1",
            expect.stringContaining('"gamertag":"NewUser1"'),
            { expirationTtl: 2592000 },
          );
        });
      });

      it("does not refresh the same stale users again while a refresh is in flight", async () => {
        const infiniteClientGetUsersSpy = vi.spyOn(infiniteClient, "getUsers");
        infiniteClient.getUsers.mockReturnValueOnce(new Promise(() => undefined));

        await haloService.getUsersByXuids(["stale1", "stale2"]);
        await haloService.getUsersByXuids(["stale1", "stale2"]);

        expect(infiniteClientGetUsersSpy).toHaveBeenCalledTimes(1);
      });

      it("logs and keeps stale cached users when the background refresh fails", async () => {
        infiniteClient.getUsers.mockResolvedValueOnce([
          {
            xuid: "stale1",
            gamertag: "NewUser1",
            gamerpic: { small: "s1.png", medium: "m1.png", large: "l1.png", xlarge: "xl1.png" },
          },
        ]);
        vi.spyOn(env.APP_DATA, "put").mockRejectedValue(new Error("KV write failed"));
        const logInfoSpy = vi.spyOn(logService, "info");

        const result = await haloService.getUsersByXuids(["stale1", "stale2"]);

        expect(result).toEqual(staleUsers);
        await vi.waitFor(() => {
          expect(logInfoSpy).toHaveBeenCalledWith(
            expect.any(Error),
            new Map([["context", "Background refresh of 2 stale cached users failed"]]),
          );
        });
      });

      it("fetches missing users while refreshing stale users in the background", async () => {
        const infiniteClientGetUsersSpy = vi.spyOn(infiniteClient, "getUsers");
        const missingUser: UserInfo = {
          xuid: "missing1",
          gamertag: "MissingUser1",
          gamerpic: { small: "s.png", medium: "m.png", large: "l.png", xlarge: "xl.png" },
        };
        infiniteClient.getUsers.mockImplementation(async (xuids) =>
          Promise.resolve(xuids.includes("missing1") ? [missingUser] : []),
        );

        const result = await haloService.getUsersByXuids(["stale1", "missing1"]);

        expect(result).toEqual([staleUsers[0], missingUser]);
        expect(infiniteClientGetUsersSpy).toHaveBeenCalledWith(["stale1"], expect.any(Object));
        expect(infiniteClientGetUsersSpy).toHaveBeenCalledWith(["missing1"], expect.any(Object));
      });
    });
  });

  describe("getDurationInSeconds()", () => {
    it("returns the duration in seconds", () => {
      const duration = "PT10M58.2413691S";
      const result = getDurationInSeconds(duration);

      expect(result).toBe(658.2);
    });

    it("returns the duration in a readable format (including days and hours)", () => {
      const duration = "P3DT4H30M15.5S";
      const result = getDurationInSeconds(duration);

      expect(result).toBe(275415.5);
    });
  });

  describe("getReadableDuration()", () => {
    it("returns the duration in a readable format", () => {
      const duration = "PT10M58.2413691S";
      const result = getReadableDuration(duration, "en-US");

      expect(result).toBe("10m 58s");
    });

    it("returns the duration in a readable format (including days and hours)", () => {
      const duration = "P3DT4H30M15.5S";
      const result = getReadableDuration(duration, "en-US");

      expect(result).toBe("3d 4h 30m 15s");
    });

    it("returns '0s' when the duration is zero", () => {
      const duration = "PT0S";
      const result = getReadableDuration(duration, "en-US");

      expect(result).toBe("0s");
    });
  });

  describe("getMedal()", () => {
    it("returns the medal for the specified medalId", async () => {
      const result = await haloService.getMedal(3334154676);

      expect(result).toEqual({
        difficulty: "normal",
        name: "Guardian Angel",
        personalScore: 10,
        sortingWeight: 50,
        type: "skill",
      });
    });

    it("caches the medal data so that it only calls infinite api once", async () => {
      const getMedalsMetadataFileSpy = vi.spyOn(infiniteClient, "getMedalsMetadataFile");
      const cleanHaloService = new HaloService({
        env,
        logService,
        databaseService,
        xboxService,
        infiniteClient,
        playerMatchesRateLimiter: aFakePlayerMatchesRateLimiterWith(),
      });

      await cleanHaloService.getMedal(3334154676);
      await cleanHaloService.getMedal(3334154676);

      expect(getMedalsMetadataFileSpy).toHaveBeenCalledTimes(1);
    });

    it("returns undefined if the medalId is not found", async () => {
      const result = await haloService.getMedal(0);

      expect(result).toBeUndefined();
    });
  });

  describe("getUserByGamertag()", () => {
    it("returns the user for the specified gamertag", async () => {
      const result = await haloService.getUserByGamertag("gamertag0100000000000000");

      expect(result).toEqual({
        gamerpic: {
          large: "large0100000000000000.png",
          medium: "medium0100000000000000.png",
          small: "small0100000000000000.png",
          xlarge: "xlarge0100000000000000.png",
        },
        gamertag: "gamertag0100000000000000",
        xuid: "0100000000000000",
      });
    });

    it("calls infiniteClient.getUser when cache miss", async () => {
      const gamertag = "gamertag0100000000000000";
      const getUserSpy = vi.spyOn(infiniteClient, "getUser");

      await haloService.getUserByGamertag(gamertag);

      expect(getUserSpy).toHaveBeenCalledOnce();
      expect(getUserSpy).toHaveBeenCalledWith(gamertag, {
        cf: {
          cacheTtlByStatus: { "200-299": 86400, 404: 60, "500-599": 0 },
        },
      });
    });

    it("stores user in KV cache after API call", async () => {
      const gamertag = "gamertag0100000000000000";
      const kvPutSpy = vi.spyOn(env.APP_DATA, "put");

      await haloService.getUserByGamertag(gamertag);

      expect(kvPutSpy).toHaveBeenCalledTimes(2);
      expect(kvPutSpy).toHaveBeenCalledWith(
        "cache.halo.gamertag.gamertag0100000000000000",
        expect.stringContaining('"gamertag":"gamertag0100000000000000"'),
        { expirationTtl: 2592000 },
      );
      expect(kvPutSpy).toHaveBeenCalledWith(
        "cache.halo.xuid.0100000000000000",
        expect.stringContaining('"xuid":"0100000000000000"'),
        { expirationTtl: 2592000 },
      );
    });

    it("returns cached user without calling API on cache hit", async () => {
      const gamertag = "cachedGamertag";
      const cachedUser: CachedUserInfo = {
        xuid: "1234567890",
        gamertag: "cachedGamertag",
        fetchedAt: Date.now(),
      };

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation((key, type) => {
        if (key === "cache.halo.gamertag.cachedGamertag" && type === "json") {
          return cachedUser;
        }
        return null;
      });
      const getUserSpy = vi.spyOn(infiniteClient, "getUser");

      const result = await haloService.getUserByGamertag(gamertag);

      expect(result).toEqual(cachedUser);
      expect(getUserSpy).not.toHaveBeenCalled();
    });

    it.each([
      { scenario: "fresh", ageDays: 0 },
      { scenario: "stale", ageDays: 2 },
    ])("treats a cached Unknown profile as a miss when $scenario", async ({ ageDays }) => {
      const gamertag = "Unknown";
      const cachedUser: CachedUserInfo = {
        xuid: "cachedUnknown",
        gamertag,
        fetchedAt: Date.now() - ageDays * 86400000,
      };
      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation((key, type) =>
        type === "json" && key === "cache.halo.gamertag.Unknown" ? cachedUser : null,
      );

      if (ageDays === 0) {
        const recoveredUser: UserInfo = {
          xuid: "recoveredXuid",
          gamertag: "RecoveredGamertag",
          gamerpic: { small: "small.png", medium: "medium.png", large: "large.png", xlarge: "xlarge.png" },
        };
        infiniteClient.getUser.mockResolvedValueOnce(recoveredUser);
        await expect(haloService.getUserByGamertag(gamertag)).resolves.toEqual(recoveredUser);
      } else {
        infiniteClient.getUser.mockRejectedValueOnce(
          new RequestError(new URL("https://example.com"), new Response("", { status: 500 })),
        );
        vi.spyOn(xboxService, "getUserByGamertag").mockRejectedValueOnce(new Error("Xbox API also failed"));
        await expect(haloService.getUserByGamertag(gamertag)).rejects.toThrow(RequestError);
      }
    });

    it("throws error when no gamertag provided", async () => {
      return expect(haloService.getUserByGamertag("")).rejects.toThrow("No user ID provided");
    });

    it("falls back to Xbox service on 500 error and logs info", async () => {
      const gamertag = "TestGamer";
      const response500 = new Response("Internal Server Error", { status: 500, statusText: "Internal Server Error" });
      infiniteClient.getUser.mockRejectedValueOnce(new RequestError(new URL("https://example.com"), response500));

      const xboxUser = { xuid: "1234567890", gamertag };
      const xboxServiceSpy = vi.spyOn(xboxService, "getUserByGamertag");
      xboxServiceSpy.mockResolvedValueOnce(xboxUser);

      const logInfoSpy = vi.spyOn(logService, "info");

      const result = await haloService.getUserByGamertag(gamertag);

      expect(xboxServiceSpy).toHaveBeenCalledWith(gamertag);
      expect(logInfoSpy).toHaveBeenCalledWith(
        expect.any(RequestError),
        expect.objectContaining({
          size: 1,
        }),
      );
      const [logCallArgs] = logInfoSpy.mock.calls;
      const contextMap = logCallArgs?.[1] as Map<string, string>;
      expect(contextMap.get("context")).toContain("Halo Infinite API returned 500 for gamertag TestGamer");
      expect(contextMap.get("context")).toContain("falling back to Xbox Live API");
      expect(result).toEqual(xboxUser);
    });

    it("throws non-500 errors without fallback", async () => {
      const gamertag = "TestGamer";
      const response404 = new Response("Not Found", { status: 404, statusText: "Not Found" });
      infiniteClient.getUser.mockRejectedValueOnce(new RequestError(new URL("https://example.com"), response404));

      const xboxServiceSpy = vi.spyOn(xboxService, "getUserByGamertag");

      await expect(haloService.getUserByGamertag(gamertag)).rejects.toThrow(RequestError);
      expect(xboxServiceSpy).not.toHaveBeenCalled();
    });

    it("uses stale cache when both Halo API and Xbox API fail", async () => {
      const gamertag = "StaleGamertag";
      const staleUser: CachedUserInfo = {
        xuid: "1234567890",
        gamertag: "StaleGamertag",
        fetchedAt: Date.now() - 86400000 * 2,
      };

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation((key, type) => {
        if (key === "cache.halo.gamertag.StaleGamertag" && type === "json") {
          return staleUser;
        }
        return null;
      });

      const response500 = new Response("Internal Server Error", { status: 500, statusText: "Internal Server Error" });
      infiniteClient.getUser.mockRejectedValueOnce(new RequestError(new URL("https://example.com"), response500));
      const xboxServiceSpy = vi.spyOn(xboxService, "getUserByGamertag");
      xboxServiceSpy.mockRejectedValueOnce(new Error("Xbox API also failed"));

      const logInfoSpy = vi.spyOn(logService, "info");

      const result = await haloService.getUserByGamertag(gamertag);

      expect(result).toEqual(staleUser);
      expect(xboxServiceSpy).toHaveBeenCalledWith(gamertag);
      expect(logInfoSpy).toHaveBeenCalledWith(
        expect.stringContaining("Using 1 stale KV cached user(s)"),
        expect.any(Map),
      );
    });

    it("throws error when both APIs fail and no stale cache exists", async () => {
      const gamertag = "FailGamertag";

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockResolvedValue(null);

      const response500 = new Response("Internal Server Error", { status: 500, statusText: "Internal Server Error" });
      const haloError = new RequestError(new URL("https://example.com"), response500);
      infiniteClient.getUser.mockRejectedValueOnce(haloError);
      const xboxServiceSpy = vi.spyOn(xboxService, "getUserByGamertag");
      xboxServiceSpy.mockRejectedValueOnce(new Error("Xbox API also failed"));

      await expect(haloService.getUserByGamertag(gamertag)).rejects.toThrow(RequestError);
      expect(xboxServiceSpy).toHaveBeenCalledWith(gamertag);
    });

    it("does not use stale cache when primary API succeeds", async () => {
      const gamertag = "FreshGamertag";
      const freshUser: UserInfo = {
        xuid: "9999999999",
        gamertag: "FreshGamertag",
        gamerpic: { small: "small.png", medium: "medium.png", large: "large.png", xlarge: "xlarge.png" },
      };
      const staleUser: CachedUserInfo = {
        xuid: "9999999999",
        gamertag: "FreshGamertag",
        fetchedAt: Date.now() - 86400000 * 2,
      };

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation((key, type) => {
        if (key === "cache.halo.gamertag.FreshGamertag" && type === "json") {
          return staleUser;
        }
        return null;
      });

      infiniteClient.getUser.mockResolvedValueOnce(freshUser);

      const result = await haloService.getUserByGamertag(gamertag);

      expect(result).toEqual(freshUser);
    });

    it("refetches when cache is stale based on fetchedAt timestamp", async () => {
      const gamertag = "StaleTimestampGamertag";
      const staleUser: CachedUserInfo = {
        xuid: "1234567890",
        gamertag: "StaleTimestampGamertag",
        fetchedAt: Date.now() - 86400000 * 2,
      };

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      kvGetSpy.mockImplementation((key, type) => {
        if (key === "cache.halo.gamertag.StaleTimestampGamertag" && type === "json") {
          return staleUser;
        }
        return null;
      });

      const getUserSpy = vi.spyOn(infiniteClient, "getUser");

      await haloService.getUserByGamertag(gamertag);

      expect(getUserSpy).toHaveBeenCalledWith(gamertag, {
        cf: {
          cacheTtlByStatus: { "200-299": 86400, 404: 60, "500-599": 0 },
        },
      });
    });
  });

  describe("getRecentMatchHistory()", () => {
    it("returns the recent match history for the specified user", async () => {
      const result = await haloService.getRecentMatchHistory("gamertag0000000000001");

      expect(result.map((r) => r.MatchId)).toEqual([
        "9535b946-f30c-4a43-b852-000000slayer",
        "e20900f9-4c6c-4003-a175-00000000koth",
        "d81554d7-ddfe-44da-a6cb-000000000ctf",
        "099deb74-3f60-48cf-8784-0strongholds",
        "cf0fb794-2df1-4ba1-9415-00000oddball",
      ]);
    });

    it("returns an empty array if no matches are found", async () => {
      const result = await haloService.getRecentMatchHistory("gamertag0000000000002");

      expect(result).toEqual([]);
    });

    it("throws if the user is not found", async () => {
      const gamertag = "gamertag0000000000002";
      const response = new Response("", { status: 400, statusText: "Bad Request" });

      infiniteClient.getUser.mockRejectedValue(new RequestError(new URL("https://example.com"), response));

      return expect(haloService.getRecentMatchHistory(gamertag)).rejects.toThrow(
        new EndUserError(`No user found with gamertag "${gamertag}"`, {
          title: "User not found",
          handled: true,
          errorType: EndUserErrorType.WARNING,
          data: {
            gamertag,
          },
        }),
      );
    });

    it("throws error if infiniteClient.getPlayerMatches throws error", async () => {
      const gamertag = "gamertag0000000000001";
      infiniteClient.getPlayerMatches.mockRejectedValue(new Error("Error"));

      return expect(haloService.getRecentMatchHistory(gamertag)).rejects.toThrow("Unable to retrieve match history");
    });
  });

  describe("getEnrichedMatchHistoryForUser()", () => {
    it("fetches history by the known xuid without resolving a possibly renamed gamertag", async () => {
      const infiniteClientGetUserSpy = vi.spyOn(infiniteClient, "getUser");
      const infiniteClientGetPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");
      const result = await haloService.getEnrichedMatchHistoryForUser(
        { xuid: "0000000000001", gamertag: "OldGamertag" },
        "en-US",
        MatchType.Custom,
        25,
      );

      expect(infiniteClientGetUserSpy).not.toHaveBeenCalled();
      expect(infiniteClientGetPlayerMatchesSpy).toHaveBeenCalledWith(
        "0000000000001",
        MatchType.Custom,
        25,
        0,
        expect.anything(),
      );
      expect(result.gamertag).toBe("OldGamertag");
      expect(result.xuid).toBe("0000000000001");
    });

    it("throws an end user error when the history lookup fails", async () => {
      infiniteClient.getPlayerMatches.mockRejectedValue(new Error("Error"));

      return expect(
        haloService.getEnrichedMatchHistoryForUser({ xuid: "0000000000001", gamertag: "OldGamertag" }, "en-US"),
      ).rejects.toThrow("Unable to retrieve match history");
    });
  });

  describe("updateDiscordAssociations()", () => {
    it("updates the discord associations with the user cache", async () => {
      const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");
      await haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData());
      await haloService.updateDiscordAssociations();

      expect(upsertDiscordAssociationsSpy).toHaveBeenCalledOnce();
      expect(upsertDiscordAssociationsSpy.mock.lastCall).toMatchInlineSnapshot(`
        [
          [
            {
              "AssociationDate": 1732622400000,
              "AssociationReason": "G",
              "DiscordDisplayNameSearched": "gamertag0000000000004",
              "DiscordId": "000000000000000004",
              "GamesRetrievable": "?",
              "XboxId": "0100000000000000",
            },
            {
              "AssociationDate": 1732622400000,
              "AssociationReason": "U",
              "DiscordDisplayNameSearched": "DiscordUser02",
              "DiscordId": "000000000000000002",
              "GamesRetrievable": "N",
              "XboxId": "0000000000002",
            },
            {
              "AssociationDate": 1732622400000,
              "AssociationReason": "U",
              "DiscordDisplayNameSearched": null,
              "DiscordId": "000000000000000003",
              "GamesRetrievable": "N",
              "XboxId": "0000000000003",
            },
            {
              "AssociationDate": 1732622400000,
              "AssociationReason": "U",
              "DiscordDisplayNameSearched": "DiscordUser05",
              "DiscordId": "000000000000000005",
              "GamesRetrievable": "N",
              "XboxId": "0000000000005",
            },
            {
              "AssociationDate": 1732622400000,
              "AssociationReason": "U",
              "DiscordDisplayNameSearched": null,
              "DiscordId": "000000000000000006",
              "GamesRetrievable": "N",
              "XboxId": "0000000000006",
            },
            {
              "AssociationDate": 1732622400000,
              "AssociationReason": "U",
              "DiscordDisplayNameSearched": "DiscordUser07",
              "DiscordId": "000000000000000007",
              "GamesRetrievable": "N",
              "XboxId": "0000000000007",
            },
            {
              "AssociationDate": 1732622400000,
              "AssociationReason": "U",
              "DiscordDisplayNameSearched": "DiscordUser08",
              "DiscordId": "000000000000000008",
              "GamesRetrievable": "N",
              "XboxId": "0000000000008",
            },
            {
              "AssociationDate": 1732622400000,
              "AssociationReason": "U",
              "DiscordDisplayNameSearched": null,
              "DiscordId": "000000000000000001",
              "GamesRetrievable": "Y",
              "XboxId": "0000000000001",
            },
          ],
        ]
      `);
    });

    it("updates the discord associations even when no user is found", async () => {
      vi.spyOn(databaseService, "upsertDiscordAssociations");
      vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue([]);
      infiniteClient.getUser.mockRejectedValue(
        new RequestError(new URL("https://example.com"), new Response("", { status: 400 })),
      );
      const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

      await expect(async () => haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData())).rejects.toThrow();

      expect(upsertDiscordAssociationsSpy).toHaveBeenCalled();
    });

    it("updates the discord associations even when no matches are found", async () => {
      vi.spyOn(databaseService, "upsertDiscordAssociations");
      infiniteClient.getPlayerMatches.mockResolvedValue([]);
      const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

      await expect(async () => haloService.getSeriesFromDiscordQueue(getNeatQueueSeriesData())).rejects.toThrow();

      expect(upsertDiscordAssociationsSpy).toHaveBeenCalled();
    });

    it("does not update the discord associations if the queue time is less than 10 minutes and no user is found", async () => {
      vi.spyOn(databaseService, "upsertDiscordAssociations");
      vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue([]);
      infiniteClient.getUser.mockRejectedValue(
        new RequestError(new URL("https://example.com"), new Response("", { status: 400 })),
      );
      const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

      await expect(async () =>
        haloService.getSeriesFromDiscordQueue({
          ...getNeatQueueSeriesData(),
          startDateTime: sub(getNeatQueueSeriesData().endDateTime, { minutes: 5 }),
        }),
      ).rejects.toThrow();

      expect(upsertDiscordAssociationsSpy).not.toHaveBeenCalled();
    });

    it("does not update the discord associations if the queue time is less than 10 minutes and no matches are found", async () => {
      vi.spyOn(databaseService, "upsertDiscordAssociations");
      infiniteClient.getPlayerMatches.mockResolvedValue([]);
      const upsertDiscordAssociationsSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

      await expect(async () =>
        haloService.getSeriesFromDiscordQueue({
          ...getNeatQueueSeriesData(),
          startDateTime: sub(getNeatQueueSeriesData().endDateTime, { minutes: 5 }),
        }),
      ).rejects.toThrow();

      expect(upsertDiscordAssociationsSpy).not.toHaveBeenCalled();
    });
  });

  describe("getRankedArenaCsrs", () => {
    it("returns an empty map if no xuids provided", async () => {
      const result = await haloService.getRankedArenaCsrs([]);
      expect(result.size).toBe(0);
    });

    it("returns a map of xuid to CSR if found", async () => {
      const fakeCsr: PlaylistCsr = {
        Value: 1500,
        Tier: "Diamond",
        SubTier: 6,
        MeasurementMatchesRemaining: 0,
        TierStart: 0,
        NextTier: "Onyx",
        NextTierStart: 1600,
        InitialMeasurementMatches: 10,
        DemotionProtectionMatchesRemaining: 0,
        InitialDemotionProtectionMatches: 5,
        NextSubTier: 0,
      };
      infiniteClient.getPlaylistCsr.mockResolvedValue([
        { Id: "xuid(123)", ResultCode: 0, Result: { Current: fakeCsr, SeasonMax: fakeCsr, AllTimeMax: fakeCsr } },
        {
          Id: "xuid(456)",
          ResultCode: 0,
          Result: { Current: { ...fakeCsr, Value: 1400 }, SeasonMax: fakeCsr, AllTimeMax: fakeCsr },
        },
      ]);
      const result = await haloService.getRankedArenaCsrs(["123", "456"]);
      expect(result.get("123")).toEqual({ Current: fakeCsr, SeasonMax: fakeCsr, AllTimeMax: fakeCsr });
      expect(result.get("456")).toEqual({
        Current: { ...fakeCsr, Value: 1400 },
        SeasonMax: fakeCsr,
        AllTimeMax: fakeCsr,
      });
    });

    it("logs a warning if no CSR found for a xuid", async () => {
      const warnSpy = vi.spyOn(logService, "warn");
      infiniteClient.getPlaylistCsr.mockResolvedValue([]);
      await haloService.getRankedArenaCsrs(["789"]);
      expect(warnSpy).toHaveBeenCalledWith("HaloService: No CSR found for xuid 789");
    });
  });

  describe("getServiceRecord", () => {
    it("returns service record for the specified xuid", async () => {
      const xuid = "1234567890";
      const mockServiceRecord = aFakeServiceRecordWith({
        TimePlayed: "PT100H30M15S",
        MatchesCompleted: 500,
        Wins: 300,
        Losses: 180,
        Ties: 20,
      });

      const infiniteClientGetUserServiceRecordSpy =
        infiniteClient.getUserServiceRecord.mockResolvedValue(mockServiceRecord);

      const result = await haloService.getServiceRecord(xuid);

      expect(infiniteClientGetUserServiceRecordSpy).toHaveBeenCalledWith(
        `xuid(${xuid})`,
        {},
        {
          cf: {
            cacheTtlByStatus: { "200-299": 60, 404: 60, "500-599": 0 },
          },
        },
      );
      expect(result).toEqual(mockServiceRecord);
    });

    it("throws error when API fails", async () => {
      const xuid = "1234567890";
      infiniteClient.getUserServiceRecord.mockRejectedValue(new Error("API Error"));

      await expect(haloService.getServiceRecord(xuid)).rejects.toThrow("API Error");
    });
  });

  describe("getMapModesForPlaylist()", () => {
    it("returns available map modes for HCS Current playlist", async () => {
      const result = await haloService.getMapModesForPlaylist(MapsPlaylistType.HCS_CURRENT);

      expect(result).toContain("Slayer");
      expect(result).toContain("Capture the Flag");
      expect(result).toContain("Strongholds");
      expect(result).toContain("Oddball");
      expect(result).toContain("King of the Hill");
    });

    it("returns available map modes for HCS Historical playlist", async () => {
      const result = await haloService.getMapModesForPlaylist(MapsPlaylistType.HCS_HISTORICAL);

      expect(result).toContain("Slayer");
      expect(result).toContain("Capture the Flag");
      expect(result).toContain("Strongholds");
      expect(result).toContain("Oddball");
      expect(result).toContain("King of the Hill");
    });

    it("returns available map modes for Ranked Arena playlist", async () => {
      const infiniteClientGetPlaylistSpy = vi.spyOn(infiniteClient, "getPlaylist");
      const result = await haloService.getMapModesForPlaylist(MapsPlaylistType.RANKED_ARENA);

      expect(result.length).toBeGreaterThan(0);
      expect(infiniteClientGetPlaylistSpy).toHaveBeenCalledWith(FetchablePlaylist.RANKED_ARENA, {
        cf: { cacheTtlByStatus: { "200-299": 86400, 404: 60, "500-599": 0 } },
      });
    });

    it("caches playlist map modes in KV storage", async () => {
      const kvGetSpy = vi.spyOn(env.APP_DATA, "get");
      const kvPutSpy = vi.spyOn(env.APP_DATA, "put");

      await haloService.getMapModesForPlaylist(MapsPlaylistType.RANKED_ARENA);

      expect(kvGetSpy).toHaveBeenCalledWith("halo-playlist-map-modes-edfef3ac-9cbe-4fa2-b949-8f29deafd483", {
        type: "json",
      });
      expect(kvPutSpy).toHaveBeenCalledWith(
        "halo-playlist-map-modes-edfef3ac-9cbe-4fa2-b949-8f29deafd483",
        expect.any(String),
        { expirationTtl: 86400 },
      );
    });
  });

  describe("generateMaps", () => {
    let mockRoundRobinFn: MockedFunction<generateRoundRobinMapsFn>;
    let serviceWithMockRoundRobin: HaloService;

    beforeEach(() => {
      mockRoundRobinFn = vi.fn<generateRoundRobinMapsFn>().mockReturnValue([
        { mode: "Slayer", map: "Live Fire" },
        { mode: "Strongholds", map: "Recharge" },
        { mode: "Capture the Flag", map: "Aquarius" },
      ]);
      serviceWithMockRoundRobin = new HaloService({
        env,
        logService,
        databaseService,
        xboxService,
        infiniteClient,
        playerMatchesRateLimiter: aFakePlayerMatchesRateLimiterWith(),
        roundRobinFn: mockRoundRobinFn,
      });
    });

    it("generates maps using HCS format", async () => {
      const result = await serviceWithMockRoundRobin.generateMaps({
        count: 3,
        playlist: MapsPlaylistType.HCS_CURRENT,
        format: MapsFormatType.HCS,
      });

      expect(result).toHaveLength(3);
      expect(mockRoundRobinFn).toHaveBeenCalledOnce();

      const [actualArgs] = Preconditions.checkExists(mockRoundRobinFn.mock.calls[0]);

      expect(actualArgs.count).toBe(3);
      expect(actualArgs.formatSequence).toEqual(["objective", "slayer", "objective"]);

      expect(Array.isArray(actualArgs.pool)).toBe(true);
      expect(actualArgs.pool.length).toBeGreaterThan(0);

      for (const item of actualArgs.pool) {
        expect(typeof item).toBe("object");
        expect(item).toHaveProperty("mode");
        expect(item).toHaveProperty("map");
        expect(typeof item.mode).toBe("string");
        expect(typeof item.map).toBe("string");
        expect(["Slayer", "Capture the Flag", "Strongholds", "Oddball", "King of the Hill", "Neutral Bomb"]).toContain(
          item.mode,
        );
        expect(item.map.length).toBeGreaterThan(0);
      }
    });

    it.each([
      [9, ["objective", "slayer", "objective", "objective", "slayer", "objective", "slayer", "objective", "slayer"]],
      [
        11,
        [
          "objective",
          "slayer",
          "objective",
          "objective",
          "slayer",
          "objective",
          "slayer",
          "objective",
          "slayer",
          "objective",
          "slayer",
        ],
      ],
      [
        13,
        [
          "objective",
          "slayer",
          "objective",
          "objective",
          "slayer",
          "objective",
          "slayer",
          "objective",
          "slayer",
          "objective",
          "slayer",
          "objective",
          "slayer",
        ],
      ],
    ])("supports HCS format for %i maps", async (count, expectedSequence) => {
      await serviceWithMockRoundRobin.generateMaps({
        count,
        playlist: MapsPlaylistType.HCS_CURRENT,
        format: MapsFormatType.HCS,
      });

      const [actualArgs] = Preconditions.checkExists(mockRoundRobinFn.mock.calls[0]);
      expect(actualArgs.formatSequence).toEqual(expectedSequence);
    });

    it("generates maps using Random format", async () => {
      const result = await serviceWithMockRoundRobin.generateMaps({
        count: 5,
        playlist: MapsPlaylistType.HCS_CURRENT,
        format: MapsFormatType.RANDOM,
      });

      expect(result).toHaveLength(3);
      expect(mockRoundRobinFn).toHaveBeenCalledOnce();

      const [actualArgs] = Preconditions.checkExists(mockRoundRobinFn.mock.calls[0]);

      expect(actualArgs.count).toBe(5);

      expect(Array.isArray(actualArgs.pool)).toBe(true);
      expect(actualArgs.pool.length).toBeGreaterThan(0);

      for (const item of actualArgs.pool) {
        expect(typeof item).toBe("object");
        expect(item).toHaveProperty("mode");
        expect(item).toHaveProperty("map");
        expect(typeof item.mode).toBe("string");
        expect(typeof item.map).toBe("string");
        expect(["Slayer", "Capture the Flag", "Strongholds", "Oddball", "King of the Hill", "Neutral Bomb"]).toContain(
          item.mode,
        );
        expect(item.map.length).toBeGreaterThan(0);
      }

      expect(Array.isArray(actualArgs.formatSequence)).toBe(true);
      expect(actualArgs.formatSequence.length).toBeGreaterThan(0);
      for (const format of actualArgs.formatSequence) {
        expect(["slayer", "objective"]).toContain(format);
      }
    });

    it("generates maps for Ranked Arena playlist", async () => {
      const infiniteClientGetPlaylistSpy = vi.spyOn(infiniteClient, "getPlaylist");
      const result = await serviceWithMockRoundRobin.generateMaps({
        count: 5,
        playlist: MapsPlaylistType.RANKED_ARENA,
        format: MapsFormatType.HCS,
      });

      expect(result).toHaveLength(3);
      expect(mockRoundRobinFn).toHaveBeenCalledOnce();
      expect(infiniteClientGetPlaylistSpy).toHaveBeenCalledWith(FetchablePlaylist.RANKED_ARENA, {
        cf: { cacheTtlByStatus: { "200-299": 86400, 404: 60, "500-599": 0 } },
      });
    });
  });

  describe("getPlayerEsra", () => {
    it("returns cached ESRA when available", async () => {
      const xuid = "xuid_1234567890123456";
      const playlistId = FetchablePlaylist.RANKED_ARENA;
      const cachedEsra = 1350;

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      const kvPutSpy: MockInstance = vi.spyOn(env.APP_DATA, "put");
      kvGetSpy.mockResolvedValueOnce({
        xuid,
        playlistId,
        computedAt: new Date().toISOString(),
        esra: cachedEsra,
        lastMatchId: "match-0",
        matchData: {
          "mode1:v1": { matchId: "match-1", esra: 1340, gameMode: "mode1:v1", matchEndTime: new Date().toISOString() },
          "mode2:v2": { matchId: "match-2", esra: 1350, gameMode: "mode2:v2", matchEndTime: new Date().toISOString() },
          "mode3:v3": { matchId: "match-3", esra: 1360, gameMode: "mode3:v3", matchEndTime: new Date().toISOString() },
        },
      });

      const esra = await haloService.getPlayerEsra(xuid, playlistId);

      expect(esra.esra).toBe(cachedEsra);
      expect(esra.lastRankedGamePlayed).toBeTruthy();
      expect(kvPutSpy).not.toHaveBeenCalled();
    });

    it("returns 0 when player has no matches", async () => {
      const xuid = "xuid_1234567890123456";
      const playlistId = FetchablePlaylist.RANKED_ARENA;

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      const kvPutSpy: MockInstance = vi.spyOn(env.APP_DATA, "put");
      const getPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");

      kvGetSpy.mockResolvedValueOnce(null);
      kvGetSpy.mockResolvedValueOnce(["mode1:v1"]);
      getPlayerMatchesSpy.mockResolvedValue([]);

      const esra = await haloService.getPlayerEsra(xuid, playlistId);

      expect(esra.esra).toBe(0);
      expect(esra.lastRankedGamePlayed).toBeNull();
      expect(kvPutSpy).toHaveBeenCalled();
    });

    it("handles API errors gracefully", async () => {
      const xuid = "xuid_1234567890123456";
      const playlistId = FetchablePlaylist.RANKED_ARENA;

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      const getPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");

      kvGetSpy.mockResolvedValueOnce(null);
      kvGetSpy.mockResolvedValueOnce(["mode1:v1", "mode2:v2"]);
      const request = new Request("https://example.com");
      getPlayerMatchesSpy.mockRejectedValue(
        new RequestError(request, new Response("Internal Server Error", { status: 500 })),
      );

      await expect(haloService.getPlayerEsra(xuid, playlistId)).rejects.toThrow();
    });

    it("reuses cached variants and fetches only missing ones", async () => {
      const xuid = "2535451623062020";
      const playlistId = FetchablePlaylist.RANKED_ARENA;

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      const kvPutSpy: MockInstance = vi.spyOn(env.APP_DATA, "put");
      const getPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");
      const getMatchSkillSpy = vi.spyOn(infiniteClient, "getMatchSkill");

      // Cache has some variants that match, one that doesn't
      kvGetSpy.mockResolvedValueOnce({
        xuid,
        playlistId,
        computedAt: new Date(Date.now() - 86400000).toISOString(),
        esra: 1350,
        lastMatchId: "match-0",
        matchData: {
          "mode1:v1": { matchId: "match-1", esra: 1340, gameMode: "mode1:v1", matchEndTime: new Date().toISOString() },
          "oldMode:v1": {
            matchId: "match-old",
            esra: 1350,
            gameMode: "oldMode:v1",
            matchEndTime: new Date().toISOString(),
          },
        },
      });

      kvGetSpy.mockResolvedValueOnce(["mode1:v1", "mode2:v2", "mode3:v3"]);

      // Setup matches for missing variants (mode2 and mode3)
      const matches = [
        aFakePlayerMatchHistoryWith({
          MatchId: "new-match-2",
          MatchInfo: {
            ...aFakePlayerMatchHistoryWith().MatchInfo,
            Playlist: { AssetKind: AssetKind.Playlist, AssetId: playlistId, VersionId: "v1" },
            UgcGameVariant: { AssetKind: AssetKind.UgcGameVariant, AssetId: "mode2", VersionId: "v2" },
            EndTime: new Date().toISOString(),
          },
        }),
        aFakePlayerMatchHistoryWith({
          MatchId: "new-match-3",
          MatchInfo: {
            ...aFakePlayerMatchHistoryWith().MatchInfo,
            Playlist: { AssetKind: AssetKind.Playlist, AssetId: playlistId, VersionId: "v1" },
            UgcGameVariant: { AssetKind: AssetKind.UgcGameVariant, AssetId: "mode3", VersionId: "v3" },
            EndTime: new Date(Date.now() - 1000).toISOString(),
          },
        }),
      ];
      getPlayerMatchesSpy.mockResolvedValue(matches);

      const realSkillData = Preconditions.checkExists(getMatchSkillData()[0]);
      getMatchSkillSpy.mockResolvedValue([realSkillData]);

      const esra = await haloService.getPlayerEsra(xuid, playlistId);

      expect(esra).toBeDefined();
      expect(kvPutSpy).toHaveBeenCalled();
      expect(getPlayerMatchesSpy).toHaveBeenCalled();
      // Should only fetch skill for 2 new variants (mode2 and mode3), mode1 was cached
      expect(getMatchSkillSpy).toHaveBeenCalledTimes(2);
    });

    it("computes new ESRA from matches across variants", async () => {
      const xuid = "2535451623062020";
      const playlistId = FetchablePlaylist.RANKED_ARENA;

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      const kvPutSpy: MockInstance = vi.spyOn(env.APP_DATA, "put");
      const getPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");
      const getMatchSkillSpy = vi.spyOn(infiniteClient, "getMatchSkill");

      kvGetSpy.mockResolvedValueOnce(null);
      kvGetSpy.mockResolvedValueOnce(["slayer:v1", "ctf:v1"]);

      const matches = [
        aFakePlayerMatchHistoryWith({
          MatchId: "match-slayer",
          MatchInfo: {
            ...aFakePlayerMatchHistoryWith().MatchInfo,
            Playlist: { AssetKind: AssetKind.Playlist, AssetId: playlistId, VersionId: "v1" },
            UgcGameVariant: { AssetKind: AssetKind.UgcGameVariant, AssetId: "slayer", VersionId: "v1" },
            EndTime: new Date().toISOString(),
          },
        }),
        aFakePlayerMatchHistoryWith({
          MatchId: "match-ctf",
          MatchInfo: {
            ...aFakePlayerMatchHistoryWith().MatchInfo,
            Playlist: { AssetKind: AssetKind.Playlist, AssetId: playlistId, VersionId: "v1" },
            UgcGameVariant: { AssetKind: AssetKind.UgcGameVariant, AssetId: "ctf", VersionId: "v1" },
            EndTime: new Date(Date.now() - 1000).toISOString(),
          },
        }),
      ];
      getPlayerMatchesSpy.mockResolvedValue(matches);

      // Use real match skill data for each variant
      const skillData1 = Preconditions.checkExists(getMatchSkillData()[0]);
      const skillData2 = Preconditions.checkExists(getMatchSkillData()[1]);

      getMatchSkillSpy.mockResolvedValueOnce([skillData1]);
      getMatchSkillSpy.mockResolvedValueOnce([skillData2]);

      const esra = await haloService.getPlayerEsra(xuid, playlistId);

      expect(esra).toBeDefined();
      expect(typeof esra.esra).toBe("number");
      expect(esra.lastRankedGamePlayed).toBeTruthy();
      expect(kvPutSpy).toHaveBeenCalled();
      expect(getMatchSkillSpy).toHaveBeenCalledTimes(2);
    });

    it("returns 0 when skill data unavailable for all variants", async () => {
      const xuid = "xuid_1234567890123456";
      const playlistId = FetchablePlaylist.RANKED_ARENA;

      const kvGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      const kvPutSpy: MockInstance = vi.spyOn(env.APP_DATA, "put");
      const getPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");
      const getMatchSkillSpy = vi.spyOn(infiniteClient, "getMatchSkill");

      kvGetSpy.mockResolvedValueOnce(null);
      kvGetSpy.mockResolvedValueOnce(["mode1:v1"]);

      const matches = [
        aFakePlayerMatchHistoryWith({
          MatchId: "match-1",
          MatchInfo: {
            ...aFakePlayerMatchHistoryWith().MatchInfo,
            Playlist: { AssetKind: AssetKind.Playlist, AssetId: playlistId, VersionId: "v1" },
            UgcGameVariant: { AssetKind: AssetKind.UgcGameVariant, AssetId: "mode1", VersionId: "v1" },
            EndTime: new Date().toISOString(),
          },
        }),
      ];
      getPlayerMatchesSpy.mockResolvedValue(matches);

      getMatchSkillSpy.mockResolvedValue([
        {
          Id: `xuid(${xuid})`,
          ResultCode: 1,
          Result: {} as MatchSkill,
        },
      ]);

      const esra = await haloService.getPlayerEsra(xuid, playlistId);

      expect(esra.esra).toBe(0);
      expect(esra.lastRankedGamePlayed).toBeNull();
      expect(kvPutSpy).toHaveBeenCalled();
    });
  });

  describe("getPlayersEsras", () => {
    it("fetches ESRAs for multiple players", async () => {
      const xuids = ["xuid_1", "xuid_2", "xuid_3"];
      const playlistId = FetchablePlaylist.RANKED_ARENA;

      const getPlayerEsraSpy = vi.spyOn(haloService, "getPlayerEsra");
      getPlayerEsraSpy.mockResolvedValueOnce({ esra: 1400, lastRankedGamePlayed: "2026-02-15T18:30:45.000Z" });
      getPlayerEsraSpy.mockResolvedValueOnce({ esra: 1500, lastRankedGamePlayed: "2026-02-15T18:30:45.000Z" });
      getPlayerEsraSpy.mockResolvedValueOnce({ esra: 1600, lastRankedGamePlayed: "2026-02-15T18:30:45.000Z" });

      const esraMap = await haloService.getPlayersEsras(xuids, playlistId);

      expect(esraMap.size).toBe(3);
      expect(esraMap.get("xuid_1")).toEqual({ esra: 1400, lastRankedGamePlayed: "2026-02-15T18:30:45.000Z" });
      expect(esraMap.get("xuid_2")).toEqual({ esra: 1500, lastRankedGamePlayed: "2026-02-15T18:30:45.000Z" });
      expect(esraMap.get("xuid_3")).toEqual({ esra: 1600, lastRankedGamePlayed: "2026-02-15T18:30:45.000Z" });
      expect(getPlayerEsraSpy).toHaveBeenCalledTimes(3);
      expect(getPlayerEsraSpy).toHaveBeenCalledWith("xuid_1", playlistId);
      expect(getPlayerEsraSpy).toHaveBeenCalledWith("xuid_2", playlistId);
      expect(getPlayerEsraSpy).toHaveBeenCalledWith("xuid_3", playlistId);
    });

    it("returns empty map when no xuids provided", async () => {
      const esraMap = await haloService.getPlayersEsras([]);

      expect(esraMap.size).toBe(0);
    });

    it("handles players with 0 ESRA", async () => {
      const xuids = ["xuid_1", "xuid_2"];

      const getPlayerEsraSpy = vi.spyOn(haloService, "getPlayerEsra");
      getPlayerEsraSpy.mockResolvedValueOnce({ esra: 1400, lastRankedGamePlayed: "2026-02-15T18:30:45.000Z" });
      getPlayerEsraSpy.mockResolvedValueOnce({ esra: 0, lastRankedGamePlayed: null });

      const esraMap = await haloService.getPlayersEsras(xuids);

      expect(esraMap.size).toBe(2);
      expect(esraMap.get("xuid_1")).toEqual({ esra: 1400, lastRankedGamePlayed: "2026-02-15T18:30:45.000Z" });
      expect(esraMap.get("xuid_2")).toEqual({ esra: 0, lastRankedGamePlayed: null });
    });

    it("uses default RANKED_ARENA playlist when not specified", async () => {
      const xuids = ["xuid_1"];

      const getPlayerEsraSpy = vi.spyOn(haloService, "getPlayerEsra");
      getPlayerEsraSpy.mockResolvedValue({ esra: 1400, lastRankedGamePlayed: "2026-02-15T18:30:45.000Z" });

      await haloService.getPlayersEsras(xuids);

      expect(getPlayerEsraSpy).toHaveBeenCalledWith("xuid_1", FetchablePlaylist.RANKED_ARENA);
    });
  });

  describe("getMapThumbnailUrl()", () => {
    const assetId = "test-asset-id";
    const versionId = "test-version-id";

    it("bypasses cached failures when retrying a thumbnail lookup", async () => {
      await haloService.getMapThumbnailUrlStrict(assetId, versionId, { bypassCache: true });
      expect(infiniteClient.getSpecificAssetVersion.mock.calls).toContainEqual([
        AssetKind.Map,
        assetId,
        versionId,
        { cache: "no-store" },
      ]);
    });

    const createMapLinkFiles = (fileRelativePaths: string[]): Asset["Files"] => ({
      Prefix: "https://example.com/",
      FileRelativePaths: fileRelativePaths,
      PrefixEndpoint: {
        AuthorityId: "iUgcFiles",
        Path: "/ugcstorage/map/test/",
        QueryString: null,
        RetryPolicyId: "linearretry",
        TopicName: "",
        AcknowledgementTypeId: 0,
        AuthenticationLifetimeExtensionSupported: false,
        ClearanceAware: false,
      },
    });

    it("returns thumbnail URL when thumbnail file exists", async () => {
      const getSpecificAssetVersionSpy = vi.spyOn(infiniteClient, "getSpecificAssetVersion");
      getSpecificAssetVersionSpy.mockResolvedValue(
        aFakeMapAssetWith({
          Files: createMapLinkFiles(["images/thumbnail.png", "images/hero.png"]),
        }),
      );

      const result = await haloService.getMapThumbnailUrl(assetId, versionId);

      expect(result).toBe("https://example.com/images/thumbnail.png");
      expect(getSpecificAssetVersionSpy).toHaveBeenCalledOnce();
      expect(getSpecificAssetVersionSpy).toHaveBeenCalledWith(AssetKind.Map, assetId, versionId, {
        cf: {
          cacheTtlByStatus: { "200-299": 604800, 404: 86400, "500-599": 0 },
        },
      });
    });

    it("returns hero URL when thumbnail file does not exist but hero file exists", async () => {
      const getSpecificAssetVersionSpy = vi.spyOn(infiniteClient, "getSpecificAssetVersion");
      getSpecificAssetVersionSpy.mockResolvedValue(
        aFakeMapAssetWith({
          Files: createMapLinkFiles(["images/hero.png", "images/screenshot1.png"]),
        }),
      );

      const result = await haloService.getMapThumbnailUrl(assetId, versionId);

      expect(result).toBe("https://example.com/images/hero.png");
    });

    it("returns first file URL when neither thumbnail nor hero file exists", async () => {
      const getSpecificAssetVersionSpy = vi.spyOn(infiniteClient, "getSpecificAssetVersion");
      getSpecificAssetVersionSpy.mockResolvedValue(
        aFakeMapAssetWith({
          Files: createMapLinkFiles(["images/screenshot1.png", "images/screenshot2.png"]),
        }),
      );

      const result = await haloService.getMapThumbnailUrl(assetId, versionId);

      expect(result).toBe("https://example.com/images/screenshot1.png");
    });

    it("returns null when FileRelativePaths is empty", async () => {
      const getSpecificAssetVersionSpy = vi.spyOn(infiniteClient, "getSpecificAssetVersion");
      getSpecificAssetVersionSpy.mockResolvedValue(
        aFakeMapAssetWith({
          Files: createMapLinkFiles([]),
        }),
      );

      const result = await haloService.getMapThumbnailUrl(assetId, versionId);

      expect(result).toBeNull();
    });

    it("returns null and logs warning when API call fails", async () => {
      const error = new Error("API Error");
      const getSpecificAssetVersionSpy = vi.spyOn(infiniteClient, "getSpecificAssetVersion");
      getSpecificAssetVersionSpy.mockRejectedValue(error);

      const logWarnSpy = vi.spyOn(logService, "warn");

      const result = await haloService.getMapThumbnailUrl(assetId, versionId);

      expect(result).toBeNull();
      expect(logWarnSpy).toHaveBeenCalledOnce();
      expect(logWarnSpy).toHaveBeenCalledWith(
        error,
        new Map([["context", `Failed to fetch map thumbnail for assetId ${assetId}, versionId ${versionId}`]]),
      );
    });

    it("uses correct cache configuration for asset requests", async () => {
      const getSpecificAssetVersionSpy = vi.spyOn(infiniteClient, "getSpecificAssetVersion");
      getSpecificAssetVersionSpy.mockResolvedValue(
        aFakeMapAssetWith({
          Files: createMapLinkFiles(["images/thumbnail.png"]),
        }),
      );

      await haloService.getMapThumbnailUrl(assetId, versionId);

      expect(getSpecificAssetVersionSpy).toHaveBeenCalledWith(AssetKind.Map, assetId, versionId, {
        cf: {
          cacheTtlByStatus: {
            "200-299": 604800, // 1 week
            404: 86400, // 1 day
            "500-599": 0, // No cache on server errors
          },
        },
      });
    });

    it("prioritizes thumbnail over hero when both exist", async () => {
      const getSpecificAssetVersionSpy = vi.spyOn(infiniteClient, "getSpecificAssetVersion");
      getSpecificAssetVersionSpy.mockResolvedValue(
        aFakeMapAssetWith({
          Files: createMapLinkFiles(["images/hero.png", "images/thumbnail.png"]),
        }),
      );

      const result = await haloService.getMapThumbnailUrl(assetId, versionId);

      expect(result).toBe("https://example.com/images/thumbnail.png");
    });

    it("handles file paths with thumbnail substring in the name", async () => {
      const getSpecificAssetVersionSpy = vi.spyOn(infiniteClient, "getSpecificAssetVersion");
      getSpecificAssetVersionSpy.mockResolvedValue(
        aFakeMapAssetWith({
          Files: createMapLinkFiles(["images/map_thumbnail_large.jpg"]),
        }),
      );

      const result = await haloService.getMapThumbnailUrl(assetId, versionId);

      expect(result).toBe("https://example.com/images/map_thumbnail_large.jpg");
    });

    it("handles file paths with hero substring in the name", async () => {
      const getSpecificAssetVersionSpy = vi.spyOn(infiniteClient, "getSpecificAssetVersion");
      getSpecificAssetVersionSpy.mockResolvedValue(
        aFakeMapAssetWith({
          Files: createMapLinkFiles(["images/hero_image.png"]),
        }),
      );

      const result = await haloService.getMapThumbnailUrl(assetId, versionId);

      expect(result).toBe("https://example.com/images/hero_image.png");
    });
  });

  describe("validateDiscordAssociationsFromMatches()", () => {
    it("validates discord associations from matches and updates cache", async () => {
      const infiniteClientGetPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");
      const playerXuid = "1234567890123456";
      const gamertag = "Spartan117";
      const discordId = "discord123";

      const players: MatchPlayer[][] = [
        [
          {
            id: discordId,
            username: "discordUser",
            globalName: null,
            guildNickname: null,
          },
        ],
      ];

      const baseMatch = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      const basePlayer = Preconditions.checkExists(baseMatch.Players[0]);
      const matches: MatchStats[] = [
        {
          ...baseMatch,
          MatchId: "match1",
          Players: [
            {
              ...basePlayer,
              PlayerId: `xuid(${playerXuid})`,
            },
          ],
        },
      ];

      const playerXuidToGametag = new Map([[playerXuid, gamertag]]);

      vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({
          DiscordId: discordId,
          XboxId: playerXuid,
          GamesRetrievable: GamesRetrievable.UNKNOWN,
        }),
      ]);

      infiniteClient.getPlayerMatches.mockResolvedValue([
        {
          ...aFakePlayerMatchHistoryWith(),
          MatchId: "match1",
          MatchInfo: {
            ...aFakePlayerMatchHistoryWith().MatchInfo,
            StartTime: new Date().toISOString(),
          },
        },
      ]);

      // Mock fuzzy match dependencies to avoid side effects
      infiniteClient.getUsers.mockResolvedValue([]);

      const upsertSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

      await haloService.validateDiscordAssociationsFromMatches(players, matches, playerXuidToGametag);
      await haloService.updateDiscordAssociations();

      expect(infiniteClientGetPlayerMatchesSpy).toHaveBeenCalledWith(
        playerXuid,
        MatchType.All,
        undefined,
        undefined,
        expect.anything(),
      );

      expect(upsertSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            DiscordId: discordId,
            XboxId: playerXuid,
            GamesRetrievable: GamesRetrievable.YES,
          }),
        ]),
      );
    });

    it("invalidates discord associations when player is not found in matches", async () => {
      const playerXuid = "1234567890123456";
      const discordId = "discord123";

      const players: MatchPlayer[][] = [
        [
          {
            id: discordId,
            username: "discordUser",
            globalName: null,
            guildNickname: null,
          },
        ],
      ];

      const baseMatch = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      const basePlayer = Preconditions.checkExists(baseMatch.Players[0]);
      const matches: MatchStats[] = [
        {
          ...baseMatch,
          MatchId: "match1",
          Players: [
            {
              ...basePlayer,
              PlayerId: `xuid(${playerXuid})`,
            },
          ],
        },
      ];

      const playerXuidToGametag = new Map<string, string>();

      vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue([
        aFakeDiscordAssociationsRow({
          DiscordId: discordId,
          XboxId: playerXuid,
          GamesRetrievable: GamesRetrievable.YES,
        }),
      ]);

      infiniteClient.getPlayerMatches.mockResolvedValue([
        {
          ...aFakePlayerMatchHistoryWith(),
          MatchId: "match2", // Different match ID
          MatchInfo: {
            ...aFakePlayerMatchHistoryWith().MatchInfo,
            StartTime: new Date().toISOString(),
          },
        },
      ]);

      infiniteClient.getUsers.mockResolvedValue([]);

      const upsertSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

      await haloService.validateDiscordAssociationsFromMatches(players, matches, playerXuidToGametag);
      await haloService.updateDiscordAssociations();

      expect(upsertSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            DiscordId: discordId,
            XboxId: playerXuid,
            GamesRetrievable: GamesRetrievable.NO,
          }),
        ]),
      );
    });

    it("attempts to discover new associations via display name search", async () => {
      const infiniteClientGetPlayerMatchesSpy = vi.spyOn(infiniteClient, "getPlayerMatches");
      const playerXuid = "1234567890123456";
      const gamertag = "UniqueName";
      const discordId = "discord123";

      const players: MatchPlayer[][] = [
        [
          {
            id: discordId,
            username: "UniqueName", // Matches gamertag
            globalName: null,
            guildNickname: null,
          },
        ],
      ];

      const baseMatch = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      const basePlayer = Preconditions.checkExists(baseMatch.Players[0]);
      const matches: MatchStats[] = [
        {
          ...baseMatch,
          MatchId: "match1",
          Players: [
            {
              ...basePlayer,
              PlayerId: `xuid(${playerXuid})`,
            },
          ],
        },
      ];

      const playerXuidToGametag = new Map([[playerXuid, gamertag]]);

      // No existing associations
      vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue([]);

      infiniteClient.getPlayerMatches.mockResolvedValue([
        {
          ...aFakePlayerMatchHistoryWith(),
          MatchId: "match1",
          MatchInfo: {
            ...aFakePlayerMatchHistoryWith().MatchInfo,
            StartTime: new Date().toISOString(),
          },
        },
      ]);

      infiniteClient.getUsers.mockResolvedValue([]);

      const upsertSpy = vi.spyOn(databaseService, "upsertDiscordAssociations");

      await haloService.validateDiscordAssociationsFromMatches(players, matches, playerXuidToGametag);
      await haloService.updateDiscordAssociations();

      expect(infiniteClientGetPlayerMatchesSpy).toHaveBeenCalledWith(
        playerXuid,
        MatchType.All,
        undefined,
        undefined,
        expect.anything(),
      );

      expect(upsertSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            DiscordId: discordId,
            XboxId: playerXuid,
            AssociationReason: AssociationReason.USERNAME_SEARCH,
            GamesRetrievable: GamesRetrievable.YES,
          }),
        ]),
      );
    });
  });

  describe("getEnrichedMatchHistory - auto-grouping", () => {
    // Helper to customize existing match data for auto-grouping tests
    const createMatchStats = (
      matchId: string,
      players: { xuid: string; teamId: number }[],
      isMatchmaking: boolean,
    ): MatchStats => {
      // Clone an existing match and customize it
      const baseMatch = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
      const basePlayer = Preconditions.checkExists(baseMatch.Players[0]);

      return {
        ...baseMatch,
        MatchId: matchId,
        MatchInfo: {
          ...baseMatch.MatchInfo,
          Playlist: isMatchmaking
            ? { AssetKind: AssetKind.Prefab, AssetId: "test-playlist", VersionId: "test-playlist-version" }
            : null,
        },
        Teams: [],
        Players: players.map((p) => ({
          ...basePlayer,
          PlayerId: `xuid(${p.xuid})`,
          LastTeamId: p.teamId,
        })),
      };
    };

    beforeEach(() => {
      // Clear mock state from previous tests
      infiniteClient.getUser.mockClear();
      infiniteClient.getPlayerMatches.mockClear();
      infiniteClient.getMatchStats.mockClear();
      infiniteClient.getSpecificAssetVersion.mockClear();

      infiniteClient.getUser.mockResolvedValue({
        xuid: "test-xuid",
        gamertag: "TestPlayer",
        gamerpic: { small: "s.png", medium: "m.png", large: "l.png", xlarge: "xl.png" },
      });
      infiniteClient.getPlayerMatches.mockResolvedValue([]);
      infiniteClient.getMatchStats.mockImplementation(async (matchId) => {
        // Return a default match stats, will be overridden in individual tests
        return Promise.reject(new Error(`Match not found: ${matchId}`));
      });
      // eslint-disable-next-line @typescript-eslint/require-await
      infiniteClient.getSpecificAssetVersion.mockImplementation(async (assetKind, assetId, versionId) => {
        // Return fake assets for maps and modes
        if (assetKind === AssetKind.Map) {
          return aFakeMapAssetWith({ PublicName: "Test Map", AssetId: assetId, VersionId: versionId });
        }
        // For other asset kinds, return a minimal asset structure
        return {
          AssetId: assetId,
          VersionId: versionId,
          PublicName: "Test Asset",
        } as UgcGameVariantAsset;
      });
    });

    it("groups consecutive custom games with identical team rosters", async () => {
      const baseMatch = aFakePlayerMatchHistoryWith();
      const match1 = aFakePlayerMatchHistoryWith({
        MatchId: "match1",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match2 = aFakePlayerMatchHistoryWith({
        MatchId: "match2",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match3 = aFakePlayerMatchHistoryWith({
        MatchId: "match3",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });

      infiniteClient.getPlayerMatches.mockResolvedValue([match1, match2, match3]);

      const matchStats1 = createMatchStats(
        "match1",
        [
          { xuid: "1001", teamId: 0 },
          { xuid: "1002", teamId: 0 },
          { xuid: "2001", teamId: 1 },
          { xuid: "2002", teamId: 1 },
        ],
        false,
      );
      const matchStats2 = createMatchStats(
        "match2",
        [
          { xuid: "1001", teamId: 0 },
          { xuid: "1002", teamId: 0 },
          { xuid: "2001", teamId: 1 },
          { xuid: "2002", teamId: 1 },
        ],
        false,
      );
      const matchStats3 = createMatchStats(
        "match3",
        [
          { xuid: "1001", teamId: 0 },
          { xuid: "1002", teamId: 0 },
          { xuid: "2001", teamId: 1 },
          { xuid: "2002", teamId: 1 },
        ],
        false,
      );

      infiniteClient.getMatchStats.mockImplementation(async (matchId) => {
        const matchStatsMap: Record<string, MatchStats> = {
          match1: matchStats1,
          match2: matchStats2,
          match3: matchStats3,
        };
        return Promise.resolve(Preconditions.checkExists(matchStatsMap[matchId]));
      });

      const result = await haloService.getEnrichedMatchHistory("TestPlayer", "en-US", MatchType.All, 25);

      expect(result.suggestedGroupings).toEqual([["match1", "match2", "match3"]]);
    });

    it("does not group custom games with different team rosters", async () => {
      const baseMatch = aFakePlayerMatchHistoryWith();
      const match1 = aFakePlayerMatchHistoryWith({
        MatchId: "match1",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match2 = aFakePlayerMatchHistoryWith({
        MatchId: "match2",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });

      infiniteClient.getPlayerMatches.mockResolvedValue([match1, match2]);

      const matchStats1 = createMatchStats(
        "match1",
        [
          { xuid: "1001", teamId: 0 },
          { xuid: "1002", teamId: 0 },
          { xuid: "2001", teamId: 1 },
          { xuid: "2002", teamId: 1 },
        ],
        false,
      );
      const matchStats2 = createMatchStats(
        "match2",
        [
          { xuid: "1001", teamId: 0 },
          { xuid: "1003", teamId: 0 }, // Different player
          { xuid: "2001", teamId: 1 },
          { xuid: "2002", teamId: 1 },
        ],
        false,
      );

      infiniteClient.getMatchStats.mockImplementation(async (matchId) => {
        const matchStatsMap: Record<string, MatchStats> = {
          match1: matchStats1,
          match2: matchStats2,
        };
        return Promise.resolve(Preconditions.checkExists(matchStatsMap[matchId]));
      });

      const result = await haloService.getEnrichedMatchHistory("TestPlayer", "en-US", MatchType.All, 25);

      expect(result.suggestedGroupings).toEqual([]);
    });

    it("creates multiple separate groupings", async () => {
      const baseMatch = aFakePlayerMatchHistoryWith();
      const match1 = aFakePlayerMatchHistoryWith({
        MatchId: "match1",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match2 = aFakePlayerMatchHistoryWith({
        MatchId: "match2",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match3 = aFakePlayerMatchHistoryWith({
        MatchId: "match3",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match4 = aFakePlayerMatchHistoryWith({
        MatchId: "match4",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });

      infiniteClient.getPlayerMatches.mockResolvedValue([match1, match2, match3, match4]);

      const matchStats1 = createMatchStats("match1", [{ xuid: "1001", teamId: 0 }], false);
      const matchStats2 = createMatchStats("match2", [{ xuid: "1001", teamId: 0 }], false);
      const matchStats3 = createMatchStats("match3", [{ xuid: "2001", teamId: 0 }], false);
      const matchStats4 = createMatchStats("match4", [{ xuid: "2001", teamId: 0 }], false);

      infiniteClient.getMatchStats.mockImplementation(async (matchId) => {
        const matchStatsMap: Record<string, MatchStats> = {
          match1: matchStats1,
          match2: matchStats2,
          match3: matchStats3,
          match4: matchStats4,
        };
        return Promise.resolve(Preconditions.checkExists(matchStatsMap[matchId]));
      });

      const result = await haloService.getEnrichedMatchHistory("TestPlayer", "en-US", MatchType.All, 25);

      expect(result.suggestedGroupings).toEqual([
        ["match1", "match2"],
        ["match3", "match4"],
      ]);
    });

    it("excludes single-match groups", async () => {
      const baseMatch = aFakePlayerMatchHistoryWith();
      const match1 = aFakePlayerMatchHistoryWith({
        MatchId: "match1",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match2 = aFakePlayerMatchHistoryWith({
        MatchId: "match2",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match3 = aFakePlayerMatchHistoryWith({
        MatchId: "match3",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });

      infiniteClient.getPlayerMatches.mockResolvedValue([match1, match2, match3]);

      const matchStats1 = createMatchStats("match1", [{ xuid: "1001", teamId: 0 }], false);
      const matchStats2 = createMatchStats("match2", [{ xuid: "2001", teamId: 0 }], false);
      const matchStats3 = createMatchStats("match3", [{ xuid: "3001", teamId: 0 }], false);

      infiniteClient.getMatchStats.mockImplementation(async (matchId) => {
        const matchStatsMap: Record<string, MatchStats> = {
          match1: matchStats1,
          match2: matchStats2,
          match3: matchStats3,
        };
        return Promise.resolve(Preconditions.checkExists(matchStatsMap[matchId]));
      });

      const result = await haloService.getEnrichedMatchHistory("TestPlayer", "en-US", MatchType.All, 25);

      expect(result.suggestedGroupings).toEqual([]);
    });

    it("skips matchmaking games in grouping analysis", async () => {
      const baseMatch = aFakePlayerMatchHistoryWith();
      const match1 = aFakePlayerMatchHistoryWith({
        MatchId: "match1",
        MatchInfo: {
          ...baseMatch.MatchInfo,
          Playlist: {
            AssetKind: AssetKind.Prefab,
            AssetId: "ranked-playlist",
            VersionId: "v1",
          },
        },
      });
      const match2 = aFakePlayerMatchHistoryWith({
        MatchId: "match2",
        MatchInfo: {
          ...baseMatch.MatchInfo,
          Playlist: {
            AssetKind: AssetKind.Prefab,
            AssetId: "ranked-playlist",
            VersionId: "v1",
          },
        },
      });

      infiniteClient.getPlayerMatches.mockResolvedValue([match1, match2]);

      const matchStats1 = createMatchStats(
        "match1",
        [
          { xuid: "1001", teamId: 0 },
          { xuid: "2001", teamId: 1 },
        ],
        true,
      );
      const matchStats2 = createMatchStats(
        "match2",
        [
          { xuid: "1001", teamId: 0 },
          { xuid: "2001", teamId: 1 },
        ],
        true,
      );

      infiniteClient.getMatchStats.mockImplementation(async (matchId) => {
        const matchStatsMap: Record<string, MatchStats> = {
          match1: matchStats1,
          match2: matchStats2,
        };
        return Promise.resolve(Preconditions.checkExists(matchStatsMap[matchId]));
      });

      const result = await haloService.getEnrichedMatchHistory("TestPlayer", "en-US", MatchType.All, 25);

      expect(result.suggestedGroupings).toEqual([]);
    });

    it("handles mix of matchmaking and custom games", async () => {
      const baseMatch = aFakePlayerMatchHistoryWith();
      const match1 = aFakePlayerMatchHistoryWith({
        MatchId: "match1",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match2 = aFakePlayerMatchHistoryWith({
        MatchId: "match2",
        MatchInfo: {
          ...baseMatch.MatchInfo,
          Playlist: {
            AssetKind: AssetKind.Prefab,
            AssetId: "ranked-playlist",
            VersionId: "v1",
          },
        },
      });
      const match3 = aFakePlayerMatchHistoryWith({
        MatchId: "match3",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });

      infiniteClient.getPlayerMatches.mockResolvedValue([match1, match2, match3]);

      const matchStats1 = createMatchStats("match1", [{ xuid: "1001", teamId: 0 }], false);
      const matchStats2 = createMatchStats("match2", [{ xuid: "1001", teamId: 0 }], true);
      const matchStats3 = createMatchStats("match3", [{ xuid: "1001", teamId: 0 }], false);

      infiniteClient.getMatchStats.mockImplementation(async (matchId) => {
        const matchStatsMap: Record<string, MatchStats> = {
          match1: matchStats1,
          match2: matchStats2,
          match3: matchStats3,
        };
        return Promise.resolve(Preconditions.checkExists(matchStatsMap[matchId]));
      });

      const result = await haloService.getEnrichedMatchHistory("TestPlayer", "en-US", MatchType.All, 25);

      // match1 and match3 are not consecutive (match2 is matchmaking), so no grouping
      expect(result.suggestedGroupings).toEqual([]);
    });

    it("handles missing match details gracefully", async () => {
      const baseMatch = aFakePlayerMatchHistoryWith();
      const match1 = aFakePlayerMatchHistoryWith({
        MatchId: "match1",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match2 = aFakePlayerMatchHistoryWith({
        MatchId: "match2",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match3 = aFakePlayerMatchHistoryWith({
        MatchId: "match3",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });

      infiniteClient.getPlayerMatches.mockResolvedValue([match1, match2, match3]);

      const matchStats1 = createMatchStats("match1", [{ xuid: "1001", teamId: 0 }], false);
      const matchStats2 = createMatchStats("match2", [{ xuid: "2001", teamId: 0 }], false);
      const matchStats3 = createMatchStats("match3", [{ xuid: "1001", teamId: 0 }], false);

      // match2 has different rosters, should break the grouping
      infiniteClient.getMatchStats.mockImplementation(async (matchId) => {
        const matchStatsMap: Record<string, MatchStats> = {
          match1: matchStats1,
          match2: matchStats2,
          match3: matchStats3,
        };
        return matchStatsMap[matchId]
          ? Promise.resolve(Preconditions.checkExists(matchStatsMap[matchId]))
          : Promise.reject(new Error("Match not found"));
      });

      const result = await haloService.getEnrichedMatchHistory("TestPlayer", "en-US", MatchType.All, 25);

      // match1 and match3 are not consecutive due to different rosters in match2, so no grouping
      expect(result.suggestedGroupings).toEqual([]);
    });

    it("handles empty matches array", async () => {
      infiniteClient.getPlayerMatches.mockResolvedValue([]);

      const result = await haloService.getEnrichedMatchHistory("TestPlayer", "en-US", MatchType.All, 25);

      expect(result.matches).toEqual([]);
      expect(result.suggestedGroupings).toEqual([]);
    });

    it("groups matches with different team IDs but same rosters", async () => {
      const baseMatch = aFakePlayerMatchHistoryWith();
      const match1 = aFakePlayerMatchHistoryWith({
        MatchId: "match1",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match2 = aFakePlayerMatchHistoryWith({
        MatchId: "match2",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });

      infiniteClient.getPlayerMatches.mockResolvedValue([match1, match2]);

      // Same players, but team 3 and 5 instead of 0 and 1
      const matchStats1 = createMatchStats(
        "match1",
        [
          { xuid: "1001", teamId: 3 },
          { xuid: "1002", teamId: 3 },
          { xuid: "2001", teamId: 5 },
          { xuid: "2002", teamId: 5 },
        ],
        false,
      );
      const matchStats2 = createMatchStats(
        "match2",
        [
          { xuid: "1001", teamId: 3 },
          { xuid: "1002", teamId: 3 },
          { xuid: "2001", teamId: 5 },
          { xuid: "2002", teamId: 5 },
        ],
        false,
      );

      infiniteClient.getMatchStats.mockImplementation(async (matchId) => {
        const matchStatsMap: Record<string, MatchStats> = {
          match1: matchStats1,
          match2: matchStats2,
        };
        return Promise.resolve(Preconditions.checkExists(matchStatsMap[matchId]));
      });

      const result = await haloService.getEnrichedMatchHistory("TestPlayer", "en-US", MatchType.All, 25);

      expect(result.suggestedGroupings).toEqual([["match1", "match2"]]);
    });

    it("groups consecutive custom games when the same two rosters swap sides", async () => {
      const baseMatch = aFakePlayerMatchHistoryWith();
      const match1 = aFakePlayerMatchHistoryWith({
        MatchId: "match1",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match2 = aFakePlayerMatchHistoryWith({
        MatchId: "match2",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });

      infiniteClient.getPlayerMatches.mockResolvedValue([match1, match2]);

      const matchStats1 = createMatchStats(
        "match1",
        [
          { xuid: "1001", teamId: 0 },
          { xuid: "1002", teamId: 0 },
          { xuid: "2001", teamId: 1 },
          { xuid: "2002", teamId: 1 },
        ],
        false,
      );
      // Same two rosters as match1, but sides are swapped
      const matchStats2 = createMatchStats(
        "match2",
        [
          { xuid: "2001", teamId: 0 },
          { xuid: "2002", teamId: 0 },
          { xuid: "1001", teamId: 1 },
          { xuid: "1002", teamId: 1 },
        ],
        false,
      );

      infiniteClient.getMatchStats.mockImplementation(async (matchId) => {
        const matchStatsMap: Record<string, MatchStats> = {
          match1: matchStats1,
          match2: matchStats2,
        };
        return Promise.resolve(Preconditions.checkExists(matchStatsMap[matchId]));
      });

      const result = await haloService.getEnrichedMatchHistory("TestPlayer", "en-US", MatchType.All, 25);

      expect(result.suggestedGroupings).toEqual([["match1", "match2"]]);
    });

    it("does not group when team sizes differ", async () => {
      const baseMatch = aFakePlayerMatchHistoryWith();
      const match1 = aFakePlayerMatchHistoryWith({
        MatchId: "match1",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match2 = aFakePlayerMatchHistoryWith({
        MatchId: "match2",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });

      infiniteClient.getPlayerMatches.mockResolvedValue([match1, match2]);

      const matchStats1 = createMatchStats(
        "match1",
        [
          { xuid: "1001", teamId: 0 },
          { xuid: "1002", teamId: 0 },
          { xuid: "2001", teamId: 1 },
          { xuid: "2002", teamId: 1 },
        ],
        false,
      );
      const matchStats2 = createMatchStats(
        "match2",
        [
          { xuid: "1001", teamId: 0 },
          { xuid: "1002", teamId: 0 },
          { xuid: "1003", teamId: 0 }, // Extra player on team 0
          { xuid: "2001", teamId: 1 },
          { xuid: "2002", teamId: 1 },
        ],
        false,
      );

      infiniteClient.getMatchStats.mockImplementation(async (matchId) => {
        const matchStatsMap: Record<string, MatchStats> = {
          match1: matchStats1,
          match2: matchStats2,
        };
        return Promise.resolve(Preconditions.checkExists(matchStatsMap[matchId]));
      });

      const result = await haloService.getEnrichedMatchHistory("TestPlayer", "en-US", MatchType.All, 25);

      expect(result.suggestedGroupings).toEqual([]);
    });

    it("does not group when number of teams differ", async () => {
      const baseMatch = aFakePlayerMatchHistoryWith();
      const match1 = aFakePlayerMatchHistoryWith({
        MatchId: "match1",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });
      const match2 = aFakePlayerMatchHistoryWith({
        MatchId: "match2",
        MatchInfo: { ...baseMatch.MatchInfo, Playlist: null },
      });

      infiniteClient.getPlayerMatches.mockResolvedValue([match1, match2]);

      const matchStats1 = createMatchStats(
        "match1",
        [
          { xuid: "1001", teamId: 0 },
          { xuid: "2001", teamId: 1 },
        ],
        false,
      );
      const matchStats2 = createMatchStats(
        "match2",
        [
          { xuid: "1001", teamId: 0 },
          { xuid: "2001", teamId: 1 },
          { xuid: "3001", teamId: 2 }, // Third team
        ],
        false,
      );

      infiniteClient.getMatchStats.mockImplementation(async (matchId) => {
        const matchStatsMap: Record<string, MatchStats> = {
          match1: matchStats1,
          match2: matchStats2,
        };
        return Promise.resolve(Preconditions.checkExists(matchStatsMap[matchId]));
      });

      const result = await haloService.getEnrichedMatchHistory("TestPlayer", "en-US", MatchType.All, 25);

      expect(result.suggestedGroupings).toEqual([]);
    });
  });
});

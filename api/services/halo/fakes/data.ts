import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  HaloInfiniteClient,
  MapAsset,
  MatchStats,
  PlayerMatchHistory,
  PlaylistAsset,
  MapModePairAsset,
  ResultContainer,
  MatchSkill,
  ServiceRecord,
} from "halo-infinite-api";
import { MatchOutcome } from "halo-infinite-api";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import type { HaloService } from "../halo";
import type { SeriesData, MatchHistoryEntry } from "../types";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function readMatchStats(filename: string): Promise<[string, MatchStats]> {
  try {
    const fileContents = await readFile(path.join(__dirname, "data", filename), "utf-8");
    const matchStats = JSON.parse(fileContents) as MatchStats;
    return [matchStats.MatchId, matchStats];
  } catch (error) {
    console.error(`Failed to read match stats from ${filename}: ${error as Error}`);
    throw error;
  }
}

async function readPlayerMatches(): Promise<PlayerMatchHistory[]> {
  try {
    const fileContents = await readFile(path.join(__dirname, "data", "player-matches.json"), "utf-8");
    return JSON.parse(fileContents) as PlayerMatchHistory[];
  } catch (error) {
    console.error(`Failed to read player matches: ${error as Error}`);
    throw error;
  }
}

async function readPlayerMatchHistory(): Promise<PlayerMatchHistory[]> {
  try {
    const fileContents = await readFile(path.join(__dirname, "data", "player-match-history.json"), "utf-8");
    return JSON.parse(fileContents) as PlayerMatchHistory[];
  } catch (error) {
    console.error(`Failed to read player match history: ${error as Error}`);
    throw error;
  }
}

async function readAssetVersion(): Promise<MapAsset> {
  try {
    const fileContents = await readFile(path.join(__dirname, "data", "asset-version.json"), "utf-8");
    return JSON.parse(fileContents) as MapAsset;
  } catch (error) {
    console.error(`Failed to read asset version: ${error as Error}`);
    throw error;
  }
}

async function readMedalsMetadata(): ReturnType<HaloInfiniteClient["getMedalsMetadataFile"]> {
  try {
    const fileContents = await readFile(path.join(__dirname, "data", "medals-metadata.json"), "utf-8");
    return JSON.parse(fileContents) as Awaited<ReturnType<HaloInfiniteClient["getMedalsMetadataFile"]>>;
  } catch (error) {
    console.error(`Failed to read medals metadata: ${error as Error}`);
    throw error;
  }
}

async function readPlaylist(playlistId: string): Promise<ReturnType<HaloInfiniteClient["getPlaylist"]>> {
  try {
    const fileContents = await readFile(path.join(__dirname, "data", `playlist-${playlistId}.json`), "utf-8");
    return JSON.parse(fileContents) as Awaited<ReturnType<HaloInfiniteClient["getPlaylist"]>>;
  } catch (error) {
    console.error(`Failed to read playlist ${playlistId}: ${error as Error}`);
    throw error;
  }
}

async function readPlaylistAssetVersion(playlistId: string): Promise<PlaylistAsset> {
  try {
    const fileContents = await readFile(
      path.join(__dirname, "data", `playlist-asset-version-${playlistId}.json`),
      "utf-8",
    );
    return JSON.parse(fileContents) as PlaylistAsset;
  } catch (error) {
    console.error(`Failed to read playlist asset version ${playlistId}: ${error as Error}`);
    throw error;
  }
}

async function readMapModePairAssetVersion(assetId: string): Promise<MapModePairAsset> {
  try {
    const fileContents = await readFile(path.join(__dirname, "data", `map-mode-pair-${assetId}.json`), "utf-8");
    return JSON.parse(fileContents) as MapModePairAsset;
  } catch (error) {
    console.error(`Failed to read map mode pair asset version ${assetId}: ${error as Error}`);
    throw error;
  }
}

async function readMatchSkill(): Promise<ResultContainer<MatchSkill>[]> {
  try {
    const fileContents = await readFile(path.join(__dirname, "data", "match-skill.json"), "utf-8");
    const data = JSON.parse(fileContents) as { Value: ResultContainer<MatchSkill>[] };
    return data.Value;
  } catch (error) {
    console.error(`Failed to read match skill: ${error as Error}`);
    throw error;
  }
}

async function readServiceRecord(): Promise<ServiceRecord> {
  try {
    const fileContents = await readFile(path.join(__dirname, "data", "service-record.json"), "utf-8");
    return JSON.parse(fileContents) as ServiceRecord;
  } catch (error) {
    console.error(`Failed to read service record: ${error as Error}`);
    throw error;
  }
}

// Private data storage - not exported
const matchStats = new Map<string, MatchStats>(
  await Promise.all([
    readMatchStats("ctf.json"),
    readMatchStats("koth.json"),
    readMatchStats("land-grab.json"),
    readMatchStats("oddball.json"),
    readMatchStats("slayer.json"),
    readMatchStats("strongholds.json"),
    readMatchStats("total-control.json"),
    readMatchStats("vip.json"),
  ]),
);

const playerMatches = await readPlayerMatches();

const playerMatchHistory = await readPlayerMatchHistory();

const assetVersion = await readAssetVersion();

const playerXuidsToGametags = new Map([
  ["0100000000000000", "gamertag01"],
  ["0200000000000000", "gamertag02"],
  ["0300000000000000", "gamertag03"],
  ["0400000000000000", "gamertag04"],
  ["0500000000000000", "gamertag05"],
  ["0600000000000000", "gamertag06"],
  ["0700000000000000", "gamertag07"],
  ["0800000000000000", "gamertag08"],
  ["0900000000000000", "gamertag09"],
  ["1000000000000000", "gamertag10"],
  ["1100000000000000", "gamertag11"],
  ["1200000000000000", "gamertag12"],
  ["1300000000000000", "gamertag13"],
  ["1400000000000000", "gamertag14"],
  ["1500000000000000", "gamertag15"],
  ["1600000000000000", "gamertag16"],
]);

const medalsMetadata = await readMedalsMetadata();

const playlistRankedArena = await readPlaylist("edfef3ac-9cbe-4fa2-b949-8f29deafd483");

const playlistAssetVersionRankedArena = await readPlaylistAssetVersion("edfef3ac-9cbe-4fa2-b949-8f29deafd483");

const mapModePairKothLiveFire = await readMapModePairAssetVersion("91957e4b-b5e4-4a11-ac69-dce934fa7002");

const mapModePairSlayerLiveFire = await readMapModePairAssetVersion("be1c791b-fbae-4e8d-aeee-9f48df6fee9d");

const mapModePairCtfAquarius = await readMapModePairAssetVersion("2bb084c2-a047-4fe9-9023-4100cbe6860d");

const matchSkillData = await readMatchSkill();

const serviceRecord = await readServiceRecord();

const neatQueueSeriesData: SeriesData = {
  startDateTime: new Date("2024-11-26T06:30:00.000Z"),
  endDateTime: new Date("2024-11-26T11:30:00.000Z"),
  teams: [
    [
      {
        id: "000000000000000001",
        username: "discord_user_01",
        globalName: "DiscordUser01",
        guildNickname: null,
      },
      {
        id: "000000000000000002",
        username: "discord_user_02",
        globalName: "DiscordUser02",
        guildNickname: null,
      },
      {
        id: "000000000000000003",
        username: "discord_user_03",
        globalName: null,
        guildNickname: null,
      },
      {
        id: "000000000000000004",
        username: "not_discord_user_04",
        globalName: "gamertag0000000000004",
        guildNickname: null,
      },
    ],
    [
      {
        id: "000000000000000005",
        username: "discord_user_05",
        globalName: "DiscordUser05",
        guildNickname: null,
      },
      {
        id: "000000000000000006",
        username: "discord_user_06",
        globalName: null,
        guildNickname: null,
      },
      {
        id: "000000000000000007",
        username: "discord_user_07",
        globalName: "DiscordUser07",
        guildNickname: null,
      },
      {
        id: "000000000000000008",
        username: "discord_user_08",
        globalName: "DiscordUser08",
        guildNickname: null,
      },
    ],
  ],
};

const rankedArenaCsrsData: Awaited<ReturnType<HaloService["getRankedArenaCsrs"]>> = new Map([
  [
    "0000000000001",
    {
      Current: {
        Value: 1451,
        MeasurementMatchesRemaining: 0,
        Tier: "Diamond",
        TierStart: 1450,
        SubTier: 5,
        NextTier: "Onyx",
        NextTierStart: 1500,
        NextSubTier: 0,
        InitialMeasurementMatches: 5,
        DemotionProtectionMatchesRemaining: 0,
        InitialDemotionProtectionMatches: 3,
      },
      SeasonMax: {
        Value: 1482,
        MeasurementMatchesRemaining: 0,
        Tier: "Diamond",
        TierStart: 1450,
        SubTier: 5,
        NextTier: "Onyx",
        NextTierStart: 1500,
        NextSubTier: 0,
        InitialMeasurementMatches: 5,
        DemotionProtectionMatchesRemaining: 0,
        InitialDemotionProtectionMatches: 3,
      },
      AllTimeMax: {
        Value: 1565,
        MeasurementMatchesRemaining: 0,
        Tier: "Onyx",
        TierStart: 1500,
        SubTier: 0,
        NextTier: "Onyx",
        NextTierStart: 1500,
        NextSubTier: 0,
        InitialMeasurementMatches: 5,
        DemotionProtectionMatchesRemaining: 0,
        InitialDemotionProtectionMatches: 3,
      },
    },
  ],
]);

// Getter functions that return clones to enforce immutability
export function getMatchStats(matchId: string): MatchStats | undefined {
  const match = matchStats.get(matchId);
  return match ? structuredClone(match) : undefined;
}

// Builds a synthetic 2-team match from the CTF fixture with a fully controlled roster/outcome per
// team, for tests that need to construct a series where a team swaps sides between matches.
export function aMatchWithSwappableRosters(overrides: {
  matchId: string;
  startTime: string;
  mapAssetId: string;
  team0PlayerIds: string[];
  team1PlayerIds: string[];
  team0Outcome: number;
  team1Outcome: number;
}): MatchStats {
  const baseMatch = Preconditions.checkExists(getMatchStats("d81554d7-ddfe-44da-a6cb-000000000ctf"));
  const basePlayer = Preconditions.checkExists(baseMatch.Players[0]);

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

export function aMatchWithRosterScores(overrides: {
  matchId: string;
  startTime: string;
  team0PlayerIds: string[];
  team1PlayerIds: string[];
  team0Score: number;
  team1Score: number;
  team0RoundsWon?: number;
  team1RoundsWon?: number;
  gameVariantCategory?: MatchStats["MatchInfo"]["GameVariantCategory"];
}): MatchStats {
  const match = aMatchWithSwappableRosters({
    matchId: overrides.matchId,
    startTime: overrides.startTime,
    mapAssetId: "score-ordering-test-map",
    team0PlayerIds: overrides.team0PlayerIds,
    team1PlayerIds: overrides.team1PlayerIds,
    team0Outcome: MatchOutcome.Tie,
    team1Outcome: MatchOutcome.Tie,
  });
  return {
    ...match,
    MatchInfo: {
      ...match.MatchInfo,
      GameVariantCategory: overrides.gameVariantCategory ?? match.MatchInfo.GameVariantCategory,
    },
    Teams: match.Teams.map((team) => ({
      ...team,
      Stats: {
        ...team.Stats,
        CoreStats: {
          ...team.Stats.CoreStats,
          Score: team.TeamId === 0 ? overrides.team0Score : overrides.team1Score,
          RoundsWon:
            team.TeamId === 0
              ? (overrides.team0RoundsWon ?? team.Stats.CoreStats.RoundsWon)
              : (overrides.team1RoundsWon ?? team.Stats.CoreStats.RoundsWon),
        },
      },
    })),
  };
}

export function getPlayerMatches(): PlayerMatchHistory[] {
  return structuredClone(playerMatches);
}

export function getPlayerMatchHistory(): PlayerMatchHistory[] {
  return structuredClone(playerMatchHistory);
}

export function getAssetVersion(): MapAsset {
  return structuredClone(assetVersion);
}

export function getPlayerXuidsToGametags(): Map<string, string> {
  return new Map(playerXuidsToGametags);
}

export function getMedalsMetadata(): Awaited<ReturnType<HaloInfiniteClient["getMedalsMetadataFile"]>> {
  return structuredClone(medalsMetadata);
}

export function getPlaylistRankedArena(): Awaited<ReturnType<HaloInfiniteClient["getPlaylist"]>> {
  return structuredClone(playlistRankedArena);
}

export function getPlaylistAssetVersionRankedArena(): PlaylistAsset {
  return structuredClone(playlistAssetVersionRankedArena);
}

export function getMapModePairKothLiveFire(): MapModePairAsset {
  return structuredClone(mapModePairKothLiveFire);
}

export function getMapModePairSlayerLiveFire(): MapModePairAsset {
  return structuredClone(mapModePairSlayerLiveFire);
}

export function getMapModePairCtfAquarius(): MapModePairAsset {
  return structuredClone(mapModePairCtfAquarius);
}

export function getMatchSkillData(): ResultContainer<MatchSkill>[] {
  return structuredClone(matchSkillData);
}

export function getServiceRecord(): ServiceRecord {
  return structuredClone(serviceRecord);
}

export function getNeatQueueSeriesData(): SeriesData {
  return structuredClone(neatQueueSeriesData);
}

export function getRankedArenaCsrsData(): Awaited<ReturnType<HaloService["getRankedArenaCsrs"]>> {
  // For Map, we need to clone the entries
  const clonedMap = new Map<string, typeof rankedArenaCsrsData extends Map<string, infer V> ? V : never>();
  for (const [key, value] of rankedArenaCsrsData.entries()) {
    clonedMap.set(key, structuredClone(value));
  }
  return clonedMap;
}

// Helper functions that create fake objects with overrides
export function aFakePlayerMatchHistoryWith(overrides?: Partial<PlayerMatchHistory>): PlayerMatchHistory {
  const baseMatch = Preconditions.checkExists(playerMatchHistory[0]);
  return {
    ...structuredClone(baseMatch),
    ...overrides,
  };
}

export function aFakeMatchHistoryEntryWith(overrides?: Partial<MatchHistoryEntry>): MatchHistoryEntry {
  const baseMatch = Preconditions.checkExists(playerMatchHistory[0]);
  return {
    matchId: baseMatch.MatchId,
    startTime: baseMatch.MatchInfo.StartTime,
    endTime: baseMatch.MatchInfo.EndTime,
    endTimeIso: baseMatch.MatchInfo.EndTime,
    duration: baseMatch.MatchInfo.Duration,
    mapName: "Live Fire",
    modeName: "Slayer",
    outcome: "Win",
    resultString: "Win - 50:49",
    isMatchmaking: baseMatch.MatchInfo.Playlist != null,
    teams: [
      ["Player1", "Player2", "Player3", "Player4"],
      ["Player5", "Player6", "Player7", "Player8"],
    ],
    mapThumbnailUrl: "data:,",
    ...overrides,
  };
}

export function aFakeServiceRecordWith(overrides?: Partial<ServiceRecord>): ServiceRecord {
  return {
    ...structuredClone(serviceRecord),
    ...overrides,
  };
}

export function aFakeMapAssetWith(overrides?: Partial<MapAsset>): MapAsset {
  return {
    ...structuredClone(assetVersion),
    ...overrides,
  };
}

export function aFakeMapModePairAssetWith(overrides?: {
  readonly mapLinkFiles?: {
    readonly Prefix: string;
    readonly FileRelativePaths: string[];
    readonly PrefixEndpoint: {
      readonly AuthorityId: string;
      readonly Path: string;
      readonly QueryString: string | null;
      readonly RetryPolicyId: string;
      readonly TopicName: string;
      readonly AcknowledgementTypeId: number;
      readonly AuthenticationLifetimeExtensionSupported: boolean;
      readonly ClearanceAware: boolean;
    };
  };
}): MapModePairAsset {
  return {
    AssetId: "test-asset-id",
    VersionId: "test-version-id",
    PublicName: "Test Map Mode Pair",
    Description: "Test description",
    Files: {
      Prefix: "https://example.com/ugcgamevariant/",
      FileRelativePaths: ["images/hero.png", "images/thumbnail.png"],
      PrefixEndpoint: {
        AuthorityId: "iUgcFiles",
        Path: "/ugcstorage/ugcgamevariant/test/",
        QueryString: null,
        RetryPolicyId: "linearretry",
        TopicName: "",
        AcknowledgementTypeId: 0,
        AuthenticationLifetimeExtensionSupported: false,
        ClearanceAware: false,
      },
    },
    MapLink: {
      Tags: [],
      AssetId: "map-asset-id",
      VersionId: "map-version-id",
      PublicName: "Test Map",
      Description: "Test map description",
      Files: overrides?.mapLinkFiles ?? {
        Prefix: "https://example.com/",
        FileRelativePaths: ["images/thumbnail.png", "images/hero.png"],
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
      },
      Contributors: [],
      AssetHome: 1,
      AssetStats: {
        PlaysRecent: 0,
        PlaysAllTime: 0,
        Favorites: 0,
        Likes: 0,
        Bookmarks: 0,
        ParentAssetCount: 0,
        AverageRating: 0,
        NumberOfRatings: 0,
      },
      InspectionResult: 0,
      CloneBehavior: 0,
      Order: 0,
      PublishedDate: {
        ISO8601Date: "2024-01-01T00:00:00Z",
      },
      VersionNumber: 1,
      Admin: "xuid(0)",
    },
    UgcGameVariantLink: {
      Tags: [],
      AssetId: "engine-variant-id",
      VersionId: "engine-version-id",
      PublicName: "Test Game Variant",
      Description: "Test game variant",
      Files: {
        Prefix: "https://example.com/enginegamevariant/",
        FileRelativePaths: [],
        PrefixEndpoint: {
          AuthorityId: "iUgcFiles",
          Path: "/ugcstorage/enginegamevariant/test/",
          QueryString: null,
          RetryPolicyId: "linearretry",
          TopicName: "",
          AcknowledgementTypeId: 0,
          AuthenticationLifetimeExtensionSupported: false,
          ClearanceAware: false,
        },
      },
      Contributors: [],
      AssetHome: 1,
      AssetStats: {
        PlaysRecent: 0,
        PlaysAllTime: 0,
        Favorites: 0,
        Likes: 0,
        Bookmarks: 0,
        ParentAssetCount: 0,
        AverageRating: 0,
        NumberOfRatings: 0,
      },
      InspectionResult: 50,
      CloneBehavior: 1,
      Order: 0,
      PublishedDate: {
        ISO8601Date: "2024-01-01T00:00:00Z",
      },
      VersionNumber: 1,
      Admin: "aaid(test)",
    },
    Contributors: [],
    AssetHome: 1,
    AssetStats: {
      PlaysRecent: 0,
      PlaysAllTime: 0,
      Favorites: 0,
      Likes: 0,
      Bookmarks: 0,
      ParentAssetCount: 0,
      AverageRating: 0,
      NumberOfRatings: 0,
    },
    InspectionResult: 0,
    CloneBehavior: 0,
    Order: 0,
    PublishedDate: {
      ISO8601Date: "2024-01-01T00:00:00Z",
    },
    VersionNumber: 1,
    Admin: "xuid(0)",
    Tags: [],
    CustomData: {
      KeyValues: {},
      HasNodeGraph: false,
    },
  };
}

import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import type {
  CondensedMatchHistoryEntry,
  CondensedMatchHistoryPage,
} from "@guilty-spark/shared/contracts/individual-tracker/match-history";
import type {
  TrackerProfile,
  TrackerProfileResponse,
  UpdateTrackerProfileRequest,
} from "@guilty-spark/shared/contracts/individual-tracker/profile";
import type { SearchEsra } from "@guilty-spark/shared/contracts/individual-tracker/search-esra";
import type {
  StartTrackerRequest,
  StartTrackerResponse,
  Tracker,
  NeatQueueTracker,
  UserTracker,
  TrackerResponse,
  TrackersResponse,
} from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import type { FollowNeatQueueRequest } from "@guilty-spark/shared/contracts/individual-tracker/follow";
import type { ActiveSeriesSummary } from "@guilty-spark/shared/contracts/neatqueue/active-series";
import { MAP_GENERATOR_SLAYER_ONLY_PLAYLISTS } from "@guilty-spark/shared/contracts/individual-tracker/map-generation";
import type {
  EditSeriesRequest,
  CondensedMatchHistoryRequest,
  GenerateMapsRequest,
  IndividualTrackerConnection,
  IndividualTrackerService,
  PreparedMatchHistoryEntry,
  PreparedMatchHistoryPage,
  StartSeriesRequest,
  StartSeriesResponse,
  TrackerListResponse,
  TrackerSearchResult,
  TrackerStatusResponse,
} from "../types";
import { prepareCondensedMatchHistory } from "../prepare-condensed-match-history";

const HCS_MODE_SEQUENCE = [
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
] as const;

interface FakeTrackerOverrides {
  readonly trackerId?: string;
  readonly gamertag?: string;
  readonly xuid?: string;
  readonly status?: Tracker["status"];
  readonly isLive?: boolean;
  readonly state?: UserTracker["state"];
}

export function aFakeTrackerWith(overrides: FakeTrackerOverrides = {}): UserTracker {
  const trackerId = overrides.trackerId ?? "fake-tracker-id";
  const gamertag = overrides.gamertag ?? "Fake Spartan";
  const xuid = overrides.xuid ?? "2533274800000001";
  const status = overrides.status ?? "active";
  return {
    type: "user",
    trackerId,
    gamertag,
    xuid,
    status,
    isLive: overrides.isLive ?? true,
    state: overrides.state ?? {
      userId: "fake-user-id",
      trackerId,
      xuid,
      gamertag,
      status,
      startTime: "2100-01-01T00:00:00.000Z",
      lastUpdateTime: "2100-01-01T00:00:00.000Z",
      idleTimeoutHours: 1,
      hasActiveSeries: false,
    },
  };
}

export function aFakeNeatQueueTrackerWith(overrides: Partial<NeatQueueTracker> = {}): NeatQueueTracker {
  const trackerId = overrides.trackerId ?? "neatqueue-tracker";
  return {
    type: "neatqueue",
    trackerId,
    title: "Test server",
    subtitle: "Queue #1",
    guildIconUrl: null,
    source: { guildId: "guild-1", queueNumber: 1, startedAt: "2100-01-01T00:00:00.000Z" },
    status: "active",
    isLive: false,
    state: {
      userId: "fake-user-id",
      trackerId,
      status: "active",
      startTime: "2100-01-01T00:00:00.000Z",
      lastUpdateTime: "2100-01-01T00:00:00.000Z",
      idleTimeoutHours: 1,
      hasActiveSeries: true,
    },
    ...overrides,
  };
}

export function aFakeActiveSeriesSummaryWith(overrides: Partial<ActiveSeriesSummary> = {}): ActiveSeriesSummary {
  return {
    guildId: "guild-1",
    queueNumber: 1,
    title: "Test server",
    subtitle: "Queue #1",
    guildIconUrl: null,
    startedAt: "2100-01-01T00:00:00.000Z",
    trackerStartedAt: "2100-01-01T00:00:00.000Z",
    teams: [],
    ...overrides,
  };
}

interface FakeProfileOverrides {
  readonly profileId?: string;
  readonly activeIdentityId?: string | null;
  readonly name?: string;
}

export function aFakeTrackerProfileWith(overrides: FakeProfileOverrides = {}): TrackerProfile {
  return {
    profileId: overrides.profileId ?? "fake-profile-id",
    activeIdentityId: overrides.activeIdentityId ?? null,
    name: overrides.name ?? "Fake Profile",
  };
}

export function aFakeTrackerSearchResultWith(overrides: Partial<TrackerSearchResult> = {}): TrackerSearchResult {
  return {
    gamertag: overrides.gamertag ?? "Fake Spartan",
    xuid: overrides.xuid ?? "2533274800000001",
    rankLabel: "Gold 5",
    csrLabel: "1200",
    currentRankTier: "Gold",
    currentRankSubTier: 5,
    currentRankMeasurementMatchesRemaining: null,
    currentRankInitialMeasurementMatches: null,
    allTimePeakRankLabel: "Platinum 1",
    allTimePeakCsrLabel: "1300",
    allTimePeakRankTier: "Platinum",
    allTimePeakRankSubTier: 1,
    seasonPeakCsrLabel: "1250",
    seasonPeakRankTier: "Gold",
    seasonPeakRankSubTier: 6,
    matchmadeMatchCount: 20,
    customMatchCount: 8,
    ...overrides,
  };
}

export function aFakeCondensedMatchHistoryEntryWith(
  overrides: Partial<CondensedMatchHistoryEntry> = {},
): CondensedMatchHistoryEntry {
  return {
    matchId: "history-match-1",
    startTimeIso: "2026-01-02T01:00:00.000Z",
    endTimeIso: "2026-01-02T01:10:00.000Z",
    durationIso: "PT10M",
    mapAssetId: "map-asset-1",
    mapVersionId: "map-version-1",
    modeAssetId: "mode-asset-1",
    modeVersionId: "mode-version-1",
    gameVariantCategory: 6,
    mapName: "Live Fire",
    modeName: "Slayer",
    mapThumbnailUrl: "data:,",
    outcome: "Win",
    isMatchmaking: false,
    matchmakingPlaylist: null,
    category: "custom",
    teams: [["Player One"], ["Player Two"]],
    teamRosterSignature: "roster-1",
    teamCount: 2,
    score: { scores: [50, 42], roundsWon: null },
    trackedPlayerSummary: { kills: 10, deaths: 7, assists: 4, damageDealt: 4200, damageTaken: 3900 },
    highlightContribution: {
      kills: 10,
      deaths: 7,
      assists: 4,
      damageDealt: 4200,
      damageTaken: 3900,
      headshotKills: 5,
      shotsFired: 100,
      shotsHit: 50,
      totalLifeSeconds: 240,
      totalSpawns: 8,
      totalLifeSpawns: 8,
    },
    ...overrides,
  };
}

export function aFakePreparedMatchHistoryEntryWith(
  overrides: Partial<CondensedMatchHistoryEntry> = {},
): PreparedMatchHistoryEntry {
  const page = prepareCondensedMatchHistory({
    matches: [aFakeCondensedMatchHistoryEntryWith(overrides)],
    suggestedGroupings: [],
  });
  return Preconditions.checkExists(page.matches[0], "Expected prepared match history entry");
}

interface FakeIndividualTrackerServiceOptions {
  readonly profile: TrackerProfile;
  readonly trackers: readonly Tracker[];
  readonly activeSeries: readonly ActiveSeriesSummary[];
  readonly searchResult: TrackerSearchResult | null;
  readonly searchResults: readonly TrackerSearchResult[];
  readonly condensedMatchHistory: CondensedMatchHistoryPage;
  readonly searchEsra: SearchEsra;
}

export interface FakeIndividualTrackerServiceFactoryOpts {
  readonly profile?: TrackerProfile;
  readonly trackers?: readonly Tracker[];
  readonly activeSeries?: readonly ActiveSeriesSummary[];
  readonly searchResult?: TrackerSearchResult | null;
  readonly searchResults?: readonly TrackerSearchResult[];
  readonly condensedMatchHistory?: CondensedMatchHistoryPage;
  readonly searchEsra?: SearchEsra;
}

export class FakeIndividualTrackerService implements IndividualTrackerService {
  private profile: TrackerProfile;
  private trackers: Tracker[];
  private readonly activeSeries: readonly ActiveSeriesSummary[];
  private readonly searchResult: TrackerSearchResult | null;
  private readonly searchResults: readonly TrackerSearchResult[] | null;
  private readonly condensedMatchHistory: CondensedMatchHistoryPage;
  private readonly searchEsra: SearchEsra;

  public constructor(options?: Partial<FakeIndividualTrackerServiceOptions>) {
    this.profile = options?.profile ?? aFakeTrackerProfileWith();
    this.trackers = [...(options?.trackers ?? [aFakeTrackerWith()])];
    this.activeSeries = options?.activeSeries ?? [aFakeActiveSeriesSummaryWith()];
    this.searchResult = options?.searchResult !== undefined ? options.searchResult : aFakeTrackerSearchResultWith();
    this.searchResults = options?.searchResults ?? null;
    this.condensedMatchHistory = options?.condensedMatchHistory ?? {
      matches: [aFakeCondensedMatchHistoryEntryWith()],
      suggestedGroupings: [],
    };
    this.searchEsra = options?.searchEsra ?? { esra: null, lastRankedGamePlayed: null };
  }

  public async getProfile(): Promise<TrackerProfileResponse> {
    await Promise.resolve();
    return { profile: this.profile };
  }

  public async updateProfile(req: UpdateTrackerProfileRequest): Promise<TrackerProfileResponse> {
    await Promise.resolve();
    this.profile = {
      ...this.profile,
      ...(req.name !== undefined ? { name: req.name } : {}),
      ...(req.activeIdentityId !== undefined ? { activeIdentityId: req.activeIdentityId } : {}),
    };
    return { profile: this.profile };
  }

  public async listTrackers(): Promise<TrackersResponse> {
    await Promise.resolve();
    return { trackers: [...this.trackers] };
  }

  public async listActiveNeatQueueSeries(): Promise<readonly ActiveSeriesSummary[]> {
    await Promise.resolve();
    return this.activeSeries;
  }

  public async followNeatQueueSeries(request: FollowNeatQueueRequest): Promise<string> {
    await Promise.resolve();
    const series = this.activeSeries.find(
      (candidate) =>
        candidate.guildId === request.guildId &&
        candidate.queueNumber === request.queueNumber &&
        candidate.trackerStartedAt === request.trackerStartedAt,
    );
    if (series == null) {
      throw new Error("NeatQueue series is no longer available");
    }
    const existing = this.trackers.find(
      (tracker): tracker is NeatQueueTracker =>
        tracker.type === "neatqueue" &&
        tracker.source.guildId === series.guildId &&
        tracker.source.queueNumber === series.queueNumber &&
        tracker.source.startedAt === series.trackerStartedAt,
    );
    if (existing != null) {
      return existing.trackerId;
    }

    const trackerId = `neatqueue-${series.guildId}-${series.queueNumber.toString()}-${encodeURIComponent(series.trackerStartedAt)}`;
    this.trackers = [
      ...this.trackers,
      aFakeNeatQueueTrackerWith({
        trackerId,
        title: series.title,
        subtitle: series.subtitle,
        guildIconUrl: series.guildIconUrl,
        source: {
          guildId: series.guildId,
          queueNumber: series.queueNumber,
          startedAt: series.trackerStartedAt,
        },
        isLive: false,
      }),
    ];
    return trackerId;
  }

  public async selectNeatQueueSource(trackerId: string): Promise<void> {
    await Promise.resolve();
    if (!this.trackers.some((tracker) => tracker.type === "neatqueue" && tracker.trackerId === trackerId)) {
      throw new Error("NeatQueue source tracker not found");
    }
    this.trackers = this.trackers.map((tracker) => ({ ...tracker, isLive: tracker.trackerId === trackerId }));
  }

  public async removeNeatQueueSource(trackerId: string): Promise<void> {
    await Promise.resolve();
    const source = this.trackers.find((tracker) => tracker.type === "neatqueue" && tracker.trackerId === trackerId);
    if (source == null) {
      throw new Error("NeatQueue source tracker not found");
    }
    this.trackers = this.trackers.filter((tracker) => tracker.trackerId !== trackerId);
  }

  public async startTracker(req: StartTrackerRequest): Promise<StartTrackerResponse> {
    await Promise.resolve();
    const tracker = aFakeTrackerWith({ gamertag: req.gamertag, isLive: false });
    this.trackers = [...this.trackers, tracker];
    return { tracker, ...(req.selection == null ? {} : { importResult: { success: true } }) };
  }

  public async stopTracker(trackerId: string): Promise<void> {
    await Promise.resolve();
    this.trackers = this.trackers.filter((tracker) => tracker.trackerId !== trackerId);
  }

  public async selectActive(trackerId: string): Promise<TrackerResponse> {
    await Promise.resolve();
    this.trackers = this.trackers.map((tracker) => ({ ...tracker, isLive: tracker.trackerId === trackerId }));
    return { tracker: this.findTracker(trackerId) };
  }

  public async getTrackerStatus(trackerId: string): Promise<TrackerResponse> {
    await Promise.resolve();
    return { tracker: this.findTracker(trackerId) };
  }

  public async searchGamertag(query: string): Promise<TrackerSearchResult | null> {
    await Promise.resolve();
    if (this.searchResults !== null) {
      const normalized = query.trim().toLowerCase();
      const result = this.searchResults.find((r) => r.gamertag.toLowerCase() === normalized);
      return result ?? null;
    }
    return this.searchResult;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public async getSearchEsra(_xuid: string): Promise<SearchEsra> {
    await Promise.resolve();
    return this.searchEsra;
  }

  public async getCondensedMatchHistory(request: CondensedMatchHistoryRequest): Promise<PreparedMatchHistoryPage> {
    await Promise.resolve();
    const matches = this.condensedMatchHistory.matches
      .filter((match) => request.category !== "custom" || match.category === "custom")
      .slice(request.start, request.start + request.count);
    const ids = new Set(matches.map((match) => match.matchId));
    const suggestedGroupings = this.condensedMatchHistory.suggestedGroupings
      .map((group) => group.filter((id) => ids.has(id)))
      .filter((group) => group.length > 1);
    return prepareCondensedMatchHistory({ matches, suggestedGroupings });
  }

  public async syncMatchesToTracker(): Promise<void> {
    await Promise.resolve();
  }

  public async generateMaps(request: GenerateMapsRequest): Promise<readonly { mode: string; map: string }[]> {
    const fakeMaps = [
      { mode: "Slayer", map: "Live Fire" },
      { mode: "Oddball", map: "Streets" },
      { mode: "Capture the Flag", map: "Aquarius" },
      { mode: "Strongholds", map: "Recharge" },
      { mode: "King of the Hill", map: "Lattice" },
      { mode: "Slayer", map: "Solitude" },
      { mode: "Oddball", map: "Lattice" },
      { mode: "Capture the Flag", map: "Empyrean" },
      { mode: "Strongholds", map: "Live Fire" },
      { mode: "King of the Hill", map: "Streets" },
      { mode: "Slayer", map: "Recharge" },
      { mode: "Oddball", map: "Live Fire" },
      { mode: "Capture the Flag", map: "Origin" },
    ];
    const slayerOnlyPlaylists = new Set<string>(MAP_GENERATOR_SLAYER_ONLY_PLAYLISTS);
    const playlistMaps = slayerOnlyPlaylists.has(request.playlist)
      ? fakeMaps.filter((map) => map.mode === "Slayer")
      : request.playlist === "D"
        ? fakeMaps.filter((map) => map.mode === "Slayer" || map.mode === "Capture the Flag")
        : fakeMaps;
    const format = slayerOnlyPlaylists.has(request.playlist) ? "S" : request.format;
    const formatMaps =
      format === "O"
        ? playlistMaps.filter((map) => map.mode !== "Slayer")
        : format === "S"
          ? playlistMaps.filter((map) => map.mode === "Slayer")
          : playlistMaps;
    if (formatMaps.length === 0) {
      throw new Error("No fake maps match the requested playlist and format");
    }
    if (format === "H") {
      const maps: { mode: string; map: string }[] = [];
      for (let index = 0; index < request.count; index++) {
        const mode = HCS_MODE_SEQUENCE[index];
        const modeMaps =
          mode === "slayer"
            ? formatMaps.filter((map) => map.mode === "Slayer")
            : formatMaps.filter((map) => map.mode !== "Slayer");
        maps.push(modeMaps[index % modeMaps.length]);
      }
      return Promise.resolve(maps);
    }
    const maps: { mode: string; map: string }[] = [];
    for (let index = 0; index < request.count; index++) {
      const map = formatMaps[index % formatMaps.length];
      maps.push(map);
    }
    return Promise.resolve(maps);
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public async startSeries(_request: StartSeriesRequest): Promise<StartSeriesResponse> {
    await Promise.resolve();
    return { success: true };
  }

  public async getTrackers(): Promise<TrackerListResponse> {
    const { trackers } = await this.listTrackers();
    return {
      trackers,
      statuses: Object.fromEntries(trackers.map((t) => [t.trackerId, t.state ?? null])),
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public async getActiveTrackerState(_xuid: string): Promise<TrackerStatusResponse> {
    const { trackers } = await this.listTrackers();
    const live = trackers.find((t) => t.isLive);
    return { activeTracker: live?.state ?? null };
  }

  public async deleteTracker(trackerId: string): Promise<void> {
    await Promise.resolve();
    this.trackers = this.trackers.filter((t) => t.trackerId !== trackerId);
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public async endSeries(_trackerId: string): Promise<void> {
    await Promise.resolve();
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public async editSeries(_trackerId: string, _request: EditSeriesRequest): Promise<void> {
    await Promise.resolve();
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public async resumeSeries(_trackerId: string): Promise<void> {
    await Promise.resolve();
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public async refreshTracker(_trackerId: string): Promise<void> {
    await Promise.resolve();
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public connectToTracker(_userId: string, _trackerId: string): IndividualTrackerConnection {
    return {
      subscribe: () => ({
        unsubscribe: (): void => {
          return;
        },
      }),
      subscribeStatus: () => ({
        unsubscribe: (): void => {
          return;
        },
      }),
      disconnect: (): void => {
        return;
      },
    };
  }

  private findTracker(trackerId: string): Tracker {
    return this.trackers.find((tracker) => tracker.trackerId === trackerId) ?? aFakeTrackerWith({ trackerId });
  }
}

export function aFakeIndividualTrackerServiceWith(
  opts: FakeIndividualTrackerServiceFactoryOpts = {},
): FakeIndividualTrackerService {
  return new FakeIndividualTrackerService({
    ...(opts.profile !== undefined ? { profile: opts.profile } : {}),
    ...(opts.trackers !== undefined ? { trackers: opts.trackers } : {}),
    ...(opts.activeSeries !== undefined ? { activeSeries: opts.activeSeries } : {}),
    ...(opts.searchResult !== undefined ? { searchResult: opts.searchResult } : {}),
    ...(opts.searchResults !== undefined ? { searchResults: opts.searchResults } : {}),
    ...(opts.condensedMatchHistory !== undefined ? { condensedMatchHistory: opts.condensedMatchHistory } : {}),
    ...(opts.searchEsra !== undefined ? { searchEsra: opts.searchEsra } : {}),
  });
}

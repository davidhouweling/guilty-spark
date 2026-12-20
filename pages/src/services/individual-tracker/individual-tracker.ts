import { errorContract } from "@guilty-spark/shared/contracts/error";
import {
  followNeatQueueContract,
  removeNeatQueueSourceContract,
  selectNeatQueueSourceContract,
} from "@guilty-spark/shared/contracts/individual-tracker/follow";
import type { FollowNeatQueueRequest } from "@guilty-spark/shared/contracts/individual-tracker/follow";
import { activeSeriesListContract } from "@guilty-spark/shared/contracts/neatqueue/active-series";
import type { ActiveSeriesSummary } from "@guilty-spark/shared/contracts/neatqueue/active-series";
import { condensedMatchHistoryPageContract } from "@guilty-spark/shared/contracts/individual-tracker/match-history";
import type {
  TrackerProfileResponse,
  UpdateTrackerProfileRequest,
} from "@guilty-spark/shared/contracts/individual-tracker/profile";
import { trackerProfileContract } from "@guilty-spark/shared/contracts/individual-tracker/profile";
import { searchEsraContract } from "@guilty-spark/shared/contracts/individual-tracker/search-esra";
import type { SearchEsra } from "@guilty-spark/shared/contracts/individual-tracker/search-esra";
import { generateMapsContract } from "@guilty-spark/shared/contracts/individual-tracker/map-generation";
import type {
  StartTrackerRequest,
  StartTrackerResponse,
  TrackerResponse,
  TrackersResponse,
} from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import {
  refreshTrackerContract,
  selectMatchesContract,
  startTrackerContract,
  stopTrackerContract,
  trackerContract,
  trackersContract,
} from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import type { HaloInfiniteClient, PlaylistCsrContainer } from "halo-infinite-api";
import { createApiUrl } from "../api-url";
import { getCsrLabel, getRankAndCsrLabels, getRankLabel, RANKED_ARENA_PLAYLIST_ID } from "./match-history-helpers";
import { RealTrackerViewConnection } from "./view-connection";
import { prepareCondensedMatchHistory } from "./prepare-condensed-match-history";
import type {
  CondensedMatchHistoryRequest,
  EditSeriesRequest,
  GenerateMapsRequest,
  IndividualTrackerConnection,
  IndividualTrackerService,
  PreparedMatchHistoryPage,
  StartSeriesRequest,
  StartSeriesResponse,
  TrackerListResponse,
  TrackerSearchResult,
  TrackerStatusResponse,
  TrackerSyncMatchesRequest,
} from "./types";

interface IndividualTrackerServiceOpts {
  readonly apiHost: string;
  readonly haloInfiniteClient: HaloInfiniteClient;
}

export class RealIndividualTrackerService implements IndividualTrackerService {
  private readonly apiHost: string;
  private readonly haloInfiniteClient: HaloInfiniteClient;

  public constructor({ apiHost, haloInfiniteClient }: IndividualTrackerServiceOpts) {
    this.apiHost = apiHost;
    this.haloInfiniteClient = haloInfiniteClient;
  }

  private buildUrl(path: string): string {
    return createApiUrl(this.apiHost, path).toString();
  }

  private async readError(response: Response): Promise<Error> {
    const body = await response.text();
    if (body !== "") {
      try {
        const parsed = errorContract.safeParse(JSON.parse(body));
        if (parsed.success && parsed.data.error !== "") {
          return new Error(parsed.data.error);
        }
        return new Error(`Request failed (${String(response.status)})`);
      } catch {
        return new Error(body);
      }
    }

    return new Error(`Request failed (${String(response.status)})`);
  }

  public async getProfile(): Promise<TrackerProfileResponse> {
    const response = await fetch(this.buildUrl("/api/individual-tracker/profile"), {
      credentials: "include",
      method: "GET",
    });

    if (!response.ok) {
      throw await this.readError(response);
    }

    return trackerProfileContract.fromResponse(response);
  }

  public async updateProfile(req: UpdateTrackerProfileRequest): Promise<TrackerProfileResponse> {
    const response = await fetch(this.buildUrl("/api/individual-tracker/profile"), {
      credentials: "include",
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(req),
    });

    if (!response.ok) {
      throw await this.readError(response);
    }

    return trackerProfileContract.fromResponse(response);
  }

  public async listTrackers(): Promise<TrackersResponse> {
    const response = await fetch(this.buildUrl("/api/individual-tracker/manage/trackers"), {
      credentials: "include",
      method: "GET",
    });

    if (!response.ok) {
      throw await this.readError(response);
    }

    return trackersContract.fromResponse(response);
  }

  public async listActiveNeatQueueSeries(): Promise<readonly ActiveSeriesSummary[]> {
    const response = await fetch(this.buildUrl("/api/neatqueue/active-series"), {
      credentials: "include",
      method: "GET",
    });

    if (!response.ok) {
      throw await this.readError(response);
    }

    return (await activeSeriesListContract.fromResponse(response)).series;
  }

  public async followNeatQueueSeries(request: FollowNeatQueueRequest): Promise<string> {
    const response = await fetch(this.buildUrl("/api/individual-tracker/manage/follow-neatqueue"), {
      credentials: "include",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });

    if (!response.ok) {
      throw await this.readError(response);
    }

    return (await followNeatQueueContract.fromResponse(response)).trackerId;
  }

  public async selectNeatQueueSource(trackerId: string): Promise<void> {
    const response = await fetch(this.buildUrl("/api/individual-tracker/manage/select-neatqueue"), {
      credentials: "include",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trackerId }),
    });

    if (!response.ok) {
      throw await this.readError(response);
    }

    await selectNeatQueueSourceContract.fromResponse(response);
  }

  public async removeNeatQueueSource(trackerId: string): Promise<void> {
    const response = await fetch(this.buildUrl("/api/individual-tracker/manage/remove-neatqueue"), {
      credentials: "include",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trackerId }),
    });

    if (!response.ok) {
      throw await this.readError(response);
    }

    await removeNeatQueueSourceContract.fromResponse(response);
  }

  public async startTracker(req: StartTrackerRequest): Promise<StartTrackerResponse> {
    const response = await fetch(this.buildUrl("/api/individual-tracker/manage/start"), {
      credentials: "include",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(req),
    });

    if (!response.ok) {
      throw await this.readError(response);
    }

    return startTrackerContract.fromResponse(response);
  }

  public async stopTracker(trackerId: string): Promise<void> {
    const response = await fetch(this.buildUrl(`/api/individual-tracker/${encodeURIComponent(trackerId)}/stop`), {
      credentials: "include",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
    });

    if (!response.ok) {
      throw await this.readError(response);
    }

    await stopTrackerContract.fromResponse(response);
  }

  public async selectActive(trackerId: string): Promise<TrackerResponse> {
    const response = await fetch(this.buildUrl("/api/individual-tracker/manage/select-active"), {
      credentials: "include",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ trackerId }),
    });

    if (!response.ok) {
      throw await this.readError(response);
    }

    return trackerContract.fromResponse(response);
  }

  public async getTrackerStatus(trackerId: string): Promise<TrackerResponse> {
    const response = await fetch(this.buildUrl(`/api/individual-tracker/${encodeURIComponent(trackerId)}/status`), {
      credentials: "include",
      method: "GET",
    });

    if (!response.ok) {
      throw await this.readError(response);
    }

    return trackerContract.fromResponse(response);
  }

  public async searchGamertag(query: string): Promise<TrackerSearchResult | null> {
    const normalized = query.trim();
    if (normalized === "") {
      return null;
    }

    let userResult: { gamertag: string; xuid: string };
    try {
      userResult = await this.haloInfiniteClient.getUser(normalized);
    } catch {
      return null;
    }

    let rankLabel: string | null = null;
    let csrLabel: string | null = null;
    let currentRankTier: string | null = null;
    let currentRankSubTier: number | null = null;
    let currentRankMeasurementMatchesRemaining: number | null = null;
    let currentRankInitialMeasurementMatches: number | null = null;
    let allTimePeakRankLabel: string | null = null;
    let allTimePeakCsrLabel: string | null = null;
    let allTimePeakRankTier: string | null = null;
    let allTimePeakRankSubTier: number | null = null;
    let seasonPeakCsrLabel: string | null = null;
    let seasonPeakRankTier: string | null = null;
    let seasonPeakRankSubTier: number | null = null;
    let matchmadeMatchCount: number | null = null;
    let customMatchCount: number | null = null;
    let rawCsrContainer: PlaylistCsrContainer | null = null;

    const [rankedArenaCsrs, matchCounts] = await Promise.allSettled([
      this.haloInfiniteClient.getPlaylistCsr(RANKED_ARENA_PLAYLIST_ID, [userResult.xuid]),
      this.haloInfiniteClient.getPlayerMatchCount(userResult.xuid),
    ]);

    if (rankedArenaCsrs.status === "fulfilled") {
      const [{ Result }] = rankedArenaCsrs.value;
      rawCsrContainer = Result;
      const labels = getRankAndCsrLabels(Result);
      const current = Result.Current;
      const allTimeMax = Result.AllTimeMax;
      const seasonMax = Result.SeasonMax;
      ({ rankLabel, csrLabel } = labels);
      currentRankTier = current.Tier;
      currentRankSubTier = current.SubTier;
      currentRankMeasurementMatchesRemaining = current.MeasurementMatchesRemaining;
      currentRankInitialMeasurementMatches = current.InitialMeasurementMatches;
      allTimePeakRankLabel = getRankLabel(allTimeMax.Tier, allTimeMax.SubTier);
      allTimePeakCsrLabel = getCsrLabel(allTimeMax.Value);
      allTimePeakRankTier = allTimeMax.Tier;
      allTimePeakRankSubTier = allTimeMax.SubTier;
      seasonPeakCsrLabel = getCsrLabel(seasonMax.Value);
      seasonPeakRankTier = seasonMax.Tier;
      seasonPeakRankSubTier = seasonMax.SubTier;
    }

    if (matchCounts.status === "fulfilled") {
      const count = matchCounts.value;
      matchmadeMatchCount = count.MatchmadeMatchesPlayedCount;
      customMatchCount = count.CustomMatchesPlayedCount;
    }

    return {
      gamertag: userResult.gamertag,
      xuid: userResult.xuid,
      rankLabel,
      csrLabel,
      currentRankTier,
      currentRankSubTier,
      currentRankMeasurementMatchesRemaining,
      currentRankInitialMeasurementMatches,
      allTimePeakRankLabel,
      allTimePeakCsrLabel,
      allTimePeakRankTier,
      allTimePeakRankSubTier,
      seasonPeakCsrLabel,
      seasonPeakRankTier,
      seasonPeakRankSubTier,
      matchmadeMatchCount,
      customMatchCount,
      rawCsrContainer,
    };
  }

  public async getSearchEsra(xuid: string): Promise<SearchEsra> {
    const response = await fetch(this.buildUrl(`/api/individual-tracker/search/${encodeURIComponent(xuid)}/esra`), {
      credentials: "include",
    });

    if (!response.ok) {
      throw await this.readError(response);
    }

    const { esra } = await searchEsraContract.fromResponse(response);
    return esra;
  }

  public async getCondensedMatchHistory(request: CondensedMatchHistoryRequest): Promise<PreparedMatchHistoryPage> {
    const url = createApiUrl(
      this.apiHost,
      `/api/individual-tracker/search/${encodeURIComponent(request.xuid)}/matches`,
    );
    url.searchParams.set("start", request.start.toString());
    url.searchParams.set("count", request.count.toString());
    url.searchParams.set("category", request.category ?? "all");
    if (request.gamertag != null) {
      url.searchParams.set("gamertag", request.gamertag);
    }
    if (request.includeUnavailableDetails === true) {
      url.searchParams.set("includeUnavailableDetails", "true");
    }

    const response = await fetch(url.toString(), { credentials: "include" });
    if (!response.ok) {
      throw new Error(`Failed to fetch match history (${response.status.toString()})`);
    }
    return prepareCondensedMatchHistory(await condensedMatchHistoryPageContract.fromResponse(response));
  }

  public async syncMatchesToTracker(request: TrackerSyncMatchesRequest): Promise<void> {
    const response = await fetch(
      this.buildUrl(`/api/individual-tracker/manage/${encodeURIComponent(request.trackerId)}/matches`),
      {
        credentials: "include",
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          matchIds: request.selectedMatchIds,
          seriesGroups: request.seriesGroups ?? [],
          ...(request.mergeExisting != null ? { mergeExisting: request.mergeExisting } : {}),
        }),
      },
    );

    if (!response.ok) {
      throw await this.readError(response);
    }

    await selectMatchesContract.fromResponse(response);
  }

  public async startSeries(request: StartSeriesRequest): Promise<StartSeriesResponse> {
    const response = await fetch(
      this.buildUrl(`/api/individual-tracker/${encodeURIComponent(request.trackerId)}/start-series`),
      {
        credentials: "include",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          titleOverride: request.titleOverride,
          subtitleOverride: request.subtitleOverride,
          teams: request.teams,
          ...(request.matchIds != null && request.matchIds.length > 0 ? { matchIds: [...request.matchIds] } : {}),
          ...(request.plannedMaps != null && request.plannedMaps.length > 0
            ? { plannedMaps: [...request.plannedMaps] }
            : {}),
        }),
      },
    );

    if (!response.ok) {
      throw await this.readError(response);
    }

    return response.json<StartSeriesResponse>();
  }

  public async generateMaps(request: GenerateMapsRequest): Promise<readonly { mode: string; map: string }[]> {
    const response = await fetch(
      this.buildUrl(`/api/individual-tracker/${encodeURIComponent(request.trackerId)}/generate-maps`),
      {
        credentials: "include",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ playlist: request.playlist, format: request.format, count: request.count }),
      },
    );

    if (!response.ok) {
      throw await this.readError(response);
    }

    const result = await generateMapsContract.fromResponse(response);
    return result.maps;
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
    const response = await fetch(this.buildUrl(`/api/individual-tracker/${encodeURIComponent(trackerId)}`), {
      credentials: "include",
      method: "DELETE",
    });
    if (!response.ok) {
      throw await this.readError(response);
    }
  }

  public async endSeries(trackerId: string): Promise<void> {
    const response = await fetch(this.buildUrl(`/api/individual-tracker/${encodeURIComponent(trackerId)}/end-series`), {
      credentials: "include",
      method: "POST",
    });
    if (!response.ok) {
      throw await this.readError(response);
    }
  }

  public async editSeries(trackerId: string, request: EditSeriesRequest): Promise<void> {
    const response = await fetch(
      this.buildUrl(`/api/individual-tracker/manage/${encodeURIComponent(trackerId)}/series`),
      {
        credentials: "include",
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      },
    );
    if (!response.ok) {
      throw await this.readError(response);
    }
  }

  public async resumeSeries(trackerId: string): Promise<void> {
    const response = await fetch(
      this.buildUrl(`/api/individual-tracker/manage/${encodeURIComponent(trackerId)}/resume-series`),
      {
        credentials: "include",
        method: "POST",
      },
    );
    if (!response.ok) {
      throw await this.readError(response);
    }
  }

  public async refreshTracker(trackerId: string): Promise<void> {
    const response = await fetch(
      this.buildUrl(`/api/individual-tracker/manage/${encodeURIComponent(trackerId)}/refresh`),
      {
        credentials: "include",
        method: "POST",
      },
    );
    if (!response.ok) {
      throw await this.readError(response);
    }
    await refreshTrackerContract.fromResponse(response);
  }

  public connectToTracker(_userId: string, trackerId: string): IndividualTrackerConnection {
    const apiUrl = new URL(this.apiHost);
    const protocol = apiUrl.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${protocol}//${apiUrl.host}/api/individual-tracker/${encodeURIComponent(trackerId)}/ws`;

    const ws = new WebSocket(wsUrl);
    const conn = new RealTrackerViewConnection(ws);

    conn.handleStatus("connecting");
    ws.onopen = (): void => {
      conn.handleStatus("connected");
    };
    ws.onmessage = (event: MessageEvent): void => {
      if (typeof event.data === "string") {
        conn.handleRaw(event.data);
      }
    };
    ws.onerror = (): void => {
      conn.handleStatus("error");
    };
    ws.onclose = (event: CloseEvent): void => {
      if (event.code === 1000 && event.reason === "Tracker stopped") {
        conn.handleStatus("stopped");
        return;
      }
      conn.handleStatus(event.code === 1000 ? "disconnected" : "error", event.reason || undefined);
    };

    return {
      subscribe: (listener) => conn.subscribe(listener),
      subscribeStatus: (listener) => conn.subscribeStatus(listener),
      disconnect: (): void => {
        conn.disconnect();
      },
    };
  }
}

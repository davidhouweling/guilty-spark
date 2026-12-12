import type {
  StatsHighlightItem,
  TrackerLiveMessageView,
  TrackerLiveView,
  TrackerMatchSummary,
  TrackerSeriesGroup,
  TrackerViewResponse,
  TrackerViewState,
} from "@guilty-spark/shared/contracts/individual-tracker/view";
import { sampleLiveTrackerStateMessage } from "@guilty-spark/shared/live-tracker/fakes/data";
import { isMatchStats } from "../../../controllers/stats/is-match-stats";
import type {
  IndividualTrackerViewService,
  TrackerViewConnection,
  TrackerViewConnectionStatus,
  TrackerViewListener,
  TrackerViewStatusListener,
  TrackerViewSubscription,
} from "../view-types";

interface FakeMatchOverrides {
  readonly matchId?: string;
  readonly startTime?: string;
  readonly endTime?: string;
  readonly mapAssetId?: string;
  readonly mapVersionId?: string;
  readonly mapName?: string;
  readonly modeAssetId?: string;
  readonly gameVariantCategory?: number;
  readonly mapBackgroundUrl?: string;
  readonly outcome?: TrackerMatchSummary["outcome"];
  readonly score?: string;
  readonly teamCount?: number;
  readonly killsDeathsAssistsKda?: string;
  readonly damageDealtTakenRatio?: string;
  readonly isMatchmaking?: boolean;
  readonly matchmakingPlaylist?: string;
}

export function aFakeTrackerMatchSummaryWith(overrides: FakeMatchOverrides = {}): TrackerMatchSummary {
  return {
    matchId: overrides.matchId ?? "match-1",
    startTime: overrides.startTime ?? "2100-01-01T00:00:00.000Z",
    endTime: overrides.endTime ?? "2100-01-01T00:10:00.000Z",
    mapAssetId: overrides.mapAssetId ?? "map-asset-1",
    mapVersionId: overrides.mapVersionId ?? "map-version-1",
    mapName: overrides.mapName ?? "Live Fire",
    mapBackgroundUrl: overrides.mapBackgroundUrl ?? "data:,",
    modeAssetId: overrides.modeAssetId ?? "mode-asset-1",
    gameVariantCategory: overrides.gameVariantCategory ?? 6,
    outcome: overrides.outcome ?? "Win",
    score: overrides.score ?? "50:42",
    teamCount: overrides.teamCount ?? 2,
    killsDeathsAssistsKda: overrides.killsDeathsAssistsKda ?? "10:7:4 (1.62)",
    damageDealtTakenRatio: overrides.damageDealtTakenRatio ?? "4,200:3,900 (1.08)",
    isMatchmaking: overrides.isMatchmaking ?? false,
    ...(overrides.matchmakingPlaylist != null ? { matchmakingPlaylist: overrides.matchmakingPlaylist } : {}),
  };
}

interface FakeSeriesOverrides {
  readonly id?: string;
  readonly matchIds?: readonly string[];
  readonly matchBackgroundUrls?: readonly string[];
  readonly score?: string | null;
  readonly killsDeathsAssistsKda?: string;
  readonly damageDealtTakenRatio?: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly guildIconUrl?: string | null;
  readonly plannedMaps?: TrackerSeriesGroup["plannedMaps"] | undefined;
  readonly sourceOutcome?: TrackerSeriesGroup["sourceOutcome"] | undefined;
  readonly sourceStartedAt?: string | undefined;
  readonly knownResultsIncomplete?: boolean | undefined;
}

export function aFakeTrackerSeriesGroupWith(overrides: FakeSeriesOverrides = {}): TrackerSeriesGroup {
  return {
    id: overrides.id ?? "series-1",
    matchIds: [...(overrides.matchIds ?? ["match-1", "match-2"])],
    matchBackgroundUrls: [...(overrides.matchBackgroundUrls ?? ["data:,", "data:,"])],
    score: overrides.score === undefined ? "2:1" : overrides.score,
    killsDeathsAssistsKda: overrides.killsDeathsAssistsKda ?? "20:14:8 (1.52)",
    damageDealtTakenRatio: overrides.damageDealtTakenRatio ?? "8,400:7,800 (1.08)",
    title: overrides.title ?? "Series",
    subtitle: overrides.subtitle ?? "Best of 3",
    guildIconUrl: overrides.guildIconUrl ?? null,
    ...(overrides.plannedMaps !== undefined ? { plannedMaps: overrides.plannedMaps } : {}),
    ...(overrides.sourceOutcome !== undefined ? { sourceOutcome: overrides.sourceOutcome } : {}),
    ...(overrides.sourceStartedAt !== undefined ? { sourceStartedAt: overrides.sourceStartedAt } : {}),
    ...(overrides.knownResultsIncomplete !== undefined
      ? { knownResultsIncomplete: overrides.knownResultsIncomplete }
      : {}),
  };
}

interface FakeLiveViewOverrides {
  readonly trackerId?: string;
  readonly displayName?: string;
  readonly gamertag?: string | null;
  readonly status?: TrackerLiveView["status"];
  readonly matches?: readonly TrackerMatchSummary[];
  readonly series?: readonly TrackerSeriesGroup[];
  readonly lastUpdateTime?: string;
  readonly lastMatchDiscoveredAt?: string | null;
  readonly hasActiveSeries?: boolean;
  readonly hasRecentCompletedSeries?: boolean;
  readonly activeSeriesContext?: TrackerLiveView["activeSeriesContext"];
}

// Built from the shared live-tracker sample (real MatchStats data) so expanding a fake match or
// series resolves via aFakeSeriesMatchesServiceWith() instead of showing "Failed to load match source".
function getGameVariantCategory(matchId: string): number {
  const rawMatch = sampleLiveTrackerStateMessage.data.rawMatches[matchId];
  return isMatchStats(rawMatch) ? rawMatch.MatchInfo.GameVariantCategory : 0;
}

function getSampleMatchSummaries(): TrackerMatchSummary[] {
  return sampleLiveTrackerStateMessage.data.matchSummaries.map((match, index) => ({
    matchId: match.matchId,
    startTime: match.startTime,
    endTime: match.endTime,
    mapAssetId: `${match.matchId}-map`,
    mapVersionId: `${match.matchId}-map-version`,
    mapName: match.gameMap,
    modeAssetId: `${match.matchId}-mode`,
    gameVariantCategory: getGameVariantCategory(match.matchId),
    mapBackgroundUrl: match.gameMapThumbnailUrl,
    outcome: index % 2 === 0 ? "Win" : "Loss",
    score: match.gameScore,
    teamCount: 2,
    killsDeathsAssistsKda: "10:7:4 (1.62)",
    damageDealtTakenRatio: "4,200:3,900 (1.08)",
    isMatchmaking: true,
  }));
}

function getSampleSeriesGroup(): TrackerSeriesGroup {
  const [firstMatch, secondMatch] = sampleLiveTrackerStateMessage.data.matchSummaries;
  return {
    id: "sample-series",
    matchIds: [firstMatch.matchId, secondMatch.matchId],
    matchBackgroundUrls: [firstMatch.gameMapThumbnailUrl, secondMatch.gameMapThumbnailUrl],
    score: "1:1",
    killsDeathsAssistsKda: "20:14:8 (1.52)",
    damageDealtTakenRatio: "8,400:7,800 (1.08)",
    title: "Series",
    subtitle: "Best of 3",
    guildIconUrl: null,
    plannedMaps: [...(sampleLiveTrackerStateMessage.data.plannedMaps ?? [])],
  };
}

export function aFakeTrackerLiveViewWith(overrides: FakeLiveViewOverrides = {}): TrackerLiveView {
  return {
    trackerId: overrides.trackerId ?? "fake-tracker-id",
    displayName: overrides.displayName ?? overrides.gamertag ?? "Fake Spartan",
    gamertag: overrides.gamertag === null ? null : (overrides.gamertag ?? "Fake Spartan"),
    status: overrides.status ?? "active",
    matches: [...(overrides.matches ?? getSampleMatchSummaries())],
    series: [...(overrides.series ?? [getSampleSeriesGroup()])],
    lastUpdateTime: overrides.lastUpdateTime ?? "2100-01-01T00:10:00.000Z",
    lastMatchDiscoveredAt: overrides.lastMatchDiscoveredAt ?? null,
    hasActiveSeries: overrides.hasActiveSeries ?? false,
    hasRecentCompletedSeries: overrides.hasRecentCompletedSeries ?? false,
    activeSeriesContext: overrides.activeSeriesContext,
  };
}

interface FakeViewStateOverrides extends FakeLiveViewOverrides {
  readonly isLive?: boolean;
  readonly statsHighlights?: readonly StatsHighlightItem[];
  readonly preSeriesPlayerInfo?: TrackerViewState["preSeriesPlayerInfo"];
}

export function aFakeTrackerViewStateWith(overrides: FakeViewStateOverrides = {}): TrackerViewState {
  return {
    ...aFakeTrackerLiveViewWith(overrides),
    isLive: overrides.isLive ?? true,
    ...(overrides.statsHighlights !== undefined ? { statsHighlights: [...overrides.statsHighlights] } : {}),
    ...(overrides.preSeriesPlayerInfo !== undefined ? { preSeriesPlayerInfo: overrides.preSeriesPlayerInfo } : {}),
  };
}

class FakeTrackerViewConnection implements TrackerViewConnection {
  private readonly listeners = new Set<TrackerViewListener>();
  private readonly statusListeners = new Set<TrackerViewStatusListener>();

  public subscribe(listener: TrackerViewListener): TrackerViewSubscription {
    this.listeners.add(listener);
    return {
      unsubscribe: (): void => {
        this.listeners.delete(listener);
      },
    };
  }

  public subscribeStatus(listener: TrackerViewStatusListener): TrackerViewSubscription {
    this.statusListeners.add(listener);
    return {
      unsubscribe: (): void => {
        this.statusListeners.delete(listener);
      },
    };
  }

  public disconnect(): void {
    this.listeners.clear();
    this.statusListeners.clear();
  }

  public emitStatus(status: TrackerViewConnectionStatus, detail?: string): void {
    for (const listener of this.statusListeners) {
      listener(status, detail);
    }
  }

  public emitView(view: TrackerLiveMessageView): void {
    for (const listener of this.listeners) {
      listener(view);
    }

    if (view.status === "stopped") {
      this.emitStatus("stopped");
      this.disconnect();
    }
  }
}

interface FakeIndividualTrackerViewServiceOptions {
  readonly view: TrackerViewState;
}

export class FakeIndividualTrackerViewService implements IndividualTrackerViewService {
  private readonly view: TrackerViewState;
  public lastConnection: FakeTrackerViewConnection | null = null;

  public constructor(options?: Partial<FakeIndividualTrackerViewServiceOptions>) {
    this.view = options?.view ?? aFakeTrackerViewStateWith();
  }

  public async getView(): Promise<TrackerViewResponse> {
    await Promise.resolve();
    return { view: this.view };
  }

  public connect(): TrackerViewConnection {
    const connection = new FakeTrackerViewConnection();
    this.lastConnection = connection;
    return connection;
  }
}

export interface FakeIndividualTrackerViewServiceFactoryOpts {
  readonly view?: TrackerViewState;
}

export function aFakeIndividualTrackerViewServiceWith(
  opts: FakeIndividualTrackerViewServiceFactoryOpts = {},
): FakeIndividualTrackerViewService {
  return new FakeIndividualTrackerViewService({
    ...(opts.view !== undefined ? { view: opts.view } : {}),
  });
}

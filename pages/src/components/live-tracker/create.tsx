import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { RefObject } from "react";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import type { AnalyticsModule } from "@guilty-spark/shared/contracts/stats/match-analytics";
import type { LiveTrackerIdentity } from "@guilty-spark/shared/live-tracker/types";
import type { MatchDetailResult } from "@guilty-spark/shared/contracts/stats/detail";
import { ComponentLoader, ComponentLoaderStatus } from "../component-loader/component-loader";
import { ErrorState } from "../error-state/error-state";
import { LoadingState } from "../loading-state/loading-state";
import type { MatchAnalyticsService } from "../../services/stats/match-analytics-types";
import type { LiveTrackerService } from "../../services/live-tracker/types";
import type { SeriesMatchesService } from "../../services/series-matches/types";
import type { LivePreSeriesService } from "../../services/live-pre-series/types";
import { LivePreSeriesCache } from "../../services/live-pre-series/cache";
import { SeriesAnalyticsController } from "../../controllers/series-analytics/series-analytics-controller";
import { StatsDetailController } from "../../controllers/stats/stats-detail-controller";
import { CoreMatchStatsPresenter } from "../../controllers/stats/core-match-stats-presenter";
import type { CoreMatchStats } from "../../controllers/stats/types";
import { SeriesDetailStatsViewModelPresenter } from "../series-stats/series-detail-stats-view-model-presenter";
import { getTeamColorOrDefault } from "../team-colors/team-colors";
import { LiveTrackerPresenter } from "./live-tracker-presenter";
import { LiveProgressiveMatchPresenter } from "./live-progressive-match-presenter";
import { LiveTrackerStore } from "./live-tracker-store";
import { LiveTrackerView } from "./live-tracker";
import { LiveTrackerProvider } from "./live-tracker-context";
import { useStreamerSettings } from "./settings/use-streamer-settings";
import { usePendingMatchAnchor } from "./use-pending-match-anchor";
import type { LiveProgressiveMatch, LiveReconciledMatch, PendingMatchAnchor } from "./types";

function precedingContentSettled(
  matches: readonly LiveProgressiveMatch[],
  reconciled: readonly LiveReconciledMatch[],
  seriesStatus: ComponentLoaderStatus,
  targetIndex: number,
): boolean {
  if (seriesStatus !== ComponentLoaderStatus.LOADED && seriesStatus !== ComponentLoaderStatus.ERROR) {
    return false;
  }
  const byId = new Map(reconciled.map((match) => [match.matchId, match]));
  return matches.slice(0, targetIndex).every(({ header }) => {
    const match = byId.get(header.matchId);
    return match != null && match.status !== "pending" && match.fullRequest.status !== "pending";
  });
}

function useInitialMatchAnchor(
  matches: readonly LiveProgressiveMatch[],
  reconciled: readonly LiveReconciledMatch[],
  seriesStatus: ComponentLoaderStatus,
  loaded: boolean,
  pending: RefObject<PendingMatchAnchor>,
): void {
  const { timedOut } = pending.current;
  useLayoutEffect(() => {
    const { hash } = pending.current;
    if (!loaded || hash === "" || window.location.hash !== hash) {
      return;
    }
    const targetIndex = matches.findIndex(({ header }) => hash === `#${encodeURIComponent(header.matchId)}`);
    if (targetIndex === -1 || (!timedOut && !precedingContentSettled(matches, reconciled, seriesStatus, targetIndex))) {
      return;
    }
    const match = matches[targetIndex];
    const anchor = document.getElementById(match.header.matchId);
    if (anchor != null) {
      pending.current.hash = "";
      anchor.scrollIntoView({ block: "start", behavior: "instant" });
    }
  }, [loaded, matches, pending, reconciled, seriesStatus, timedOut]);
}

export interface CreateLiveTrackerConfig {
  readonly liveTrackerService: LiveTrackerService;
  readonly matchAnalyticsService: MatchAnalyticsService;
  readonly seriesMatchesService: SeriesMatchesService;
  readonly livePreSeriesService: LivePreSeriesService;
  readonly identity?: LiveTrackerIdentity | undefined;
  readonly onUnavailable?: (() => void) | undefined;
  readonly pendingMatchAnchor?: RefObject<PendingMatchAnchor> | undefined;
}

interface LiveTrackerInternalProps {
  readonly config: CreateLiveTrackerConfig;
}

function LiveTrackerInternal({ config }: LiveTrackerInternalProps): React.ReactElement {
  const { liveTrackerService, matchAnalyticsService, seriesMatchesService, livePreSeriesService } = config;
  const pendingMatchAnchor = usePendingMatchAnchor(config.pendingMatchAnchor);
  const store = useMemo(() => new LiveTrackerStore(), []);
  const statsController = useMemo(() => new StatsDetailController(), []);
  const seriesDetailPresenter = useMemo(
    () => new SeriesDetailStatsViewModelPresenter(statsController),
    [statsController],
  );
  const corePresenter = useMemo(() => new CoreMatchStatsPresenter(statsController), [statsController]);
  const progressivePresenter = useMemo(() => new LiveProgressiveMatchPresenter(statsController), [statsController]);
  const { settings, setSettings } = useStreamerSettings();
  const livePreSeriesCache = useMemo(() => new LivePreSeriesCache(livePreSeriesService), [livePreSeriesService]);

  const presenter = useMemo(() => {
    const target: { presenter?: LiveTrackerPresenter | undefined } = {};
    const analyticsController = new SeriesAnalyticsController({
      matchAnalyticsService,
      onChange: (analyticsByMatchId): void => {
        Preconditions.checkExists(target.presenter, "Analytics presenter is not initialized").setAnalytics(
          analyticsByMatchId,
        );
      },
    });
    const instance = new LiveTrackerPresenter({
      liveTrackerService,
      getUrl: (): URL => new URL(window.location.href),
      identity: config.identity,
      store,
      seriesMatchesService,
      livePreSeriesCache,
      analyticsController,
      enableMatchCore: true,
    });
    instance.setCoreRequestsEnabled(false);
    target.presenter = instance;
    return instance;
  }, [liveTrackerService, matchAnalyticsService, seriesMatchesService, livePreSeriesCache, store, config.identity]);

  useEffect(() => {
    presenter.start();

    return (): void => {
      presenter.dispose();
    };
  }, [presenter]);

  const snapshot = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getSnapshot(),
    () => store.getSnapshot(),
  );

  useEffect(() => {
    const current = store.getSnapshot();
    if (
      !current.hasReceivedInitialData &&
      (current.connectionState === "not_found" || current.connectionState === "stopped")
    ) {
      config.onUnavailable?.();
    }
  }, [config.onUnavailable, snapshot.connectionState, snapshot.hasReceivedInitialData, store]);

  const loaderStatus = snapshot.hasReceivedInitialData
    ? ComponentLoaderStatus.LOADED
    : snapshot.connectionState === "error" ||
        snapshot.connectionState === "stopped" ||
        snapshot.connectionState === "not_found"
      ? ComponentLoaderStatus.ERROR
      : ComponentLoaderStatus.LOADING;

  const [team1Color, team2Color] = LiveTrackerPresenter.presentTeamColors(
    snapshot.lastStateMessage,
    settings.global.colors,
  );
  const teamColorsArray = useMemo(
    () => [getTeamColorOrDefault(team1Color, 0), getTeamColorOrDefault(team2Color, 1)],
    [team1Color, team2Color],
  );
  const teamNames = useMemo(
    () =>
      snapshot.lastStateMessage?.type === "state" ? snapshot.lastStateMessage.data.teams.map((team) => team.name) : [],
    [snapshot.lastStateMessage],
  );
  const model = useMemo(() => {
    const detailModel =
      snapshot.seriesDetail == null
        ? null
        : seriesDetailPresenter.present(snapshot.seriesDetail, snapshot.seriesAnalyticsByMatchId, {
            teamColors: teamColorsArray,
            teamColorTeamNames: teamNames,
          });
    return LiveTrackerPresenter.present(snapshot, detailModel);
  }, [snapshot, seriesDetailPresenter, teamColorsArray, teamNames]);
  const progressiveMatches = useMemo(() => {
    const matches = model.state?.matches ?? [];
    const fullResults: MatchDetailResult[] = [];
    const coreMatches = new Map<string, CoreMatchStats>();
    for (const match of model.reconciledMatches) {
      if (match.status === "full") {
        fullResults.push({ status: "resolved", matchId: match.matchId, detail: match.detail });
      } else if (match.status === "core") {
        coreMatches.set(match.matchId, corePresenter.present(match.core));
      }
    }
    const fullDetails =
      model.seriesDetail == null
        ? []
        : seriesDetailPresenter.presentMatches(
            {
              ...model.seriesDetail,
              matches: { matchIds: matches.map((match) => match.matchId), results: fullResults },
            },
            model.seriesAnalyticsByMatchId,
            { teamColors: teamColorsArray, teamColorTeamNames: teamNames },
          );
    return progressivePresenter.present(
      matches,
      model.pendingMatchHeaders,
      model.reconciledMatches,
      fullDetails,
      model.detailViewModel?.matchDetails ?? [],
      coreMatches,
      model.seriesAnalyticsByMatchId,
    );
  }, [model, corePresenter, seriesDetailPresenter, progressivePresenter, teamColorsArray, teamNames]);
  useInitialMatchAnchor(
    progressiveMatches,
    model.reconciledMatches,
    model.seriesDetailStatus,
    loaderStatus === ComponentLoaderStatus.LOADED,
    pendingMatchAnchor,
  );
  const onAnalyticsTabSelected = useCallback(
    (module: AnalyticsModule, matchId?: string): void => {
      presenter.loadAnalytics(module, matchId);
    },
    [presenter],
  );
  const onRetrySeriesDetails = useCallback((): void => {
    presenter.retrySeriesDetails();
  }, [presenter]);
  const onRetryLivePreSeries = useCallback((): void => {
    presenter.retryLivePreSeries();
  }, [presenter]);
  const onCoreRequestsEnabled = useCallback(
    (enabled: boolean): void => {
      presenter.setCoreRequestsEnabled(enabled);
    },
    [presenter],
  );

  return (
    <ComponentLoader
      status={loaderStatus}
      loading={<LoadingState text={snapshot.statusText} />}
      error={
        <ErrorState
          message={snapshot.statusText}
          onRetry={
            snapshot.connectionState === "error" || snapshot.connectionState === "disconnected"
              ? (): void => {
                  presenter.start();
                }
              : undefined
          }
        />
      }
      loaded={
        <LiveTrackerProvider
          model={model}
          params={model.params}
          allMatchStats={model.allMatchStats}
          seriesStats={model.seriesStats}
          analyticsStatus={model.analyticsStatus}
          allMatchKillMatrix={model.allMatchKillMatrix}
          seriesKillMatrix={model.seriesKillMatrix}
          onAnalyticsTabSelected={onAnalyticsTabSelected}
          onRetrySeriesDetails={onRetrySeriesDetails}
          onRetryLivePreSeries={onRetryLivePreSeries}
        >
          <LiveTrackerView
            progressiveMatches={progressiveMatches}
            teamColorsArray={teamColorsArray}
            team1Color={team1Color}
            team2Color={team2Color}
            settings={settings}
            setSettings={setSettings}
            onCoreRequestsEnabled={onCoreRequestsEnabled}
          />
        </LiveTrackerProvider>
      }
    />
  );
}

export function createLiveTracker(config: CreateLiveTrackerConfig): () => React.ReactElement {
  const Component = (): React.ReactElement => <LiveTrackerInternal config={config} />;

  return Component;
}

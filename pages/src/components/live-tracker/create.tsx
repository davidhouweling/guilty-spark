import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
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
import type { LiveProgressiveMatch } from "./types";

function useInitialMatchAnchor(matches: readonly LiveProgressiveMatch[], loaded: boolean): void {
  const pendingHash = useRef(window.location.hash);

  useLayoutEffect(() => {
    const cancel = (): void => {
      pendingHash.current = "";
    };
    const cancelForScrollKey = (event: KeyboardEvent): void => {
      if (["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) {
        cancel();
      }
    };
    window.addEventListener("hashchange", cancel);
    window.addEventListener("scroll", cancel);
    window.addEventListener("wheel", cancel);
    window.addEventListener("touchmove", cancel);
    window.addEventListener("pointerdown", cancel);
    window.addEventListener("keydown", cancelForScrollKey);
    return (): void => {
      window.removeEventListener("hashchange", cancel);
      window.removeEventListener("scroll", cancel);
      window.removeEventListener("wheel", cancel);
      window.removeEventListener("touchmove", cancel);
      window.removeEventListener("pointerdown", cancel);
      window.removeEventListener("keydown", cancelForScrollKey);
    };
  }, []);

  useLayoutEffect(() => {
    const hash = pendingHash.current;
    if (!loaded || hash === "" || window.location.hash !== hash) {
      return;
    }
    const match = matches.find(({ header }) => hash === `#${encodeURIComponent(header.matchId)}`);
    const anchor = match == null ? null : document.getElementById(match.header.matchId);
    if (anchor != null) {
      pendingHash.current = "";
      anchor.scrollIntoView({ block: "start", behavior: "instant" });
    }
  }, [loaded, matches]);
}

export interface CreateLiveTrackerConfig {
  readonly liveTrackerService: LiveTrackerService;
  readonly matchAnalyticsService: MatchAnalyticsService;
  readonly seriesMatchesService: SeriesMatchesService;
  readonly livePreSeriesService: LivePreSeriesService;
  readonly identity?: LiveTrackerIdentity | undefined;
  readonly onUnavailable?: (() => void) | undefined;
}

interface LiveTrackerInternalProps {
  readonly config: CreateLiveTrackerConfig;
}

function LiveTrackerInternal({ config }: LiveTrackerInternalProps): React.ReactElement {
  const { liveTrackerService, matchAnalyticsService, seriesMatchesService, livePreSeriesService } = config;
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
  useInitialMatchAnchor(progressiveMatches, loaderStatus === ComponentLoaderStatus.LOADED);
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

import type React from "react";
import { useState, useEffect, useCallback, useRef } from "react";
import ReactTimeAgo from "react-time-ago";
import classNames from "classnames";
import { Heading } from "../heading/heading";
import { Container } from "../container/container";
import { Alert } from "../alert/alert";
import { ErrorState } from "../error-state/error-state";
import { LoadingState } from "../loading-state/loading-state";
import { ComponentLoaderStatus } from "../component-loader/component-loader";
import type { ViewMode } from "../view-mode/view-mode-selector";
import { PlayerPreSeriesInfo } from "../player-pre-series-info/player-pre-series-info";
import { getTeamColorOrDefault } from "../team-colors/team-colors";
import { gameModeIconSrc as gameModeIconFromVariantCategory } from "../individual-tracker/game-mode-icon";
import { SeriesOverview } from "../series-overview/series-overview";
import type { SeriesOverviewMatch, SeriesOverviewTeam } from "../series-overview/types";
import { SeriesStatsView } from "../series-stats/series-stats";
import { SeriesSettingsDialog } from "../series-settings/series-settings-dialog";
import { SettingsTrigger } from "./settings/settings-trigger";
import { DEFAULT_VIEW_MODE } from "./settings/types";
import { StreamerOverlay } from "./streamer-overlay/streamer-overlay";
import { LiveProgressiveMatches } from "./live-progressive-matches";
import {
  useTrackerInfo,
  useTrackerState,
  useHasMatches,
  useSubstitutions,
  useMatchSubstitutions,
  useAvailablePlayers,
  useSeriesDetailActions,
  useSeriesDetailState,
  useLivePreSeriesState,
  useLivePreSeriesActions,
} from "./live-tracker-context";
import type { LiveTrackerStateRenderModel, LiveTrackerViewModel, LiveTrackerViewProps } from "./types";
import styles from "./live-tracker.module.css";
import { buildUrlWithSettings, parseSettingsFromUrl } from "./settings/settings-url-params";

function hasState(state: LiveTrackerStateRenderModel | null): state is LiveTrackerStateRenderModel {
  return state !== null;
}

function gameModeIconSrc(_gameMode: string, gameVariantCategory?: number): string {
  return gameModeIconFromVariantCategory(gameVariantCategory ?? 0);
}

function toLiveSeriesOverviewMatches(
  state: LiveTrackerStateRenderModel,
  detailMatches: LiveTrackerViewModel["detailViewModel"],
): readonly SeriesOverviewMatch[] {
  const winners = new Map(
    detailMatches?.matchSummaries.map((summary) => [summary.matchId, summary.winningTeamColorHex]) ?? [],
  );
  const playedMatches = state.matches.map((match) => {
    return {
      id: match.matchId,
      href: `#${match.matchId}`,
      mapBackgroundUrl: match.gameMapThumbnailUrl,
      teamColorHex: winners.get(match.matchId) ?? undefined,
      gameModeIconUrl: gameModeIconSrc(match.gameType, match.gameInfo?.gameVariantCategory),
      gameModeAlt: match.gameType,
      score: match.gameScore,
      subScore: match.gameSubScore,
      mapLabel: match.gameMap,
      isUpcoming: false,
    };
  });
  const upcomingMatches = state.plannedGames.map((match) => ({
    id: `planned-${match.gameNumber.toString()}`,
    mapBackgroundUrl: match.gameMapThumbnailUrl,
    gameModeIconUrl: match.gameModeIconUrl,
    gameModeAlt: "",
    score: null,
    subScore: null,
    mapLabel: `${match.mode}: ${match.map}`,
    isUpcoming: true,
  }));

  return [...playedMatches, ...upcomingMatches];
}

function toLiveSeriesOverviewTeams(
  state: LiveTrackerStateRenderModel,
  team1Color: string,
  team2Color: string,
): readonly SeriesOverviewTeam[] {
  return state.teams.map((team, teamIndex) => {
    const teamColorId = teamIndex === 0 ? team1Color : team2Color;
    const teamColor = getTeamColorOrDefault(teamIndex < 2 ? teamColorId : undefined, teamIndex);

    return {
      id: `${teamIndex.toString()}:${team.name}`,
      name: team.name,
      teamColorHex: teamColor.hex,
      players: team.players.map((player) => {
        const playerData = state.playersAssociationData?.[player.id];
        return {
          id: player.id,
          discordName: playerData?.discordName ?? player.displayName,
          gamertag: playerData?.gamertag ?? null,
        };
      }),
    };
  });
}

function substitutionNotice(
  substitution: LiveTrackerViewModel["sortedSubstitutions"][number],
  className: string,
): React.ReactElement {
  return (
    <Container
      key={`${substitution.timestamp}:${substitution.playerOutId}:${substitution.playerInId}`}
      className={className}
    >
      <Alert variant="info" icon="↔️">
        <strong>{substitution.playerInDisplayName}</strong> subbed in for{" "}
        <strong>{substitution.playerOutDisplayName}</strong> ({substitution.teamName})
      </Alert>
    </Container>
  );
}

export function LiveTrackerView({
  progressiveMatches,
  teamColorsArray,
  team1Color,
  team2Color,
  settings,
  setSettings,
  onCoreRequestsEnabled,
}: LiveTrackerViewProps): React.ReactElement {
  // Use selector hooks to get data from context
  const trackerInfo = useTrackerInfo();
  const state = useTrackerState();
  const hasMatches = useHasMatches();
  const sortedSubstitutionsList = useSubstitutions();
  const matchSubstitutions = useMatchSubstitutions();
  const availablePlayers = useAvailablePlayers();
  const { onAnalyticsTabSelected, onRetrySeriesDetails } = useSeriesDetailActions();
  const livePreSeriesState = useLivePreSeriesState();
  const { onRetryLivePreSeries } = useLivePreSeriesActions();
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const detailState = useSeriesDetailState();

  // State for view mode
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    const urlSearchParams = new URLSearchParams(window.location.search);
    if (typeof window !== "undefined") {
      return parseSettingsFromUrl(urlSearchParams, settings).global.viewMode;
    }
    return DEFAULT_VIEW_MODE;
  });

  useEffect(() => {
    onCoreRequestsEnabled(viewMode !== "streamer");
    return (): void => {
      onCoreRequestsEnabled(false);
    };
  }, [viewMode, onCoreRequestsEnabled]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const urlSettings = parseSettingsFromUrl(new URLSearchParams(window.location.search), settings);
    setSettings(urlSettings);
    setViewMode(urlSettings.global.viewMode);
  }, [setSettings]); // settings is intentionally omitted from deps: we only want to apply URL params once on mount using the initial localStorage value

  function updateUrl(currentViewMode: ViewMode): void {
    if (typeof window !== "undefined") {
      window.history.replaceState(
        {},
        "",
        buildUrlWithSettings({ baseUrl: window.location.href, settings, viewMode: currentViewMode }),
      );
    }
  }

  const handleSetViewMode = useCallback((mode: ViewMode): void => {
    setViewMode(mode);
    updateUrl(mode);
  }, []);

  const displayTitle =
    settings.series.titleOverride !== null && settings.series.titleOverride !== ""
      ? settings.series.titleOverride
      : trackerInfo.title;

  const displaySubtitle =
    settings.series.subtitleOverride !== null && settings.series.subtitleOverride !== ""
      ? settings.series.subtitleOverride
      : trackerInfo.subtitle;

  const queueTitle = hasState(state)
    ? `Queue #${state.queueNumber.toString()} Live Tracker`
    : displaySubtitle !== ""
      ? `${displaySubtitle} Live Tracker`
      : "Live Tracker";

  const pageSubtitle = displayTitle;

  // Set body data attribute for streamer mode styling
  useEffect(() => {
    if (typeof document !== "undefined") {
      document.body.setAttribute("data-view-mode", viewMode);
    }

    return (): void => {
      if (typeof document !== "undefined") {
        document.body.removeAttribute("data-view-mode");
      }
    };
  }, [viewMode]);

  const title: string[] = [];
  if (hasState(state)) {
    title.push(`Queue #${state.queueNumber.toString()}`);
    title.push(`(${state.seriesScore})`);
  }
  if (displayTitle !== "") {
    title.push("|");
    title.push(displayTitle);
  }
  title.push("Live Tracker - Guilty Spark");

  const seriesOverviewMatches = hasState(state) ? toLiveSeriesOverviewMatches(state, detailState.detailViewModel) : [];
  const seriesOverviewTeams = hasState(state) ? toLiveSeriesOverviewTeams(state, team1Color, team2Color) : [];

  const settingsTrigger = (
    <SettingsTrigger
      compact={viewMode === "streamer"}
      triggerRef={settingsTriggerRef}
      onClick={(): void => {
        setIsSettingsOpen(true);
      }}
    />
  );

  const settingsDialog = (
    <SeriesSettingsDialog
      context="live"
      isOpen={isSettingsOpen}
      returnFocusRef={settingsTriggerRef}
      settings={settings}
      viewMode={viewMode}
      availablePlayers={availablePlayers}
      defaultTitle={state?.guildName}
      defaultSubtitle={state != null ? `Queue #${state.queueNumber.toString()}` : undefined}
      server={state?.guildId}
      queue={state?.queueNumber}
      onClose={(): void => {
        setIsSettingsOpen(false);
      }}
      onSettingsChange={setSettings}
      onViewModeChange={handleSetViewMode}
      onViewPreviewChange={(enabled): void => {
        setSettings({
          ...settings,
          global: {
            ...settings.global,
            viewPreview: enabled,
          },
        });
      }}
    />
  );

  const settingsUi = (
    <>
      {settingsTrigger}
      {settingsDialog}
    </>
  );

  const statsGutter = viewMode === "wide" ? "0" : undefined;
  const contentClassName = classNames(styles.contentContainer, styles[viewMode]);
  const beforeMatchContent = new Map<string, React.ReactNode>();
  for (const [matchId, notices] of matchSubstitutions.byMatchId) {
    beforeMatchContent.set(matchId, <>{notices.map((notice) => substitutionNotice(notice, contentClassName))}</>);
  }
  const afterMatchesContent = (
    <>{matchSubstitutions.trailing.map((notice) => substitutionNotice(notice, contentClassName))}</>
  );

  // Render streamer overlay if in streamer mode
  if (viewMode === "streamer" && state) {
    return (
      <>
        <title>{title.join(" ")}</title>
        <StreamerOverlay
          teamColors={teamColorsArray}
          gameModeIconUrl={gameModeIconSrc}
          settings={settings}
          settingsUi={settingsUi}
        />
      </>
    );
  }

  return (
    <>
      <title>{title.join(" ")}</title>
      <Container className={classNames(styles.pageHeader, styles.contentContainer, styles[viewMode])}>
        <div className={styles.headerBar}>
          <div className={styles.headerLeft}>
            <Heading tagName="h1" styleAs="h3">
              {queueTitle}
            </Heading>
            <div className={styles.headerSubtitle}>{pageSubtitle}</div>
          </div>

          <div className={styles.headerRight}>
            <div className={styles.headerMetaRow}>
              <span className={styles.headerMetaLabel}>Last updated</span>
              <span className={styles.headerMetaValue}>
                {state ? <ReactTimeAgo date={new Date(state.lastUpdateTime)} locale="en" /> : "-"}
              </span>
            </div>
            <div className={styles.headerMetaRow}>
              <span className={styles.headerMetaLabel}>Status</span>
              <span id="status-text" className={classNames(styles.headerMetaValue, trackerInfo.statusClassName)}>
                {trackerInfo.statusText}
              </span>
            </div>
          </div>
        </div>
      </Container>

      <div className={classNames(styles.dataContainer, styles[viewMode])}>
        {settingsDialog}
        {state?.status === "stopped" ? (
          <Container className={classNames(styles.contentContainer, styles[viewMode])}>
            <Alert variant="info">The series has completed. Tracker stopped.</Alert>
          </Container>
        ) : null}

        {state ? (
          <>
            {hasState(state) && (
              <Container className={classNames(styles.contentContainer, styles[viewMode])}>
                <div className={styles.overviewHeader}>
                  <Heading tagName="h2" styleAs="h3">
                    Series overview
                  </Heading>
                  {settingsTrigger}
                </div>
                <SeriesOverview
                  score={state.seriesScore}
                  matches={seriesOverviewMatches}
                  teams={seriesOverviewTeams}
                  waitingMessage={hasMatches ? undefined : "Waiting for first match to complete..."}
                />
              </Container>
            )}
            {hasState(state) && hasMatches && (
              <Container
                mobileDown="0"
                tabletUp={statsGutter}
                desktopUp={statsGutter}
                ultrawideUp={statsGutter}
                className={contentClassName}
              >
                {detailState.seriesDetailStatus === ComponentLoaderStatus.ERROR && (
                  <ErrorState
                    message={detailState.seriesDetailError ?? "Unable to load series stats"}
                    onRetry={onRetrySeriesDetails}
                  />
                )}
                {detailState.detailViewModel != null && (
                  <>
                    {detailState.detailViewModel.seriesStats != null &&
                      detailState.seriesDetail != null &&
                      (detailState.seriesDetailStatus === ComponentLoaderStatus.ERROR ||
                        detailState.seriesDetail.matches.matchIds.length !== state.matches.length ||
                        state.matches.some(
                          (match, index) => detailState.seriesDetail?.matches.matchIds[index] !== match.matchId,
                        )) && <Alert variant="info">Series totals reflect previously loaded matches.</Alert>}
                    <SeriesStatsView
                      {...detailState.detailViewModel}
                      showSeriesTitle={true}
                      showSeriesOverview={false}
                      noGutter={true}
                      wide={viewMode === "wide"}
                      showMatches={false}
                      onAnalyticsTabSelected={onAnalyticsTabSelected}
                    />
                  </>
                )}
                <LiveProgressiveMatches
                  matches={progressiveMatches}
                  wide={viewMode === "wide"}
                  beforeMatchContent={beforeMatchContent}
                  afterMatchesContent={detailState.seriesDetail != null ? afterMatchesContent : null}
                  onAnalyticsTabSelected={onAnalyticsTabSelected}
                />
              </Container>
            )}
            {hasState(state) && !hasMatches && state.seriesStartedAt == null && state.playersAssociationData && (
              <PlayerPreSeriesInfo
                className={classNames(styles.contentContainer, styles[viewMode])}
                teams={state.teams}
                playersAssociationData={state.playersAssociationData}
                teamColors={teamColorsArray}
              />
            )}
            {hasState(state) && !hasMatches && state.seriesStartedAt != null && (
              <>
                {livePreSeriesState.livePreSeriesStatus === ComponentLoaderStatus.ERROR ||
                (livePreSeriesState.livePreSeriesStatus === ComponentLoaderStatus.LOADED &&
                  livePreSeriesState.livePreSeriesPlayersAssociationData == null) ? (
                  <Container className={contentClassName}>
                    <ErrorState
                      message={livePreSeriesState.livePreSeriesError ?? "Captured player info is unavailable."}
                      onRetry={onRetryLivePreSeries}
                    />
                  </Container>
                ) : livePreSeriesState.livePreSeriesStatus !== ComponentLoaderStatus.LOADED ? (
                  <Container className={contentClassName}>
                    <LoadingState text="Loading captured player info..." />
                  </Container>
                ) : null}
                {livePreSeriesState.livePreSeriesPlayersAssociationData != null && (
                  <PlayerPreSeriesInfo
                    className={contentClassName}
                    teams={state.teams}
                    playersAssociationData={livePreSeriesState.livePreSeriesPlayersAssociationData}
                    teamColors={teamColorsArray}
                  />
                )}
              </>
            )}
            {hasState(state) &&
              (!hasMatches || detailState.seriesDetail == null) &&
              sortedSubstitutionsList.length > 0 && (
                <Container className={classNames(styles.contentContainer, styles[viewMode])}>
                  {sortedSubstitutionsList.map((substitution) => (
                    <Alert
                      key={`${substitution.timestamp}:${substitution.playerOutId}:${substitution.playerInId}`}
                      variant="info"
                      icon="↔️"
                    >
                      <strong>{substitution.playerInDisplayName}</strong> subbed in for{" "}
                      <strong>{substitution.playerOutDisplayName}</strong> ({substitution.teamName})
                    </Alert>
                  ))}
                </Container>
              )}
          </>
        ) : (
          <Container className={classNames(styles.contentContainer, styles[viewMode])}>
            <Alert variant="info">{trackerInfo.statusText}</Alert>
          </Container>
        )}
      </div>
    </>
  );
}

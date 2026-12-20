import type React from "react";
import { createRef, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import classNames from "classnames";
import { CSSTransition } from "react-transition-group";
import ReactTimeAgo from "react-time-ago";
import { addMinutes, isValid, parseISO } from "date-fns";
import { UnreachableError } from "@guilty-spark/shared/base/unreachable-error";
import type { TrackerStatus } from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import { summarizeSeriesOutcome } from "@guilty-spark/shared/halo/match-enrichment";
import type { AnalyticsModule } from "@guilty-spark/shared/contracts/stats/match-analytics";
import { Alert } from "../../alert/alert";
import { Heading } from "../../heading/heading";
import { Button } from "../../button/button";
import { Container } from "../../container/container";
import { LoadingState } from "../../loading-state/loading-state";
import { OutcomeBadge } from "../../outcome-badge/outcome-badge";
import { MatchStats } from "../../stats/match-stats";
import { StatsHeader } from "../../stats/stats-header";
import { createSeriesStatsContent } from "../../series-stats/create";
import { PlayerPreSeriesInfo } from "../../player-pre-series-info/player-pre-series-info";
import { SeriesOverview } from "../../series-overview/series-overview";
import type { TrackerViewConnectionStatus } from "../../../services/individual-tracker/view-types";
import { gameModeIconSrc } from "../game-mode-icon";
import {
  buildMatchHeaderMetadata,
  buildMatchHeaderTitle,
  buildSeriesHeaderMetadata,
  matchHeaderBackgroundStyle,
  seriesHeaderBackgroundStyle,
} from "../stats-panel-header";
import { useRotatingBackgroundTick } from "../use-rotating-background-tick";
import { StatsHighlights } from "./stats-highlights";
import type { IndividualTrackerViewerRenderModel, ViewerEntryState, ViewerTimelineItem } from "./types";
import styles from "./individual-tracker-viewer.module.css";

interface IndividualTrackerViewerProps {
  readonly renderModel: IndividualTrackerViewerRenderModel;
  readonly connectionStatus: TrackerViewConnectionStatus;
  readonly expandedEntryKeys: ReadonlySet<string>;
  readonly entryStates: ReadonlyMap<string, ViewerEntryState>;
  readonly canManage: boolean;
  readonly refreshPending: boolean;
  readonly titleSuffix?: string;
  readonly titleTagName?: "h1" | "h2";
  readonly showStatusBadge?: boolean;
  readonly disableNewEntryTracking?: boolean;
  readonly hasMore?: boolean;
  readonly loadingMore?: boolean;
  readonly scrollRootRef?: React.RefObject<HTMLElement | null> | undefined;
  readonly jumpToLatestPortalTarget?: HTMLElement | null | undefined;
  readonly onToggleEntry: (item: ViewerTimelineItem) => void;
  readonly onBackToManage: () => void;
  readonly onRefresh: () => void;
  readonly onLoadAnalytics?:
    ((item: ViewerTimelineItem, module: AnalyticsModule, matchId?: string) => void) | undefined;
  readonly onLoadMore?: () => void;
}

function TickerMedalWarning(): React.ReactElement {
  return (
    <Alert variant="warning">
      Some medal rarity data is unavailable; affected medals are omitted from the overlay ticker.
    </Alert>
  );
}

function entryKey(item: ViewerTimelineItem): string {
  if (item.type === "match") {
    return `match:${item.match.matchId}`;
  }
  return `series:${item.series.id}`;
}

function clampScrollOffset(targetOffset: number, maxOffset: number): number {
  return Math.min(Math.max(targetOffset, 0), Math.max(maxOffset, 0));
}

function isNearLatest(scrollRoot: HTMLElement | null, latestEntry: HTMLElement | null): boolean {
  const threshold = 200;
  if (latestEntry == null) {
    return (scrollRoot?.scrollTop ?? window.scrollY) <= threshold;
  }

  const latestEntryTop = latestEntry.getBoundingClientRect().top;
  if (scrollRoot == null) {
    const targetOffset = latestEntryTop + window.scrollY;
    const maxOffset = document.documentElement.scrollHeight - window.innerHeight;
    const reachableTarget = clampScrollOffset(targetOffset, maxOffset);
    return Math.abs(window.scrollY - reachableTarget) <= threshold;
  }

  const scrollRootBounds = scrollRoot.getBoundingClientRect();
  const scale =
    scrollRootBounds.height > 0 && scrollRoot.clientHeight > 0 ? scrollRoot.clientHeight / scrollRootBounds.height : 1;
  const targetOffset = scrollRoot.scrollTop + (latestEntryTop - scrollRootBounds.top) * scale;
  const maxOffset = scrollRoot.scrollHeight - scrollRoot.clientHeight;
  const reachableTarget = clampScrollOffset(targetOffset, maxOffset);
  return Math.abs(scrollRoot.scrollTop - reachableTarget) <= threshold;
}

function statusLabel(status: TrackerStatus): string {
  switch (status) {
    case "active": {
      return "Active";
    }
    case "paused": {
      return "Paused";
    }
    case "stopped": {
      return "Stopped";
    }
    default: {
      throw new UnreachableError(status);
    }
  }
}

type ViewerStatusTone = "active" | "paused" | "stopped" | "syncing" | "degraded";

function getViewerStatusBadge(
  trackerStatus: TrackerStatus,
  connectionStatus: TrackerViewConnectionStatus,
): { label: string; tone: ViewerStatusTone } {
  if (trackerStatus !== "active") {
    switch (trackerStatus) {
      case "paused": {
        return { label: statusLabel(trackerStatus), tone: "paused" };
      }
      case "stopped": {
        return { label: statusLabel(trackerStatus), tone: "stopped" };
      }
      default: {
        throw new UnreachableError(trackerStatus);
      }
    }
  }

  switch (connectionStatus) {
    case "connected": {
      return { label: "Active", tone: "active" };
    }
    case "connecting": {
      return { label: "Connecting", tone: "syncing" };
    }
    case "disconnected": {
      return { label: "Reconnecting", tone: "syncing" };
    }
    case "error": {
      return { label: "Connection issue", tone: "degraded" };
    }
    case "not_found": {
      return { label: "Not found", tone: "degraded" };
    }
    case "stopped": {
      return { label: "Stopped", tone: "stopped" };
    }
    default: {
      throw new UnreachableError(connectionStatus);
    }
  }
}

function parseDate(value: string | null): Date | null {
  if (value == null) {
    return null;
  }

  const date = parseISO(value);
  return isValid(date) ? date : null;
}

function latestTimelineEntryKey(timeline: readonly ViewerTimelineItem[]): string | null {
  const firstItem = timeline.at(0);
  if (firstItem == null) {
    return null;
  }

  let latestItem = firstItem;
  let latestStartTime = parseDate(firstItem.type === "match" ? firstItem.match.startTime : firstItem.series.startTime);

  for (const item of timeline) {
    const startTime = parseDate(item.type === "match" ? item.match.startTime : item.series.startTime);
    if (startTime == null) {
      continue;
    }

    if (latestStartTime == null || startTime.getTime() > latestStartTime.getTime()) {
      latestItem = item;
      latestStartTime = startTime;
    }
  }

  return entryKey(latestItem);
}

function preSeriesStatusMessage(totalTrackedMatches: number): string {
  if (totalTrackedMatches === 0) {
    return "Series is active and waiting for the first tracked match.";
  }

  return "Series is active and waiting for additional tracked matches.";
}

function handleEntryHeaderKeyDown(
  event: React.KeyboardEvent<HTMLDivElement>,
  item: ViewerTimelineItem,
  onToggleEntry: (item: ViewerTimelineItem) => void,
): void {
  if (event.key !== "Enter" && event.key !== " ") {
    return;
  }

  event.preventDefault();
  onToggleEntry(item);
}

function lastUpdateContent(renderModel: IndividualTrackerViewerRenderModel): React.ReactNode {
  const lastUpdatedDate = parseDate(renderModel.lastUpdateTime);
  if (lastUpdatedDate == null) {
    return "unknown";
  }

  return <ReactTimeAgo date={lastUpdatedDate} locale="en" />;
}

function nextUpdateContent(renderModel: IndividualTrackerViewerRenderModel): React.ReactNode {
  if (renderModel.status === "paused") {
    return "paused";
  }

  if (renderModel.status === "stopped") {
    return "stopped";
  }

  const lastUpdatedDate = parseDate(renderModel.lastUpdateTime);
  if (lastUpdatedDate == null) {
    return "unavailable";
  }

  return <ReactTimeAgo date={addMinutes(lastUpdatedDate, 3)} locale="en" />;
}

function connectionAwareNextUpdate(
  renderModel: IndividualTrackerViewerRenderModel,
  statusBadge: { label: string; tone: ViewerStatusTone },
): React.ReactNode {
  if (statusBadge.tone === "syncing") {
    return "reconnecting";
  }

  if (statusBadge.tone === "degraded") {
    return "connection issue";
  }

  return nextUpdateContent(renderModel);
}

function matchHeaderBackgroundStyleForEntry(
  mapBackgroundUrl: string,
  state: ViewerEntryState | undefined,
): CSSProperties {
  const fallback =
    state?.kind === "match" && state.state.status === "loaded" ? state.state.gameMapThumbnailUrl : undefined;
  return matchHeaderBackgroundStyle(mapBackgroundUrl, fallback);
}

export function IndividualTrackerViewer({
  renderModel,
  connectionStatus,
  expandedEntryKeys,
  entryStates,
  canManage,
  refreshPending,
  titleSuffix = "Tracker",
  titleTagName = "h1",
  showStatusBadge = true,
  disableNewEntryTracking = false,
  hasMore,
  loadingMore,
  scrollRootRef,
  jumpToLatestPortalTarget,
  onToggleEntry,
  onBackToManage,
  onRefresh,
  onLoadAnalytics,
  onLoadMore,
}: IndividualTrackerViewerProps): React.ReactElement {
  const SeriesStatsContent = useMemo(() => createSeriesStatsContent(), []);
  const latestEntryRef = useRef<HTMLDivElement | null>(null);
  const entryRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const entryBodyRefs = useRef(new Map<string, React.RefObject<HTMLDivElement | null>>());
  const previousExpandedEntryKeysRef = useRef<ReadonlySet<string>>(expandedEntryKeys);
  const lastTimelineLengthRef = useRef<number>(renderModel.timeline.length);
  const nearLatestRef = useRef<boolean>(true);
  const [isNearLatestNow, setIsNearLatestNow] = useState(true);
  const [unseenEntries, setUnseenEntries] = useState(0);
  const {
    tick: seriesBackgroundTick,
    isTransitioning: isSeriesBackgroundTransitioning,
    isGlitching: isSeriesBackgroundGlitching,
  } = useRotatingBackgroundTick();

  const { timeline } = renderModel;
  const latestEntryKey = useMemo(() => latestTimelineEntryKey(timeline), [timeline]);

  function getEntryBodyRef(key: string): React.RefObject<HTMLDivElement | null> {
    const existingRef = entryBodyRefs.current.get(key);
    if (existingRef != null) {
      return existingRef;
    }

    const newRef = createRef<HTMLDivElement>();
    entryBodyRefs.current.set(key, newRef);
    return newRef;
  }

  const scrollToLatest = useCallback((): void => {
    latestEntryRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  useEffect(() => {
    const scrollRoot = scrollRootRef?.current ?? null;
    const scrollTarget = scrollRoot ?? window;
    function onScrollOrResize(): void {
      const nearLatest = isNearLatest(scrollRoot, latestEntryRef.current);
      nearLatestRef.current = nearLatest;
      setIsNearLatestNow(nearLatest);
      if (nearLatest) {
        setUnseenEntries(0);
      }
    }

    onScrollOrResize();
    scrollTarget.addEventListener("scroll", onScrollOrResize, { passive: true });
    window.addEventListener("resize", onScrollOrResize);
    return (): void => {
      scrollTarget.removeEventListener("scroll", onScrollOrResize);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [scrollRootRef]);

  useEffect(() => {
    const previousLength = lastTimelineLengthRef.current;
    const nextLength = timeline.length;
    // Growth here normally means a new match was discovered by the live tracker. On pages that
    // reuse this component without a live tracker (e.g. paginated match history), any growth is
    // user-initiated (search, "Load more") and should not trigger the new-entry scroll/banner.
    if (nextLength > previousLength && !disableNewEntryTracking) {
      const delta = nextLength - previousLength;
      if (nearLatestRef.current) {
        scrollToLatest();
      } else {
        setUnseenEntries((current) => current + delta);
      }
    }
    lastTimelineLengthRef.current = nextLength;
  }, [timeline.length, scrollToLatest, disableNewEntryTracking]);

  useEffect(() => {
    for (const key of expandedEntryKeys) {
      if (!previousExpandedEntryKeysRef.current.has(key)) {
        entryRefs.current.get(key)?.scrollIntoView({ behavior: "smooth", block: "start" });
        break;
      }
    }

    previousExpandedEntryKeysRef.current = expandedEntryKeys;
  }, [expandedEntryKeys]);

  const statusBadge = getViewerStatusBadge(renderModel.status, connectionStatus);
  const canRefresh = statusBadge.tone === "active";
  const refreshHint = (
    <>
      Last update: {lastUpdateContent(renderModel)} | Next update: {connectionAwareNextUpdate(renderModel, statusBadge)}
    </>
  );
  const jumpToLatestButton =
    !isNearLatestNow || unseenEntries > 0 ? (
      <button
        type="button"
        className={styles.jumpToLatestButton}
        onClick={(): void => {
          scrollToLatest();
          setUnseenEntries(0);
        }}
      >
        {unseenEntries > 0 ? `Jump to latest (${unseenEntries.toString()} new)` : "Jump to latest"}
      </button>
    ) : null;

  return (
    <>
      {canManage && (
        <Container>
          <div className={styles.viewerActionBar}>
            <Button variant="secondary" size="small" className={styles.backButton} onClick={onBackToManage}>
              Back to manager
            </Button>

            <div className={styles.viewerActionRight}>
              <p className={styles.refreshHint}>{refreshHint}</p>
              <Button
                variant="secondary"
                size="small"
                loading={refreshPending}
                onClick={onRefresh}
                disabled={refreshPending || !canRefresh}
              >
                Refresh
              </Button>
            </div>
          </div>
        </Container>
      )}
      <Container>
        <div className={styles.header}>
          <Heading tagName={titleTagName} styleAs="h3" variant="display">
            {renderModel.displayName} {titleSuffix}
          </Heading>
          {showStatusBadge && (
            <div className={styles.badges}>
              <span
                className={classNames(styles.statusBadge, {
                  [styles.statusActive]: statusBadge.tone === "active",
                  [styles.statusPaused]: statusBadge.tone === "paused",
                  [styles.statusStopped]: statusBadge.tone === "stopped",
                  [styles.statusSyncing]: statusBadge.tone === "syncing",
                  [styles.statusDegraded]: statusBadge.tone === "degraded",
                })}
              >
                {statusBadge.label}
              </span>
              {renderModel.isLive && <span className={styles.liveBadge}>Live</span>}
            </div>
          )}
        </div>
      </Container>
      <section className={styles.matchesSection}>
        <Container>
          <Heading tagName="h2" styleAs="h5">
            Tracked Gameplay
          </Heading>
        </Container>
        <Container mobileDown="0">
          <StatsHighlights items={renderModel.statsHighlights ?? []} />
        </Container>
        {timeline.length === 0 ? (
          <Container>
            <Alert variant="info">No matches tracked yet.</Alert>
          </Container>
        ) : (
          <div className={styles.entriesList}>
            {timeline.map((item, index) => {
              const key = entryKey(item);
              const isExpanded = expandedEntryKeys.has(key);
              const state = entryStates.get(key);
              const isLatest = key === latestEntryKey;

              if (item.type === "match") {
                const { match } = item;
                const entryRef = isLatest
                  ? (element: HTMLDivElement | null): void => {
                      if (element == null) {
                        entryRefs.current.delete(key);
                      } else {
                        entryRefs.current.set(key, element);
                      }
                      latestEntryRef.current = element;
                    }
                  : (element: HTMLDivElement | null): void => {
                      if (element == null) {
                        entryRefs.current.delete(key);
                      } else {
                        entryRefs.current.set(key, element);
                      }
                    };

                return (
                  <div key={key} className={styles.entry} ref={entryRef}>
                    <Container>
                      <div
                        role="button"
                        tabIndex={0}
                        className={styles.entryHeaderButton}
                        onClick={(): void => {
                          onToggleEntry(item);
                        }}
                        onKeyDown={(event): void => {
                          handleEntryHeaderKeyDown(event, item, onToggleEntry);
                        }}
                        aria-expanded={isExpanded}
                        aria-label={`Match ${match.gameModeName} on ${match.mapName}`}
                      >
                        <StatsHeader
                          title={buildMatchHeaderTitle(match)}
                          subtitle={match.subtitle}
                          metadata={buildMatchHeaderMetadata(match)}
                          backgroundStyle={matchHeaderBackgroundStyleForEntry(match.mapBackgroundUrl, state)}
                          rightContent={
                            <div className={styles.entryHeaderRight}>
                              <div className={styles.entryHeaderVisuals}>
                                <img
                                  src={gameModeIconSrc(match.gameVariantCategory)}
                                  alt={match.gameModeName}
                                  className={styles.entryModeIcon}
                                />
                                <OutcomeBadge outcome={match.outcome} />
                              </div>
                              <span
                                className={classNames(styles.entryChevron, {
                                  [styles.entryChevronExpanded]: isExpanded,
                                })}
                                aria-hidden="true"
                              >
                                <svg viewBox="0 0 12 12" focusable="false" className={styles.entryChevronIcon}>
                                  <path d="M2.5 4.5 6 8l3.5-3.5" />
                                </svg>
                              </span>
                            </div>
                          }
                        />
                      </div>
                    </Container>

                    <CSSTransition
                      in={isExpanded}
                      timeout={300}
                      classNames={{
                        enter: styles.entryBodyEnter,
                        enterActive: styles.entryBodyEnterActive,
                        enterDone: styles.entryBodyEnterDone,
                        exit: styles.entryBodyExit,
                        exitActive: styles.entryBodyExitActive,
                        exitDone: styles.entryBodyExitDone,
                      }}
                      unmountOnExit
                      nodeRef={getEntryBodyRef(key)}
                    >
                      <div ref={getEntryBodyRef(key)} className={styles.entryBody}>
                        <div className={styles.entryBodyInner}>
                          <Container mobileDown="0" tabletUp="0" desktopUp="0" ultrawideUp="0" wide>
                            {state == null || (state.kind === "match" && state.state.status === "loading") ? (
                              <LoadingState text="Loading match stats..." />
                            ) : state.kind === "match" && state.state.status === "error" ? (
                              <Alert variant="error">{state.state.message}</Alert>
                            ) : state.kind === "match" && state.state.status === "loaded" ? (
                              <>
                                {state.state.hasUnavailableTickerMedals === true && <TickerMedalWarning />}
                                <MatchStats
                                  data={state.state.data}
                                  id={`match-${state.state.matchId}`}
                                  backgroundImageUrl=""
                                  gameModeIconUrl={gameModeIconSrc(state.state.gameVariantCategory)}
                                  gameModeAlt=""
                                  matchNumber={index + 1}
                                  gameTypeAndMap={match.mapName}
                                  duration={state.state.duration}
                                  score={match.score}
                                  startTime={state.state.startTime}
                                  endTime={state.state.endTime}
                                  teamColors={renderModel.teamColors}
                                  killMatrixPivotData={state.state.killMatrixPivotData}
                                  transposedKillMatrixPivotData={state.state.transposedKillMatrixPivotData}
                                  crossTeamData={state.state.crossTeamKillMatrixData}
                                  swappedCrossTeamData={state.state.swappedCrossTeamKillMatrixData}
                                  killMatrixStatus={state.state.killMatrixStatus}
                                  scoreProgressionStatus={state.state.scoreProgressionStatus}
                                  scoreProgressionViewData={state.state.scoreProgressionViewData}
                                  onAnalyticsTabSelected={(module): void => {
                                    onLoadAnalytics?.(item, module);
                                  }}
                                  showHeader={false}
                                />
                              </>
                            ) : (
                              <Alert variant="error">Unexpected entry state.</Alert>
                            )}
                          </Container>
                        </div>
                      </div>
                    </CSSTransition>
                  </div>
                );
              }

              const { series } = item;
              const entryRef = isLatest
                ? (element: HTMLDivElement | null): void => {
                    if (element == null) {
                      entryRefs.current.delete(key);
                    } else {
                      entryRefs.current.set(key, element);
                    }
                    latestEntryRef.current = element;
                  }
                : (element: HTMLDivElement | null): void => {
                    if (element == null) {
                      entryRefs.current.delete(key);
                    } else {
                      entryRefs.current.set(key, element);
                    }
                  };

              return (
                <div key={key} className={classNames(styles.entry, styles.seriesEntry)} ref={entryRef}>
                  <Container>
                    <div
                      role="button"
                      tabIndex={0}
                      className={styles.entryHeaderButton}
                      onClick={(): void => {
                        onToggleEntry(item);
                      }}
                      onKeyDown={(event): void => {
                        handleEntryHeaderKeyDown(event, item, onToggleEntry);
                      }}
                      aria-expanded={isExpanded}
                      aria-label={`Series ${series.title}`}
                    >
                      <StatsHeader
                        title={series.title}
                        subtitle={series.subtitle}
                        metadata={buildSeriesHeaderMetadata(series)}
                        backgroundStyle={seriesHeaderBackgroundStyle(
                          series.matchBackgroundUrls,
                          seriesBackgroundTick,
                          isSeriesBackgroundTransitioning,
                          isSeriesBackgroundGlitching,
                        )}
                        rightContent={
                          <div className={styles.entryHeaderRight}>
                            <div className={styles.entryHeaderVisuals}>
                              <div className={styles.seriesModeIcons}>
                                {series.iconMatches.map((seriesMatch, iconIndex) => (
                                  <img
                                    key={`${seriesMatch.matchId}:${iconIndex.toString()}`}
                                    src={gameModeIconSrc(seriesMatch.gameVariantCategory)}
                                    alt={seriesMatch.gameModeName}
                                    className={classNames(styles.entryModeIcon, {
                                      [styles.seriesModeIconMuted]: seriesMatch.outcome === "Loss",
                                    })}
                                  />
                                ))}
                              </div>
                              <OutcomeBadge
                                outcome={
                                  series.isActive
                                    ? "In progress"
                                    : summarizeSeriesOutcome(series.matches.map((seriesMatch) => seriesMatch.outcome))
                                }
                              />
                            </div>
                            <span
                              className={classNames(styles.entryChevron, {
                                [styles.entryChevronExpanded]: isExpanded,
                              })}
                              aria-hidden="true"
                            >
                              <svg viewBox="0 0 12 12" focusable="false" className={styles.entryChevronIcon}>
                                <path d="M2.5 4.5 6 8l3.5-3.5" />
                              </svg>
                            </span>
                          </div>
                        }
                      />
                    </div>
                  </Container>

                  <CSSTransition
                    in={isExpanded}
                    timeout={300}
                    classNames={{
                      enter: styles.entryBodyEnter,
                      enterActive: styles.entryBodyEnterActive,
                      enterDone: styles.entryBodyEnterDone,
                      exit: styles.entryBodyExit,
                      exitActive: styles.entryBodyExitActive,
                      exitDone: styles.entryBodyExitDone,
                    }}
                    unmountOnExit
                    nodeRef={getEntryBodyRef(key)}
                  >
                    <div ref={getEntryBodyRef(key)} className={classNames(styles.entryBody, styles.seriesEntryBody)}>
                      <div className={styles.entryBodyInner}>
                        <Container wide>
                          <SeriesOverview {...series.seriesOverview} />
                        </Container>
                        {series.matches.length === 0 ? (
                          <>
                            <Container className={styles.preSeriesNotice}>
                              <Alert variant="info">
                                {series.emptyMessage ?? preSeriesStatusMessage(renderModel.accumulated.total)}
                              </Alert>
                            </Container>
                            {series.preSeriesTableData != null && series.teams.length > 0 && (
                              <PlayerPreSeriesInfo
                                className={styles.preSeriesInfo}
                                teams={series.preSeriesTableData.teams}
                                playersAssociationData={series.preSeriesTableData.playersAssociationData}
                                teamColors={series.detailTeamColors ?? renderModel.teamColors}
                              />
                            )}
                          </>
                        ) : (
                          <Container mobileDown="0" tabletUp="0" desktopUp="0" ultrawideUp="0" wide>
                            {state == null || (state.kind === "series" && state.state.status === "loading") ? (
                              <LoadingState text="Loading series stats..." />
                            ) : state.kind === "series" && state.state.status === "error" ? (
                              <Alert variant="error">{state.state.message}</Alert>
                            ) : state.kind === "series" && state.state.status === "loaded" ? (
                              <>
                                {state.state.hasUnavailableTickerMedals === true && <TickerMedalWarning />}
                                <SeriesStatsContent
                                  data={state.state.data}
                                  analyticsByMatchId={state.state.analyticsByMatchId}
                                  teamColors={series.teamColors ?? renderModel.teamColors}
                                  showSeriesTitle={true}
                                  showSeriesOverview={false}
                                  noGutter={true}
                                  wide={true}
                                  onAnalyticsTabSelected={(module, matchId): void => {
                                    onLoadAnalytics?.(item, module, matchId);
                                  }}
                                />
                              </>
                            ) : (
                              <Alert variant="error">Unexpected entry state.</Alert>
                            )}
                          </Container>
                        )}
                      </div>
                    </div>
                  </CSSTransition>
                </div>
              );
            })}
          </div>
        )}
        {hasMore === true && onLoadMore != null && (
          <Container mobileDown="0" className={styles.loadMoreRow}>
            <Button variant="secondary" loading={loadingMore} disabled={loadingMore} onClick={onLoadMore}>
              Load more
            </Button>
          </Container>
        )}
      </section>

      {jumpToLatestPortalTarget == null || jumpToLatestButton == null
        ? jumpToLatestButton
        : createPortal(jumpToLatestButton, jumpToLatestPortalTarget)}
    </>
  );
}

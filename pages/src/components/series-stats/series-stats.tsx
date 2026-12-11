import { Fragment } from "react";
import type { CSSProperties, ReactElement, ReactNode } from "react";
import type { AnalyticsModule } from "@guilty-spark/shared/contracts/stats/match-analytics";
import classNames from "classnames";
import { Heading } from "../heading/heading";
import { Container } from "../container/container";
import { Alert } from "../alert/alert";
import { MatchStats as MatchStatsView } from "../stats/match-stats";
import { SeriesStats as SeriesTotalsStats } from "../stats/series-stats";
import styles from "./series-stats.module.css";
import type { SeriesMatchDetail, SeriesMatchSummary, SeriesStatsViewModel, SeriesTeamCard } from "./types";

interface SeriesStatsViewProps extends SeriesStatsViewModel {
  readonly showSeriesTitle?: boolean;
  readonly showSeriesOverview?: boolean | undefined;
  readonly noGutter?: boolean;
  readonly wide?: boolean;
  readonly useStableTeamCardKeys?: boolean | undefined;
  readonly showRosterNotices?: boolean | undefined;
  readonly beforeMatchContent?: ReadonlyMap<string, ReactNode> | undefined;
  readonly afterMatchesContent?: ReactNode;
  readonly onAnalyticsTabSelected?: ((module: AnalyticsModule, matchId?: string) => void) | undefined;
  readonly showMatches?: boolean | undefined;
}

interface MatchSummaryItemProps {
  readonly summary: SeriesMatchSummary;
}

function MatchSummaryItem({ summary }: MatchSummaryItemProps): ReactElement {
  return (
    <li
      className={styles.seriesScore}
      style={
        {
          "--series-score-bg": `url(${summary.gameMapThumbnailUrl})`,
          "--team-color": summary.winningTeamColorHex ?? "transparent",
        } as CSSProperties
      }
    >
      <a href={`#${summary.matchId}`} className={styles.seriesScoreLink}>
        <img src={summary.gameModeIconUrl} alt={summary.gameModeAlt} className={styles.gameTypeIcon} />
        {summary.gameScore}
        {summary.gameSubScore != null ? <span className={styles.seriesSubScore}>({summary.gameSubScore})</span> : null}
        <span className={styles.gameTypeAndMap}>{summary.gameMap}</span>
      </a>
    </li>
  );
}

interface TeamCardSectionProps {
  readonly team: SeriesTeamCard;
}

function TeamCardSection({ team }: TeamCardSectionProps): ReactElement {
  return (
    <section className={styles.teamCard} style={{ "--team-color": team.teamColorHex } as CSSProperties}>
      <Heading tagName="h3" className={styles.teamName}>
        {team.name}
      </Heading>
      <ul className={styles.playerList}>
        {team.players.map((player, playerIndex) => (
          <li key={`${team.name}:${player}:${playerIndex.toString()}`}>{player}</li>
        ))}
      </ul>
    </section>
  );
}

interface MatchDetailSectionProps {
  readonly detail: SeriesMatchDetail;
  readonly noGutter?: boolean;
  readonly wide?: boolean;
  readonly renderAnchor?: boolean;
  readonly onAnalyticsTabSelected?: ((module: AnalyticsModule, matchId?: string) => void) | undefined;
}

export function MatchDetailSection({
  detail,
  noGutter,
  wide,
  renderAnchor = true,
  onAnalyticsTabSelected,
}: MatchDetailSectionProps): ReactElement {
  const statsGutter = noGutter === true || wide === true ? "0" : undefined;

  return (
    <Container
      mobileDown="0"
      tabletUp={statsGutter}
      desktopUp={statsGutter}
      ultrawideUp={statsGutter}
      wide={wide}
      className={classNames(styles.contentContainer, { [styles.noGutter]: noGutter })}
    >
      {detail.data != null ? (
        <MatchStatsView
          data={detail.data}
          id={renderAnchor ? detail.matchId : undefined}
          backgroundImageUrl={detail.gameMapThumbnailUrl}
          gameModeIconUrl={detail.gameModeIconUrl}
          gameModeAlt={detail.gameModeAlt}
          matchNumber={detail.matchNumber}
          gameTypeAndMap={detail.gameTypeAndMap}
          duration={detail.duration}
          score={detail.score}
          startTime={detail.startTime}
          endTime={detail.endTime}
          teamColors={detail.teamColors}
          killMatrixPivotData={detail.killMatrixPivotData}
          transposedKillMatrixPivotData={detail.transposedKillMatrixPivotData}
          crossTeamData={detail.crossTeamKillMatrixData}
          swappedCrossTeamData={detail.swappedCrossTeamKillMatrixData}
          killMatrixStatus={detail.killMatrixStatus}
          scoreProgressionStatus={detail.scoreProgressionStatus}
          scoreProgressionViewData={detail.scoreProgressionViewData}
          pendingCore={detail.pendingCore}
          onAnalyticsTabSelected={(module): void => onAnalyticsTabSelected?.(module, detail.matchId)}
        />
      ) : (
        <div id={renderAnchor ? detail.matchId : undefined} className={styles.matchAnchor}>
          <Alert variant="warning">Failed to load detailed stats for match {detail.matchId}.</Alert>
        </div>
      )}
    </Container>
  );
}

export function SeriesStatsView({
  seriesScore,
  seriesStatsWarning,
  matchSummaries,
  teams,
  seriesStats,
  matchDetails,
  showSeriesTitle,
  showSeriesOverview,
  noGutter,
  wide,
  useStableTeamCardKeys,
  showRosterNotices = true,
  beforeMatchContent,
  afterMatchesContent,
  onAnalyticsTabSelected,
  showMatches = true,
}: SeriesStatsViewProps): ReactElement {
  const statsGutter = noGutter === true || wide === true ? "0" : undefined;
  const shouldShowSeriesOverview = showSeriesOverview !== false && teams.length === 2;

  return (
    <div className={styles.seriesStats}>
      {shouldShowSeriesOverview && (
        <Container wide={wide} className={classNames(styles.contentContainer, { [styles.noGutter]: noGutter })}>
          <Heading tagName="h2" styleAs="h3">
            Series overview
          </Heading>
          <div className={styles.seriesOverviewWrap}>
            <div className={styles.seriesOverview}>
              <section className={styles.seriesScores}>
                <Heading tagName="h3" className={styles.seriesScoresHeader}>
                  {seriesScore}
                </Heading>
                <ul className={styles.seriesScoresList}>
                  {matchSummaries.map((summary) => (
                    <MatchSummaryItem key={summary.matchId} summary={summary} />
                  ))}
                </ul>
              </section>

              {teams.map((team) => (
                <TeamCardSection
                  key={
                    useStableTeamCardKeys === true && team.seriesTeamId != null
                      ? `series-team:${team.seriesTeamId.toString()}`
                      : team.name
                  }
                  team={team}
                />
              ))}
            </div>
          </div>
        </Container>
      )}

      {seriesStatsWarning != null && (
        <Container wide={wide} className={classNames(styles.contentContainer, { [styles.noGutter]: noGutter })}>
          <Alert variant="warning">{seriesStatsWarning}</Alert>
        </Container>
      )}

      {seriesStats != null && (
        <Container
          mobileDown="0"
          tabletUp={statsGutter}
          desktopUp={statsGutter}
          ultrawideUp={statsGutter}
          wide={wide}
          className={classNames(styles.contentContainer, { [styles.noGutter]: noGutter })}
        >
          <SeriesTotalsStats
            teamData={seriesStats.teamData}
            playerData={seriesStats.playerData}
            title="Series Totals"
            showHeader={showSeriesTitle}
            metadata={seriesStats.metadata}
            teamColors={seriesStats.teamColors}
            killMatrixPivotData={seriesStats.killMatrixPivotData}
            transposedKillMatrixPivotData={seriesStats.transposedKillMatrixPivotData}
            crossTeamData={seriesStats.crossTeamKillMatrixData}
            swappedCrossTeamData={seriesStats.swappedCrossTeamKillMatrixData}
            killMatrixStatus={seriesStats.killMatrixStatus}
            onAnalyticsTabSelected={onAnalyticsTabSelected}
          />
        </Container>
      )}

      {showMatches && (
        <Container wide={wide} className={classNames(styles.contentContainer, { [styles.noGutter]: noGutter })}>
          <Heading tagName="h2" styleAs="h3">
            Matches
          </Heading>
        </Container>
      )}

      {(showMatches ? matchDetails : []).map((detail) => (
        <Fragment key={detail.matchId}>
          {beforeMatchContent?.get(detail.matchId)}
          {showRosterNotices &&
            detail.rosterNotices?.map((notice, noticeIndex) => (
              <Container
                key={`${notice}:${noticeIndex.toString()}`}
                wide={wide}
                className={classNames(styles.contentContainer, { [styles.noGutter]: noGutter })}
              >
                <Alert variant="info" icon="↔️">
                  {notice}
                </Alert>
              </Container>
            ))}
          <MatchDetailSection
            detail={detail}
            noGutter={noGutter}
            wide={wide}
            onAnalyticsTabSelected={onAnalyticsTabSelected}
          />
        </Fragment>
      ))}
      {showMatches && afterMatchesContent}
    </div>
  );
}

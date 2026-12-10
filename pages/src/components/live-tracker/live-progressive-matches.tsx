import { Fragment } from "react";
import type { ReactElement, ReactNode } from "react";
import type { AnalyticsModule } from "@guilty-spark/shared/contracts/stats/match-analytics";
import { Container } from "../container/container";
import { Heading } from "../heading/heading";
import { Alert } from "../alert/alert";
import { StatsHeader } from "../stats/stats-header";
import { MatchDetailSection } from "../series-stats/series-stats";
import type { LiveProgressiveMatch } from "./types";
import styles from "./live-match-details-pending.module.css";

interface Props {
  readonly matches: readonly LiveProgressiveMatch[];
  readonly wide: boolean;
  readonly beforeMatchContent: ReadonlyMap<string, ReactNode>;
  readonly afterMatchesContent: ReactNode;
  readonly onAnalyticsTabSelected: (module: AnalyticsModule, matchId?: string) => void;
}

export function LiveProgressiveMatches({
  matches,
  wide,
  beforeMatchContent,
  afterMatchesContent,
  onAnalyticsTabSelected,
}: Props): ReactElement {
  return (
    <div className={styles.pendingMatches}>
      <Container
        mobileDown="0"
        tabletUp="0"
        desktopUp="0"
        ultrawideUp="0"
        wide={wide}
        className={styles.matchesHeading}
      >
        <Heading tagName="h2" styleAs="h3">
          Matches
        </Heading>
      </Container>
      {matches.map(({ header, detail, statusMessage }) => (
        <Fragment key={header.matchId}>
          {beforeMatchContent.get(header.matchId)}
          {detail?.rosterNotices?.map((notice, index) => (
            <Container key={`${notice}:${index.toString()}`} wide={wide}>
              <Alert variant="info" icon="↔️">
                {notice}
              </Alert>
            </Container>
          ))}
          <div id={header.matchId} className={styles.matchAnchor}>
            {detail != null ? (
              <>
                {statusMessage != null && <p role="status">{statusMessage}</p>}
                <MatchDetailSection
                  detail={detail}
                  noGutter={true}
                  wide={wide}
                  renderAnchor={false}
                  onAnalyticsTabSelected={onAnalyticsTabSelected}
                />
              </>
            ) : (
              <Container
                mobileDown="0"
                tabletUp="0"
                desktopUp="0"
                ultrawideUp="0"
                wide={wide}
                className={styles.pendingMatch}
              >
                <StatsHeader
                  title={header.title}
                  metadata={header.metadata}
                  backgroundStyle={header.backgroundStyle}
                  gameModeIconUrl={header.gameModeIconUrl}
                  gameModeAlt={header.gameModeAlt}
                />
                <p className={styles.pendingStatus} role="status">
                  {statusMessage}
                </p>
              </Container>
            )}
          </div>
        </Fragment>
      ))}
      {afterMatchesContent}
    </div>
  );
}

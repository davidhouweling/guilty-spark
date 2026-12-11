import type React from "react";
import { Container } from "../container/container";
import { Heading } from "../heading/heading";
import { StatsHeader } from "../stats/stats-header";
import type { LiveTrackerPendingMatchHeaderViewModel } from "./types";
import styles from "./live-match-details-pending.module.css";

interface LiveMatchDetailsPendingProps {
  readonly headers: readonly LiveTrackerPendingMatchHeaderViewModel[];
  readonly wide: boolean;
}

export function LiveMatchDetailsPending({ headers, wide }: LiveMatchDetailsPendingProps): React.ReactElement {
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
      {headers.map((header) => (
        <div key={header.matchId} id={header.matchId} className={styles.matchAnchor}>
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
              Detailed stats are loading for this match.
            </p>
          </Container>
        </div>
      ))}
    </div>
  );
}

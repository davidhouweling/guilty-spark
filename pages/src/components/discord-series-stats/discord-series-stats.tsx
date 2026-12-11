import type { ReactElement } from "react";
import type { AnalyticsModule } from "@guilty-spark/shared/contracts/stats/match-analytics";
import { Heading } from "../heading/heading";
import { Container } from "../container/container";
import { SeriesStatsView as SharedSeriesStatsView } from "../series-stats/series-stats";
import type { SeriesStatsViewModel as DiscordSeriesStatsViewModel } from "../series-stats/types";
import type { ViewMode } from "../view-mode/view-mode-selector";
import { SettingsCog } from "../settings-cog/settings-cog";
import styles from "./discord-series-stats.module.css";

interface DiscordSeriesStatsViewProps extends DiscordSeriesStatsViewModel {
  readonly viewMode: ViewMode;
  readonly stableTeamSlotsAvailable: boolean;
  readonly onOpenSettings: () => void;
  readonly onAnalyticsTabSelected?: ((module: AnalyticsModule, matchId?: string) => void) | undefined;
}

function getQueueTitle(title: string): string {
  const queueMatch = /^Queue #(\d+)/.exec(title);
  return queueMatch?.[1] != null ? `Queue #${queueMatch[1]}` : title;
}

export function DiscordSeriesStatsView({
  title,
  subtitle,
  viewMode,
  stableTeamSlotsAvailable,
  onOpenSettings,
  onAnalyticsTabSelected,
  ...stats
}: DiscordSeriesStatsViewProps): ReactElement {
  const documentTitle = `${getQueueTitle(title)} (${stats.seriesScore}) | ${subtitle} Stats - Guilty Spark`;

  return (
    <>
      <title>{documentTitle}</title>
      <Container wide className={styles.pageHeader}>
        <div className={styles.headerBar}>
          <div className={styles.headerLeft}>
            <Heading tagName="h1" styleAs="h3">
              {title}
            </Heading>
            <div className={styles.headerSubtitle}>{subtitle}</div>
          </div>
          <SettingsCog ariaLabel="Open series settings" onClick={onOpenSettings} />
        </div>
      </Container>
      <div className={styles.content}>
        <SharedSeriesStatsView
          title={title}
          subtitle={subtitle}
          showSeriesTitle={true}
          wide={viewMode === "wide"}
          useStableTeamCardKeys={stableTeamSlotsAvailable}
          onAnalyticsTabSelected={onAnalyticsTabSelected}
          {...stats}
        />
      </div>
    </>
  );
}

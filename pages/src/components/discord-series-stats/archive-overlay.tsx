import { useMemo } from "react";
import type { ReactElement } from "react";
import type { AnalyticsModule } from "@guilty-spark/shared/contracts/stats/match-analytics";
import { Button } from "../button/button";
import { createStreamerOverlaySection } from "../streamer-overlay/create";
import { TopSection } from "../streamer-overlay/top-section";
import { TeamDetailsContent } from "../streamer-overlay/team-details-content";
import { SeriesStatsView } from "../series-stats/series-stats";
import type { ArchiveOverlayTeamModel, ArchiveSeriesOverlayProps } from "./types";
import styles from "./archive-overlay.module.css";

function renderTeamDetails(team: ArchiveOverlayTeamModel | null): ReactElement | null {
  return team == null ? null : (
    <TeamDetailsContent
      team={{ players: team.players }}
      teamName={team.name}
      disableTeamPlayerNames={team.disableTeamPlayerNames}
      renderPlayerNameContent={(_playerId, displayName): ReactElement => <>{displayName}</>}
    />
  );
}

export function ArchiveSeriesOverlay({
  title,
  subtitle,
  iconUrl,
  showScore,
  showTeamDetails,
  seriesScore,
  teamColors,
  teamLeft,
  teamRight,
  tabs,
  tickerMatchGroups,
  showTabs,
  showTicker,
  matchesLength,
  fontSizeStyles,
  useStableTeamCardKeys,
  seriesPanel,
  panelsByTabIndex,
  onAnalyticsTabSelected,
  showPreview,
  onExitPreview,
}: ArchiveSeriesOverlayProps): ReactElement {
  const StreamerOverlaySection = useMemo(() => createStreamerOverlaySection(), []);
  const topSection = (
    <TopSection
      title={title}
      subtitle={subtitle}
      iconUrl={iconUrl}
      showScore={showScore}
      showTeamDetails={showTeamDetails}
      seriesScore={seriesScore}
      teamColors={[...teamColors]}
      teamLeft={renderTeamDetails(teamLeft)}
      teamRight={renderTeamDetails(teamRight)}
    />
  );
  const hasPanelContent = useMemo(() => (): boolean => true, []);
  const renderPanelContent = (tabIndex: number): ReactElement => {
    const panel = panelsByTabIndex.get(tabIndex) ?? seriesPanel;
    return (
      <SeriesStatsView
        {...panel}
        showSeriesTitle={false}
        showSeriesOverview={panel.showSeriesOverview}
        noGutter={true}
        wide={true}
        useStableTeamCardKeys={useStableTeamCardKeys}
        onAnalyticsTabSelected={onAnalyticsTabSelected}
      />
    );
  };
  const settingsUi = showPreview ? (
    <div className={styles.previewControls}>
      <Button onClick={onExitPreview} variant="primary">
        Exit preview
      </Button>
    </div>
  ) : null;

  return (
    <div data-testid="archive-streamer-overlay">
      <StreamerOverlaySection
        topSection={topSection}
        teamColors={[...teamColors]}
        tabs={tabs}
        tickerMatchGroups={tickerMatchGroups}
        showTabs={showTabs}
        showTicker={showTicker}
        matchesLength={matchesLength}
        showPreview={showPreview}
        previewMode="observer"
        fontSizeStyles={fontSizeStyles}
        settingsUi={settingsUi}
        hasPanelContent={hasPanelContent}
        renderPanelContent={renderPanelContent}
      />
    </div>
  );
}

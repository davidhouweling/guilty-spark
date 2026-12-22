import type React from "react";
import { memo } from "react";
import type { TeamColor } from "../team-colors/team-colors";
import { InformationTicker } from "../information-ticker/information-ticker";
import type { TickerMatchGroup } from "../information-ticker/information-ticker";
import { OverlayTabsBar } from "./tabs-bar";
import type { OverlayTab } from "./types";
import styles from "./streamer-overlay.module.css";

interface BottomSectionProps {
  readonly showTabs: boolean;
  readonly showTicker: boolean;
  readonly currentMatchGroup: TickerMatchGroup | undefined;
  readonly teamColors: TeamColor[];
  readonly tabs: readonly OverlayTab[];
  readonly activeTabIndex: number | undefined;
  readonly selectedTab: number;
  readonly isPanelOpen: boolean;
  readonly onTabClick: (tabIndex: number) => void;
  readonly onScrollComplete: () => void;
}

function BottomSectionComponent({
  showTabs,
  showTicker,
  currentMatchGroup,
  teamColors,
  tabs,
  activeTabIndex,
  selectedTab,
  isPanelOpen,
  onTabClick,
  onScrollComplete,
}: BottomSectionProps): React.ReactElement | null {
  if (!showTabs && !showTicker) {
    return null;
  }

  return (
    <div className={styles.bottomSection}>
      {showTabs && (
        <OverlayTabsBar
          tabs={tabs}
          activeTabIndex={activeTabIndex}
          selectedTab={selectedTab}
          isPanelOpen={isPanelOpen}
          onTabClick={onTabClick}
        />
      )}

      {showTicker && currentMatchGroup != null && (
        <InformationTicker
          currentMatchGroup={currentMatchGroup}
          teamColors={currentMatchGroup.teamColors ?? teamColors}
          onScrollComplete={onScrollComplete}
        />
      )}
    </div>
  );
}

export const BottomSection = memo(BottomSectionComponent);

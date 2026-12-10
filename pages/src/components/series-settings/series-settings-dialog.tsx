import type React from "react";
import { Dialog } from "../dialog/dialog";
import { Heading } from "../heading/heading";
import type { ViewMode } from "../view-mode/view-mode-selector";
import type { AllStreamerSettings } from "../live-tracker/settings/types";
import { SeriesTitleSection } from "../live-tracker/settings/series-title-section";
import { CopyUrlButton } from "../live-tracker/settings/copy-url-button";
import { SeriesTeamSection } from "../live-tracker/settings/series-team-section";
import { createLiveSettingsChanges } from "./live-settings-changes";
import { ViewAndShareSettings } from "./view-and-share-settings";
import { GlobalSettingsSection } from "./global-settings-section";
import styles from "./series-settings-dialog.module.css";

interface SeriesSettingsDialogProps {
  readonly isOpen: boolean;
  readonly settings: AllStreamerSettings;
  readonly viewMode: ViewMode;
  readonly onClose: () => void;
  readonly onSettingsChange: (settings: AllStreamerSettings) => void;
  readonly onViewModeChange: (mode: ViewMode) => void;
  readonly onViewPreviewChange: (enabled: boolean) => void;
  readonly defaultTitle?: string | null;
  readonly defaultSubtitle?: string | null;
  readonly availablePlayers?: readonly { id: string; name: string }[];
  readonly server?: string;
  readonly queue?: number;
  readonly returnFocusRef?: React.RefObject<HTMLButtonElement | null> | undefined;
}

export function SeriesSettingsDialog({
  isOpen,
  settings,
  viewMode,
  server,
  queue,
  defaultTitle = null,
  defaultSubtitle = null,
  availablePlayers = [],
  onSettingsChange,
  onClose,
  onViewModeChange,
  onViewPreviewChange,
  returnFocusRef,
}: SeriesSettingsDialogProps): React.ReactElement | null {
  const changes = createLiveSettingsChanges(settings, onSettingsChange);

  return (
    <Dialog open={isOpen} title="Overlay Settings" onClose={onClose} returnFocusRef={returnFocusRef}>
      <div className={styles.twoColumn}>
        {/* Left Column - Configuration Options */}
        <div className={styles.leftColumn}>
          <GlobalSettingsSection
            context="live"
            settings={settings.global}
            availablePlayers={availablePlayers}
            onColorModeChange={changes.colorMode}
            onPlayerViewChange={changes.playerView}
            onObserverViewChange={changes.observerView}
            onDisplayChange={changes.display}
            onTickerChange={changes.ticker}
            onFontSizeChange={changes.fontSize}
          />

          {/* Series-Specific Settings */}
          <div className={styles.section}>
            <Heading tagName="h3" styleAs="h6" spacing={3} className={styles.sectionHeader}>
              This Series Settings
            </Heading>
            <Heading tagName="h4" styleAs="h6" spacing={2} className={styles.subsectionHeader}>
              Series title
            </Heading>
            <SeriesTitleSection
              settings={settings.series}
              onChange={changes.series}
              defaultTitle={defaultTitle}
              defaultSubtitle={defaultSubtitle}
            />

            <hr className={styles.divider} />

            <Heading tagName="h4" styleAs="h6" spacing={2} className={styles.subsectionHeader}>
              Team Names
            </Heading>
            <SeriesTeamSection settings={settings.series} onChange={changes.series} />
          </div>
        </div>

        {/* Right Column - View Mode Selection */}
        <div className={styles.rightColumn}>
          <ViewAndShareSettings
            context="live"
            viewMode={viewMode}
            viewPreview={settings.global.viewPreview}
            copyUrlButton={<CopyUrlButton settings={settings} server={server} queue={queue} viewMode={"streamer"} />}
            onViewModeChange={onViewModeChange}
            onViewPreviewChange={onViewPreviewChange}
          />
        </div>
      </div>
    </Dialog>
  );
}

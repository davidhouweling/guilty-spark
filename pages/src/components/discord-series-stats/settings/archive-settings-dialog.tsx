import type { ReactElement } from "react";
import { Dialog } from "../../dialog/dialog";
import { GlobalSettingsSection } from "../../series-settings/global-settings-section";
import { SeriesSpecificSettingsSection } from "../../series-settings/series-specific-settings-section";
import { ViewAndShareSettings } from "../../series-settings/view-and-share-settings";
import type {
  AllStreamerSettings,
  ObserverViewColorSettings,
  SeriesStreamerSettings,
} from "../../live-tracker/settings/types";
import type { ViewMode } from "../../view-mode/view-mode-selector";
import type { ArchiveOverlayUrlViewModel, ArchiveGlobalSettingsUpdates } from "../types";
import { ArchiveOverlayUrlButton } from "../archive-overlay-url-button";
import styles from "../../series-settings/series-settings-dialog.module.css";

interface ArchiveSettingsDialogProps {
  readonly viewMode: ViewMode;
  readonly streamerSettings: AllStreamerSettings;
  readonly seriesSettings: SeriesStreamerSettings;
  readonly observerColors: ObserverViewColorSettings;
  readonly colorLabels: { readonly first: string; readonly second: string } | null;
  readonly defaultTitle: string | null;
  readonly defaultSubtitle: string | null;
  readonly archiveOverlayUrl: ArchiveOverlayUrlViewModel;
  readonly onClose: () => void;
  readonly onCopyArchiveOverlayUrl: () => void;
  readonly onSeriesSettingsChange: (updates: Partial<SeriesStreamerSettings>) => void;
  readonly onGlobalSettingsChange: (updates: ArchiveGlobalSettingsUpdates) => void;
  readonly onObserverColorsChange: (updates: Partial<ObserverViewColorSettings>) => void;
  readonly onViewPreviewChange: (enabled: boolean) => void;
  readonly onViewModeSelect: (mode: ViewMode) => void;
}

export function ArchiveSettingsDialog({
  viewMode,
  streamerSettings,
  seriesSettings,
  observerColors,
  colorLabels,
  defaultTitle,
  defaultSubtitle,
  archiveOverlayUrl,
  onClose,
  onCopyArchiveOverlayUrl,
  onSeriesSettingsChange,
  onGlobalSettingsChange,
  onObserverColorsChange,
  onViewPreviewChange,
  onViewModeSelect,
}: ArchiveSettingsDialogProps): ReactElement {
  return (
    <Dialog open title="Series Settings" onClose={onClose}>
      <div className={styles.twoColumn}>
        <div className={styles.leftColumn}>
          <GlobalSettingsSection
            context="archive"
            settings={streamerSettings.global}
            observerColors={observerColors}
            colorLabels={colorLabels}
            onObserverViewChange={onObserverColorsChange}
            onDisplayChange={(updates): void => {
              onGlobalSettingsChange({ display: updates });
            }}
            onTickerChange={(updates): void => {
              onGlobalSettingsChange({ ticker: updates });
            }}
            onFontSizeChange={(section, value): void => {
              onGlobalSettingsChange({ fontSizes: { [section]: value } });
            }}
          />
          <SeriesSpecificSettingsSection
            context="archive"
            settings={seriesSettings}
            stableTeamSlotsAvailable={colorLabels != null}
            defaultTitle={defaultTitle}
            defaultSubtitle={defaultSubtitle}
            onChange={onSeriesSettingsChange}
          />
        </div>
        <div className={styles.rightColumn}>
          <ViewAndShareSettings
            context="archive"
            viewMode={viewMode}
            viewPreview={streamerSettings.global.viewPreview}
            copyUrlButton={<ArchiveOverlayUrlButton {...archiveOverlayUrl} onCopy={onCopyArchiveOverlayUrl} />}
            onViewModeChange={onViewModeSelect}
            onViewPreviewChange={onViewPreviewChange}
          />
        </div>
      </div>
    </Dialog>
  );
}

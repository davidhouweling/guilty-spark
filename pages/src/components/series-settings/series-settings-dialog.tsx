import type React from "react";
import { Dialog } from "../dialog/dialog";
import { Heading } from "../heading/heading";
import type { ViewMode } from "../view-mode/view-mode-selector";
import { Checkbox } from "../checkbox/checkbox";
import type {
  AllStreamerSettings,
  FontSizeSettings,
  ColorMode,
  DisplaySettings,
  TickerSettings,
  SeriesStreamerSettings,
} from "../live-tracker/settings/types";
import { FontSizeSliders } from "../live-tracker/settings/font-size-sliders";
import { ColorSettingsSection } from "../live-tracker/settings/color-settings-section";
import { DisplaySettingsSection } from "../live-tracker/settings/display-settings-section";
import { TickerSettingsSection } from "../live-tracker/settings/ticker-settings-section";
import { SeriesTitleSection } from "../live-tracker/settings/series-title-section";
import { CopyUrlButton } from "../live-tracker/settings/copy-url-button";
import { SeriesTeamSection } from "../live-tracker/settings/series-team-section";
import { ViewModeButtons } from "../live-tracker/settings/view-mode-buttons";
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
  const handleFontSizeChange = (section: keyof FontSizeSettings, value: number): void => {
    onSettingsChange({
      ...settings,
      global: {
        ...settings.global,
        fontSizes: {
          ...settings.global.fontSizes,
          [section]: value,
        },
      },
    });
  };

  const handleColorModeChange = (mode: ColorMode): void => {
    onSettingsChange({
      ...settings,
      global: {
        ...settings.global,
        colors: {
          ...settings.global.colors,
          mode,
        },
      },
    });
  };

  const handlePlayerViewChange = (updates: Partial<typeof settings.global.colors.playerView>): void => {
    onSettingsChange({
      ...settings,
      global: {
        ...settings.global,
        colors: {
          ...settings.global.colors,
          playerView: {
            ...settings.global.colors.playerView,
            ...updates,
          },
        },
      },
    });
  };

  const handleObserverViewChange = (updates: Partial<typeof settings.global.colors.observerView>): void => {
    onSettingsChange({
      ...settings,
      global: {
        ...settings.global,
        colors: {
          ...settings.global.colors,
          observerView: {
            ...settings.global.colors.observerView,
            ...updates,
          },
        },
      },
    });
  };

  const handleDisplayChange = (updates: Partial<DisplaySettings>): void => {
    onSettingsChange({
      ...settings,
      global: {
        ...settings.global,
        display: {
          ...settings.global.display,
          ...updates,
        },
      },
    });
  };

  const handleTickerChange = (updates: Partial<TickerSettings>): void => {
    onSettingsChange({
      ...settings,
      global: {
        ...settings.global,
        ticker: {
          ...settings.global.ticker,
          ...updates,
        },
      },
    });
  };

  const handleSeriesChange = (updates: Partial<SeriesStreamerSettings>): void => {
    onSettingsChange({
      ...settings,
      series: {
        ...settings.series,
        ...updates,
      },
    });
  };

  return (
    <Dialog open={isOpen} title="Overlay Settings" onClose={onClose} returnFocusRef={returnFocusRef}>
      <div className={styles.twoColumn}>
        {/* Left Column - Configuration Options */}
        <div className={styles.leftColumn}>
          {/* Global Settings - Consolidated */}
          <div className={styles.section}>
            <Heading tagName="h3" styleAs="h6" spacing={3} className={styles.sectionHeader}>
              Global Settings
            </Heading>
            <p className={styles.sectionDescription}>These settings apply across all series</p>

            <hr className={styles.divider} />

            {/* Color Settings */}
            <Heading tagName="h4" styleAs="h6" spacing={2} className={styles.subsectionHeader}>
              Team Colors
            </Heading>
            <p className={styles.subsectionDescription}>Customize team colors for player or observer view</p>
            <ColorSettingsSection
              mode={settings.global.colors.mode}
              playerView={settings.global.colors.playerView}
              observerView={settings.global.colors.observerView}
              availablePlayers={availablePlayers}
              onModeChange={handleColorModeChange}
              onPlayerViewChange={handlePlayerViewChange}
              onObserverViewChange={handleObserverViewChange}
            />

            <hr className={styles.divider} />

            {/* Display Settings */}
            <Heading tagName="h4" styleAs="h6" spacing={2} className={styles.subsectionHeader}>
              Display Options
            </Heading>
            <p className={styles.subsectionDescription}>Control what information is shown</p>
            <DisplaySettingsSection settings={settings.global.display} onChange={handleDisplayChange} />

            <hr className={styles.divider} />

            {/* Ticker Settings */}
            <Heading tagName="h4" styleAs="h6" spacing={2} className={styles.subsectionHeader}>
              Information Ticker
            </Heading>
            <p className={styles.subsectionDescription}>Customize stats and medals shown in ticker</p>
            <TickerSettingsSection settings={settings.global.ticker} onChange={handleTickerChange} />

            <hr className={styles.divider} />

            {/* Font Size Settings */}
            <Heading tagName="h4" styleAs="h6" spacing={2} className={styles.subsectionHeader}>
              Font Sizes
            </Heading>
            <p className={styles.subsectionDescription}>Adjust text size for each section (100% = default)</p>
            <FontSizeSliders
              settings={settings.global.fontSizes}
              order={["queueInfo", "score", "teams", "tabs", "ticker"]}
              onChange={handleFontSizeChange}
            />
          </div>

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
              onChange={handleSeriesChange}
              defaultTitle={defaultTitle}
              defaultSubtitle={defaultSubtitle}
            />

            <hr className={styles.divider} />

            <Heading tagName="h4" styleAs="h6" spacing={2} className={styles.subsectionHeader}>
              Team Names
            </Heading>
            <SeriesTeamSection settings={settings.series} onChange={handleSeriesChange} />
          </div>
        </div>

        {/* Right Column - View Mode Selection */}
        <div className={styles.rightColumn}>
          <div className={styles.section}>
            <Heading tagName="h3" styleAs="h6" spacing={3} className={styles.sectionHeader}>
              View Mode
            </Heading>
            <p className={styles.sectionDescription}>Select how to display the tracker</p>

            <div className={styles.viewModeButtonsContainer}>
              <ViewModeButtons viewMode={viewMode} onViewModeSelect={onViewModeChange} />
              {viewMode === "streamer" && (
                <Checkbox
                  label="Preview Mode (press F11 to toggle full screen)"
                  checked={settings.global.viewPreview}
                  onChange={(checked): void => {
                    onViewPreviewChange(checked);
                  }}
                />
              )}
            </div>
          </div>

          {/* Copy URL for OBS */}
          <div className={styles.section}>
            <Heading tagName="h3" styleAs="h6" spacing={3} className={styles.sectionHeader}>
              Share Settings
            </Heading>
            <p className={styles.sectionDescription}>Copy URL with all current settings for OBS Browser Source</p>
            <div className={styles.copyUrlContainer}>
              <CopyUrlButton settings={settings} server={server} queue={queue} viewMode={"streamer"} />
            </div>
          </div>
        </div>
      </div>
    </Dialog>
  );
}

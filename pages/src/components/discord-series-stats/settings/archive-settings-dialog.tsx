import type { ReactElement } from "react";
import { Dialog } from "../../dialog/dialog";
import { Heading } from "../../heading/heading";
import { Checkbox } from "../../checkbox/checkbox";
import { SeriesTitleSection } from "../../live-tracker/settings/series-title-section";
import { SeriesTeamNameInputs } from "../../live-tracker/settings/series-team-name-inputs";
import { ObserverColorSettings } from "../../live-tracker/settings/observer-color-settings";
import { DisplaySettingsSection } from "../../live-tracker/settings/display-settings-section";
import { TickerSettingsSection } from "../../live-tracker/settings/ticker-settings-section";
import { FontSizeSlider } from "../../live-tracker/settings/font-size-slider";
import { ViewModeButton } from "../../live-tracker/settings/view-mode-button";
import type {
  AllStreamerSettings,
  FontSizeSettings,
  ObserverViewColorSettings,
  SeriesStreamerSettings,
} from "../../live-tracker/settings/types";
import type { ViewMode } from "../../view-mode/view-mode-selector";
import type { ArchiveOverlayUrlViewModel } from "../types";
import { ArchiveOverlayUrlButton } from "../archive-overlay-url-button";
import type { ArchiveGlobalSettingsUpdates } from "../types";
import styles from "../../live-tracker/settings/settings-dialog.module.css";
import teamStyles from "../../live-tracker/settings/series-team-section.module.css";

const fontSizeSections: readonly { key: keyof FontSizeSettings; label: string }[] = [
  { key: "queueInfo", label: "Queue Info" },
  { key: "score", label: "Score" },
  { key: "teams", label: "Teams" },
  { key: "ticker", label: "Info Ticker" },
  { key: "tabs", label: "Tabs" },
];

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
        <section className={styles.section}>
          <Heading tagName="h3" styleAs="h6" spacing={3}>
            Display Options
          </Heading>
          <DisplaySettingsSection
            settings={streamerSettings.global.display}
            stableTeamSlotsAvailable={colorLabels != null}
            showDiscordNamesToggle={false}
            onChange={(updates): void => {
              onGlobalSettingsChange({ display: updates });
            }}
          />
          <Heading tagName="h3" styleAs="h6" spacing={3}>
            Information Ticker
          </Heading>
          <TickerSettingsSection
            settings={streamerSettings.global.ticker}
            showPreSeriesInfoToggle={false}
            showTabsVisibilityToggle
            onChange={(updates): void => {
              onGlobalSettingsChange({ ticker: updates });
            }}
          />
          <Heading tagName="h3" styleAs="h6" spacing={3}>
            Font Sizes
          </Heading>
          <div className={styles.fontSizeContainer}>
            {fontSizeSections.map(({ key, label }) => (
              <FontSizeSlider
                key={key}
                label={label}
                value={streamerSettings.global.fontSizes[key]}
                onChange={(value): void => {
                  onGlobalSettingsChange({ fontSizes: { [key]: value } });
                }}
              />
            ))}
          </div>
          <Heading tagName="h3" styleAs="h6" spacing={3}>
            Series title
          </Heading>
          <SeriesTitleSection
            settings={seriesSettings}
            defaultTitle={defaultTitle}
            defaultSubtitle={defaultSubtitle}
            onChange={onSeriesSettingsChange}
          />
          <section className={styles.section}>
            <Heading tagName="h3" styleAs="h6" spacing={3}>
              Team Names
            </Heading>
            {colorLabels != null ? (
              <div className={teamStyles.container}>
                <SeriesTeamNameInputs
                  settings={seriesSettings}
                  onChange={onSeriesSettingsChange}
                  description="These names apply to overview cards and match Timeline labels."
                />
              </div>
            ) : (
              <p>Team names cannot be customized because stable series teams are unavailable.</p>
            )}
          </section>
        </section>
        <section className={styles.section}>
          <Heading tagName="h3" styleAs="h6" spacing={3}>
            View Mode
          </Heading>
          <div className={styles.viewModeButtonsContainer}>
            <ViewModeButton
              label="Narrow View"
              description="Narrower container width"
              isSelected={viewMode === "standard"}
              onClick={(): void => {
                onViewModeSelect("standard");
              }}
            />
            <ViewModeButton
              label="Wide View"
              description="Full width container (default)"
              isSelected={viewMode === "wide"}
              onClick={(): void => {
                onViewModeSelect("wide");
              }}
            />
            <ViewModeButton
              label="Streamer Overlay"
              description="OBS transparent mode"
              isSelected={viewMode === "streamer"}
              onClick={(): void => {
                onViewModeSelect("streamer");
              }}
            />
            <Checkbox
              label="Preview overlay background"
              description="Show an in-game observer background in streamer view."
              checked={streamerSettings.global.viewPreview}
              onChange={onViewPreviewChange}
            />
          </div>
          <section className={styles.section}>
            <Heading tagName="h3" styleAs="h6" spacing={3}>
              Share Settings
            </Heading>
            <p>Copy URL with all current settings for OBS Browser Source</p>
            <ArchiveOverlayUrlButton {...archiveOverlayUrl} onCopy={onCopyArchiveOverlayUrl} />
          </section>
          <section className={styles.section}>
            <Heading tagName="h3" styleAs="h6" spacing={3}>
              Team Colors
            </Heading>
            {colorLabels != null ? (
              <>
                <p>Archived series use observer colors in stable series-team order.</p>
                <ObserverColorSettings
                  settings={observerColors}
                  firstLabel={colorLabels.first}
                  secondLabel={colorLabels.second}
                  onChange={onObserverColorsChange}
                />
              </>
            ) : (
              <p>Team colors cannot be customized because stable series teams are unavailable.</p>
            )}
          </section>
        </section>
      </div>
    </Dialog>
  );
}

import type React from "react";
import { Dialog } from "../dialog/dialog";
import type { ViewMode } from "../view-mode/view-mode-selector";
import type {
  AllStreamerSettings,
  DisplaySettings,
  FontSizeSettings,
  ObserverViewColorSettings,
  SeriesStreamerSettings,
  TickerSettings,
} from "../live-tracker/settings/types";
import { CopyUrlButton } from "../live-tracker/settings/copy-url-button";
import { createLiveSettingsChanges } from "./live-settings-changes";
import { ViewAndShareSettings } from "./view-and-share-settings";
import { GlobalSettingsSection } from "./global-settings-section";
import { SeriesSpecificSettingsSection } from "./series-specific-settings-section";
import styles from "./series-settings-dialog.module.css";

type SeriesSettingsDialogProps = {
  readonly isOpen: boolean;
  readonly settings: AllStreamerSettings;
  readonly viewMode: ViewMode;
  readonly onClose: () => void;
  readonly onViewModeChange: (mode: ViewMode) => void;
  readonly onViewPreviewChange: (enabled: boolean) => void;
  readonly defaultTitle?: string | null;
  readonly defaultSubtitle?: string | null;
  readonly returnFocusRef?: React.RefObject<HTMLButtonElement | null> | undefined;
} & (
  | {
      readonly context: "live";
      readonly availablePlayers?: readonly { id: string; name: string }[];
      readonly server?: string;
      readonly queue?: number;
      readonly onSettingsChange: (settings: AllStreamerSettings) => void;
    }
  | {
      readonly context: "archive";
      readonly seriesSettings: SeriesStreamerSettings;
      readonly observerColors: ObserverViewColorSettings;
      readonly colorLabels: { readonly first: string; readonly second: string } | null;
      readonly copyUrlButton: React.ReactElement;
      readonly onSeriesSettingsChange: (updates: Partial<SeriesStreamerSettings>) => void;
      readonly onObserverColorsChange: (updates: Partial<ObserverViewColorSettings>) => void;
      readonly onDisplayChange: (updates: Partial<DisplaySettings>) => void;
      readonly onTickerChange: (updates: Partial<TickerSettings>) => void;
      readonly onFontSizeChange: (section: keyof FontSizeSettings, value: number) => void;
    }
);

function settingsSections(props: SeriesSettingsDialogProps): {
  global: React.ComponentProps<typeof GlobalSettingsSection>;
  series: React.ComponentProps<typeof SeriesSpecificSettingsSection>;
} {
  const { settings } = props;
  const titles = { defaultTitle: props.defaultTitle ?? null, defaultSubtitle: props.defaultSubtitle ?? null };
  if (props.context === "live") {
    const changes = createLiveSettingsChanges(settings, props.onSettingsChange);
    return {
      global: {
        context: "live",
        settings: settings.global,
        availablePlayers: props.availablePlayers ?? [],
        onColorModeChange: changes.colorMode,
        onPlayerViewChange: changes.playerView,
        onObserverViewChange: changes.observerView,
        onDisplayChange: changes.display,
        onTickerChange: changes.ticker,
        onFontSizeChange: changes.fontSize,
      },
      series: { context: "live", settings: settings.series, onChange: changes.series, ...titles },
    };
  }
  return {
    global: {
      context: "archive",
      settings: settings.global,
      observerColors: props.observerColors,
      colorLabels: props.colorLabels,
      onObserverViewChange: props.onObserverColorsChange,
      onDisplayChange: props.onDisplayChange,
      onTickerChange: props.onTickerChange,
      onFontSizeChange: props.onFontSizeChange,
    },
    series: {
      context: "archive",
      settings: props.seriesSettings,
      stableTeamSlotsAvailable: props.colorLabels != null,
      onChange: props.onSeriesSettingsChange,
      ...titles,
    },
  };
}

export function SeriesSettingsDialog(props: SeriesSettingsDialogProps): React.ReactElement | null {
  const { isOpen, settings, viewMode, onClose, onViewModeChange, onViewPreviewChange, returnFocusRef } = props;
  const sections = settingsSections(props);

  return (
    <Dialog
      open={isOpen}
      title={props.context === "live" ? "Overlay Settings" : "Series Settings"}
      onClose={onClose}
      returnFocusRef={returnFocusRef}
      bodyClassName={styles.dialogBody}
    >
      <div className={styles.twoColumn}>
        <div className={styles.leftColumn}>
          <GlobalSettingsSection {...sections.global} />
          <SeriesSpecificSettingsSection {...sections.series} />
        </div>
        <div className={styles.rightColumn}>
          <ViewAndShareSettings
            context={props.context}
            viewMode={viewMode}
            viewPreview={settings.global.viewPreview}
            copyUrlButton={
              props.context === "live" ? (
                <CopyUrlButton settings={settings} server={props.server} queue={props.queue} viewMode="streamer" />
              ) : (
                props.copyUrlButton
              )
            }
            onViewModeChange={onViewModeChange}
            onViewPreviewChange={onViewPreviewChange}
          />
        </div>
      </div>
    </Dialog>
  );
}

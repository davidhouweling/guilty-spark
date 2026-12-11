import type { ReactElement } from "react";
import { Heading } from "../heading/heading";
import { ColorSettingsSection } from "../live-tracker/settings/color-settings-section";
import { DisplaySettingsSection } from "../live-tracker/settings/display-settings-section";
import { FontSizeSliders } from "../live-tracker/settings/font-size-sliders";
import { ObserverColorSettings } from "../live-tracker/settings/observer-color-settings";
import { TickerSettingsSection } from "../live-tracker/settings/ticker-settings-section";
import type {
  ColorMode,
  DisplaySettings,
  FontSizeSettings,
  GlobalStreamerSettings,
  ObserverViewColorSettings,
  PlayerViewColorSettings,
  TickerSettings,
} from "../live-tracker/settings/types";
import styles from "./series-settings-dialog.module.css";

type ColorContext =
  | {
      readonly context: "live";
      readonly availablePlayers: readonly { id: string; name: string }[];
      readonly onColorModeChange: (mode: ColorMode) => void;
      readonly onPlayerViewChange: (updates: Partial<PlayerViewColorSettings>) => void;
      readonly onObserverViewChange: (updates: Partial<ObserverViewColorSettings>) => void;
    }
  | {
      readonly context: "archive";
      readonly observerColors: ObserverViewColorSettings;
      readonly colorLabels: { readonly first: string; readonly second: string } | null;
      readonly onObserverViewChange: (updates: Partial<ObserverViewColorSettings>) => void;
    };

type GlobalSettingsSectionProps = ColorContext & {
  readonly settings: GlobalStreamerSettings;
  readonly onDisplayChange: (updates: Partial<DisplaySettings>) => void;
  readonly onTickerChange: (updates: Partial<TickerSettings>) => void;
  readonly onFontSizeChange: (section: keyof FontSizeSettings, value: number) => void;
};

export function GlobalSettingsSection(props: GlobalSettingsSectionProps): ReactElement {
  const { settings, onDisplayChange, onTickerChange, onFontSizeChange } = props;
  const isArchive = props.context === "archive";

  return (
    <div className={styles.section}>
      <Heading tagName="h3" styleAs="h6" spacing={3} className={styles.sectionHeader}>
        Global Settings
      </Heading>
      <p className={styles.sectionDescription}>These settings apply across all series</p>

      <hr className={styles.divider} />

      <Heading tagName="h4" styleAs="h6" spacing={2} className={styles.subsectionHeader}>
        Team Colors
      </Heading>
      {props.context === "live" ? (
        <>
          <p className={styles.subsectionDescription}>Customize team colors for player or observer view</p>
          <ColorSettingsSection
            mode={settings.colors.mode}
            playerView={settings.colors.playerView}
            observerView={settings.colors.observerView}
            availablePlayers={props.availablePlayers}
            onModeChange={props.onColorModeChange}
            onPlayerViewChange={props.onPlayerViewChange}
            onObserverViewChange={props.onObserverViewChange}
          />
        </>
      ) : props.colorLabels != null ? (
        <>
          <p className={styles.subsectionDescription}>
            Archived series use observer colors in stable series-team order.
          </p>
          <ObserverColorSettings
            settings={props.observerColors}
            firstLabel={props.colorLabels.first}
            secondLabel={props.colorLabels.second}
            onChange={props.onObserverViewChange}
          />
        </>
      ) : (
        <p>Team colors cannot be customized because stable series teams are unavailable.</p>
      )}

      <hr className={styles.divider} />

      <Heading tagName="h4" styleAs="h6" spacing={2} className={styles.subsectionHeader}>
        Display Options
      </Heading>
      <p className={styles.subsectionDescription}>Control what information is shown</p>
      <DisplaySettingsSection
        settings={settings.display}
        stableTeamSlotsAvailable={props.context === "live" || props.colorLabels != null}
        showDiscordNamesToggle={!isArchive}
        onChange={onDisplayChange}
      />

      <hr className={styles.divider} />

      <Heading tagName="h4" styleAs="h6" spacing={2} className={styles.subsectionHeader}>
        Information Ticker
      </Heading>
      <p className={styles.subsectionDescription}>Customize stats and medals shown in ticker</p>
      <TickerSettingsSection
        settings={settings.ticker}
        showPreSeriesInfoToggle={!isArchive}
        showTabsVisibilityToggle={isArchive}
        onChange={onTickerChange}
      />

      <hr className={styles.divider} />

      <Heading tagName="h4" styleAs="h6" spacing={2} className={styles.subsectionHeader}>
        Font Sizes
      </Heading>
      <p className={styles.subsectionDescription}>Adjust text size for each section (100% = default)</p>
      <FontSizeSliders
        settings={settings.fontSizes}
        order={["queueInfo", "score", "teams", "tabs", "ticker"]}
        onChange={onFontSizeChange}
      />
    </div>
  );
}

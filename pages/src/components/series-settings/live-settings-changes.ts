import type {
  AllStreamerSettings,
  ColorMode,
  DisplaySettings,
  FontSizeSettings,
  ObserverViewColorSettings,
  PlayerViewColorSettings,
  SeriesStreamerSettings,
  TickerSettings,
} from "../live-tracker/settings/types";

interface LiveSettingsChanges {
  readonly fontSize: (section: keyof FontSizeSettings, value: number) => void;
  readonly colorMode: (mode: ColorMode) => void;
  readonly playerView: (updates: Partial<PlayerViewColorSettings>) => void;
  readonly observerView: (updates: Partial<ObserverViewColorSettings>) => void;
  readonly display: (updates: Partial<DisplaySettings>) => void;
  readonly ticker: (updates: Partial<TickerSettings>) => void;
  readonly series: (updates: Partial<SeriesStreamerSettings>) => void;
}

export function createLiveSettingsChanges(
  settings: AllStreamerSettings,
  onSettingsChange: (settings: AllStreamerSettings) => void,
): LiveSettingsChanges {
  return {
    fontSize: (section, value): void => {
      onSettingsChange({
        ...settings,
        global: {
          ...settings.global,
          fontSizes: { ...settings.global.fontSizes, [section]: value },
        },
      });
    },
    colorMode: (mode): void => {
      onSettingsChange({
        ...settings,
        global: {
          ...settings.global,
          colors: { ...settings.global.colors, mode },
        },
      });
    },
    playerView: (updates): void => {
      onSettingsChange({
        ...settings,
        global: {
          ...settings.global,
          colors: {
            ...settings.global.colors,
            playerView: { ...settings.global.colors.playerView, ...updates },
          },
        },
      });
    },
    observerView: (updates): void => {
      onSettingsChange({
        ...settings,
        global: {
          ...settings.global,
          colors: {
            ...settings.global.colors,
            observerView: { ...settings.global.colors.observerView, ...updates },
          },
        },
      });
    },
    display: (updates): void => {
      onSettingsChange({
        ...settings,
        global: {
          ...settings.global,
          display: { ...settings.global.display, ...updates },
        },
      });
    },
    ticker: (updates): void => {
      onSettingsChange({
        ...settings,
        global: {
          ...settings.global,
          ticker: { ...settings.global.ticker, ...updates },
        },
      });
    },
    series: (updates): void => {
      onSettingsChange({
        ...settings,
        series: { ...settings.series, ...updates },
      });
    },
  };
}

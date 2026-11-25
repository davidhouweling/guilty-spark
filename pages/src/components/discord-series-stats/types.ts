import type { CSSProperties, ReactNode } from "react";
import type { AnalyticsModule } from "@guilty-spark/shared/contracts/stats/match-analytics";
import type { TickerMatchGroup } from "../information-ticker/information-ticker";
import type { OverlayTab } from "../streamer-overlay/types";
import type { SeriesStatsViewModel } from "../series-stats/types";
import type { TeamColor } from "../team-colors/team-colors";
import type { DisplaySettings, FontSizeSettings, TickerSettings } from "../live-tracker/settings/types";

export interface ArchiveOverlayTeamModel {
  readonly name: string;
  readonly players: readonly { readonly id: string; readonly displayName: string }[];
  readonly disableTeamPlayerNames: boolean;
}

export interface ArchiveSeriesOverlayViewModel {
  readonly title: string | null;
  readonly subtitle: string | null;
  readonly iconUrl: string | null;
  readonly showScore: boolean;
  readonly showTeamDetails: boolean;
  readonly showPreview: boolean;
  readonly seriesScore: string;
  readonly teamColors: readonly TeamColor[];
  readonly teamLeft: ArchiveOverlayTeamModel | null;
  readonly teamRight: ArchiveOverlayTeamModel | null;
  readonly tabs: readonly OverlayTab[];
  readonly tickerMatchGroups: readonly TickerMatchGroup[];
  readonly showTabs: boolean;
  readonly showTicker: boolean;
  readonly matchesLength: number;
  readonly fontSizeStyles: CSSProperties;
  readonly useStableTeamCardKeys: boolean;
  readonly seriesPanel: ArchiveOverlayPanelModel;
  readonly panelsByTabIndex: ReadonlyMap<number, ArchiveOverlayPanelModel>;
}

export type ArchiveOverlayPanelModel = SeriesStatsViewModel & { readonly showSeriesOverview: boolean };

export interface ArchiveSeriesOverlayProps extends ArchiveSeriesOverlayViewModel {
  readonly onAnalyticsTabSelected: (module: AnalyticsModule, matchId?: string) => void;
  readonly settingsUi: ReactNode;
}

export interface ArchiveOverlayUrlSnapshot {
  readonly copied: boolean;
}

export interface ArchiveOverlayUrlViewModel {
  readonly label: string;
  readonly disabled: boolean;
}

export interface ArchiveOverlayUrlButtonProps extends ArchiveOverlayUrlViewModel {
  readonly onCopy: () => void;
}

export interface ArchiveGlobalSettingsUpdates {
  readonly display?: Partial<DisplaySettings>;
  readonly ticker?: Partial<TickerSettings>;
  readonly fontSizes?: Partial<FontSizeSettings>;
}

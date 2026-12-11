import type { ReactElement } from "react";
import { Checkbox } from "../checkbox/checkbox";
import { Heading } from "../heading/heading";
import { ViewModeButtons } from "../live-tracker/settings/view-mode-buttons";
import type { ViewMode } from "../view-mode/view-mode-selector";
import styles from "./series-settings-dialog.module.css";

interface ViewAndShareSettingsProps {
  readonly context: "live" | "archive";
  readonly viewMode: ViewMode;
  readonly viewPreview: boolean;
  readonly copyUrlButton: ReactElement;
  readonly onViewModeChange: (mode: ViewMode) => void;
  readonly onViewPreviewChange: (enabled: boolean) => void;
}

export function ViewAndShareSettings({
  context,
  viewMode,
  viewPreview,
  copyUrlButton,
  onViewModeChange,
  onViewPreviewChange,
}: ViewAndShareSettingsProps): ReactElement {
  const isArchive = context === "archive";

  return (
    <>
      <div className={styles.section}>
        <Heading tagName="h3" styleAs="h6" spacing={3} className={styles.sectionHeader}>
          View Mode
        </Heading>
        <p className={styles.sectionDescription}>
          {isArchive ? "Select how to display the archived series" : "Select how to display the tracker"}
        </p>
        <div className={styles.viewModeButtonsContainer}>
          <ViewModeButtons viewMode={viewMode} onViewModeSelect={onViewModeChange} />
          {(isArchive || viewMode === "streamer") && (
            <Checkbox
              label={isArchive ? "Preview overlay background" : "Preview Mode (press F11 to toggle full screen)"}
              {...(isArchive && { description: "Show an in-game observer background in streamer view." })}
              className={styles.previewCheckbox}
              checked={viewPreview}
              onChange={onViewPreviewChange}
            />
          )}
        </div>
      </div>
      <div className={styles.section}>
        <Heading tagName="h3" styleAs="h6" spacing={3} className={styles.sectionHeader}>
          Share Settings
        </Heading>
        <p className={styles.sectionDescription}>Copy URL with all current settings for OBS Browser Source</p>
        <div className={styles.copyUrlContainer}>{copyUrlButton}</div>
      </div>
    </>
  );
}

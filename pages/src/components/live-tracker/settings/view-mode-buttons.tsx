import type { ReactElement } from "react";
import type { ViewMode } from "../../view-mode/view-mode-selector";
import { ViewModeButton } from "./view-mode-button";

interface ViewModeButtonsProps {
  readonly viewMode: ViewMode;
  readonly onViewModeSelect: (mode: ViewMode) => void;
}

export function ViewModeButtons({ viewMode, onViewModeSelect }: ViewModeButtonsProps): ReactElement {
  return (
    <>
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
    </>
  );
}

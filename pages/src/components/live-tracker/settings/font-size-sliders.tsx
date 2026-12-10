import type { ReactElement } from "react";
import { FontSizeSlider } from "./font-size-slider";
import type { FontSizeSettings } from "./types";
import styles from "./settings-dialog.module.css";

const labels: Record<keyof FontSizeSettings, string> = {
  queueInfo: "Queue Info",
  score: "Score",
  teams: "Teams",
  tabs: "Tabs",
  ticker: "Info Ticker",
};

interface FontSizeSlidersProps {
  readonly settings: FontSizeSettings;
  readonly order: readonly (keyof FontSizeSettings)[];
  readonly onChange: (section: keyof FontSizeSettings, value: number) => void;
}

export function FontSizeSliders({ settings, order, onChange }: FontSizeSlidersProps): ReactElement {
  return (
    <div className={styles.fontSizeContainer}>
      {order.map((section) => (
        <FontSizeSlider
          key={section}
          label={labels[section]}
          value={settings[section]}
          onChange={(value): void => {
            onChange(section, value);
          }}
        />
      ))}
    </div>
  );
}

import type React from "react";
import { Input } from "../../input/input";
import type { SeriesStreamerSettings } from "./types";
import styles from "./series-title-section.module.css";

interface SeriesTitleSectionProps {
  readonly settings: SeriesStreamerSettings;
  readonly defaultTitle: string | null;
  readonly defaultSubtitle: string | null;
  readonly description?: string;
  readonly onChange: (updates: Partial<SeriesStreamerSettings>) => void;
}

export function SeriesTitleSection({
  settings,
  defaultTitle,
  defaultSubtitle,
  description = "Override the queue labels for this specific series. Leave empty to use defaults.",
  onChange,
}: SeriesTitleSectionProps): React.ReactElement {
  const handleTitleChange = (e: React.ChangeEvent<HTMLInputElement>): void => {
    const { value } = e.target;
    onChange({ titleOverride: value === "" ? null : value });
  };

  const handleSubtitleChange = (e: React.ChangeEvent<HTMLInputElement>): void => {
    const { value } = e.target;
    onChange({ subtitleOverride: value === "" ? null : value });
  };

  return (
    <div className={styles.container}>
      <p className={styles.description}>{description}</p>

      <div className={styles.columns}>
        <Input
          containerClassName={styles.section}
          label="Title"
          value={settings.titleOverride ?? ""}
          type="text"
          onChange={handleTitleChange}
          placeholder={defaultTitle ?? "e.g. Discord Server"}
          hint={defaultTitle !== null && defaultTitle !== "" ? `Default: ${defaultTitle}` : undefined}
        />

        <Input
          containerClassName={styles.section}
          label="Subtitle"
          value={settings.subtitleOverride ?? ""}
          type="text"
          onChange={handleSubtitleChange}
          placeholder={defaultSubtitle ?? "e.g. Queue #42"}
          hint={defaultSubtitle !== null && defaultSubtitle !== "" ? `Default: ${defaultSubtitle}` : undefined}
        />
      </div>
    </div>
  );
}

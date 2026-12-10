import type { ReactElement } from "react";
import { Heading } from "../heading/heading";
import { SeriesTeamNameInputs } from "../live-tracker/settings/series-team-name-inputs";
import { SeriesTeamSection } from "../live-tracker/settings/series-team-section";
import { SeriesTitleSection } from "../live-tracker/settings/series-title-section";
import type { SeriesStreamerSettings } from "../live-tracker/settings/types";
import teamStyles from "../live-tracker/settings/series-team-section.module.css";
import styles from "./series-settings-dialog.module.css";

type SeriesContext =
  { readonly context: "live" } | { readonly context: "archive"; readonly stableTeamSlotsAvailable: boolean };

type SeriesSpecificSettingsSectionProps = SeriesContext & {
  readonly settings: SeriesStreamerSettings;
  readonly defaultTitle: string | null;
  readonly defaultSubtitle: string | null;
  readonly onChange: (updates: Partial<SeriesStreamerSettings>) => void;
};

export function SeriesSpecificSettingsSection(props: SeriesSpecificSettingsSectionProps): ReactElement {
  const { settings, defaultTitle, defaultSubtitle, onChange } = props;
  return (
    <section className={styles.section}>
      <Heading tagName="h3" styleAs="h6" spacing={3} className={styles.sectionHeader}>
        This Series Settings
      </Heading>
      <Heading tagName="h4" styleAs="h6" spacing={2} className={styles.subsectionHeader}>
        Series title
      </Heading>
      <SeriesTitleSection
        settings={settings}
        onChange={onChange}
        defaultTitle={defaultTitle}
        defaultSubtitle={defaultSubtitle}
        {...(props.context === "archive"
          ? { description: "Override the title and subtitle for this series. Leave empty to use defaults." }
          : {})}
      />

      <hr className={styles.divider} />

      <Heading tagName="h4" styleAs="h6" spacing={2} className={styles.subsectionHeader}>
        Team Names
      </Heading>
      {props.context === "live" ? (
        <SeriesTeamSection settings={settings} onChange={onChange} />
      ) : props.stableTeamSlotsAvailable ? (
        <div className={teamStyles.container}>
          <SeriesTeamNameInputs
            settings={settings}
            onChange={onChange}
            description="Override the team names for this series. Leave empty to use defaults."
          />
          <p>These names apply to overview cards and match Timeline labels.</p>
        </div>
      ) : (
        <p>Team names cannot be customized because stable series teams are unavailable.</p>
      )}
    </section>
  );
}

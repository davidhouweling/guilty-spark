import type React from "react";
import { Alert } from "../../alert/alert";
import { Button } from "../../button/button";
import { Dialog } from "../../dialog/dialog";
import { Input } from "../../input/input";
import { LoadingState } from "../../loading-state/loading-state";
import { Select } from "../../select/select";
import { HALO_TEAM_COLORS } from "../../team-colors/team-colors";
import type { NeatQueuePresentationDialogProps } from "./types";
import styles from "./neatqueue-presentation-dialog.module.css";

interface Props extends NeatQueuePresentationDialogProps {
  readonly onClose: () => void;
  readonly onTitleChange: (value: string) => void;
  readonly onTitleReset: () => void;
  readonly onSubtitleChange: (value: string) => void;
  readonly onSubtitleReset: () => void;
  readonly onTeamNameChange: (teamId: number, value: string) => void;
  readonly onTeamNameReset: (teamId: number) => void;
  readonly onTeamColorChange: (teamId: number, color: string | null) => void;
  readonly onSave: () => void;
}

export function NeatQueuePresentationDialog({
  trackerLabel,
  isLoading,
  isSaving,
  isDisabled,
  canSave,
  hasActiveSeries,
  title,
  subtitle,
  teams,
  errorMessage,
  onClose,
  onTitleChange,
  onTitleReset,
  onSubtitleChange,
  onSubtitleReset,
  onTeamNameChange,
  onTeamNameReset,
  onTeamColorChange,
  onSave,
}: Props): React.ReactElement {
  return (
    <Dialog
      open={true}
      title="Customize NeatQueue presentation"
      onClose={onClose}
      closeDisabled={isSaving}
      footer={
        <div className={styles.footer}>
          <Button variant="secondary" disabled={isSaving} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!canSave} loading={isSaving} onClick={onSave}>
            Save presentation
          </Button>
        </div>
      }
    >
      <div className={styles.content}>
        <p>
          Customize display for {trackerLabel}. These are local overrides; NeatQueue continues to control the series
          roster.
        </p>
        {isLoading && <LoadingState text="Loading NeatQueue series..." />}
        {errorMessage != null && <Alert variant="error">{errorMessage}</Alert>}
        {hasActiveSeries && (
          <>
            <div className={styles.field}>
              <Input
                label="Series title"
                value={title}
                disabled={isDisabled}
                onChange={(event): void => {
                  onTitleChange(event.currentTarget.value);
                }}
              />
              <Button variant="secondary" disabled={isDisabled} onClick={onTitleReset}>
                Use source title
              </Button>
            </div>
            <div className={styles.field}>
              <Input
                label="Series subtitle"
                value={subtitle}
                disabled={isDisabled}
                onChange={(event): void => {
                  onSubtitleChange(event.currentTarget.value);
                }}
              />
              <Button variant="secondary" disabled={isDisabled} onClick={onSubtitleReset}>
                Use source subtitle
              </Button>
            </div>
            <section className={styles.teams} aria-label="NeatQueue team display names">
              <h3>Team names</h3>
              {teams.map((team, index) => (
                <div key={team.id} className={styles.field}>
                  <Input
                    label={`Team ${(index + 1).toString()} name`}
                    value={team.name}
                    disabled={isDisabled}
                    onChange={(event): void => {
                      onTeamNameChange(team.id, event.currentTarget.value);
                    }}
                  />
                  <Button
                    variant="secondary"
                    disabled={isDisabled}
                    onClick={(): void => {
                      onTeamNameReset(team.id);
                    }}
                  >
                    Use source name
                  </Button>
                </div>
              ))}
            </section>
            <section className={styles.teams} aria-label="NeatQueue team colors">
              <h3>Team colors</h3>
              {teams.map((team, index) => (
                <div key={team.id} className={styles.field}>
                  <label htmlFor={`team-color-${team.id.toString()}`}>Team {(index + 1).toString()} color</label>
                  <Select
                    id={`team-color-${team.id.toString()}`}
                    value={team.color ?? ""}
                    disabled={isDisabled}
                    onChange={(event): void => {
                      onTeamColorChange(team.id, event.currentTarget.value || null);
                    }}
                  >
                    <option value="">Use existing/default color</option>
                    {HALO_TEAM_COLORS.map((color) => (
                      <option key={color.id} value={color.id}>
                        {color.name}
                      </option>
                    ))}
                  </Select>
                </div>
              ))}
            </section>
          </>
        )}
      </div>
    </Dialog>
  );
}

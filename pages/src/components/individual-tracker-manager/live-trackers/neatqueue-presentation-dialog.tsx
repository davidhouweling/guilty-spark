import type React from "react";
import { Alert } from "../../alert/alert";
import { Button } from "../../button/button";
import { Dialog } from "../../dialog/dialog";
import { Input } from "../../input/input";
import { LoadingState } from "../../loading-state/loading-state";
import type { NeatQueuePresentationDialogState } from "./types";
import styles from "./neatqueue-presentation-dialog.module.css";

interface NeatQueuePresentationDialogProps {
  readonly state: NeatQueuePresentationDialogState | null;
  readonly onClose: () => void;
  readonly onTitleChange: (value: string) => void;
  readonly onTitleReset: () => void;
  readonly onSubtitleChange: (value: string) => void;
  readonly onSubtitleReset: () => void;
  readonly onTeamNameChange: (teamId: number, value: string) => void;
  readonly onTeamNameReset: (teamId: number) => void;
  readonly onSave: () => void;
}

function hasChanges(state: NeatQueuePresentationDialogState): boolean {
  return (
    state.titleChanged ||
    state.resetTitle ||
    state.subtitleChanged ||
    state.resetSubtitle ||
    state.teams.some((team) => team.isReset || team.name !== team.initialName)
  );
}

export function NeatQueuePresentationDialog({
  state,
  onClose,
  onTitleChange,
  onTitleReset,
  onSubtitleChange,
  onSubtitleReset,
  onTeamNameChange,
  onTeamNameReset,
  onSave,
}: NeatQueuePresentationDialogProps): React.ReactElement | null {
  if (state == null) {
    return null;
  }

  const isDisabled = state.isLoading || state.isSaving;

  return (
    <Dialog
      open={true}
      title="Customize NeatQueue presentation"
      onClose={onClose}
      closeDisabled={state.isSaving}
      footer={
        <div className={styles.footer}>
          <Button variant="secondary" disabled={state.isSaving} onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={isDisabled || state.activeSeriesContext == null || !hasChanges(state)}
            loading={state.isSaving}
            onClick={onSave}
          >
            Save presentation
          </Button>
        </div>
      }
    >
      <div className={styles.content}>
        <p>
          Customize display for {state.trackerLabel}. These are local overrides; NeatQueue continues to control the
          series roster.
        </p>
        {state.isLoading && <LoadingState text="Loading NeatQueue series..." />}
        {state.errorMessage != null && <Alert variant="error">{state.errorMessage}</Alert>}
        {state.activeSeriesContext != null && (
          <>
            <div className={styles.field}>
              <Input
                label="Series title"
                value={state.title}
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
                value={state.subtitle}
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
              {state.teams.map((team, index) => (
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
          </>
        )}
      </div>
    </Dialog>
  );
}

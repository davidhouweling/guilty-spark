import type React from "react";
import { Dialog } from "../../dialog/dialog";
import { TeamIcon } from "../../icons/team-icon";
import type { H2HDialogData } from "../../../controllers/stats/kill-matrix/types";
import styles from "./kill-matrix-h2h-dialog.module.css";

interface KillMatrixH2HDialogProps {
  readonly data: H2HDialogData | null;
  readonly onClose: () => void;
  readonly neutralTeams?: boolean | undefined;
}

function PlayerHeader({
  gamertag,
  teamId,
  neutralTeams,
}: {
  readonly gamertag: string;
  readonly teamId: number | null;
  readonly neutralTeams: boolean;
}): React.ReactElement {
  return (
    <span className={styles.playerHeader}>
      {teamId != null && (neutralTeams ? <span>Match team {teamId}</span> : <TeamIcon teamId={teamId} size="small" />)}
      {gamertag}
    </span>
  );
}

export function KillMatrixH2HDialog({
  data,
  onClose,
  neutralTeams = false,
}: KillMatrixH2HDialogProps): React.ReactElement {
  return (
    <Dialog open={data != null} title="Head to head" onClose={onClose} panelClassName={styles.dialogPanel}>
      {data != null && (
        <table className={styles.table}>
          <thead>
            <tr>
              <th className={styles.playerCol}>
                <PlayerHeader
                  gamertag={data.playerA.gamertag}
                  teamId={data.playerA.teamId}
                  neutralTeams={neutralTeams}
                />
              </th>
              <th className={styles.statCol} />
              <th className={styles.playerCol}>
                <PlayerHeader
                  gamertag={data.playerB.gamertag}
                  teamId={data.playerB.teamId}
                  neutralTeams={neutralTeams}
                />
              </th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className={styles.valueCell}>{data.aKillsOnB}</td>
              <td className={styles.statCell}>Kills</td>
              <td className={styles.valueCell}>{data.bKillsOnA}</td>
            </tr>
            <tr>
              <td className={styles.valueCell}>{data.aPerfsOnB}</td>
              <td className={styles.statCell}>Perfects</td>
              <td className={styles.valueCell}>{data.bPerfsOnA}</td>
            </tr>
          </tbody>
        </table>
      )}
    </Dialog>
  );
}

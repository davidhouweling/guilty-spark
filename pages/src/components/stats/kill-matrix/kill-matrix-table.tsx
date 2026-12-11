import type React from "react";
import { useMemo, useState } from "react";
import classNames from "classnames";
import { Alert } from "../../alert/alert";
import { Button } from "../../button/button";
import { ComponentLoader, ComponentLoaderStatus } from "../../component-loader/component-loader";
import { TeamIcon } from "../../icons/team-icon";
import { SortableTable } from "../../table/sortable-table";
import type { SortableTableColumn } from "../../table/sortable-table";
import tableStyles from "../../table/table.module.css";
import type { TeamColor } from "../../team-colors/team-colors";
import type {
  H2HDialogData,
  KillMatrixCrossTeamData,
  KillMatrixCrossTeamRow,
  KillMatrixPivotData,
  KillMatrixPivotRow,
} from "../../../controllers/stats/kill-matrix/types";
import { KillMatrixH2HDialog } from "./kill-matrix-h2h-dialog";
import styles from "./kill-matrix-table.module.css";

interface PlayerHeader {
  readonly gamertag: string;
  readonly teamId: number | null;
}

interface KillMatrixTableProps {
  readonly pivotData: KillMatrixPivotData;
  readonly ariaLabel: string;
  readonly emptyMessage: string;
  readonly errorMessage?: string;
  readonly status?: ComponentLoaderStatus;
  readonly killsAxisLabel?: string;
  readonly deathsAxisLabel?: string;
  readonly playerHeaders?: readonly PlayerHeader[];
  readonly transposedPivotData?: KillMatrixPivotData;
  readonly teamColors?: readonly TeamColor[];
  readonly crossTeamData?: KillMatrixCrossTeamData;
  readonly swappedCrossTeamData?: KillMatrixCrossTeamData;
  readonly useCrossTeamLayout?: boolean | undefined;
  readonly neutralTeams?: boolean | undefined;
}

export function KillMatrixTable({
  pivotData,
  ariaLabel,
  emptyMessage,
  errorMessage,
  status,
  killsAxisLabel: killsAxisLabel = "Kills",
  deathsAxisLabel: deathsAxisLabel = "Deaths",
  playerHeaders,
  transposedPivotData,
  teamColors,
  crossTeamData,
  swappedCrossTeamData,
  useCrossTeamLayout = false,
  neutralTeams = false,
}: KillMatrixTableProps): React.ReactElement {
  const effectiveStatus = status ?? ComponentLoaderStatus.LOADED;

  const [isTransposed, setIsTransposed] = useState(false);
  const [h2hData, setH2hData] = useState<H2HDialogData | null>(null);
  const [previousNeutralTeams, setPreviousNeutralTeams] = useState(neutralTeams);

  if (previousNeutralTeams !== neutralTeams) {
    setPreviousNeutralTeams(neutralTeams);
    setH2hData(null);
  }

  const isTransposedActive = isTransposed && transposedPivotData != null;
  const activePivotData = isTransposedActive ? transposedPivotData : pivotData;
  const yAxisLabel = isTransposedActive ? "Deaths" : killsAxisLabel;
  const xAxisLabel = isTransposedActive ? "Kills" : deathsAxisLabel;

  const teamColorOf = (teamId: number | null): string =>
    (teamId != null ? teamColors?.[teamId]?.hex : undefined) ?? "transparent";

  const renderXyHeader = (labels = true): React.ReactNode => (
    <>
      {labels && <span className={styles.xAxisLabel}>{xAxisLabel}</span>}
      {labels && <span className={styles.yAxisLabel}>{yAxisLabel}</span>}
      <Button
        variant="secondary"
        className={styles.swap}
        onClick={(event) => {
          event.stopPropagation();
          setIsTransposed(!isTransposed);
        }}
      >
        <svg
          fill="currentColor"
          width="24px"
          height="24px"
          viewBox="0 0 32 32"
          version="1.1"
          xmlns="http://www.w3.org/2000/svg"
        >
          <path d="M0 30.016v-8q0-0.832 0.576-1.408t1.44-0.608h8q0.8 0 1.408 0.608t0.576 1.408v8q0 0.832-0.576 1.408t-1.408 0.576h-8q-0.832 0-1.44-0.576t-0.576-1.408zM0.032 10.368q-0.096-0.608 0.128-1.152t0.704-0.864 1.152-0.352h1.984q0-2.464 1.76-4.224t4.256-1.76h4q0.704 0 1.216 0.416t0.64 0.992 0 1.184-0.64 0.992-1.216 0.416h-4q-0.832 0-1.44 0.576t-0.576 1.408h2.016q0.64 0 1.152 0.384t0.704 0.864 0.096 1.12-0.544 1.056l-4 4q-0.64 0.608-1.44 0.608t-1.376-0.608l-4-4q-0.48-0.448-0.576-1.056zM4 28h4v-4h-4v4zM16.128 28.608q-0.096-0.608 0-1.184t0.64-0.992 1.248-0.416h4q0.8 0 1.408-0.576t0.576-1.44h-1.984q-0.672 0-1.184-0.352t-0.704-0.896-0.096-1.12 0.576-1.024l4-4q0.608-0.608 1.408-0.608t1.408 0.576l4 4q0.48 0.48 0.576 1.088t-0.16 1.12-0.704 0.864-1.12 0.352h-2.016q0 2.496-1.76 4.256t-4.224 1.76h-4q-0.736 0-1.248-0.416t-0.64-0.992zM20 10.016v-8q0-0.832 0.576-1.408t1.44-0.608h8q0.8 0 1.408 0.608t0.576 1.408v8q0 0.832-0.576 1.408t-1.408 0.576h-8q-0.832 0-1.44-0.576t-0.576-1.408zM24 8h4v-4h-4v4z"></path>
        </svg>
      </Button>
    </>
  );

  const renderPlayerHeader = (gamertag: string, teamId: number | null): React.ReactNode => (
    <span className={styles.playerHeader}>
      {teamId != null &&
        (neutralTeams ? <span>Match team {teamId}</span> : <TeamIcon teamId={teamId} size="x-small" />)}
      {gamertag}
    </span>
  );

  const rowTeamStyle = (teamId: number | null): React.CSSProperties =>
    ({ "--row-team-color": teamColorOf(teamId) }) as React.CSSProperties;

  const colTeamStyle = (teamId: number | null): React.CSSProperties =>
    ({ "--col-team-color": teamColorOf(teamId) }) as React.CSSProperties;

  const cellTeamStyle = (rowTeamId: number | null, colTeamId: number | null): React.CSSProperties =>
    ({ "--row-team-color": teamColorOf(rowTeamId), "--col-team-color": teamColorOf(colTeamId) }) as React.CSSProperties;

  const isCrossTeamTransposedActive = isTransposed && swappedCrossTeamData != null;

  const activeCrossTeamData =
    crossTeamData != null ? (isCrossTeamTransposedActive ? swappedCrossTeamData : crossTeamData) : null;

  const renderCrossTeamCell = (kills: number, deaths: number): React.ReactNode => (
    <span className={styles.crossTeamCell}>
      {kills}
      <span className={styles.crossTeamSeparator}>:</span>
      {deaths}
    </span>
  );

  const crossTeamColumns = useMemo<SortableTableColumn<KillMatrixCrossTeamRow>[]>(() => {
    if (effectiveStatus !== ComponentLoaderStatus.LOADED || activeCrossTeamData == null) {
      return [];
    }

    const cols: SortableTableColumn<KillMatrixCrossTeamRow>[] = [
      {
        id: "xyHeader",
        header: renderXyHeader(false),
        accessorFn: (row: KillMatrixCrossTeamRow): string => row.playerGamertag,
        sortFn: "alphanumeric",
        cellClassName: classNames(tableStyles.labelCell, styles.killerCell),
        cellStyle:
          teamColors != null
            ? (row: KillMatrixCrossTeamRow): React.CSSProperties => rowTeamStyle(row.playerTeamId)
            : undefined,
        cell: (_value: unknown, row: KillMatrixCrossTeamRow): React.ReactNode =>
          renderPlayerHeader(row.playerGamertag, row.playerTeamId),
      },
    ];

    for (const { gamertag, teamId, xuid } of activeCrossTeamData.columnHeaders) {
      const colTeamId: number | null = teamId;
      cols.push({
        id: xuid,
        header: renderPlayerHeader(gamertag, colTeamId),
        headerClassName: styles.colHeader,
        headerStyle: teamColors != null ? colTeamStyle(colTeamId) : undefined,
        accessorFn: (row: KillMatrixCrossTeamRow): number => row.cells.get(xuid)?.kills ?? 0,
        sortFn: "basic",
        cellClassName: styles.killCell,
        cellStyle:
          teamColors != null
            ? (row: KillMatrixCrossTeamRow): React.CSSProperties => cellTeamStyle(row.playerTeamId, colTeamId)
            : undefined,
        cell: (_value: unknown, row: KillMatrixCrossTeamRow): React.ReactNode => {
          const cell = row.cells.get(xuid);
          return (
            <button
              className={styles.cellButton}
              onClick={() => {
                setH2hData({
                  playerA: { gamertag: row.playerGamertag, teamId: row.playerTeamId },
                  playerB: { gamertag, teamId: colTeamId },
                  aKillsOnB: cell?.kills ?? 0,
                  bKillsOnA: cell?.deaths ?? 0,
                  aPerfsOnB: cell?.killPerfects ?? 0,
                  bPerfsOnA: cell?.deathPerfects ?? 0,
                });
              }}
              aria-label={`${row.playerGamertag} vs ${gamertag} head to head`}
            >
              {renderCrossTeamCell(cell?.kills ?? 0, cell?.deaths ?? 0)}
            </button>
          );
        },
      });
    }

    return cols;
  }, [effectiveStatus, xAxisLabel, yAxisLabel, activeCrossTeamData, teamColors, neutralTeams]);

  const columns = useMemo<SortableTableColumn<KillMatrixPivotRow>[]>(() => {
    if (effectiveStatus !== ComponentLoaderStatus.LOADED) {
      return [];
    }

    const pivotRowByXuid = new Map(pivotData.tableRows.map((r) => [r.killerId, r]));

    const cols: SortableTableColumn<KillMatrixPivotRow>[] = [
      {
        id: "xyHeader",
        header: renderXyHeader(),
        accessorFn: (row: KillMatrixPivotRow): string => row.killerGamertag,
        sortFn: "alphanumeric",
        cellClassName: classNames(tableStyles.labelCell, styles.killerCell),
        cellStyle:
          teamColors != null
            ? (row: KillMatrixPivotRow): React.CSSProperties => rowTeamStyle(row.killerTeamId)
            : undefined,
        cell: (_value: unknown, row: KillMatrixPivotRow): React.ReactNode =>
          renderPlayerHeader(row.killerGamertag, row.killerTeamId),
      },
    ];

    for (const { gamertag, teamId, xuid } of activePivotData.columnHeaders) {
      const colTeamId: number | null = teamId;
      cols.push({
        id: xuid,
        header: renderPlayerHeader(gamertag, colTeamId),
        headerClassName: styles.colHeader,
        headerStyle: teamColors != null ? colTeamStyle(colTeamId) : undefined,
        accessorFn: (row: KillMatrixPivotRow): number => row.kills.get(xuid) ?? 0,
        sortFn: "basic",
        cellClassName: styles.killCell,
        cellStyle:
          teamColors != null
            ? (row: KillMatrixPivotRow): React.CSSProperties => cellTeamStyle(row.killerTeamId, colTeamId)
            : undefined,
        cell: (_value: unknown, row: KillMatrixPivotRow): React.ReactNode => {
          const aRow = pivotRowByXuid.get(row.killerId);
          const bRow = pivotRowByXuid.get(xuid);
          return (
            <button
              className={styles.cellButton}
              onClick={() => {
                setH2hData({
                  playerA: { gamertag: row.killerGamertag, teamId: row.killerTeamId },
                  playerB: { gamertag, teamId: colTeamId },
                  aKillsOnB: aRow?.kills.get(xuid) ?? 0,
                  bKillsOnA: bRow?.kills.get(row.killerId) ?? 0,
                  aPerfsOnB: aRow?.perfects.get(xuid) ?? 0,
                  bPerfsOnA: bRow?.perfects.get(row.killerId) ?? 0,
                });
              }}
              aria-label={`${row.killerGamertag} vs ${gamertag} head to head`}
            >
              {row.kills.get(xuid) ?? 0}
            </button>
          );
        },
      });
    }

    return cols;
  }, [effectiveStatus, yAxisLabel, activePivotData.columnHeaders, pivotData.tableRows, teamColors, neutralTeams]);

  const firstTeamId = playerHeaders?.[0]?.teamId ?? null;
  const crossTeamRowHeaders = playerHeaders?.filter((h) => h.teamId === firstTeamId) ?? [];
  const crossTeamColHeaders = playerHeaders?.filter((h) => h.teamId !== firstTeamId) ?? [];
  const crossTeamRowCount = crossTeamRowHeaders.length > 0 ? crossTeamRowHeaders.length : 4;
  const crossTeamColCount = crossTeamColHeaders.length > 0 ? crossTeamColHeaders.length : 4;

  const crossTeamShimmerColumns = useMemo<SortableTableColumn<{ index: number }>[]>(() => {
    const rowHeaders = isCrossTeamTransposedActive ? crossTeamColHeaders : crossTeamRowHeaders;
    const colHeaders = isCrossTeamTransposedActive ? crossTeamRowHeaders : crossTeamColHeaders;
    const cols: SortableTableColumn<{ index: number }>[] = [
      {
        id: "xyHeader",
        header: renderXyHeader(false),
        accessorFn: (row): number => row.index,
        sortFn: "alphanumeric",
        cellClassName: classNames(tableStyles.labelCell, styles.killerCell),
        cellStyle:
          teamColors != null
            ? (row): React.CSSProperties =>
                rowTeamStyle(row.index < rowHeaders.length ? rowHeaders[row.index].teamId : null)
            : undefined,
        cell: (_value, row): React.ReactNode => {
          const ph = row.index < rowHeaders.length ? rowHeaders[row.index] : null;
          return renderPlayerHeader(ph?.gamertag ?? "", ph?.teamId ?? null);
        },
      },
    ];

    const shimmerColCount =
      colHeaders.length > 0 ? colHeaders.length : isCrossTeamTransposedActive ? crossTeamRowCount : crossTeamColCount;
    for (let i = 0; i < shimmerColCount; i++) {
      const header = i < colHeaders.length ? colHeaders[i] : null;
      const colTeamId = header?.teamId ?? null;
      cols.push({
        id: `col-${i.toString()}`,
        header: header != null ? renderPlayerHeader(header.gamertag, colTeamId) : null,
        headerClassName: styles.colHeader,
        headerStyle: teamColors != null ? colTeamStyle(colTeamId) : undefined,
        accessorFn: (): number => 0,
        enableSorting: false,
        cellClassName: styles.killCell,
        cellStyle:
          teamColors != null
            ? (row): React.CSSProperties =>
                cellTeamStyle(row.index < rowHeaders.length ? rowHeaders[row.index].teamId : null, colTeamId)
            : undefined,
        cell: (): React.ReactNode => (
          <span className={styles.shimmerContainer}>
            <span className={styles.shimmerCell} />
          </span>
        ),
      });
    }

    return cols;
  }, [
    xAxisLabel,
    yAxisLabel,
    crossTeamRowHeaders,
    crossTeamColHeaders,
    crossTeamRowCount,
    crossTeamColCount,
    isCrossTeamTransposedActive,
    teamColors,
    neutralTeams,
  ]);

  const activeRowCount =
    crossTeamData != null ? (isCrossTeamTransposedActive ? crossTeamColCount : crossTeamRowCount) : undefined;
  const crossTeamShimmerRows = useMemo(
    () => Array.from({ length: activeRowCount ?? crossTeamRowCount }, (_, i) => ({ index: i })),
    [activeRowCount, crossTeamRowCount],
  );

  const buildFootnoteText = (footnote: { betrayals: number; suicides: number }): string => {
    const parts: string[] = [];
    if (footnote.betrayals > 0) {
      parts.push(`${footnote.betrayals.toString()} betrayal${footnote.betrayals !== 1 ? "s" : ""}`);
    }
    if (footnote.suicides > 0) {
      parts.push(`${footnote.suicides.toString()} suicide${footnote.suicides !== 1 ? "s" : ""}`);
    }
    return `* Excluded from table: ${parts.join(", ")}`;
  };

  const playerCount = playerHeaders !== undefined && playerHeaders.length > 0 ? playerHeaders.length : 8;

  const shimmerColumns = useMemo<SortableTableColumn<{ index: number }>[]>(() => {
    const cols: SortableTableColumn<{ index: number }>[] = [
      {
        id: "xyHeader",
        header: renderXyHeader(),
        accessorFn: (row): number => row.index,
        sortFn: "alphanumeric",
        cellClassName: classNames(tableStyles.labelCell, styles.killerCell),
        cellStyle:
          teamColors != null
            ? (row): React.CSSProperties => rowTeamStyle(playerHeaders?.[row.index]?.teamId ?? null)
            : undefined,
        cell: (_value, row): React.ReactNode => {
          const ph = playerHeaders?.[row.index];
          return renderPlayerHeader(ph?.gamertag ?? "", ph?.teamId ?? null);
        },
      },
    ];

    for (let i = 0; i < playerCount; i++) {
      const header = playerHeaders?.[i];
      const colTeamId = header?.teamId ?? null;
      cols.push({
        id: `col-${i.toString()}`,
        header: renderPlayerHeader(header?.gamertag ?? "", colTeamId),
        headerClassName: styles.colHeader,
        headerStyle: teamColors != null ? colTeamStyle(colTeamId) : undefined,
        accessorFn: (): number => 0,
        enableSorting: false,
        cellClassName: styles.killCell,
        cellStyle:
          teamColors != null
            ? (row): React.CSSProperties => cellTeamStyle(playerHeaders?.[row.index]?.teamId ?? null, colTeamId)
            : undefined,
        cell: (): React.ReactNode => (
          <span className={styles.shimmerContainer}>
            <span className={styles.shimmerCell} />
          </span>
        ),
      });
    }

    return cols;
  }, [yAxisLabel, playerHeaders, teamColors, neutralTeams]);

  const shimmerRows = useMemo(() => Array.from({ length: playerCount }, (_, i) => ({ index: i })), [playerCount]);

  const shimmer = (
    <div role="region" aria-busy="true" aria-label={ariaLabel}>
      <SortableTable
        data={shimmerRows}
        columns={shimmerColumns}
        getRowKey={(row): string => row.index.toString()}
        ariaLabel={ariaLabel}
      />
    </div>
  );

  const footnoteText = activeCrossTeamData?.footnote != null ? buildFootnoteText(activeCrossTeamData.footnote) : null;

  const crossTeamLoaded =
    activeCrossTeamData == null || activeCrossTeamData.tableRows.length === 0 ? (
      <Alert variant="info">{emptyMessage}</Alert>
    ) : (
      <>
        <SortableTable
          data={activeCrossTeamData.tableRows}
          columns={crossTeamColumns}
          getRowKey={(row): string => row.playerId}
          ariaLabel={ariaLabel}
        />
        {footnoteText != null && <p className={styles.footnote}>{footnoteText}</p>}
      </>
    );

  const crossTeamShimmer = (
    <div role="region" aria-busy="true" aria-label={ariaLabel}>
      <SortableTable
        data={crossTeamShimmerRows}
        columns={crossTeamShimmerColumns}
        getRowKey={(row): string => row.index.toString()}
        ariaLabel={ariaLabel}
      />
    </div>
  );

  const loaded =
    activePivotData.tableRows.length === 0 ? (
      <Alert variant="info">{emptyMessage}</Alert>
    ) : (
      <SortableTable
        data={activePivotData.tableRows}
        columns={columns}
        getRowKey={(row): string => row.killerId}
        ariaLabel={ariaLabel}
      />
    );

  const isCrossTeam = useCrossTeamLayout || crossTeamData != null;

  return (
    <>
      <ComponentLoader
        status={effectiveStatus}
        loading={isCrossTeam ? crossTeamShimmer : shimmer}
        error={<Alert variant="warning">{errorMessage ?? emptyMessage}</Alert>}
        loaded={activeCrossTeamData != null ? crossTeamLoaded : loaded}
      />
      <KillMatrixH2HDialog
        data={h2hData}
        neutralTeams={neutralTeams}
        onClose={() => {
          setH2hData(null);
        }}
      />
    </>
  );
}

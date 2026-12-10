import type { MatchStats } from "halo-infinite-api";
import type React from "react";
import { useMemo, useState } from "react";
import classNames from "classnames";
import type { AnalyticsModule } from "@guilty-spark/shared/contracts/stats/match-analytics";
import { Heading } from "../heading/heading";
import { ComponentLoader, ComponentLoaderStatus } from "../component-loader/component-loader";
import { SortableTable } from "../table/sortable-table";
import type { SortableTableColumn } from "../table/sortable-table";
import tableStyles from "../table/table.module.css";
import { TabbedSection } from "../tabbed-section/tabbed-section";
import { TeamIcon } from "../icons/team-icon";
import { MedalIcon } from "../icons/medal-icon";
import type { TeamColor } from "../team-colors/team-colors";
import { Alert } from "../alert/alert";
import { LoadingState } from "../loading-state/loading-state";
import { EMPTY_KILL_MATRIX_PIVOT_DATA } from "../../controllers/stats/kill-matrix/types";
import type { KillMatrixCrossTeamData, KillMatrixPivotData } from "../../controllers/stats/kill-matrix/types";
import type { MatchStatsData, MatchStatsPlayerData, MatchStatsValues } from "../../controllers/stats/types";
import { sortByMedals, getTeamMedalsMap, getPlayerMedalsMap } from "../../controllers/stats/medals-sorting";
import { KillMatrixTable } from "./kill-matrix/kill-matrix-table";
import { createScoreProgression } from "./score-progression/create";
import type { ScoreProgressionViewData } from "./score-progression/types";
import { StatsHeader } from "./stats-header";
import styles from "./match-stats.module.css";

interface MatchStatsProps {
  readonly data: MatchStatsData[];
  readonly id: string | undefined;
  readonly backgroundImageUrl: string;
  readonly gameModeIconUrl: string;
  readonly gameModeAlt: string;
  readonly matchNumber: number;
  readonly gameTypeAndMap: string;
  readonly duration: string;
  readonly score: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly teamColors?: readonly TeamColor[];
  readonly killMatrixPivotData?: KillMatrixPivotData;
  readonly transposedKillMatrixPivotData?: KillMatrixPivotData;
  readonly crossTeamData?: KillMatrixCrossTeamData | null;
  readonly swappedCrossTeamData?: KillMatrixCrossTeamData | null;
  readonly killMatrixStatus?: ComponentLoaderStatus | undefined;
  readonly scoreProgressionStatus?: ComponentLoaderStatus | undefined;
  readonly scoreProgressionViewData?: ScoreProgressionViewData | null;
  readonly showHeader?: boolean;
  readonly pendingCore?: boolean;
  readonly onAnalyticsTabSelected?: ((module: AnalyticsModule) => void) | undefined;
}

type MatchStatsRow = MatchStatsData & { player: MatchStatsPlayerData };

function TeamIdentity({ teamId, pendingCore }: { teamId: number; pendingCore: boolean }): React.ReactElement {
  return pendingCore ? <span>Match team {teamId}</span> : <TeamIcon teamId={teamId} size="small" />;
}

function getStatId(stat: MatchStatsValues): string {
  return stat.key ?? stat.name;
}

export function MatchStats({
  data,
  id,
  backgroundImageUrl,
  gameModeIconUrl,
  gameModeAlt,
  matchNumber,
  gameTypeAndMap,
  duration,
  score,
  startTime,
  endTime,
  teamColors,
  killMatrixPivotData,
  transposedKillMatrixPivotData,
  crossTeamData,
  swappedCrossTeamData,
  killMatrixStatus,
  scoreProgressionStatus,
  scoreProgressionViewData,
  showHeader = true,
  pendingCore = false,
  onAnalyticsTabSelected,
}: MatchStatsProps): React.ReactElement {
  const [activeTab, setActiveTab] = useState<"players" | "timeline" | "kill-matrix">("players");
  const hasTimelineTab = scoreProgressionViewData != null || scoreProgressionStatus !== undefined;
  const safeActiveTab: "players" | "timeline" | "kill-matrix" =
    activeTab === "timeline" && !hasTimelineTab ? "players" : activeTab;
  const ScoreProgressionComponent = useMemo(() => createScoreProgression(), []);
  const hasTeamStats = data.length > 0 && data[0].teamStats.length > 0;

  // Define team stats columns
  const teamColumns = useMemo<SortableTableColumn<MatchStatsData>[]>(() => {
    if (!hasTeamStats) {
      return [];
    }

    const statColumns = data[0].teamStats;
    return [
      {
        id: "team",
        header: "Team",
        accessorFn: (row: MatchStatsData): number => row.teamId,
        cell: (_value: unknown, row: MatchStatsData): React.ReactNode => (
          <TeamIdentity teamId={row.teamId} pendingCore={pendingCore} />
        ),
        headerClassName: undefined,
        cellClassName: tableStyles.labelCell,
        sortFn: "basic",
      },
      ...statColumns.map((stat) => ({
        id: getStatId(stat),
        header: stat.name,
        accessorFn: (row: MatchStatsData): number => {
          const teamStat = row.teamStats.find((s) => getStatId(s) === getStatId(stat));
          return teamStat?.value ?? 0;
        },
        cell: (value: unknown, row: MatchStatsData): React.ReactNode => {
          const teamStat = row.teamStats.find((s) => getStatId(s) === getStatId(stat));
          return teamStat?.display ?? String(value);
        },
        headerClassName: undefined,
        cellClassName: (row: MatchStatsData): string => {
          const teamStat = row.teamStats.find((s) => getStatId(s) === getStatId(stat));
          return classNames(tableStyles.statCell, {
            [tableStyles.bestInMatch]: teamStat?.bestInMatch ?? false,
          });
        },
        sortFn: "basic" as const,
      })),
      {
        id: "medals",
        header: "Medals",
        accessorFn: getTeamMedalsMap,
        cell: (_value: unknown, row: MatchStatsData): React.ReactNode =>
          pendingCore ? (
            <span>Loading medals…</span>
          ) : (
            <div className={styles.medalsContainer}>
              {row.teamMedals.map((medal, idx) => (
                <span key={idx} className={styles.medalItem}>
                  {medal.count > 1 ? <span className={styles.medalCount}>{medal.count}×</span> : null}
                  <MedalIcon medalName={medal.name} size="small" />
                </span>
              ))}
            </div>
          ),
        headerClassName: undefined,
        cellClassName: tableStyles.statCell,
        enableSorting: !pendingCore,
        sortFn: sortByMedals,
      },
    ];
  }, [data, hasTeamStats, pendingCore]);

  // Define player stats columns
  const playerColumns = useMemo<SortableTableColumn<MatchStatsRow>[]>(() => {
    const statColumns = data[0]?.players[0]?.values ?? [];
    return [
      {
        id: "player",
        header: "Player",
        accessorFn: (row: MatchStatsRow): string => row.player.name,
        cell: (_value: unknown, row: MatchStatsRow): React.ReactNode => (
          <span className={styles.playerIdentity}>
            <TeamIdentity teamId={row.teamId} pendingCore={pendingCore} />
            {row.player.name}
          </span>
        ),
        headerClassName: tableStyles.stickyColumn,
        cellClassName: classNames(tableStyles.labelCell, tableStyles.stickyColumn),
        enableSorting: !pendingCore,
        sortFn: "alphanumeric",
      },
      ...statColumns.map((stat) => ({
        id: getStatId(stat),
        header: stat.name,
        accessorFn: (row: MatchStatsRow): number => {
          const playerStat = row.player.values.find((s) => getStatId(s) === getStatId(stat));
          return playerStat?.value ?? 0;
        },
        cell: (value: unknown, row: MatchStatsRow): React.ReactNode => {
          const playerStat = row.player.values.find((s) => getStatId(s) === getStatId(stat));
          return playerStat?.display ?? String(value);
        },
        headerClassName: undefined,
        cellClassName: (row: MatchStatsRow): string => {
          const playerStat = row.player.values.find((s) => getStatId(s) === getStatId(stat));
          return classNames(tableStyles.statCell, {
            [tableStyles.bestInTeam]: playerStat?.bestInTeam ?? false,
            [tableStyles.bestInMatch]: playerStat?.bestInMatch ?? false,
          });
        },
        sortFn: "basic" as const,
      })),
      {
        id: "medals",
        header: "Medals",
        accessorFn: getPlayerMedalsMap,
        cell: (_value: unknown, row: MatchStatsRow): React.ReactNode =>
          pendingCore ? (
            <span>Loading medals…</span>
          ) : (
            <div className={styles.medalsContainer}>
              {row.player.medals.map((medal, idx) => (
                <span key={idx} className={styles.medalItem}>
                  {medal.count > 1 ? <span className={styles.medalCount}>{medal.count}×</span> : null}
                  <MedalIcon medalName={medal.name} size="small" />
                </span>
              ))}
            </div>
          ),
        headerClassName: undefined,
        cellClassName: tableStyles.statCell,
        enableSorting: !pendingCore,
        sortFn: sortByMedals,
      },
    ];
  }, [data, pendingCore]);

  const playerHeaders = useMemo(
    () => data.flatMap((d) => d.players.map((p) => ({ gamertag: p.name, teamId: d.teamId }))),
    [data],
  );

  // Flatten player data for table
  const playerData = useMemo(
    () =>
      data.flatMap((teamData) =>
        teamData.players.map((player) => ({
          ...teamData,
          player,
        })),
      ),
    [data],
  );

  return (
    <div className={styles.matchStatsContainer} id={id}>
      {showHeader && (
        <StatsHeader
          title={`Match ${String(matchNumber)}: ${gameTypeAndMap}`}
          metadata={[
            { label: "Score", value: score },
            { label: "Duration", value: duration },
            { label: "Start time", value: new Date(startTime).toLocaleString() },
            { label: "End time", value: new Date(endTime).toLocaleString() },
          ]}
          backgroundStyle={{ "--match-bg": `url(${backgroundImageUrl})` } as React.CSSProperties}
          gameModeIconUrl={gameModeIconUrl}
          gameModeAlt={gameModeAlt}
        />
      )}

      {hasTeamStats && (
        <div className={styles.teamTotals}>
          <Heading tagName="h3" styleAs="h6" className={styles.subsectionHeader}>
            Team Totals
          </Heading>
          <SortableTable
            data={data}
            columns={teamColumns}
            getRowKey={(row) => row.teamId.toString()}
            ariaLabel="Team statistics"
            getRowStyle={
              teamColors && !pendingCore
                ? (row): React.CSSProperties =>
                    ({
                      "--row-color": teamColors[row.teamId]?.hex ?? "transparent",
                    }) as React.CSSProperties
                : undefined
            }
          />
        </div>
      )}

      <TabbedSection
        tabListAriaLabel="Match statistics view"
        selectedTabId={safeActiveTab}
        tabs={[
          {
            id: "players" as const,
            label: "Players",
            content: (
              <SortableTable
                data={playerData}
                columns={playerColumns}
                getRowKey={(row) => `${row.teamId.toString()}-${row.player.playerId ?? row.player.name}`}
                ariaLabel="Player statistics"
                getRowStyle={
                  teamColors && !pendingCore
                    ? (row): React.CSSProperties =>
                        ({
                          "--row-color": teamColors[row.teamId]?.hex ?? "transparent",
                        }) as React.CSSProperties
                    : undefined
                }
              />
            ),
          },
          ...(hasTimelineTab
            ? [
                {
                  id: "timeline" as const,
                  label: "Timeline",
                  content:
                    scoreProgressionViewData != null ? (
                      <ScoreProgressionComponent
                        viewData={scoreProgressionViewData}
                        ariaLabel="Match score progression timeline"
                      />
                    ) : (
                      <ComponentLoader
                        status={scoreProgressionStatus ?? ComponentLoaderStatus.LOADING}
                        loading={<LoadingState text="Loading timeline..." />}
                        error={<Alert variant="warning">Failed to load timeline data for this match.</Alert>}
                        loaded={<Alert variant="info">Timeline data is not available for this match.</Alert>}
                      />
                    ),
                },
              ]
            : []),
          {
            id: "kill-matrix" as const,
            label: "Kill Matrix",
            content: (
              <KillMatrixTable
                pivotData={killMatrixPivotData ?? EMPTY_KILL_MATRIX_PIVOT_DATA}
                transposedPivotData={transposedKillMatrixPivotData}
                crossTeamData={crossTeamData ?? undefined}
                swappedCrossTeamData={swappedCrossTeamData ?? undefined}
                ariaLabel="Match kill matrix"
                emptyMessage="Kill matrix data is not available for this match yet."
                errorMessage="Failed to load kill matrix data for this match."
                status={killMatrixStatus}
                playerHeaders={playerHeaders}
                teamColors={pendingCore ? undefined : teamColors}
                neutralTeams={pendingCore}
                useCrossTeamLayout={true}
              />
            ),
          },
        ]}
        tabsClassName={styles.tabs}
        onTabChange={(tab): void => {
          setActiveTab(tab);
          if (tab === "timeline") {
            onAnalyticsTabSelected?.("scoreProgression");
          } else if (tab === "kill-matrix") {
            onAnalyticsTabSelected?.("killMatrix");
          }
        }}
      />
    </div>
  );
}

import type React from "react";
import { useMemo, useCallback } from "react";
import { getRankTierFromCsr } from "@guilty-spark/shared/halo/rank";
import { getTeamName } from "@guilty-spark/shared/halo/team";
import { differenceInHours } from "date-fns";
import type { TeamColor } from "../../team-colors/team-colors";
import type { TickerMatchGroup, TickerStatRow } from "../../information-ticker/information-ticker";
import { RankIcon } from "../../icons/rank-icon";
import discordLogo from "../../../assets/discord-logo.png";
import xboxLogo from "../../../assets/xbox-logo.png";
import { ALL_SLAYER_STATS, MAX_PREVIOUS_GAMES_TO_SHOW, MIN_PREVIOUS_GAMES_TO_SHOW } from "../settings/types";
import type { AllStreamerSettings } from "../settings/types";
import {
  useTrackerState,
  useAllMatchStats,
  useSeriesStats,
  useTrackerInfo,
  useAllMatchKillMatrix,
  useSeriesKillMatrix,
  useAnalyticsStatus,
  useSeriesDetailState,
  useSeriesDetailActions,
  useLivePreSeriesState,
  useLivePreSeriesActions,
  useMatchSubstitutions,
} from "../live-tracker-context";
import type { LiveTrackerNeatQueueStateRenderModel } from "../types";
import { TopSection } from "../../streamer-overlay/top-section";
import { TeamDetailsContent } from "../../streamer-overlay/team-details-content";
import { createStreamerOverlaySection } from "../../streamer-overlay/create";
import type { OverlayTab } from "../../streamer-overlay/types";
import { timeAgo } from "../../../services/time-ago";
import { ComponentLoaderStatus } from "../../component-loader/component-loader";
import { StatsPanelContent } from "./stats-panel";
import { RosterNotices } from "./roster-notices";
import styles from "./streamer-overlay.module.css";

const DIFFICULTY_RANGE = new Map([
  [0, [0, 99]],
  [1, [100, 149]],
  [2, [150, 199]],
  [3, [200, Infinity]],
]);

export interface StreamerOverlayProps {
  readonly teamColors: TeamColor[];
  readonly gameModeIconUrl: (gameMode: string, gameVariantCategory?: number) => string;
  readonly settings: AllStreamerSettings;
  readonly settingsUi: React.ReactNode;
}

function resolveTeamName(
  teamId: number,
  teams: readonly { name: string }[],
  overrides: { eagleTeamNameOverride: string | null; cobraTeamNameOverride: string | null },
): string {
  const override = teamId === 0 ? overrides.eagleTeamNameOverride : overrides.cobraTeamNameOverride;
  if (override !== null && override !== "") {
    return override;
  }

  if (Object.hasOwn(teams, teamId) && teams[teamId].name.trim() !== "") {
    return teams[teamId].name;
  }

  return getTeamName(teamId);
}

interface NeatQueueStreamerOverlayProps {
  readonly neatQueueState: LiveTrackerNeatQueueStateRenderModel;
  readonly teamColors: TeamColor[];
  readonly gameModeIconUrl: (gameMode: string, gameVariantCategory?: number) => string;
  readonly settings: AllStreamerSettings;
  readonly settingsUi: React.ReactNode;
}

function NeatQueueStreamerOverlay({
  neatQueueState,
  teamColors,
  gameModeIconUrl,
  settings,
  settingsUi,
}: NeatQueueStreamerOverlayProps): React.ReactElement {
  const SharedStreamerOverlay = useMemo(() => createStreamerOverlaySection(), []);
  const seriesMatchCount = neatQueueState.seriesData?.matchIds.length ?? neatQueueState.matches.length;
  const isPreSeriesMode = seriesMatchCount === 0;
  const clampedMaxPreviousGamesToShow = useMemo(
    () =>
      Math.max(
        MIN_PREVIOUS_GAMES_TO_SHOW,
        Math.min(MAX_PREVIOUS_GAMES_TO_SHOW, settings.global.ticker.maxPreviousGamesToShow),
      ),
    [settings.global.ticker.maxPreviousGamesToShow],
  );

  const allMatchStats = useAllMatchStats();
  const seriesStats = useSeriesStats();
  const allMatchKillMatrix = useAllMatchKillMatrix();
  const seriesKillMatrix = useSeriesKillMatrix();
  const analyticsStatus = useAnalyticsStatus();
  const { detailViewModel, seriesDetailStatus, seriesDetailError, seriesDetail } = useSeriesDetailState(teamColors);
  const matchSubstitutions = useMatchSubstitutions();
  const { onAnalyticsTabSelected, onRetrySeriesDetails } = useSeriesDetailActions();
  const livePreSeriesState = useLivePreSeriesState();
  const { onRetryLivePreSeries } = useLivePreSeriesActions();
  const trackerInfo = useTrackerInfo();
  const preSeriesPlayersAssociationData =
    neatQueueState.seriesStartedAt == null
      ? neatQueueState.playersAssociationData
      : livePreSeriesState.livePreSeriesPlayersAssociationData;

  const title =
    settings.series.titleOverride !== null && settings.series.titleOverride !== ""
      ? settings.series.titleOverride
      : settings.global.display.showTitle && trackerInfo.title
        ? trackerInfo.title
        : null;
  const subtitle =
    settings.series.subtitleOverride !== null && settings.series.subtitleOverride !== ""
      ? settings.series.subtitleOverride
      : settings.global.display.showSubtitle && trackerInfo.subtitle
        ? trackerInfo.subtitle
        : null;
  const iconUrl = settings.global.display.showServerIcon ? trackerInfo.iconUrl : null;

  const tickerMatchGroups = useMemo((): TickerMatchGroup[] => {
    const groups: TickerMatchGroup[] = [];

    const filterStats = (stats: TickerStatRow["stats"]): TickerStatRow["stats"] => {
      return stats.filter((stat) => {
        if (settings.global.ticker.selectedSlayerStats.includes(stat.name)) {
          return true;
        }
        if (settings.global.ticker.showObjectiveStats) {
          return !(ALL_SLAYER_STATS as readonly string[]).includes(stat.name);
        }
        return false;
      });
    };

    const medalWeights = new Map(Object.values(neatQueueState.medalMetadata).map((m) => [m.name, m.sortingWeight]));
    const filterMedals = (medals: TickerStatRow["medals"]): TickerStatRow["medals"] => {
      return medals.filter((medal) => {
        const weight = medalWeights.get(medal.name);
        if (weight === undefined) {
          return false;
        }

        for (const [difficultyIndex, [minWeight, maxWeight]] of DIFFICULTY_RANGE.entries()) {
          if (weight >= minWeight && weight <= maxWeight) {
            return settings.global.ticker.medalRarityFilter.includes(difficultyIndex);
          }
        }

        return false;
      });
    };

    if (
      settings.global.ticker.showPreSeriesInfo &&
      isPreSeriesMode &&
      (preSeriesPlayersAssociationData != null ||
        (neatQueueState.seriesStartedAt != null &&
          livePreSeriesState.livePreSeriesStatus === ComponentLoaderStatus.ERROR))
    ) {
      const playersAssociationData = new Map(Object.entries(preSeriesPlayersAssociationData ?? {}));
      const rows: TickerStatRow[] = [];

      for (const [teamIndex, team] of neatQueueState.teams.entries()) {
        for (const player of team.players) {
          const playerData = playersAssociationData.get(player.id);
          if (!playerData) {
            continue;
          }

          const playerName = playerData.gamertag ?? playerData.discordName;
          const playerStats: TickerStatRow["stats"] = [];

          if (playerData.currentRank == null && playerData.esra == null && playerData.allTimePeakRank == null) {
            playerStats.push({
              name: "Player information",
              value: 0,
              bestInTeam: false,
              bestInMatch: false,
              display: "No data",
            });
            rows.push({
              type: "player",
              teamId: teamIndex,
              name: playerName,
              stats: playerStats,
              medals: [],
            });

            continue;
          }

          if (playerData.currentRank !== null) {
            playerStats.push({
              name: "Current rank",
              value: playerData.currentRank,
              bestInTeam: false,
              bestInMatch: false,
              display: playerData.currentRank > 0 ? playerData.currentRank.toLocaleString() : "Unranked",
              icon: (
                <RankIcon
                  rankTier={playerData.currentRankTier}
                  subTier={playerData.currentRankSubTier}
                  measurementMatchesRemaining={playerData.currentRankMeasurementMatchesRemaining}
                  initialMeasurementMatches={playerData.currentRankInitialMeasurementMatches}
                  size="x-small"
                />
              ),
            });
          } else {
            playerStats.push({
              name: "Current rank",
              value: 0,
              bestInTeam: false,
              bestInMatch: false,
              display: "Unranked",
            });
          }

          if (playerData.allTimePeakRank !== null) {
            const { rankTier, subTier } = getRankTierFromCsr(playerData.allTimePeakRank);
            playerStats.push({
              name: `Peak rank`,
              value: playerData.allTimePeakRank,
              bestInTeam: false,
              bestInMatch: false,
              display: playerData.allTimePeakRank.toLocaleString(),
              icon: (
                <RankIcon
                  rankTier={rankTier}
                  subTier={subTier}
                  measurementMatchesRemaining={null}
                  initialMeasurementMatches={null}
                  size="x-small"
                />
              ),
            });
          } else {
            playerStats.push({
              name: `Peak rank`,
              value: 0,
              bestInTeam: false,
              bestInMatch: false,
              display: "-",
            });
          }

          if (playerData.esra !== null) {
            const { rankTier, subTier } = getRankTierFromCsr(playerData.esra);
            playerStats.push({
              name: `ESRA`,
              value: playerData.esra,
              bestInTeam: false,
              bestInMatch: false,
              display: Math.round(playerData.esra).toLocaleString(),
              icon: (
                <RankIcon
                  rankTier={rankTier}
                  subTier={subTier}
                  measurementMatchesRemaining={null}
                  initialMeasurementMatches={null}
                  size="x-small"
                />
              ),
            });
          } else {
            playerStats.push({
              name: `ESRA`,
              value: 0,
              bestInTeam: false,
              bestInMatch: false,
              display: "-",
            });
          }

          if (playerData.lastRankedGamePlayed != null) {
            const ago = differenceInHours(new Date(), new Date(playerData.lastRankedGamePlayed));
            const display =
              ago < 1 ? "Less than an hour ago" : timeAgo.format(new Date(playerData.lastRankedGamePlayed));
            playerStats.push({
              name: "Last ranked match played",
              value: new Date(playerData.lastRankedGamePlayed).getTime(),
              bestInTeam: false,
              bestInMatch: false,
              display,
            });
          } else {
            playerStats.push({
              name: "Last ranked match played",
              value: 0,
              bestInTeam: false,
              bestInMatch: false,
              display: "-",
            });
          }

          rows.push({
            type: "player",
            teamId: teamIndex,
            name: playerName,
            stats: playerStats,
            medals: [],
          });
        }
      }

      if (
        neatQueueState.seriesStartedAt != null &&
        livePreSeriesState.livePreSeriesStatus === ComponentLoaderStatus.ERROR
      ) {
        rows.push({
          type: "player",
          teamId: 0,
          name: "Captured player info unavailable — open series panel to retry",
          stats: [],
          medals: [],
        });
      }

      if (rows.length > 0) {
        groups.push({ matchIndex: -1, label: "Player Info", rows });
      }
    }

    if (seriesStats && seriesStats.teamData.length > 0) {
      const rows: TickerStatRow[] = [];

      for (const teamData of seriesStats.teamData.values()) {
        const { teamId, teamStats, teamMedals } = teamData;
        const teamName = resolveTeamName(teamId, neatQueueState.teams, settings.series);

        rows.push({
          type: "team",
          teamId,
          name: `${teamName} (Accumulated)`,
          stats: filterStats(teamStats),
          medals: filterMedals(teamMedals),
        });
      }

      for (const teamData of seriesStats.playerData) {
        const { teamId } = teamData;
        for (const player of teamData.players) {
          rows.push({
            type: "player",
            teamId,
            name: player.name,
            stats: filterStats(player.values),
            medals: filterMedals(player.medals),
          });
        }
      }

      groups.push({ matchIndex: -1, label: "Series Stats", rows });
    }

    const earliestMatchIndexToInclude = Math.max(0, neatQueueState.matches.length - clampedMaxPreviousGamesToShow);

    for (const [matchIndex, matchStat] of allMatchStats.entries()) {
      if (matchIndex < earliestMatchIndexToInclude) {
        continue;
      }

      if (matchStat.data) {
        const rows: TickerStatRow[] = [];
        const detail = seriesDetail?.matches.results.find((result) => result.matchId === matchStat.matchId);
        const seriesTeamIds = new Map(
          detail?.status === "resolved" ? detail.detail.teams.map((team) => [team.matchTeamId, team.seriesTeamId]) : [],
        );

        for (const teamData of matchStat.data) {
          const { teamId, teamStats, teamMedals } = teamData;
          const seriesTeamId = seriesTeamIds.get(teamId);
          const teamName =
            seriesTeamId == null
              ? getTeamName(teamId)
              : resolveTeamName(seriesTeamId, neatQueueState.teams, settings.series);

          rows.push({
            type: "team",
            teamId: seriesTeamId ?? teamId,
            name: `${teamName} (Accumulated)`,
            stats: filterStats(teamStats),
            medals: filterMedals(teamMedals),
          });
        }

        for (const teamData of matchStat.data) {
          const { teamId } = teamData;
          for (const player of teamData.players) {
            rows.push({
              type: "player",
              teamId: seriesTeamIds.get(teamId) ?? teamId,
              name: player.name,
              stats: filterStats(player.values),
              medals: filterMedals(player.medals),
            });
          }
        }

        const matchModel = neatQueueState.matches[matchIndex];
        const label = matchModel.gameTypeAndMap;
        groups.push({ matchIndex, label, rows });
      }
    }

    return groups;
  }, [
    neatQueueState,
    seriesStats,
    allMatchStats,
    seriesDetail,
    clampedMaxPreviousGamesToShow,
    isPreSeriesMode,
    preSeriesPlayersAssociationData,
    settings.global.ticker.selectedSlayerStats,
    settings.global.ticker.showObjectiveStats,
    settings.global.ticker.medalRarityFilter,
    settings.global.ticker.showPreSeriesInfo,
    settings.series,
  ]);

  const hasPanelContent = useCallback(
    (tabIndex: number): boolean => {
      if (seriesDetailStatus === ComponentLoaderStatus.LOADING || seriesDetailStatus === ComponentLoaderStatus.ERROR) {
        return true;
      }
      if (tabIndex === -1) {
        if (
          matchSubstitutions.trailing.length > 0 ||
          [...matchSubstitutions.byMatchId.values()].some((notices) => notices.length > 0) ||
          detailViewModel?.matchDetails.some((detail) => (detail.rosterNotices?.length ?? 0) > 0) === true
        ) {
          return true;
        }
        if (
          isPreSeriesMode &&
          (neatQueueState.seriesStartedAt == null
            ? neatQueueState.playersAssociationData != null
            : livePreSeriesState.livePreSeriesStatus !== ComponentLoaderStatus.PENDING)
        ) {
          return true;
        }
        return (seriesStats != null && seriesMatchCount > 0) || detailViewModel?.seriesStatsWarning != null;
      }
      return allMatchStats[tabIndex]?.data != null || Boolean(neatQueueState.matches[tabIndex]);
    },
    [
      allMatchStats,
      isPreSeriesMode,
      livePreSeriesState.livePreSeriesStatus,
      neatQueueState,
      seriesDetailStatus,
      seriesMatchCount,
      seriesStats,
      matchSubstitutions,
      detailViewModel,
    ],
  );

  const renderPanelContent = useCallback(
    (tabIndex: number): React.ReactElement | null => {
      const selectedMatchStats = tabIndex >= 0 ? (allMatchStats[tabIndex]?.data ?? null) : null;
      const selectedMatch = tabIndex >= 0 ? (neatQueueState.matches[tabIndex] ?? null) : null;
      const matchKillMatrix = tabIndex >= 0 ? (allMatchKillMatrix[tabIndex] ?? null) : null;
      const selectedMatchDetail = tabIndex >= 0 ? (detailViewModel?.matchDetails[tabIndex] ?? null) : null;
      const recorded =
        tabIndex < 0
          ? [...matchSubstitutions.byMatchId.values()].flat().concat(matchSubstitutions.trailing)
          : (matchSubstitutions.byMatchId.get(selectedMatch?.matchId ?? "") ?? []);
      const derived =
        tabIndex < 0
          ? (detailViewModel?.matchDetails.flatMap((detail) => detail.rosterNotices ?? []) ?? [])
          : (selectedMatchDetail?.rosterNotices ?? []);
      const panel = (
        <StatsPanelContent
          selectedTab={tabIndex}
          teams={neatQueueState.teams}
          playersAssociationData={preSeriesPlayersAssociationData}
          isCapturedPreSeries={neatQueueState.seriesStartedAt != null}
          preSeriesStatus={livePreSeriesState.livePreSeriesStatus}
          preSeriesError={livePreSeriesState.livePreSeriesError}
          onRetryPreSeries={onRetryLivePreSeries}
          seriesMatchCount={seriesMatchCount}
          seriesStats={seriesStats}
          selectedMatchStats={selectedMatchStats}
          selectedMatch={selectedMatch}
          teamColors={selectedMatchDetail?.teamColors ?? teamColors}
          gameModeIconUrl={gameModeIconUrl}
          matchKillMatrix={matchKillMatrix}
          seriesKillMatrix={seriesKillMatrix}
          analyticsStatus={analyticsStatus}
          detailStatus={seriesDetailStatus}
          hasRetainedDetail={detailViewModel != null}
          detailError={seriesDetailError}
          detailWarning={detailViewModel?.seriesStatsWarning}
          onRetryDetails={onRetrySeriesDetails}
          matchKillMatrixStatus={selectedMatchDetail?.killMatrixStatus ?? ComponentLoaderStatus.PENDING}
          onAnalyticsTabSelected={onAnalyticsTabSelected}
        />
      );
      return (
        <>
          <RosterNotices recorded={recorded} derived={derived} />
          {panel}
        </>
      );
    },
    [
      allMatchStats,
      allMatchKillMatrix,
      analyticsStatus,
      detailViewModel,
      gameModeIconUrl,
      neatQueueState,
      seriesMatchCount,
      seriesKillMatrix,
      seriesStats,
      seriesDetailError,
      seriesDetailStatus,
      teamColors,
      onAnalyticsTabSelected,
      onRetrySeriesDetails,
      onRetryLivePreSeries,
      preSeriesPlayersAssociationData,
      livePreSeriesState.livePreSeriesError,
      livePreSeriesState.livePreSeriesStatus,
      matchSubstitutions,
    ],
  );

  const renderPlayerNameContent = useCallback(
    (playerId: string, displayName: string): React.ReactElement => {
      const playerData = neatQueueState.playersAssociationData?.[playerId];
      const showDiscord = settings.global.display.showDiscordNames;
      const showXbox = settings.global.display.showXboxNames;

      if (!showDiscord && !showXbox) {
        return <>{displayName}</>;
      }

      const discordName = playerData?.discordName ?? displayName;
      const gamertag = playerData?.gamertag ?? null;
      const namesAreSame = discordName.toLowerCase() === gamertag?.toLowerCase();

      if (showDiscord && showXbox) {
        if (namesAreSame) {
          return (
            <>
              <img src={discordLogo.src} alt="Discord" className={styles.playerIcon} />
              <img src={xboxLogo.src} alt="Xbox" className={styles.playerIcon} /> {gamertag}
            </>
          );
        }

        return (
          <>
            <img src={discordLogo.src} alt="Discord" className={styles.playerIcon} /> {discordName}
            {gamertag != null && (
              <>
                {" "}
                <img src={xboxLogo.src} alt="Xbox" className={styles.playerIcon} /> {gamertag}
              </>
            )}
          </>
        );
      }

      if (showDiscord) {
        return (
          <>
            <img src={discordLogo.src} alt="Discord" className={styles.playerIcon} /> {discordName}
          </>
        );
      }

      if (showXbox && gamertag !== null && gamertag !== "") {
        return (
          <>
            <img src={xboxLogo.src} alt="Xbox" className={styles.playerIcon} /> {gamertag}
          </>
        );
      }

      return <>{displayName}</>;
    },
    [
      neatQueueState.playersAssociationData,
      settings.global.display.showDiscordNames,
      settings.global.display.showXboxNames,
    ],
  );

  const teamLeft = useMemo(
    (): React.ReactNode => (
      <TeamDetailsContent
        team={neatQueueState.teams[0]}
        teamName={settings.series.eagleTeamNameOverride}
        disableTeamPlayerNames={Boolean(settings.series.disableTeamPlayerNames)}
        renderPlayerNameContent={renderPlayerNameContent}
      />
    ),
    [
      neatQueueState.teams,
      renderPlayerNameContent,
      settings.series.disableTeamPlayerNames,
      settings.series.eagleTeamNameOverride,
    ],
  );

  const teamRight = useMemo(
    (): React.ReactNode => (
      <TeamDetailsContent
        team={neatQueueState.teams[1]}
        teamName={settings.series.cobraTeamNameOverride}
        disableTeamPlayerNames={Boolean(settings.series.disableTeamPlayerNames)}
        renderPlayerNameContent={renderPlayerNameContent}
      />
    ),
    [
      neatQueueState.teams,
      renderPlayerNameContent,
      settings.series.disableTeamPlayerNames,
      settings.series.cobraTeamNameOverride,
    ],
  );

  const tabs = useMemo<readonly OverlayTab[]>(() => {
    const allMatchTabs = neatQueueState.matches.map((match, idx): OverlayTab => {
      const teamColor =
        detailViewModel?.matchSummaries.find((summary) => summary.matchId === match.matchId)?.winningTeamColorHex ??
        undefined;

      return {
        type: "match" as const,
        index: idx,
        matchId: match.matchId,
        label: settings.global.ticker.showTabs ? match.gameMap : "",
        score: match.gameScore,
        icons: [
          {
            src: gameModeIconUrl(match.gameType, match.gameInfo?.gameVariantCategory),
            dimmed: false,
          },
        ],
        teamColor,
      };
    });
    const upcomingTabs = neatQueueState.plannedGames.map((game, index): OverlayTab => ({
      type: "upcoming",
      index: neatQueueState.matches.length + index,
      label: `${game.mode}: ${game.map}`,
      icons: game.gameModeIconUrl != null ? [{ src: game.gameModeIconUrl, dimmed: false }] : [],
    }));

    return [
      {
        type: "series" as const,
        seriesId: "live-tracker-series",
        index: -1,
        label: "Series score",
        score: neatQueueState.seriesScore,
        teamColor: undefined,
      },
      ...allMatchTabs.slice(-clampedMaxPreviousGamesToShow),
      ...upcomingTabs,
    ];
  }, [
    clampedMaxPreviousGamesToShow,
    gameModeIconUrl,
    neatQueueState.matches,
    detailViewModel,
    neatQueueState.plannedGames,
    neatQueueState.seriesScore,
    settings.global.ticker.showTabs,
    teamColors,
  ]);

  const { showScore, showTeamDetails } = settings.global.display;
  const { showTabs, showTicker } = settings.global.ticker;

  const fontSizeStyles = useMemo(
    () =>
      ({
        "--font-size-queue-info": (settings.global.fontSizes.queueInfo / 100).toString(),
        "--font-size-score": (settings.global.fontSizes.score / 100).toString(),
        "--font-size-teams": (settings.global.fontSizes.teams / 100).toString(),
        "--font-size-tabs": (settings.global.fontSizes.tabs / 100).toString(),
        "--font-size-ticker": (settings.global.fontSizes.ticker / 100).toString(),
      }) as React.CSSProperties,
    [
      settings.global.fontSizes.queueInfo,
      settings.global.fontSizes.score,
      settings.global.fontSizes.teams,
      settings.global.fontSizes.tabs,
      settings.global.fontSizes.ticker,
    ],
  );

  const topSection = useMemo(
    () => (
      <TopSection
        title={title}
        subtitle={subtitle}
        iconUrl={iconUrl}
        showScore={showScore}
        showTeamDetails={showTeamDetails}
        seriesScore={neatQueueState.seriesScore}
        teamColors={teamColors}
        teamLeft={teamLeft}
        teamRight={teamRight}
      />
    ),
    [iconUrl, neatQueueState.seriesScore, showScore, showTeamDetails, subtitle, teamColors, teamLeft, teamRight, title],
  );

  return (
    <SharedStreamerOverlay
      topSection={topSection}
      teamColors={teamColors}
      tabs={tabs}
      tickerMatchGroups={tickerMatchGroups}
      showTabs={showTabs}
      showTicker={showTicker}
      matchesLength={seriesMatchCount}
      showPreview={settings.global.viewPreview}
      previewMode={settings.global.colors.mode}
      fontSizeStyles={fontSizeStyles}
      settingsUi={settingsUi}
      hasPanelContent={hasPanelContent}
      renderPanelContent={renderPanelContent}
    />
  );
}

export function StreamerOverlay({
  teamColors,
  gameModeIconUrl,
  settings,
  settingsUi,
}: StreamerOverlayProps): React.ReactElement {
  const state = useTrackerState();

  if (state?.type !== "neatqueue") {
    return <div className={styles.overlay}>Streamer overlay is only available for NeatQueue trackers</div>;
  }

  return (
    <NeatQueueStreamerOverlay
      neatQueueState={state}
      teamColors={teamColors}
      gameModeIconUrl={gameModeIconUrl}
      settings={settings}
      settingsUi={settingsUi}
    />
  );
}

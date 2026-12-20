import type {
  TrackerMatchSummary,
  TrackerSeriesGroup,
  TrackerSeriesTeam,
  TrackerViewState,
} from "@guilty-spark/shared/contracts/individual-tracker/view";
import { getGameModeName } from "@guilty-spark/shared/halo/game-variants";
import { getDurationInIsoString, getReadableDuration } from "@guilty-spark/shared/halo/duration";
import {
  normalizeOutcomeString,
  getOutcomeColor,
  collapseSequentialSeriesEntries,
} from "@guilty-spark/shared/halo/match-enrichment";
import { compareAsc, differenceInSeconds, isValid, parseISO } from "date-fns";
import { UnreachableError } from "@guilty-spark/shared/base/unreachable-error";
import { getTeamColor, getTeamColorOrDefault } from "../../team-colors/team-colors";
import type { TeamColor } from "../../team-colors/team-colors";
import { gameModeIconSrcForModeName } from "../game-mode-icon";
import type { SeriesOverviewProps } from "../../series-overview/types";
import type {
  ViewerActiveSeriesContext,
  IndividualTrackerViewerRenderModel,
  ViewerAccumulatedStats,
  ViewerMatchTab,
  ViewerPlannedMatch,
  ViewerPreSeriesTableData,
  ViewerSeriesTeamPlayer,
  ViewerSeriesTeam,
  ViewerSeriesTab,
  ViewerTimelineItem,
} from "./types";

export interface BuildViewerRenderModelOptions {
  readonly view: TrackerViewState;
  readonly preferredTeamColorId?: string;
  readonly preferredEnemyColorId?: string;
}

const UNKNOWN_KDA_DISPLAY = "-:-:- (-)";
const UNKNOWN_DAMAGE_RATIO_DISPLAY = "-:- (-)";
const PENDING_ACTIVE_SERIES_ID_PREFIX = "pending-active-series";
const PENDING_SERIES_SUMMARY_DISPLAY = "N/A";
const DEFAULT_SERIES_TEAM_NAMES = ["Eagle", "Cobra"] as const;

function toViewerSeriesTeamPlayer(player: TrackerSeriesTeam["players"][number]): ViewerSeriesTeamPlayer {
  return {
    discordId: player.discordId,
    discordName: player.discordName,
    gamertag: player.gamertag,
    xboxId: player.xboxId,
    currentRank: player.currentRank,
    currentRankTier: player.currentRankTier,
    currentRankSubTier: player.currentRankSubTier,
    currentRankMeasurementMatchesRemaining: player.currentRankMeasurementMatchesRemaining,
    currentRankInitialMeasurementMatches: player.currentRankInitialMeasurementMatches,
    allTimePeakRank: player.allTimePeakRank,
    esra: player.esra,
    lastRankedGamePlayed: player.lastRankedGamePlayed,
  };
}

function toViewerSeriesTeam(team: TrackerSeriesTeam): ViewerSeriesTeam {
  return {
    id: team.id,
    name: team.name,
    color: team.color,
    players: team.players.map(toViewerSeriesTeamPlayer),
  };
}

function getSeriesColors(
  teams: readonly ViewerSeriesTeam[],
  defaults: readonly TeamColor[],
): readonly TeamColor[] | undefined {
  if (!teams.some((team) => team.color != null)) {
    return undefined;
  }
  return defaults.map((color, index) => getTeamColor(teams[index]?.color ?? "") ?? color);
}

function findActiveSeriesId(view: TrackerViewState): string | null {
  if (!view.hasActiveSeries || view.activeSeriesContext == null) {
    return null;
  }

  const activeTitle = view.activeSeriesContext.title;
  const activeSubtitle = view.activeSeriesContext.subtitle ?? "";

  for (const series of view.series) {
    if (series.sourceOutcome == null && series.title === activeTitle && series.subtitle === activeSubtitle) {
      return series.id;
    }
  }

  const titleMatches = view.series.filter((series) => series.sourceOutcome == null && series.title === activeTitle);
  if (titleMatches.length === 1) {
    return titleMatches[0]?.id ?? null;
  }

  return null;
}

function getSeriesTeams(
  view: TrackerViewState,
  series: TrackerSeriesGroup,
  activeSeriesId: string | null,
): readonly ViewerSeriesTeam[] {
  if (view.activeSeriesContext != null && activeSeriesId != null && series.id === activeSeriesId) {
    return view.activeSeriesContext.teams.map(toViewerSeriesTeam);
  }

  return (series.teams ?? []).map(toViewerSeriesTeam);
}

function toSeriesOverviewTeams(
  teams: readonly ViewerSeriesTeam[],
  teamColorHexes: readonly string[],
): SeriesOverviewProps["teams"] {
  return DEFAULT_SERIES_TEAM_NAMES.map((defaultName, index) => {
    const team = teams.at(index);
    const teamId = team?.id.toString() ?? `default-${index.toString()}`;
    return {
      id: teamId,
      name: team != null && team.name !== "" ? team.name : defaultName,
      teamColorHex: teamColorHexes.at(index) ?? "transparent",
      players: (team?.players ?? []).map((player, playerIndex) => ({
        id: player.discordId ?? player.xboxId ?? `${teamId}:${playerIndex.toString()}`,
        discordName: player.discordName ?? player.gamertag ?? "Unknown",
        gamertag: player.gamertag,
      })),
    };
  });
}

function toViewerPlannedMatches(
  plannedMaps: TrackerSeriesGroup["plannedMaps"],
  playedMatches: readonly ViewerMatchTab[],
): readonly ViewerPlannedMatch[] {
  return (plannedMaps ?? []).map((planned, index) => {
    const playedMatch = playedMatches.at(index);
    const mode = playedMatch?.gameModeName ?? planned.mode;

    return {
      matchNumber: index + 1,
      mode,
      map: playedMatch?.mapName ?? planned.map,
      played: playedMatch != null,
      gameModeIconUrl: gameModeIconSrcForModeName(mode),
    };
  });
}

function toViewerSeriesOverviewMatches(
  matches: readonly ViewerMatchTab[],
  plannedMatches: readonly ViewerPlannedMatch[],
): SeriesOverviewProps["matches"] {
  const playedMatches = matches.map((match) => ({
    id: match.matchId,
    href: `#${match.matchId}`,
    mapBackgroundUrl: match.mapBackgroundUrl,
    gameModeIconUrl: gameModeIconSrcForModeName(match.gameModeName),
    gameModeAlt: match.gameModeName,
    score: match.score,
    subScore: null,
    mapLabel: match.mapName,
    isUpcoming: false,
  }));
  const upcomingMatches = plannedMatches
    .filter((match) => !match.played)
    .map((match) => {
      const matchingMap = matches.find((played) => played.mapName === match.map);
      return {
        id: `planned-${match.matchNumber.toString()}`,
        mapBackgroundUrl: matchingMap?.mapBackgroundUrl ?? "data:,",
        gameModeIconUrl: match.gameModeIconUrl,
        gameModeAlt: "",
        score: null,
        subScore: null,
        mapLabel: `${match.mode}: ${match.map}`,
        isUpcoming: true,
      };
    });

  return [...playedMatches, ...upcomingMatches];
}

function toViewerActiveSeriesContext(view: TrackerViewState): ViewerActiveSeriesContext | undefined {
  if (view.activeSeriesContext == null) {
    return undefined;
  }

  return {
    title: view.activeSeriesContext.title,
    subtitle: view.activeSeriesContext.subtitle,
    guildIconUrl: view.activeSeriesContext.guildIconUrl ?? null,
    startedAt: view.activeSeriesContext.startedAt,
    teams: view.activeSeriesContext.teams.map(toViewerSeriesTeam),
    plannedMatches: toViewerPlannedMatches(view.activeSeriesContext.plannedMaps, []),
  };
}

function toSeriesPlayerKey(
  teamId: number,
  player: {
    readonly discordId?: string | null;
    readonly xboxId?: string | null;
    readonly gamertag: string | null;
    readonly discordName: string | null;
  },
  playerIndex: number,
): string {
  const stableId = player.discordId ?? player.xboxId ?? player.gamertag ?? player.discordName;
  if (stableId != null && stableId !== "") {
    return `${teamId.toString()}:${stableId}`;
  }

  return `${teamId.toString()}:${playerIndex.toString()}`;
}

function toPreSeriesTableData(teams: readonly ViewerSeriesTeam[]): ViewerPreSeriesTableData {
  const playersAssociationData: ViewerPreSeriesTableData["playersAssociationData"] = {};
  const tableTeams = teams.map((team) => ({
    name: team.name,
    players: team.players.map((player, playerIndex) => {
      const playerId = toSeriesPlayerKey(team.id, player, playerIndex);
      const resolvedDiscordName = player.discordName ?? player.gamertag ?? "Unknown";

      playersAssociationData[playerId] = {
        discordId: player.discordId ?? playerId,
        discordName: resolvedDiscordName,
        xboxId: player.xboxId ?? null,
        gamertag: player.gamertag,
        currentRank: player.currentRank ?? null,
        currentRankTier: player.currentRankTier ?? null,
        currentRankSubTier: player.currentRankSubTier ?? null,
        currentRankMeasurementMatchesRemaining: player.currentRankMeasurementMatchesRemaining ?? null,
        currentRankInitialMeasurementMatches: player.currentRankInitialMeasurementMatches ?? null,
        allTimePeakRank: player.allTimePeakRank ?? null,
        esra: player.esra ?? null,
        lastRankedGamePlayed: player.lastRankedGamePlayed ?? null,
      };

      return {
        id: playerId,
        displayName: resolvedDiscordName,
      };
    }),
  }));

  return {
    teams: tableTeams,
    playersAssociationData,
  };
}

function toPendingActiveSeriesTab(view: TrackerViewState, colors: readonly TeamColor[]): ViewerSeriesTab {
  const { activeSeriesContext } = view;
  if (activeSeriesContext == null) {
    throw new Error("Expected active series context when building pending active series tab");
  }

  const activeSubtitle = activeSeriesContext.subtitle ?? "";
  const teams = activeSeriesContext.teams.map(toViewerSeriesTeam);
  const teamColors = getSeriesColors(teams, colors);
  const plannedMatches = toViewerPlannedMatches(activeSeriesContext.plannedMaps, []);

  return {
    id: `${PENDING_ACTIVE_SERIES_ID_PREFIX}:${activeSeriesContext.title}:${activeSubtitle}`,
    title: activeSeriesContext.title,
    subtitle: activeSubtitle,
    guildIconUrl: activeSeriesContext.guildIconUrl ?? null,
    isActive: true,
    teams,
    teamColors,
    seriesOverview: {
      score: "0:0",
      matches: toViewerSeriesOverviewMatches([], plannedMatches),
      teams: toSeriesOverviewTeams(
        teams,
        (teamColors ?? colors).map((color) => color.hex),
      ),
    },
    preSeriesTableData: toPreSeriesTableData(teams),
    matchBackgroundUrls: [],
    score: "0:0",
    duration: "-",
    killsDeathsAssistsKda: PENDING_SERIES_SUMMARY_DISPLAY,
    damageDealtTakenRatio: PENDING_SERIES_SUMMARY_DISPLAY,
    startTime: activeSeriesContext.startedAt ?? view.lastUpdateTime,
    endTime: "",
    matches: [],
    plannedMatches,
    iconMatches: [],
    colorHex: undefined,
  };
}

function sourceStatusLabel(series: TrackerSeriesGroup): string | undefined {
  if (series.sourceOutcome == null) {
    return undefined;
  }
  const outcome = series.sourceOutcome === "completed" ? "Completed" : "Stopped";
  return series.knownResultsIncomplete === true ? `${outcome} (results may be incomplete)` : outcome;
}

function toEmptyTerminalSeriesTab(
  series: TrackerSeriesGroup,
  colors: readonly TeamColor[],
  fallbackTime: string,
): ViewerSeriesTab {
  const teams = (series.teams ?? []).map(toViewerSeriesTeam);
  const teamColors = getSeriesColors(teams, colors);
  const plannedMatches = toViewerPlannedMatches(series.plannedMaps, []);
  return {
    id: series.id,
    title: series.title,
    subtitle: series.subtitle,
    sourceStatusLabel: sourceStatusLabel(series),
    emptyMessage: "No tracked matches are available for this series.",
    guildIconUrl: series.guildIconUrl ?? null,
    isActive: false,
    teams,
    teamColors,
    seriesOverview: {
      score: "0:0",
      matches: toViewerSeriesOverviewMatches([], plannedMatches),
      teams: toSeriesOverviewTeams(
        teams,
        (teamColors ?? colors).map((color) => color.hex),
      ),
    },
    preSeriesTableData: toPreSeriesTableData(teams),
    matchBackgroundUrls: [],
    score: "0:0",
    duration: "-",
    killsDeathsAssistsKda: PENDING_SERIES_SUMMARY_DISPLAY,
    damageDealtTakenRatio: PENDING_SERIES_SUMMARY_DISPLAY,
    startTime: series.sourceStartedAt ?? fallbackTime,
    endTime: "",
    matches: [],
    plannedMatches,
    iconMatches: [],
    colorHex: undefined,
  };
}

function toIconMatches(
  seriesMatches: readonly ViewerMatchTab[],
  seriesSummaries: readonly TrackerMatchSummary[],
): ViewerMatchTab[] {
  const survivingMatchIds = new Set(collapseSequentialSeriesEntries(seriesSummaries).map((summary) => summary.matchId));
  return seriesMatches.filter((match) => survivingMatchIds.has(match.matchId));
}

function toReadableDurationOrUnknown(startTime: string, endTime: string): string {
  const startDate = parseISO(startTime);
  const endDate = parseISO(endTime);
  if (!isValid(startDate) || !isValid(endDate)) {
    return "unknown";
  }

  const durationInSeconds = differenceInSeconds(endDate, startDate);
  if (durationInSeconds < 0) {
    return "unknown";
  }

  const isoDuration = getDurationInIsoString(durationInSeconds);
  return getReadableDuration(isoDuration);
}

function toMatchTab(summary: TrackerMatchSummary, teamHex: string, enemyHex: string): ViewerMatchTab {
  const outcome = normalizeOutcomeString(summary.outcome);
  const duration = toReadableDurationOrUnknown(summary.startTime, summary.endTime);
  const colorHex = summary.teamCount === 2 ? getOutcomeColor(outcome, teamHex, enemyHex) : undefined;

  return {
    matchId: summary.matchId,
    mapName: summary.mapName,
    ...(summary.isMatchmaking && summary.matchmakingPlaylist != null && summary.matchmakingPlaylist !== ""
      ? { subtitle: summary.matchmakingPlaylist }
      : {}),
    mapBackgroundUrl: summary.mapBackgroundUrl ?? "data:,",
    gameVariantCategory: summary.gameVariantCategory,
    isMatchmaking: summary.isMatchmaking,
    gameModeName: getGameModeName(summary.gameVariantCategory),
    duration,
    outcome,
    score: summary.score,
    killsDeathsAssistsKda: summary.killsDeathsAssistsKda,
    damageDealtTakenRatio: summary.damageDealtTakenRatio,
    colorHex,
    startTime: summary.startTime,
    endTime: summary.endTime,
  };
}

function accumulate(matches: readonly TrackerMatchSummary[]): ViewerAccumulatedStats {
  let wins = 0;
  let losses = 0;
  let ties = 0;
  for (const match of matches) {
    const outcome = normalizeOutcomeString(match.outcome);
    switch (outcome) {
      case "Win": {
        wins += 1;
        break;
      }
      case "Loss": {
        losses += 1;
        break;
      }
      case "Tie": {
        ties += 1;
        break;
      }
      case "DNF":
      case "Unknown": {
        break;
      }
      default: {
        throw new UnreachableError(outcome);
      }
    }
  }

  return {
    total: matches.length,
    wins,
    losses,
    ties,
  };
}

export function buildViewerRenderModel(options: BuildViewerRenderModelOptions): IndividualTrackerViewerRenderModel {
  const { view, preferredTeamColorId, preferredEnemyColorId } = options;

  const teamColor = getTeamColorOrDefault(preferredTeamColorId, 0);
  const enemyColor = getTeamColorOrDefault(preferredEnemyColorId, 1);
  const teamHex = teamColor.hex;
  const enemyHex = enemyColor.hex;
  const colors = [teamColor, enemyColor];

  const matchesById = new Map<string, TrackerMatchSummary>();
  for (const match of view.matches) {
    matchesById.set(match.matchId, match);
  }

  const seriesByAnchor = new Map<string, TrackerSeriesGroup>();
  const seriesMemberIds = new Set<string>();
  const activeSeriesId = findActiveSeriesId(view);
  let fallbackActiveSeriesId: string | null = null;
  for (const series of view.series) {
    const knownIds = series.matchIds.filter((id) => matchesById.has(id));
    const isCurrentActiveSeries = activeSeriesId != null && series.id === activeSeriesId;
    const hasPlannedMaps = (series.plannedMaps?.length ?? 0) > 0;
    const canRenderSingleMatchSeries =
      knownIds.length === 1 && (isCurrentActiveSeries || hasPlannedMaps || series.sourceOutcome != null);
    if (knownIds.length < 2 && !canRenderSingleMatchSeries) {
      continue;
    }
    const [anchorId] = knownIds;
    seriesByAnchor.set(anchorId, series);
    for (const id of series.matchIds) {
      seriesMemberIds.add(id);
    }
  }

  const timeline: ViewerTimelineItem[] = [];
  for (const match of view.matches) {
    const anchoredSeries = seriesByAnchor.get(match.matchId);
    if (anchoredSeries !== undefined) {
      const seriesMatches: ViewerMatchTab[] = [];
      const seriesSummaries: TrackerMatchSummary[] = [];
      for (const id of anchoredSeries.matchIds) {
        const member = matchesById.get(id);
        if (member !== undefined) {
          seriesMatches.push(toMatchTab(member, teamHex, enemyHex));
          seriesSummaries.push(member);
        }
      }

      let seriesDuration = "-";
      let seriesStartTime = "";
      let seriesEndTime = "";
      const isCurrentActiveSeries = activeSeriesId != null && anchoredSeries.id === activeSeriesId;

      if (seriesSummaries.length > 0) {
        seriesDuration = "unknown";
        let totalSeconds = 0;
        let hasInvalidDurationBounds = false;
        for (const summary of seriesSummaries) {
          const startDate = parseISO(summary.startTime);
          const endDate = parseISO(summary.endTime);
          if (!isValid(startDate) || !isValid(endDate)) {
            hasInvalidDurationBounds = true;
            break;
          }

          const durationInSeconds = differenceInSeconds(endDate, startDate);
          if (durationInSeconds < 0) {
            hasInvalidDurationBounds = true;
            break;
          }

          totalSeconds += durationInSeconds;
        }

        if (!hasInvalidDurationBounds) {
          const isoDuration = getDurationInIsoString(totalSeconds);
          seriesDuration = getReadableDuration(isoDuration);
        }

        const startTimes = seriesSummaries.map((summary) => summary.startTime);
        const endTimes = seriesSummaries.map((summary) => summary.endTime);
        seriesStartTime = startTimes.reduce((earliest, current) => (current < earliest ? current : earliest));
        seriesEndTime = endTimes.reduce((latest, current) => (current > latest ? current : latest));
      } else if (isCurrentActiveSeries && view.activeSeriesContext?.startedAt != null) {
        seriesStartTime = view.activeSeriesContext.startedAt;
      }

      const iconMatches = toIconMatches(seriesMatches, seriesSummaries);
      const plannedMaps =
        anchoredSeries.plannedMaps ?? (isCurrentActiveSeries ? view.activeSeriesContext?.plannedMaps : undefined);
      const teams = getSeriesTeams(view, anchoredSeries, activeSeriesId);
      const teamColors = getSeriesColors(teams, colors);
      const plannedMatches = toViewerPlannedMatches(plannedMaps, iconMatches);
      const series: ViewerSeriesTab = {
        id: anchoredSeries.id,
        title: anchoredSeries.title,
        subtitle: anchoredSeries.subtitle,
        sourceStatusLabel: sourceStatusLabel(anchoredSeries),
        guildIconUrl: anchoredSeries.guildIconUrl ?? null,
        isActive: activeSeriesId != null ? anchoredSeries.id === activeSeriesId : false,
        teams,
        teamColors,
        seriesOverview: {
          score: seriesMatches.length > 0 ? (anchoredSeries.score ?? "Unavailable") : "0:0",
          matches: toViewerSeriesOverviewMatches(seriesMatches, plannedMatches),
          teams: toSeriesOverviewTeams(
            teams,
            (teamColors ?? colors).map((color) => color.hex),
          ),
        },
        preSeriesTableData: undefined,
        matchBackgroundUrls:
          anchoredSeries.matchBackgroundUrls ?? seriesSummaries.map((summary) => summary.mapBackgroundUrl ?? "data:,"),
        score: anchoredSeries.score ?? "Unavailable",
        duration: seriesDuration,
        killsDeathsAssistsKda: anchoredSeries.killsDeathsAssistsKda ?? UNKNOWN_KDA_DISPLAY,
        damageDealtTakenRatio: anchoredSeries.damageDealtTakenRatio ?? UNKNOWN_DAMAGE_RATIO_DISPLAY,
        startTime: seriesStartTime,
        endTime: seriesEndTime,
        matches: seriesMatches,
        iconMatches,
        plannedMatches,
        colorHex: undefined,
      };
      const seriesWithPreSeriesData: ViewerSeriesTab =
        series.teams.length > 0 ? { ...series, preSeriesTableData: toPreSeriesTableData(series.teams) } : series;
      if (activeSeriesId == null && view.hasActiveSeries && anchoredSeries.sourceOutcome == null) {
        fallbackActiveSeriesId = anchoredSeries.id;
      }
      timeline.push({ type: "series", series: seriesWithPreSeriesData });
      continue;
    }

    if (seriesMemberIds.has(match.matchId)) {
      continue;
    }

    timeline.push({ type: "match", match: toMatchTab(match, teamHex, enemyHex) });
  }

  for (const series of view.series) {
    if (series.sourceOutcome == null || series.matchIds.length !== 0) {
      continue;
    }
    const empty = toEmptyTerminalSeriesTab(series, colors, view.lastUpdateTime);
    const index = timeline.findIndex(
      (item) =>
        compareAsc(
          parseISO(item.type === "series" ? item.series.startTime : item.match.startTime),
          parseISO(empty.startTime),
        ) > 0,
    );
    timeline.splice(index === -1 ? timeline.length : index, 0, { type: "series", series: empty });
  }

  const timelineWithFallback =
    activeSeriesId == null && fallbackActiveSeriesId != null
      ? timeline.map((item) => {
          if (item.type === "match") {
            return item;
          }

          return {
            type: "series" as const,
            series: {
              ...item.series,
              isActive: item.series.id === fallbackActiveSeriesId,
            },
          };
        })
      : timeline;

  const timelineWithPendingActiveSeries =
    view.hasActiveSeries &&
    view.activeSeriesContext != null &&
    !timelineWithFallback.some((item) => item.type === "series" && item.series.isActive)
      ? ([
          ...timelineWithFallback,
          { type: "series", series: toPendingActiveSeriesTab(view, colors) },
        ] as ViewerTimelineItem[])
      : timelineWithFallback;

  const accumulated = accumulate(view.matches);

  return {
    trackerId: view.trackerId,
    displayName: view.displayName,
    gamertag: view.gamertag,
    status: view.status,
    isLive: view.isLive,
    hasActiveSeries: view.hasActiveSeries,
    activeSeriesContext: toViewerActiveSeriesContext(view),
    lastUpdateTime: view.lastUpdateTime,
    timeline: [...timelineWithPendingActiveSeries],
    accumulated,
    statsHighlights: view.statsHighlights,
    preSeriesPlayerInfo: view.preSeriesPlayerInfo,
    teamColors: [teamColor, enemyColor],
  };
}

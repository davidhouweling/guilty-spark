import type { MatchDetail, SeriesAggregation } from "@guilty-spark/shared/contracts/stats/detail";
import { formatScoreProgression } from "../../components/stats/score-progression/score-progression-formatter";
import { getTeamColorOrDefault } from "../../components/team-colors/team-colors";
import type { TeamColor } from "../../components/team-colors/team-colors";
import { KillMatrixFormatter } from "./kill-matrix/kill-matrix-formatter";
import { EMPTY_KILL_MATRIX_PIVOT_DATA } from "./kill-matrix/types";
import type { KillMatrixPlayer } from "./kill-matrix/types";
import type {
  MatchDetailAnalyticsData,
  MatchDetailAnalyticsInput,
  IdentifiedMatchStatsData,
  IdentifiedSeriesStatsData,
  MatchStatsData,
  SeriesStatsData,
} from "./types";
import { DetailStatsFormatter } from "./detail-stats-formatter";

type DetailPlayer = MatchDetail["players"][number];
type DetailTeam = MatchDetail["teams"][number];
type ResolvedAggregation = Extract<SeriesAggregation, { status: "resolved" }>;
type SeriesPlayer = ResolvedAggregation["players"][number];
type SeriesTeam = ResolvedAggregation["teams"][number];

interface TeamPlayer {
  player: SeriesPlayer;
  entry: SeriesPlayer["teamStats"][number];
}

export class StatsDetailController {
  private readonly formatter: DetailStatsFormatter;
  private readonly killMatrixFormatter = new KillMatrixFormatter();

  constructor(locale?: string) {
    this.formatter = new DetailStatsFormatter(locale);
  }

  mapMatchDetailToStats(detail: MatchDetail): MatchStatsData[] {
    return this.mapMatchDetailToStatsWithPlayerIds(detail).map((team) => ({
      ...team,
      players: team.players.map(({ name, values, medals }) => ({ name, values, medals })),
    }));
  }

  mapMatchDetailToStatsWithPlayerIds(detail: MatchDetail): IdentifiedMatchStatsData[] {
    const playersById = new Map(detail.players.map((player) => [player.playerId, player]));
    const teamPlayers = detail.teams.map((team) => this.getMatchTeamPlayers(team, playersById));
    const bestTeams = this.formatter.getBestValues(detail.teams.flatMap((team) => team.stats));
    const bestPlayers = this.formatter.getBestValues(
      teamPlayers.flatMap((players) => players.flatMap(({ entry }) => entry.stats)),
    );

    return detail.teams.map((team, index) => {
      const players = teamPlayers[index] ?? [];
      const bestInTeam = this.formatter.getBestValues(players.flatMap(({ entry }) => entry.stats));
      return {
        teamId: team.matchTeamId,
        teamStats: team.stats.map((stat) => this.formatter.presentStat(stat, new Map(), bestTeams)),
        teamMedals: this.formatter.presentMedals(team.medals),
        players: players.map(({ player, entry }) => ({
          playerId: player.playerId,
          name: player.playerType === 1 ? (player.gamertag ?? "*Unknown*") : "Bot",
          values: entry.stats.map((stat) => this.formatter.presentStat(stat, bestInTeam, bestPlayers)),
          medals: this.formatter.presentMedals(entry.medals),
        })),
      };
    });
  }

  mapMatchDetailToAnalytics(
    detail: MatchDetail,
    { killMatrix, scoreProgression, teamColors, teamSize, teamNameByTeamId, pendingCore }: MatchDetailAnalyticsInput,
  ): MatchDetailAnalyticsData {
    const players = this.getMatchKillMatrixPlayers(detail, pendingCore === true);
    const playersByXuid = new Map(players.map((player) => [player.xuid, player]));
    const rows =
      killMatrix == null
        ? null
        : this.killMatrixFormatter.present({
            analytics: { requestedModules: ["killMatrix"], killMatrix, scoreProgression: null },
            playersByXuid,
            fallbackGamertag: pendingCore === true ? "Loading player…" : undefined,
          });
    const crossTeam =
      rows == null ||
      (pendingCore === true && rows.some((row) => row.killer.teamId == null || row.victim.teamId == null))
        ? null
        : KillMatrixFormatter.buildCrossTeam(rows, players);

    return {
      killMatrixPivotData: rows == null ? EMPTY_KILL_MATRIX_PIVOT_DATA : KillMatrixFormatter.pivot(rows, players),
      transposedKillMatrixPivotData:
        rows == null ? EMPTY_KILL_MATRIX_PIVOT_DATA : KillMatrixFormatter.transpose(rows, players),
      crossTeamKillMatrixData: crossTeam?.crossTeamData ?? null,
      swappedCrossTeamKillMatrixData: crossTeam?.swappedCrossTeamData ?? null,
      scoreProgressionViewData:
        scoreProgression == null
          ? null
          : formatScoreProgression(
              scoreProgression,
              this.getScoreProgressionTeamColors(detail, teamColors),
              teamSize,
              teamNameByTeamId,
              pendingCore,
            ),
    };
  }

  mapSeriesAggregationToStats(aggregation: ResolvedAggregation): SeriesStatsData {
    const data = this.mapSeriesAggregationToStatsWithPlayerIds(aggregation);
    const withoutIds = (team: IdentifiedMatchStatsData): MatchStatsData => ({
      ...team,
      players: team.players.map(({ name, values, medals }) => ({ name, values, medals })),
    });
    return { teamData: data.teamData.map(withoutIds), playerData: data.playerData.map(withoutIds) };
  }

  mapSeriesAggregationToStatsWithPlayerIds(aggregation: ResolvedAggregation): IdentifiedSeriesStatsData {
    const playersById = new Map(aggregation.players.map((player) => [player.playerId, player]));
    const teams = [...aggregation.teams].sort((left, right) => left.seriesTeamId - right.seriesTeamId);
    const playersByTeamId = new Map(
      teams.map((team) => [team.seriesTeamId, this.getSeriesTeamPlayers(team, playersById)]),
    );
    const bestTeams = this.formatter.getBestValues(aggregation.teams.flatMap((team) => team.stats));
    const bestPlayers = this.formatter.getBestValues(
      [...playersByTeamId.values()].flatMap((players) => players.flatMap(({ entry }) => entry.stats)),
    );
    const teamData: IdentifiedSeriesStatsData["teamData"] = [];
    const playerData: IdentifiedSeriesStatsData["playerData"] = [];

    for (const team of teams) {
      const players = playersByTeamId.get(team.seriesTeamId) ?? [];
      const bestInTeam = this.formatter.getBestValues(players.flatMap(({ entry }) => entry.stats));
      const playerRows = players.map(({ player, entry }) => ({
        playerId: player.playerId,
        name: `${player.playerType === 1 ? (player.gamertag ?? "*Unknown*") : "Bot"}${this.getGamesSuffix(entry.gamesPlayed, aggregation.gamesPlayed)}`,
        values: entry.stats.map((stat) => this.formatter.presentStat(stat, bestInTeam, bestPlayers)),
        medals: this.formatter.presentMedals(entry.medals),
      }));
      const teamMedals = this.formatter.presentMedals(team.medals);
      teamData.push({
        teamId: team.seriesTeamId,
        teamStats: team.stats.map((stat) => this.formatter.presentStat(stat, new Map(), bestTeams)),
        teamMedals,
        players: playerRows.map((player) => ({ ...player, values: [] })),
      });
      playerData.push({
        teamId: team.seriesTeamId,
        teamStats: [],
        teamMedals,
        players: playerRows,
      });
    }

    return { teamData, playerData };
  }

  private getMatchTeamPlayers(
    team: DetailTeam,
    playersById: Map<string, DetailPlayer>,
  ): { player: DetailPlayer; entry: DetailPlayer["teamStats"][number] }[] {
    return team.playerIds.flatMap((playerId) => {
      const player = playersById.get(playerId);
      const entry = player?.teamStats.find((stats) => stats.matchTeamId === team.matchTeamId);
      return player && entry ? [{ player, entry }] : [];
    });
  }

  private getMatchKillMatrixPlayers(detail: MatchDetail, pendingCore: boolean): KillMatrixPlayer[] {
    const playersById = new Map(detail.players.map((player) => [player.playerId, player]));
    const playerIds = [...detail.teams.flatMap((team) => team.playerIds), ...playersById.keys()];
    const playersByXuid = new Map<string, KillMatrixPlayer>();
    for (const playerId of playerIds) {
      const player = playersById.get(playerId);
      if (player?.xuid == null || playersByXuid.has(player.xuid)) {
        continue;
      }
      playersByXuid.set(player.xuid, {
        xuid: player.xuid,
        gamertag: pendingCore
          ? player.playerType === 1
            ? "Loading player…"
            : "Bot"
          : (player.gamertag ?? "*Unknown*"),
        teamId: player.lastMatchTeamId,
      });
    }
    return [...playersByXuid.values()];
  }

  private getScoreProgressionTeamColors(detail: MatchDetail, teamColors: readonly TeamColor[]): TeamColor[] {
    return [...detail.teams]
      .sort((left, right) => left.matchTeamId - right.matchTeamId)
      .map((team, index) => teamColors[team.matchTeamId] ?? getTeamColorOrDefault(undefined, index));
  }

  private getSeriesTeamPlayers(team: SeriesTeam, playersById: Map<string, SeriesPlayer>): TeamPlayer[] {
    return team.playerIds.flatMap((playerId) => {
      const player = playersById.get(playerId);
      const entry = player?.teamStats.find((stats) => stats.seriesTeamId === team.seriesTeamId);
      return player && entry ? [{ player, entry }] : [];
    });
  }

  private getGamesSuffix(gamesPlayed: number, totalGames: number): string {
    return gamesPlayed < totalGames ? ` (${gamesPlayed.toString()}/${totalGames.toString()} games)` : "";
  }
}

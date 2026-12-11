import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import type { CoreMatchDetail, MatchDetail } from "@guilty-spark/shared/contracts/stats/detail";
import type { Medal } from "@guilty-spark/shared/contracts/stats/detail-primitives";
import type { StatsDetailController } from "./stats-detail-controller";
import type {
  CoreMatchStats,
  CoreMatchStatsTeam,
  IdentifiedMatchStatsData,
  MatchStatsData,
  PendingCoreMedals,
} from "./types";

const HUMAN_PLAYER_TYPE = 1;

function pendingMedals(medals: readonly Medal[]): PendingCoreMedals {
  return { status: "pending", counts: medals.map(({ id, count }) => ({ id, count })) };
}

// Keep the marker with these rows: empty medal arrays are placeholders, not resolved counts.
export function presentCoreMatchTable(teams: readonly CoreMatchStatsTeam[]): {
  readonly data: MatchStatsData[];
  readonly pendingCore: true;
} {
  return {
    pendingCore: true,
    data: teams.map((team) => ({
      teamId: team.teamId,
      teamStats: team.teamStats,
      teamMedals: [],
      players: team.players.map((player) => ({
        playerId: player.playerId,
        name: player.name.label,
        values: player.values,
        medals: [],
      })),
    })),
  };
}

export class CoreMatchStatsPresenter {
  constructor(private readonly statsDetailController: StatsDetailController) {}

  present(result: CoreMatchDetail): CoreMatchStats {
    if (result.status === "unavailable") {
      return result;
    }

    const { detail } = result;
    const rows = this.statsDetailController.mapMatchDetailToStatsWithPlayerIds(detail);
    const playersById = new Map(detail.players.map((player) => [player.playerId, player]));
    const teamsById = new Map(detail.teams.map((team) => [team.matchTeamId, team]));
    return {
      status: "resolved",
      matchId: result.matchId,
      data: rows.map((team) =>
        this.presentTeam(
          team,
          Preconditions.checkExists(teamsById.get(team.teamId), "Missing match team"),
          playersById,
        ),
      ),
      assets: { status: result.enrichment.assets },
    };
  }

  private presentTeam(
    team: IdentifiedMatchStatsData,
    sourceTeam: MatchDetail["teams"][number],
    playersById: ReadonlyMap<string, MatchDetail["players"][number]>,
  ): CoreMatchStatsTeam {
    return {
      teamId: team.teamId,
      teamStats: team.teamStats,
      teamMedals: pendingMedals(sourceTeam.medals),
      players: team.players.map((player) => {
        const source = Preconditions.checkExists(playersById.get(player.playerId), "Missing match player");
        const entry = Preconditions.checkExists(
          source.teamStats.find((stats) => stats.matchTeamId === team.teamId),
          "Missing match player team stats",
        );
        return {
          playerId: player.playerId,
          name:
            source.playerType === HUMAN_PLAYER_TYPE
              ? { status: "pending", label: "Loading player…" }
              : { status: "resolved", label: "Bot" },
          values: player.values,
          medals: pendingMedals(entry.medals),
        };
      }),
    };
  }
}

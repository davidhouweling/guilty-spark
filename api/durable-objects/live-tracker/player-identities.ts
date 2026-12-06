import type { APIGuildMember } from "discord-api-types/v10";
import type { PlayerAssociationData } from "@guilty-spark/shared/live-tracker/types";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import type { DatabaseService } from "../../services/database/database";
import type { LiveTrackerState } from "./types";

function withPlayerIdentity(
  player: APIGuildMember,
  xboxId: string,
  captured: PlayerAssociationData | undefined,
): PlayerAssociationData {
  if (captured != null) {
    return { ...captured, xboxId };
  }
  // Late identity resolution cannot reconstruct pre-series rank or statistics.
  return {
    discordId: player.user.id,
    discordName: player.nick ?? player.user.global_name ?? player.user.username,
    xboxId,
    gamertag: null,
    currentRank: null,
    currentRankTier: null,
    currentRankSubTier: null,
    currentRankMeasurementMatchesRemaining: null,
    currentRankInitialMeasurementMatches: null,
    allTimePeakRank: null,
    esra: null,
    lastRankedGamePlayed: null,
  };
}

export async function hydrateMissingPlayerIdentities(
  state: LiveTrackerState,
  databaseService: Pick<DatabaseService, "getDiscordAssociations">,
): Promise<void> {
  const missingIds = Object.keys(state.players).filter((id) => {
    const xboxId = state.playersAssociationData[id]?.xboxId;
    return xboxId == null || xboxId === "";
  });
  if (missingIds.length === 0) {
    return;
  }
  const associations = await databaseService.getDiscordAssociations(missingIds);
  for (const playerId of missingIds) {
    const association = associations.find((entry) => entry.DiscordId === playerId);
    if (association != null && association.XboxId !== "") {
      state.playersAssociationData[playerId] = withPlayerIdentity(
        Preconditions.checkExists(state.players[playerId]),
        association.XboxId,
        state.playersAssociationData[playerId],
      );
    }
  }
}

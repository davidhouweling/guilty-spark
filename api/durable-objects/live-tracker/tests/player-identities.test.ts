import { describe, expect, it, vi } from "vitest";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import {
  aFakePlayerAssociationDataWith,
  sampleLiveTrackerStateMessage,
} from "@guilty-spark/shared/live-tracker/fakes/data";
import { installFakeServicesWith } from "../../../services/fakes/services";
import { aGuildMemberWith } from "../../../services/discord/fakes/data";
import { aFakeDiscordAssociationsRow } from "../../../services/database/fakes/database.fake";
import {
  aFakeConfiguredTeamContextWith,
  aFakeSeriesDetailMatchWith,
} from "../../../services/halo/fakes/series-detail.fake";
import { aFakeLiveTrackerStateWith } from "../fakes/live-tracker-do.fake";
import { getConfiguredScores } from "../configured-scores";
import { hydrateMissingPlayerIdentities } from "../player-identities";

function playersWithIds(ids: readonly string[]): ReturnType<typeof aFakeLiveTrackerStateWith>["players"] {
  const member = aGuildMemberWith();
  return Object.fromEntries(ids.map((id) => [id, aGuildMemberWith({ user: { ...member.user, id } })]));
}

describe("hydrateMissingPlayerIdentities", () => {
  it("preserves captured values and departed players while resolving a replacement", async () => {
    const { databaseService } = installFakeServicesWith();
    const captured = aFakePlayerAssociationDataWith({ discordId: "departed", xboxId: "111", esra: 1400 });
    const lateDeparted = aFakePlayerAssociationDataWith({ discordId: "late-departed", xboxId: null, esra: 1500 });
    const replacement = aFakePlayerAssociationDataWith({ discordId: "replacement", xboxId: null, esra: 1600 });
    const state = aFakeLiveTrackerStateWith({
      players: playersWithIds(["departed", "late-departed", "replacement"]),
      teams: [{ name: "Team", playerIds: ["replacement"] }],
      playersAssociationData: { departed: captured, "late-departed": lateDeparted, replacement },
    });
    const lookup = vi
      .spyOn(databaseService, "getDiscordAssociations")
      .mockResolvedValue([
        aFakeDiscordAssociationsRow({ DiscordId: "replacement", XboxId: "222" }),
        aFakeDiscordAssociationsRow({ DiscordId: "late-departed", XboxId: "333" }),
      ]);
    await hydrateMissingPlayerIdentities(state, databaseService);
    expect(lookup).toHaveBeenCalledWith(["late-departed", "replacement"]);
    expect(state.playersAssociationData["departed"]).toBe(captured);
    expect(state.playersAssociationData["late-departed"]).toMatchObject({ ...lateDeparted, xboxId: "333" });
    expect(state.playersAssociationData["replacement"]).toMatchObject({
      ...replacement,
      xboxId: "222",
    });
    await hydrateMissingPlayerIdentities(state, databaseService);
    expect(lookup).toHaveBeenCalledOnce();
  });

  it("retries missing identities and unlocks only a supported configured score projection", async () => {
    const { databaseService } = installFakeServicesWith();
    const context = aFakeConfiguredTeamContextWith();
    const matches = [aFakeSeriesDetailMatchWith(0), aFakeSeriesDetailMatchWith(1, true, true)];
    const summary = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const state = aFakeLiveTrackerStateWith({
      players: playersWithIds(context.teams.flatMap((team) => team.playerIds)),
      teams: context.teams,
      substitutions: context.substitutions.map((entry) => ({
        ...entry,
        timestamp: entry.timestamp ?? "2024-01-01T00:30:00Z",
        teamName: "Team",
      })),
      matchIds: matches.map((match) => match.MatchId),
      discoveredMatches: Object.fromEntries(
        matches.map((match) => [match.MatchId, { ...summary, matchId: match.MatchId }]),
      ),
    });
    const rawMatches = Object.fromEntries(matches.map((match) => [match.MatchId, match]));
    const lookup = vi.spyOn(databaseService, "getDiscordAssociations").mockResolvedValue([]);
    await hydrateMissingPlayerIdentities(state, databaseService);
    expect(getConfiguredScores(state, rawMatches)).toBeNull();
    lookup.mockResolvedValue(
      Object.entries(context.playersAssociationData).map(([id, association]) =>
        aFakeDiscordAssociationsRow({ DiscordId: id, XboxId: Preconditions.checkExists(association.xboxId) }),
      ),
    );
    await hydrateMissingPlayerIdentities(state, databaseService);
    expect(getConfiguredScores(state, rawMatches)?.seriesScore).toEqual([0, 2]);
    state.teams = [{ name: "Unmatched", playerIds: [] }, Preconditions.checkExists(state.teams[1])];
    expect(getConfiguredScores(state, rawMatches)).toBeNull();
  });

  it("propagates lookup failure without replacing captured data", async () => {
    const { databaseService } = installFakeServicesWith();
    const captured = aFakePlayerAssociationDataWith({ discordId: "missing", xboxId: null, esra: 1400 });
    const state = aFakeLiveTrackerStateWith({
      players: playersWithIds(["missing"]),
      playersAssociationData: { missing: captured },
    });
    vi.spyOn(databaseService, "getDiscordAssociations").mockRejectedValue(new Error("Lookup failed"));
    await expect(hydrateMissingPlayerIdentities(state, databaseService)).rejects.toThrow("Lookup failed");
    expect(state.playersAssociationData["missing"]).toBe(captured);
  });

  it.each([false, true])("retries empty database identities with existing capture: %s", async (hasCapture) => {
    const { databaseService } = installFakeServicesWith();
    const captured = aFakePlayerAssociationDataWith({ discordId: "missing", xboxId: "", esra: 1400 });
    const state = aFakeLiveTrackerStateWith({
      players: playersWithIds(["missing"]),
      playersAssociationData: hasCapture ? { missing: captured } : {},
    });
    vi.spyOn(databaseService, "getDiscordAssociations")
      .mockResolvedValueOnce([aFakeDiscordAssociationsRow({ DiscordId: "missing", XboxId: "" })])
      .mockResolvedValue([aFakeDiscordAssociationsRow({ DiscordId: "missing", XboxId: "222" })]);
    await hydrateMissingPlayerIdentities(state, databaseService);
    expect(state.playersAssociationData["missing"]).toBe(hasCapture ? captured : undefined);
    await hydrateMissingPlayerIdentities(state, databaseService);
    expect(state.playersAssociationData["missing"]).toMatchObject({
      xboxId: "222",
      esra: hasCapture ? 1400 : null,
    });
  });
});

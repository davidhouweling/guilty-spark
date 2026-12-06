import { describe, expect, it } from "vitest";
import {
  aFakePlayerAssociationDataWith,
  sampleLiveTrackerStateMessage,
} from "@guilty-spark/shared/live-tracker/fakes/data";
import {
  aFakeMatchDetailWith,
  aFakeSeriesDetailResponseWith,
  aFakeSeriesTeamWith,
} from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import type { RosterChangeEvidence } from "@guilty-spark/shared/contracts/stats/detail";
import type { LiveTrackerStateMessage } from "@guilty-spark/shared/live-tracker/types";
import { reconcileRosterNotices } from "../reconcile-roster-notices";
import type { LiveTrackerSubstitutionRenderModel } from "../types";

type AnyInterval = Extract<RosterChangeEvidence, { status: "available" }>["intervals"][number];
type Interval = Extract<AnyInterval, { status: "available" }>;

const first: Interval = {
  status: "available",
  beforeMatchId: "first",
  afterMatchId: "second",
  afterEndTime: "2025-01-01T00:10:00Z",
  beforeStartTime: "2025-01-01T00:20:00Z",
  changes: [{ seriesTeamId: 7, removedXuids: ["1"], addedXuids: ["3"], confidence: "strong" }],
};

function messageWith(substitutions: LiveTrackerStateMessage["data"]["substitutions"]): LiveTrackerStateMessage {
  return {
    ...sampleLiveTrackerStateMessage,
    data: {
      ...sampleLiveTrackerStateMessage.data,
      teams: [
        { name: "Alpha", playerIds: [] },
        { name: "Bravo", playerIds: [] },
      ],
      substitutions,
      playersAssociationData: Object.fromEntries(
        ["1", "2", "3", "4", "5", "6"].map((id) => [id, aFakePlayerAssociationDataWith({ discordId: id, xboxId: id })]),
      ),
    },
  };
}

function event(
  playerOutId: string,
  playerInId: string,
  teamIndex = 0,
  timestamp = "2025-01-01T00:50:00Z",
): LiveTrackerStateMessage["data"]["substitutions"][number] {
  return { playerOutId, playerInId, teamIndex, teamName: teamIndex === 0 ? "Alpha" : "Bravo", timestamp };
}

function reconcile(
  message: LiveTrackerStateMessage,
  intervals: readonly AnyInterval[] | null,
  aligned = true,
): readonly LiveTrackerSubstitutionRenderModel[] {
  const detail = aFakeSeriesDetailResponseWith({
    matches: {
      matchIds: ["first", "second", "third"],
      results: ["first", "second", "third"].map((matchId) => ({
        status: "resolved",
        matchId,
        detail: aFakeMatchDetailWith({ matchId }),
      })),
    },
    aggregation: {
      status: "resolved",
      gamesPlayed: 2,
      completedGameCount: 2,
      players: [],
      teams: [
        aFakeSeriesTeamWith({ seriesTeamId: 7, name: aligned ? "Alpha" : null }),
        aFakeSeriesTeamWith({ seriesTeamId: 9, name: aligned ? "Bravo" : null }),
      ],
    },
    rosterChanges: intervals == null ? { status: "unavailable" } : { status: "available", intervals: [...intervals] },
  });
  const rendered = message.data.substitutions.map((sub) => ({
    ...sub,
    playerOutDisplayName: sub.playerOutId,
    playerInDisplayName: sub.playerInId,
  }));
  return reconcileRosterNotices(message, detail, rendered);
}

describe("reconcileRosterNotices", () => {
  it("prefers observed A to C over late recorded A to B while retaining independent changes", () => {
    const message = messageWith([event("1", "2"), event("4", "5"), event("1", "6", 1)]);
    expect(reconcile(message, [first]).map((sub) => sub.playerInId)).toEqual(["5", "6"]);
    expect(reconcile(message, [first], false)).toHaveLength(3);
  });

  it("does not suppress records without unique Xbox identities or available evidence", () => {
    const message = messageWith([event("1", "2"), event("1", "missing")]);
    expect(reconcile(message, null)).toHaveLength(2);
    expect(reconcile(message, [{ ...first, afterMatchId: "missing" }])).toHaveLength(2);
    expect(
      reconcile(message, [first, { status: "unavailable", beforeMatchId: "second", afterMatchId: "third" }]),
    ).toHaveLength(2);
    expect(reconcile(message, [first]).map((sub) => sub.playerInId)).toEqual(["missing"]);
    const ambiguous = {
      ...message,
      data: {
        ...message.data,
        playersAssociationData: {
          ...message.data.playersAssociationData,
          other: aFakePlayerAssociationDataWith({ xboxId: "1" }),
        },
      },
    };
    expect(reconcile(ambiguous, [first])).toHaveLength(2);
  });

  it("preserves trailing substitutions when the departed player is observed returning", () => {
    const returned: Interval = {
      ...first,
      beforeMatchId: "second",
      afterMatchId: "third",
      afterEndTime: "2025-01-01T00:30:00Z",
      beforeStartTime: "2025-01-01T00:40:00Z",
      changes: [{ seriesTeamId: 7, removedXuids: ["3"], addedXuids: ["1"], confidence: "strong" }],
    };
    expect(reconcile(messageWith([event("1", "2")]), [first, returned])).toHaveLength(1);
    expect(reconcile(messageWith([event("1", "2", 0, "2025-01-01T00:25:00Z")]), [first, returned])).toHaveLength(0);
  });

  it("preserves separate interval changes, cross-team moves and earlier records", () => {
    const crossTeam: Interval = {
      ...first,
      changes: [
        { seriesTeamId: 7, removedXuids: ["1"], addedXuids: ["3"], confidence: "inferred" },
        { seriesTeamId: 9, removedXuids: ["3"], addedXuids: ["1"], confidence: "inferred" },
      ],
    };
    expect(reconcile(messageWith([event("1", "2")]), [crossTeam])).toHaveLength(1);
    expect(reconcile(messageWith([event("1", "2", 0, "2025-01-01T00:05:00Z")]), [first])).toHaveLength(1);
    expect(reconcile(messageWith([event("2", "1")]), [first])).toHaveLength(1);
  });
});

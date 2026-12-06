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
        ["1", "2", "3", "4", "5", "6", "7"].map((id) => [
          id,
          aFakePlayerAssociationDataWith({ discordId: id, xboxId: id }),
        ]),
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
  unavailableMatchId?: string,
): readonly LiveTrackerSubstitutionRenderModel[] {
  const matches = [
    { matchId: "first", startTime: "2025-01-01T00:00:00Z", endTime: "2025-01-01T00:10:00Z" },
    { matchId: "second", startTime: "2025-01-01T00:20:00Z", endTime: "2025-01-01T00:30:00Z" },
    { matchId: "third", startTime: "2025-01-01T00:40:00Z", endTime: "2025-01-01T00:50:00Z" },
    { matchId: "fourth", startTime: "2025-01-01T01:00:00Z", endTime: "2025-01-01T01:10:00Z" },
  ];
  const detail = aFakeSeriesDetailResponseWith({
    matches: {
      matchIds: matches.map((match) => match.matchId),
      results: matches.map((match) =>
        match.matchId === unavailableMatchId
          ? { status: "unavailable", matchId: match.matchId, reason: "not-found" }
          : { status: "resolved", matchId: match.matchId, detail: aFakeMatchDetailWith(match) },
      ),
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

  it("reconciles an unambiguous in-interval chain and preserves independent and trailing records", () => {
    const net: Interval = {
      ...first,
      changes: [{ seriesTeamId: 7, removedXuids: ["1"], addedXuids: ["4"], confidence: "strong" }],
    };
    const message = messageWith([
      event("1", "2", 0, "2025-01-01T00:11:00Z"),
      event("2", "3", 0, "2025-01-01T00:12:00Z"),
      event("3", "4", 0, "2025-01-01T00:13:00Z"),
      event("5", "6", 0, "2025-01-01T00:14:00Z"),
      event("4", "7", 0, "2025-01-01T00:50:00Z"),
    ]);
    expect(reconcile(message, [net]).map((sub) => `${sub.playerOutId}-${sub.playerInId}`)).toEqual(["5-6", "4-7"]);
  });

  it("does not suppress an ambiguous or out-of-order intermediate chain", () => {
    const net: Interval = {
      ...first,
      changes: [{ seriesTeamId: 7, removedXuids: ["1"], addedXuids: ["4"], confidence: "strong" }],
    };
    const branched = messageWith([
      event("1", "2", 0, "2025-01-01T00:11:00Z"),
      event("2", "3", 0, "2025-01-01T00:12:00Z"),
      event("2", "5", 0, "2025-01-01T00:12:00Z"),
      event("3", "4", 0, "2025-01-01T00:13:00Z"),
    ]);
    expect(reconcile(branched, [net]).map((sub) => sub.playerInId)).toEqual(["3", "5"]);
    const outOfOrder = messageWith([
      event("1", "2", 0, "2025-01-01T00:13:00Z"),
      event("2", "3", 0, "2025-01-01T00:12:00Z"),
      event("3", "4", 0, "2025-01-01T00:14:00Z"),
    ]);
    expect(reconcile(outOfOrder, [net]).map((sub) => sub.playerInId)).toEqual(["3"]);
    const trailing = messageWith([
      event("1", "2", 0, "2025-01-01T00:11:00Z"),
      event("2", "3", 0, "2025-01-01T00:12:00Z"),
      event("3", "4", 0, "2025-01-01T00:50:00Z"),
    ]);
    expect(reconcile(trailing, [net]).map((sub) => sub.playerInId)).toEqual(["3"]);
  });

  it("preserves intermediate records when their timing or cross-team involvement is ambiguous", () => {
    const net: Interval = {
      ...first,
      changes: [{ seriesTeamId: 7, removedXuids: ["1"], addedXuids: ["4"], confidence: "strong" }],
    };
    const simultaneous = messageWith([
      event("1", "2", 0, "2025-01-01T00:11:00Z"),
      event("2", "3", 0, "2025-01-01T00:11:00Z"),
      event("3", "4", 0, "2025-01-01T00:13:00Z"),
    ]);
    expect(reconcile(simultaneous, [net]).map((sub) => sub.playerInId)).toEqual(["3"]);
    const crossTeam: Interval = {
      ...net,
      changes: [...net.changes, { seriesTeamId: 9, removedXuids: ["5"], addedXuids: ["2"], confidence: "inferred" }],
    };
    const chain = messageWith([
      event("1", "2", 0, "2025-01-01T00:11:00Z"),
      event("2", "3", 0, "2025-01-01T00:12:00Z"),
      event("3", "4", 0, "2025-01-01T00:13:00Z"),
    ]);
    expect(reconcile(chain, [crossTeam]).map((sub) => sub.playerInId)).toEqual(["3"]);
    const unresolved = messageWith([...chain.data.substitutions, event("missing", "7", 0, "2025-01-01T00:15:00Z")]);
    expect(reconcile(unresolved, [net]).map((sub) => sub.playerInId)).toEqual(["3", "7"]);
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
    expect(reconcile(messageWith([event("1", "2", 0, "2025-01-01T00:35:00Z")]), [first, returned])).toHaveLength(1);
    expect(reconcile(messageWith([event("1", "2", 0, "2025-01-01T00:30:00Z")]), [first, returned])).toHaveLength(1);
  });

  it("matches the later departure after an earlier candidate has been reversed", () => {
    const returned: Interval = {
      ...first,
      beforeMatchId: "second",
      afterMatchId: "third",
      afterEndTime: "2025-01-01T00:30:00Z",
      beforeStartTime: "2025-01-01T00:40:00Z",
      changes: [{ seriesTeamId: 7, removedXuids: ["3"], addedXuids: ["1"], confidence: "strong" }],
    };
    const final: Interval = {
      ...first,
      beforeMatchId: "third",
      afterMatchId: "fourth",
      afterEndTime: "2025-01-01T00:50:00Z",
      beforeStartTime: "2025-01-01T01:00:00Z",
      changes: [{ seriesTeamId: 7, removedXuids: ["1"], addedXuids: ["4"], confidence: "strong" }],
    };
    const records = messageWith([event("1", "4", 0, "2025-01-01T00:55:00Z")]);
    expect(reconcile(records, [first, returned, final])).toHaveLength(0);
    expect(reconcile(messageWith([event("1", "2", 0, "2025-01-01T00:45:00Z")]), [first, returned, final])).toHaveLength(
      1,
    );
  });

  it("reconciles a supported interval before an unavailable interval without guessing across the gap", () => {
    const unavailable: AnyInterval = { status: "unavailable", beforeMatchId: "second", afterMatchId: "third" };
    const records = messageWith([
      event("1", "2", 0, "2025-01-01T00:15:00Z"),
      event("1", "2", 0, "2025-01-01T00:25:00Z"),
      event("1", "2", 0, "2025-01-01T00:50:00Z"),
    ]);
    expect(reconcile(records, [first, unavailable]).map((sub) => sub.timestamp)).toEqual([
      "2025-01-01T00:25:00Z",
      "2025-01-01T00:50:00Z",
    ]);
    const later: Interval = {
      ...first,
      beforeMatchId: "third",
      afterMatchId: "fourth",
      afterEndTime: "2025-01-01T00:50:00Z",
      beforeStartTime: "2025-01-01T01:00:00Z",
    };
    expect(reconcile(messageWith([event("1", "2", 0, "2025-01-01T00:55:00Z")]), [unavailable, later])).toHaveLength(1);
  });

  it("uses match chronology to distinguish a future unavailable interval from an ambiguous gap", () => {
    const second: Interval = {
      ...first,
      beforeMatchId: "second",
      afterMatchId: "third",
      afterEndTime: "2025-01-01T00:30:00Z",
      beforeStartTime: "2025-01-01T00:40:00Z",
      changes: [],
    };
    const future: AnyInterval = { status: "unavailable", beforeMatchId: "third", afterMatchId: "fourth" };
    const records = messageWith([
      event("1", "2", 0, "2025-01-01T00:25:00Z"),
      event("1", "2", 0, "2025-01-01T00:40:00Z"),
      event("1", "2", 0, "2025-01-01T00:45:00Z"),
    ]);
    expect(reconcile(records, [first, second, future]).map((sub) => sub.timestamp)).toEqual([
      "2025-01-01T00:40:00Z",
      "2025-01-01T00:45:00Z",
    ]);
    expect(reconcile(records, [first, second, future], true, "third")).toHaveLength(3);
    expect(reconcile(records, [first, second, future], true, "fourth")).toHaveLength(3);
    expect(reconcile(records, [first, second, { ...future, afterMatchId: "missing" }])).toHaveLength(3);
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
    expect(reconcile(messageWith([event("1", "2", 0, "2025-01-01T00:15:00Z")]), [crossTeam])).toHaveLength(1);
    const separate: Interval = {
      ...first,
      changes: [
        { seriesTeamId: 7, removedXuids: ["1"], addedXuids: ["3"], confidence: "strong" },
        { seriesTeamId: 7, removedXuids: ["4"], addedXuids: ["2"], confidence: "strong" },
      ],
    };
    expect(reconcile(messageWith([event("1", "2")]), [separate])).toHaveLength(1);
    expect(reconcile(messageWith([event("1", "2", 0, "2025-01-01T00:05:00Z")]), [first])).toHaveLength(1);
    expect(reconcile(messageWith([event("2", "1")]), [first])).toHaveLength(1);
  });
});

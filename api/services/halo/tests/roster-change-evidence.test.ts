import { describe, expect, it } from "vitest";
import type { MatchStats } from "halo-infinite-api";
import { aMatchWithSwappableRosters } from "../fakes/data";
import { deriveRosterChangeEvidence } from "../roster-change-evidence";
import type { RosterChangeInterval } from "../types";

function match(index: number, left: string[], right: string[]): MatchStats {
  const start = new Date(Date.UTC(2026, 9, 3, 10, index * 10));
  const result = aMatchWithSwappableRosters({
    matchId: `match-${String(index)}`,
    startTime: start.toISOString(),
    mapAssetId: "map",
    team0PlayerIds: left,
    team1PlayerIds: right,
    team0Outcome: 0,
    team1Outcome: 0,
  });
  result.MatchInfo.EndTime = new Date(start.getTime() + 5 * 60_000).toISOString();
  return result;
}

function intervals(matches: readonly (MatchStats | null)[]): readonly RosterChangeInterval[] {
  const result = deriveRosterChangeEvidence(matches);
  if (result.status !== "available") {
    throw new Error("Expected available chronology");
  }
  return result.intervals;
}

const a = ["1", "2", "3", "4"];
const b = ["5", "6", "7", "8"];

describe("deriveRosterChangeEvidence", () => {
  it("derives a best-effort strong substitution across side swaps in chronological order", () => {
    const first = match(0, a, b);
    const second = match(1, b, ["1", "2", "3", "xuid(9)"]);
    expect(intervals([second, first])).toEqual([
      {
        status: "available",
        beforeMatchId: "match-0",
        afterMatchId: "match-1",
        afterEndTime: first.MatchInfo.EndTime,
        beforeStartTime: second.MatchInfo.StartTime,
        changes: [{ seriesTeamId: 0, addedXuids: ["9"], removedXuids: ["4"], confidence: "strong" }],
      },
    ]);
  });

  it("keeps anchor series IDs distinct from later Halo team IDs", () => {
    const first = match(0, a, b);
    const second = match(1, b, ["1", "2", "3", "9"]);
    first.Teams = first.Teams.map((team) => ({ ...team, TeamId: team.TeamId + 7 }));
    first.Players = first.Players.map((player) => ({
      ...player,
      LastTeamId: player.LastTeamId + 7,
      PlayerTeamStats: player.PlayerTeamStats.map((stats) => ({ ...stats, TeamId: stats.TeamId + 7 })),
    }));
    expect(intervals([first, second])[0]).toMatchObject({
      changes: [{ seriesTeamId: 7, addedXuids: ["9"], removedXuids: ["4"], confidence: "strong" }],
    });
  });

  it("groups multiple additions and removals without pairing them", () => {
    const first = match(0, a, b);
    const second = match(1, ["1", "2", "9", "10"], b);
    expect(intervals([first, second])[0]).toMatchObject({
      changes: [{ seriesTeamId: 0, addedXuids: ["10", "9"], removedXuids: ["3", "4"], confidence: "inferred" }],
    });
  });

  it("downgrades cross-team moves rather than presenting them as ordinary substitutions", () => {
    const first = match(0, a, b);
    const second = match(1, ["1", "2", "3", "5"], ["4", "6", "7", "8"]);
    expect(intervals([first, second])[0]).toMatchObject({
      changes: [
        { seriesTeamId: 0, addedXuids: ["5"], removedXuids: ["4"], confidence: "inferred" },
        { seriesTeamId: 1, addedXuids: ["4"], removedXuids: ["5"], confidence: "inferred" },
      ],
    });
  });

  it("downgrades partial or mixed-team participation", () => {
    const first = match(0, a, b);
    for (const participation of [
      { PresentAtBeginning: false },
      { PresentAtCompletion: false },
      { JoinedInProgress: true },
      { LeftInProgress: true },
    ]) {
      const second = match(1, ["1", "2", "3", "9"], b);
      second.Players = second.Players.map((player, index) =>
        index === 0 ? { ...player, ParticipationInfo: { ...player.ParticipationInfo, ...participation } } : player,
      );
      expect(intervals([first, second])[0]).toMatchObject({ changes: [{ confidence: "inferred" }] });
    }
    const second = match(1, ["1", "2", "3", "9"], b);
    second.Players = second.Players.map((player, index) => (index === 0 ? { ...player, PlayerTeamStats: [] } : player));
    expect(intervals([first, second])[0]).toMatchObject({ changes: [{ confidence: "inferred" }] });
    const incomplete = match(1, ["1", "2", "3", "9"], b);
    const [player] = incomplete.Players;
    if (player == null) {
      throw new Error("Missing fixture player");
    }
    Reflect.deleteProperty(player.ParticipationInfo, "LeftInProgress");
    expect(intervals([first, incomplete])[0]).toMatchObject({ changes: [{ confidence: "inferred" }] });
  });

  it("does not promote a resolver decision with later contrary evidence", () => {
    const first = match(0, a, b);
    const second = match(1, ["1", "2", "3", "9"], b);
    const third = match(2, ["1", "2", "3", "5"], ["4", "6", "7", "8"]);
    expect(intervals([first, second, third])[0]).toMatchObject({ changes: [{ confidence: "inferred" }] });
  });

  it("requires direct support on both sides even when the resolver finds a mapping", () => {
    const first = match(0, a, b);
    const second = match(1, ["9", "10", "11", "12"], ["5", "6", "7", "13"]);
    expect(intervals([first, second])[0]).toMatchObject({
      changes: [
        { seriesTeamId: 0, confidence: "inferred" },
        { seriesTeamId: 1, confidence: "inferred" },
      ],
    });
  });

  it("keeps ambiguous and invalid timed matches as barriers", () => {
    const first = match(0, a, b);
    const ambiguous = match(1, ["1", "5"], ["2", "6"]);
    const last = match(2, ["1", "2", "3", "9"], b);
    const invalid = { ...ambiguous, Teams: ambiguous.Teams.slice(0, 1) };
    for (const middle of [ambiguous, invalid]) {
      expect(intervals([last, middle, first])).toEqual([
        { status: "unavailable", beforeMatchId: "match-0", afterMatchId: "match-1" },
        { status: "unavailable", beforeMatchId: "match-1", afterMatchId: "match-2" },
      ]);
    }
  });

  it("does not claim strong evidence across a known gap elsewhere in the input", () => {
    const first = match(0, a, b);
    const invalid = { ...match(1, a, b), Teams: [] };
    const third = match(2, a, b);
    const fourth = match(3, ["1", "2", "3", "9"], b);
    expect(intervals([first, invalid, third, fourth])[2]).toMatchObject({
      changes: [{ confidence: "inferred" }],
    });
  });

  it("does not bridge duplicate IDs or overlapping and simultaneous matches", () => {
    const first = match(0, a, b);
    const second = match(1, a, b);
    const third = match(2, ["1", "2", "3", "9"], b);
    const duplicate = { ...second, MatchId: first.MatchId };
    expect(intervals([first, duplicate, third])).toEqual([
      { status: "unavailable", beforeMatchId: "match-0", afterMatchId: "match-0" },
      { status: "unavailable", beforeMatchId: "match-0", afterMatchId: "match-2" },
    ]);
    const overlapping = { ...second, MatchInfo: { ...second.MatchInfo, StartTime: first.MatchInfo.StartTime } };
    expect(intervals([first, overlapping, third]).every((entry) => entry.status === "unavailable")).toBe(true);
    const long = { ...first, MatchInfo: { ...first.MatchInfo, EndTime: third.MatchInfo.EndTime } };
    expect(intervals([long, second, third]).every((entry) => entry.status === "unavailable")).toBe(true);
  });

  it("cannot place unavailable matches or invalid chronology using input order", () => {
    const first = match(0, a, b);
    const second = match(1, ["1", "2", "3", "9"], b);
    expect(deriveRosterChangeEvidence([first, null, second])).toEqual({ status: "unavailable" });
    for (const info of [
      { ...second.MatchInfo, StartTime: "invalid" },
      { ...second.MatchInfo, StartTime: "2026-10-03T10:10:00" },
      { ...second.MatchInfo, StartTime: "2026-10-03T10:10:00+99:00" },
      { ...second.MatchInfo, EndTime: "invalid" },
      { ...second.MatchInfo, EndTime: second.MatchInfo.StartTime },
    ]) {
      expect(deriveRosterChangeEvidence([first, { ...second, MatchInfo: info }])).toEqual({ status: "unavailable" });
    }
  });

  it("recomputes evidence when matches are added or removed", () => {
    const first = match(0, a, b);
    const second = match(1, ["1", "2", "3", "9"], b);
    const third = match(2, ["1", "2", "9", "10"], b);
    expect(intervals([first, second, third])).toHaveLength(2);
    expect(intervals([first, third])[0]).toMatchObject({
      changes: [{ addedXuids: ["10", "9"], removedXuids: ["3", "4"], confidence: "inferred" }],
    });
    expect(intervals([first, second])[0]).toMatchObject({ changes: [{ confidence: "strong" }] });
  });
});

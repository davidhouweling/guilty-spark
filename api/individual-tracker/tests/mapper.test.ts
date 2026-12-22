import { describe, expect, it } from "vitest";
import type { IndividualTrackerViewState } from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/management";
import type { TrackerSeriesTeam } from "@guilty-spark/shared/contracts/individual-tracker/view";
import { toTracker, toTrackerView } from "../mapper";

const row = {
  TrackerId: "tracker-1",
  UserId: "user-1",
  Gamertag: "Chief",
  Xuid: "xuid-1",
  Status: "active" as const,
  IsLive: 1 as const,
  CreatedAt: 0,
  UpdatedAt: 0,
};

function aViewState(): IndividualTrackerViewState {
  return {
    trackerId: "tracker-1",
    displayName: "Chief",
    gamertag: "Chief",
    status: "active",
    matches: [],
    series: [
      {
        id: "series-1",
        matchIds: [],
        matchBackgroundUrls: [],
        score: "0:0",
        killsDeathsAssistsKda: "0.00",
        damageDealtTakenRatio: "0.00",
        title: "Series",
        subtitle: "Queue #1",
        guildIconUrl: null,
        plannedMaps: [{ mode: "Slayer", map: "Live Fire" }],
      },
    ],
    lastUpdateTime: "2026-01-01T00:00:00.000Z",
    lastMatchDiscoveredAt: null,
    hasActiveSeries: true,
    hasRecentCompletedSeries: false,
    activeSeriesContext: {
      title: "Series",
      subtitle: "Queue #1",
      guildIconUrl: null,
      teams: [],
      plannedMaps: [{ mode: "Slayer", map: "Live Fire" }],
    },
  };
}

describe("toTrackerView", () => {
  it("preserves planned maps on series groups and active series context", () => {
    const view = toTrackerView(row, aViewState());

    expect(view.series[0]?.plannedMaps).toEqual([{ mode: "Slayer", map: "Live Fire" }]);
    expect(view.activeSeriesContext?.plannedMaps).toEqual([{ mode: "Slayer", map: "Live Fire" }]);
  });

  it("preserves local team colors on series groups and active series context", () => {
    const state = aViewState();
    const { activeSeriesContext } = state;
    if (activeSeriesContext == null) {
      throw new Error("Expected active series context");
    }

    const teams: TrackerSeriesTeam[] = [{ id: 7, name: "Team", players: [], color: "jade" }];
    state.series = state.series.map((series) => ({ ...series, teams }));
    state.activeSeriesContext = { ...activeSeriesContext, teams };

    const view = toTrackerView(row, state);

    expect(view.series[0]?.teams).toMatchObject(teams);
    expect(view.activeSeriesContext?.teams).toMatchObject(teams);
  });

  it.each([
    { sourceOutcome: "completed" as const, knownResultsIncomplete: true },
    { sourceOutcome: "stopped" as const, knownResultsIncomplete: false },
  ])("preserves followed-series outcome and completeness", (outcome) => {
    const state = aViewState();
    state.series = state.series.map((series) => ({ ...series, ...outcome }));

    expect(toTrackerView(row, state).series[0]).toMatchObject(outcome);
  });

  it("preserves the source start time for empty outcomes", () => {
    const state = aViewState();
    state.series = state.series.map((series) => ({
      ...series,
      sourceOutcome: "stopped",
      sourceStartedAt: "2024-11-26T11:00:00.000Z",
      matchIds: [],
    }));

    expect(toTrackerView(row, state).series[0]?.sourceStartedAt).toBe("2024-11-26T11:00:00.000Z");
  });

  describe("toTracker", () => {
    it("identifies a player tracker as a user tracker", () => {
      expect(toTracker(row, null)).toMatchObject({ type: "user", trackerId: "tracker-1", xuid: "xuid-1" });
    });
  });
});

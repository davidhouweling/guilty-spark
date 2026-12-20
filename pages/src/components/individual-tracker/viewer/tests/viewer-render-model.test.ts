import { describe, expect, it } from "vitest";
import { GameVariantCategory } from "halo-infinite-api";
import {
  aFakeTrackerMatchSummaryWith,
  aFakeTrackerSeriesGroupWith,
  aFakeTrackerViewStateWith,
} from "../../../../services/individual-tracker/fakes/view.fake";
import { buildViewerRenderModel } from "../viewer-render-model";

const TEAM_DEFAULT_HEX = "#FE3939";
const ENEMY_DEFAULT_HEX = "#3B9DFF";

describe("buildViewerRenderModel", () => {
  it("uses each series team's local color and retains default colors for other series", () => {
    const teams = [
      { id: 7, name: "First", players: [], color: "jade" as const },
      { id: 4, name: "Second", players: [], color: "mint" as const },
    ];
    const view = aFakeTrackerViewStateWith({
      hasActiveSeries: true,
      activeSeriesContext: { title: "Active", subtitle: null, teams },
      matches: [],
      series: [
        {
          ...aFakeTrackerSeriesGroupWith({
            id: "completed",
            matchIds: [],
            sourceOutcome: "completed",
            sourceStartedAt: "2024-01-01T00:00:00Z",
          }),
          teams: [...teams].reverse(),
        },
        {
          ...aFakeTrackerSeriesGroupWith({
            id: "other",
            matchIds: [],
            sourceOutcome: "stopped",
            sourceStartedAt: "2024-01-02T00:00:00Z",
          }),
          teams: teams.map(({ id, name, players }) => ({ id, name, players })),
        },
      ],
    });

    const { timeline } = buildViewerRenderModel({ view });
    expect(timeline).toMatchObject([
      {
        series: {
          id: "completed",
          seriesOverview: {
            teams: [
              { name: "Second", teamColorHex: "#23ED7D" },
              { name: "First", teamColorHex: "#8AFFBE" },
            ],
          },
        },
      },
      {
        series: {
          id: "other",
          seriesOverview: { teams: [{ teamColorHex: TEAM_DEFAULT_HEX }, { teamColorHex: ENEMY_DEFAULT_HEX }] },
        },
      },
      {
        series: {
          isActive: true,
          seriesOverview: { teams: [{ teamColorHex: "#8AFFBE" }, { teamColorHex: "#23ED7D" }] },
        },
      },
    ]);
  });

  it("preserves an identity-free tracker's display name", () => {
    const view = aFakeTrackerViewStateWith({ displayName: "Tournament Series", gamertag: null });

    expect(buildViewerRenderModel({ view })).toMatchObject({ displayName: "Tournament Series", gamertag: null });
  });

  it("renders an empty stopped series without confusing a similarly titled active series", () => {
    const view = aFakeTrackerViewStateWith({
      hasActiveSeries: true,
      activeSeriesContext: { title: "Series", subtitle: "Best of 3", teams: [], startedAt: "2024-01-02T00:00:00Z" },
      matches: [],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "stopped",
          matchIds: [],
          sourceOutcome: "stopped",
          sourceStartedAt: "2024-01-01T00:00:00Z",
        }),
      ],
    });

    const { timeline } = buildViewerRenderModel({ view });
    expect(timeline).toHaveLength(2);
    expect(timeline[0]).toMatchObject({
      type: "series",
      series: {
        id: "stopped",
        isActive: false,
        sourceStatusLabel: "Stopped",
        emptyMessage: "No tracked matches are available for this series.",
      },
    });
    expect(timeline[1]).toMatchObject({ type: "series", series: { isActive: true } });
  });

  it("orders empty outcomes by parsed time when timestamp precision differs", () => {
    const view = aFakeTrackerViewStateWith({
      hasActiveSeries: false,
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "later", startTime: "2024-01-01T10:15:04.550Z" })],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "earlier-empty",
          matchIds: [],
          sourceOutcome: "stopped",
          sourceStartedAt: "2024-01-01T10:15:04.5Z",
        }),
      ],
    });

    expect(
      buildViewerRenderModel({ view }).timeline.map((item) =>
        item.type === "series" ? item.series.id : item.match.matchId,
      ),
    ).toEqual(["earlier-empty", "later"]);
  });

  it.each([
    { sourceOutcome: "stopped" as const, knownResultsIncomplete: false, label: "Stopped" },
    {
      sourceOutcome: "completed" as const,
      knownResultsIncomplete: true,
      label: "Completed (results may be incomplete)",
    },
  ])(
    "keeps a single-match followed series with its source status",
    ({ sourceOutcome, knownResultsIncomplete, label }) => {
      const view = aFakeTrackerViewStateWith({
        hasActiveSeries: false,
        matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1" })],
        series: [aFakeTrackerSeriesGroupWith({ matchIds: ["m1"], sourceOutcome, knownResultsIncomplete })],
      });

      expect(buildViewerRenderModel({ view }).timeline).toEqual([
        expect.objectContaining({ type: "series", series: expect.objectContaining({ sourceStatusLabel: label }) }),
      ]);
    },
  );

  it("normalizes an unavailable series score for tabs and overview", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1" }), aFakeTrackerMatchSummaryWith({ matchId: "m2" })],
      series: [aFakeTrackerSeriesGroupWith({ matchIds: ["m1", "m2"], score: null })],
    });

    const [item] = buildViewerRenderModel({ view }).timeline;
    expect(item.type).toBe("series");
    if (item.type !== "series") {
      throw new Error("Expected a series");
    }
    expect(item.series.score).toBe("Unavailable");
    expect(item.series.seriesOverview.score).toBe("Unavailable");
  });

  it("emits standalone match items in order with accumulated stats", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({ matchId: "m1", outcome: "Win" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m2", outcome: "Loss" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m3", outcome: "Tie" }),
      ],
    });

    const model = buildViewerRenderModel({ view });

    expect(model.timeline).toHaveLength(3);
    expect(model.timeline.map((item) => (item.type === "match" ? item.match.matchId : item.series.id))).toEqual([
      "m1",
      "m2",
      "m3",
    ]);
    expect(model.accumulated).toEqual({ total: 3, wins: 1, losses: 1, ties: 1 });
  });

  it("emits a series item at the anchor position without duplicating members", () => {
    expect.assertions(5);
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({ matchId: "m1" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m2" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m3" }),
      ],
      series: [aFakeTrackerSeriesGroupWith({ id: "s1", matchIds: ["m1", "m2"] })],
    });

    const model = buildViewerRenderModel({ view });

    expect(model.timeline).toHaveLength(2);
    const [first, second] = model.timeline;
    if (first.type === "series") {
      expect(first.series.id).toBe("s1");
      expect(first.series.matches.map((m) => m.matchId)).toEqual(["m1", "m2"]);
      expect(first.series.colorHex).toBeUndefined();
    }
    if (second.type === "match") {
      expect(second.match.matchId).toBe("m3");
    }
  });

  it("preserves series member order as listed in the series", () => {
    expect.assertions(1);
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1" }), aFakeTrackerMatchSummaryWith({ matchId: "m2" })],
      series: [aFakeTrackerSeriesGroupWith({ id: "s1", matchIds: ["m2", "m1"] })],
    });

    const model = buildViewerRenderModel({ view });

    const [first] = model.timeline;
    if (first.type === "series") {
      expect(first.series.matches.map((m) => m.matchId)).toEqual(["m2", "m1"]);
    }
  });

  it("collapses a consecutive same-map/mode rematch to its final match in iconMatches, keeping matches intact", () => {
    expect.assertions(2);
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m1",
          startTime: "2100-01-01T00:00:00.000Z",
          mapAssetId: "map-a",
          gameVariantCategory: 6,
        }),
        aFakeTrackerMatchSummaryWith({
          matchId: "m2",
          startTime: "2100-01-01T00:10:00.000Z",
          mapAssetId: "map-b",
          gameVariantCategory: 7,
        }),
        aFakeTrackerMatchSummaryWith({
          matchId: "m3",
          startTime: "2100-01-01T00:20:00.000Z",
          mapAssetId: "map-b",
          gameVariantCategory: 7,
        }),
      ],
      series: [aFakeTrackerSeriesGroupWith({ id: "s1", matchIds: ["m1", "m2", "m3"] })],
    });

    const model = buildViewerRenderModel({ view });

    const [first] = model.timeline;
    if (first.type === "series") {
      expect(first.series.matches.map((m) => m.matchId)).toEqual(["m1", "m2", "m3"]);
      expect(first.series.iconMatches.map((m) => m.matchId)).toEqual(["m1", "m3"]);
    }
  });

  it("shows full planned slots using collapsed actual games for played entries", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m1",
          startTime: "2100-01-01T00:00:00.000Z",
          mapAssetId: "map-a",
          mapVersionId: "v1",
          mapName: "Interrupted Map",
          gameVariantCategory: GameVariantCategory.MultiplayerSlayer,
        }),
        aFakeTrackerMatchSummaryWith({
          matchId: "m2",
          startTime: "2100-01-01T00:10:00.000Z",
          mapAssetId: "map-a",
          mapVersionId: "v1",
          mapName: "Actual Map One",
          gameVariantCategory: GameVariantCategory.MultiplayerSlayer,
        }),
        aFakeTrackerMatchSummaryWith({
          matchId: "m3",
          startTime: "2100-01-01T00:20:00.000Z",
          mapAssetId: "map-b",
          mapVersionId: "v2",
          mapName: "Actual Map Two",
          gameVariantCategory: GameVariantCategory.MultiplayerOddball,
        }),
      ],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "s1",
          matchIds: ["m1", "m2", "m3"],
          plannedMaps: [
            { mode: "Slayer", map: "Planned Map One" },
            { mode: "Oddball", map: "Planned Map Two" },
            { mode: "Neutral Bomb", map: "Planned Map Three" },
          ],
        }),
      ],
    });

    const model = buildViewerRenderModel({ view });
    const [seriesItem] = model.timeline;

    if (seriesItem.type !== "series") {
      throw new Error("Expected a series timeline item");
    }

    expect(
      seriesItem.series.plannedMatches.map(({ matchNumber, mode, map, played }) => ({
        matchNumber,
        mode,
        map,
        played,
      })),
    ).toEqual([
      { matchNumber: 1, mode: "Slayer", map: "Actual Map One", played: true },
      { matchNumber: 2, mode: "Oddball", map: "Actual Map Two", played: true },
      { matchNumber: 3, mode: "Neutral Bomb", map: "Planned Map Three", played: false },
    ]);
  });

  it("leaves played overview tiles neutral when winning team side is unavailable", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({ matchId: "m1", outcome: "Win", teamCount: 2 }),
        aFakeTrackerMatchSummaryWith({ matchId: "m2", outcome: "Loss", teamCount: 2 }),
      ],
      series: [aFakeTrackerSeriesGroupWith({ id: "s1", matchIds: ["m1", "m2"] })],
    });

    const model = buildViewerRenderModel({ view });
    const [item] = model.timeline;

    if (item.type !== "series") {
      throw new Error("Expected a series timeline item");
    }

    expect(item.series.matches[0]?.colorHex).toBeDefined();
    expect(item.series.seriesOverview.matches[0]?.teamColorHex).toBeUndefined();
  });

  it("does not collapse matches on the same map/mode when they are not consecutive", () => {
    expect.assertions(1);
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m1",
          startTime: "2100-01-01T00:00:00.000Z",
          mapAssetId: "map-a",
          gameVariantCategory: 6,
        }),
        aFakeTrackerMatchSummaryWith({
          matchId: "m2",
          startTime: "2100-01-01T00:10:00.000Z",
          mapAssetId: "map-b",
          gameVariantCategory: 7,
        }),
        aFakeTrackerMatchSummaryWith({
          matchId: "m3",
          startTime: "2100-01-01T00:20:00.000Z",
          mapAssetId: "map-a",
          gameVariantCategory: 6,
        }),
      ],
      series: [aFakeTrackerSeriesGroupWith({ id: "s1", matchIds: ["m1", "m2", "m3"] })],
    });

    const model = buildViewerRenderModel({ view });

    const [first] = model.timeline;
    if (first.type === "series") {
      expect(first.series.iconMatches.map((m) => m.matchId)).toEqual(["m1", "m2", "m3"]);
    }
  });

  it("derives series start and end times from the actual chronological bounds", () => {
    expect.assertions(2);
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m1",
          startTime: "2026-01-01T00:00:00.000Z",
          endTime: "2026-01-01T00:10:00.000Z",
        }),
        aFakeTrackerMatchSummaryWith({
          matchId: "m2",
          startTime: "2026-01-01T00:20:00.000Z",
          endTime: "2026-01-01T00:30:00.000Z",
        }),
      ],
      series: [aFakeTrackerSeriesGroupWith({ id: "s1", matchIds: ["m2", "m1"] })],
    });

    const model = buildViewerRenderModel({ view });

    const [first] = model.timeline;
    if (first.type === "series") {
      expect(first.series.startTime).toBe("2026-01-01T00:00:00.000Z");
      expect(first.series.endTime).toBe("2026-01-01T00:30:00.000Z");
    }
  });

  it("interleaves standalone matches and series in chronological order", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({ matchId: "m1" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m2" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m3" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m4" }),
      ],
      series: [aFakeTrackerSeriesGroupWith({ id: "s1", matchIds: ["m2", "m3"] })],
    });

    const model = buildViewerRenderModel({ view });

    expect(model.timeline.map((item) => (item.type === "match" ? item.match.matchId : item.series.id))).toEqual([
      "m1",
      "s1",
      "m4",
    ]);
  });

  it("maps outcomes to colours: win team, loss enemy, others neutral", () => {
    expect.assertions(5);
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({ matchId: "m1", outcome: "Win", teamCount: 2 }),
        aFakeTrackerMatchSummaryWith({ matchId: "m2", outcome: "Loss", teamCount: 2 }),
        aFakeTrackerMatchSummaryWith({ matchId: "m3", outcome: "Tie", teamCount: 2 }),
        aFakeTrackerMatchSummaryWith({ matchId: "m4", outcome: "DNF", teamCount: 2 }),
        aFakeTrackerMatchSummaryWith({ matchId: "m5", outcome: "Unknown", teamCount: 2 }),
      ],
    });

    const model = buildViewerRenderModel({ view });

    for (const item of model.timeline) {
      if (item.type === "match") {
        const expected =
          item.match.matchId === "m1" ? TEAM_DEFAULT_HEX : item.match.matchId === "m2" ? ENEMY_DEFAULT_HEX : undefined;
        expect(item.match.colorHex).toBe(expected);
      }
    }
  });

  it("keeps Unknown outcome neutral with no colour", () => {
    expect.assertions(2);
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1", outcome: "Unknown", teamCount: 2 })],
    });

    const model = buildViewerRenderModel({ view });

    const [first] = model.timeline;
    if (first.type === "match") {
      expect(first.match.outcome).toBe("Unknown");
      expect(first.match.colorHex).toBeUndefined();
    }
  });

  it("keeps non-2-team summaries neutral with no colour", () => {
    expect.assertions(2);
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m-ffa",
          outcome: "Win",
          teamCount: 4,
          isMatchmaking: true,
        }),
      ],
    });

    const model = buildViewerRenderModel({ view });

    const [first] = model.timeline;
    if (first.type === "match") {
      expect(first.match.outcome).toBe("Win");
      expect(first.match.colorHex).toBeUndefined();
    }
  });

  it("keeps zero-team summaries neutral with no colour", () => {
    expect.assertions(2);
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m-ffa-zero",
          outcome: "Win",
          teamCount: 0,
          isMatchmaking: true,
        }),
      ],
    });

    const model = buildViewerRenderModel({ view });

    const [first] = model.timeline;
    if (first.type === "match") {
      expect(first.match.outcome).toBe("Win");
      expect(first.match.colorHex).toBeUndefined();
    }
  });

  it("falls back to standalone matches when a series references fewer than two known matches", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1" }), aFakeTrackerMatchSummaryWith({ matchId: "m2" })],
      series: [aFakeTrackerSeriesGroupWith({ id: "s1", matchIds: ["m1", "missing"] })],
    });

    const model = buildViewerRenderModel({ view });

    expect(model.timeline.map((item) => (item.type === "match" ? item.match.matchId : item.series.id))).toEqual([
      "m1",
      "m2",
    ]);
  });

  it("keeps an archived one-match series when it has planned maps", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1", mapName: "Actual Map" })],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "s1",
          matchIds: ["missing", "m1"],
          plannedMaps: [
            { mode: "Slayer", map: "Planned Map One" },
            { mode: "Oddball", map: "Planned Map Two" },
          ],
        }),
      ],
    });

    const model = buildViewerRenderModel({ view });
    const [item] = model.timeline;

    if (item.type !== "series") {
      throw new Error("Expected the archived series to remain grouped");
    }

    expect(item.series.plannedMatches).toEqual([
      expect.objectContaining({ matchNumber: 1, mode: "Slayer", map: "Actual Map", played: true }),
      expect.objectContaining({ matchNumber: 2, mode: "Oddball", map: "Planned Map Two", played: false }),
    ]);
  });

  it("uses saved teams for an archived series overview", () => {
    const series = aFakeTrackerSeriesGroupWith({ id: "s-saved", matchIds: ["m1", "m2"] });
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1" }), aFakeTrackerMatchSummaryWith({ matchId: "m2" })],
      series: [
        {
          ...series,
          teams: [
            {
              id: 0,
              name: "Eagle Prime",
              players: [{ discordId: "discord-1", discordName: "Eagle One", gamertag: "EagleTag", xboxId: "xuid-1" }],
            },
            {
              id: 1,
              name: "Cobra Prime",
              players: [{ discordId: "discord-2", discordName: "Cobra One", gamertag: "CobraTag", xboxId: "xuid-2" }],
            },
          ],
        },
      ],
    });

    const model = buildViewerRenderModel({ view });
    const [item] = model.timeline;

    if (item.type !== "series") {
      throw new Error("Expected the archived series to remain grouped");
    }

    expect(item.series.seriesOverview.teams.map((team) => team.name)).toEqual(["Eagle Prime", "Cobra Prime"]);
    expect(item.series.seriesOverview.teams[0]?.players[0]?.discordName).toBe("Eagle One");
  });

  it("passes statsHighlights from the view state through to the render model", () => {
    const view = aFakeTrackerViewStateWith({
      statsHighlights: [{ label: "KDA", value: "3.2" }],
    });

    const model = buildViewerRenderModel({ view });

    expect(model.statsHighlights).toEqual([{ label: "KDA", value: "3.2" }]);
  });

  it("passes undefined statsHighlights when absent from the view state", () => {
    const view = aFakeTrackerViewStateWith();

    const model = buildViewerRenderModel({ view });

    expect(model.statsHighlights).toBeUndefined();
  });

  it("flows custom preferred colour ids into the hexes", () => {
    expect.assertions(2);
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({ matchId: "m1", outcome: "Win", teamCount: 2 }),
        aFakeTrackerMatchSummaryWith({ matchId: "m2", outcome: "Loss", teamCount: 2 }),
      ],
    });

    const model = buildViewerRenderModel({
      view,
      preferredTeamColorId: "jade",
      preferredEnemyColorId: "lime",
    });

    const [win, loss] = model.timeline;
    if (win.type === "match") {
      expect(win.match.colorHex).toBe("#8AFFBE");
    }
    if (loss.type === "match") {
      expect(loss.match.colorHex).toBe("#8FED23");
    }
  });

  it("maps matchmaking playlist to match subtitle", () => {
    expect.assertions(1);
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m1",
          isMatchmaking: true,
          matchmakingPlaylist: "Ranked Arena",
        }),
      ],
    });

    const model = buildViewerRenderModel({ view });
    const [first] = model.timeline;
    if (first.type === "match") {
      expect(first.match.subtitle).toBe("Ranked Arena");
    }
  });

  it("omits subtitle when playlist is unavailable", () => {
    expect.assertions(1);
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m1",
          isMatchmaking: true,
        }),
      ],
    });

    const model = buildViewerRenderModel({ view });
    const [first] = model.timeline;
    if (first.type === "match") {
      expect(first.match.subtitle).toBeUndefined();
    }
  });

  it("renders unknown match duration when timestamps are invalid", () => {
    expect.assertions(1);
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1", startTime: "bad-start", endTime: "bad-end" })],
    });

    const model = buildViewerRenderModel({ view });
    const [first] = model.timeline;
    if (first.type === "match") {
      expect(first.match.duration).toBe("unknown");
    }
  });

  it("renders unknown series duration when any member has invalid bounds", () => {
    expect.assertions(1);
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m1",
          startTime: "2026-01-01T00:00:00.000Z",
          endTime: "2026-01-01T00:10:00.000Z",
        }),
        aFakeTrackerMatchSummaryWith({ matchId: "m2", startTime: "bad-start", endTime: "bad-end" }),
      ],
      series: [aFakeTrackerSeriesGroupWith({ id: "s1", matchIds: ["m1", "m2"] })],
    });

    const model = buildViewerRenderModel({ view });
    const [first] = model.timeline;
    if (first.type === "series") {
      expect(first.series.duration).toBe("unknown");
    }
  });

  it("uses series summary stats from the series payload", () => {
    expect.assertions(2);
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({
          matchId: "m1",
          killsDeathsAssistsKda: "11:8:4 (1.54)",
          damageDealtTakenRatio: "4,400:3,900 (1.13)",
        }),
        aFakeTrackerMatchSummaryWith({
          matchId: "m2",
          killsDeathsAssistsKda: "9:7:5 (1.52)",
          damageDealtTakenRatio: "3,800:3,600 (1.06)",
        }),
      ],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "s1",
          matchIds: ["m1", "m2"],
          killsDeathsAssistsKda: "20:15:9 (1.53)",
          damageDealtTakenRatio: "8,200:7,500 (1.09)",
        }),
      ],
    });

    const model = buildViewerRenderModel({ view });
    const [first] = model.timeline;
    if (first.type === "series") {
      expect(first.series.killsDeathsAssistsKda).toBe("20:15:9 (1.53)");
      expect(first.series.damageDealtTakenRatio).toBe("8,200:7,500 (1.09)");
    }
  });

  it("marks only the most recent timeline series active when active context is missing", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [
        aFakeTrackerMatchSummaryWith({ matchId: "m1" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m2" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m3" }),
        aFakeTrackerMatchSummaryWith({ matchId: "m4" }),
      ],
      series: [
        aFakeTrackerSeriesGroupWith({ id: "series-older", matchIds: ["m1", "m2"] }),
        aFakeTrackerSeriesGroupWith({ id: "series-recent", matchIds: ["m3", "m4"] }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: undefined,
    });

    const model = buildViewerRenderModel({ view });
    const seriesItems = model.timeline.filter((item) => item.type === "series");

    expect(seriesItems).toHaveLength(2);
    expect(seriesItems.find((item) => item.series.id === "series-older")?.series.isActive).toBe(false);
    expect(seriesItems.find((item) => item.series.id === "series-recent")?.series.isActive).toBe(true);
  });

  it("injects a dedicated active pre-series row when active context exists but no series matches are tracked yet", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [],
      series: [],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo5",
        guildIconUrl: "https://cdn.example.com/icon.png",
        startedAt: "2026-07-17T09:23:30.659Z",
        teams: [
          {
            id: 0,
            name: "Alpha",
            players: [{ discordId: null, discordName: "AlphaOne", gamertag: "AlphaTag", xboxId: null }],
          },
          {
            id: 1,
            name: "Beta",
            players: [{ discordId: null, discordName: null, gamertag: "BetaTag", xboxId: null }],
          },
        ],
      },
    });

    const model = buildViewerRenderModel({ view });
    expect(model.timeline).toHaveLength(1);

    const [first] = model.timeline;
    expect(first.type).toBe("series");
    if (first.type === "series") {
      expect(first.series.isActive).toBe(true);
      expect(first.series.title).toBe("Alpha vs Beta");
      expect(first.series.subtitle).toBe("Bo5");
      expect(first.series.guildIconUrl).toBe("https://cdn.example.com/icon.png");
      expect(first.series.score).toBe("0:0");
      expect(first.series.duration).toBe("-");
      expect(first.series.killsDeathsAssistsKda).toBe("N/A");
      expect(first.series.damageDealtTakenRatio).toBe("N/A");
      expect(first.series.startTime).toBe("2026-07-17T09:23:30.659Z");
      expect(first.series.matches).toHaveLength(0);
      expect(first.series.teams[0]?.players[0]?.discordName).toBe("AlphaOne");
      expect(first.series.teams[1]?.players[0]?.gamertag).toBe("BetaTag");
      expect(first.series.preSeriesTableData?.teams[0]?.name).toBe("Alpha");
      expect(first.series.preSeriesTableData?.playersAssociationData).toBeDefined();
      const alphaPlayerAssociationData = first.series.preSeriesTableData?.playersAssociationData["0:AlphaTag"];
      expect(alphaPlayerAssociationData?.discordName).toBe("AlphaOne");
      expect(alphaPlayerAssociationData?.gamertag).toBe("AlphaTag");
    }
  });

  it("appends the pending active pre-series row after existing timeline matches", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1" }), aFakeTrackerMatchSummaryWith({ matchId: "m2" })],
      series: [],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo5",
        guildIconUrl: null,
        startedAt: "2026-07-17T09:23:30.659Z",
        teams: [],
      },
    });

    const model = buildViewerRenderModel({ view });

    expect(model.timeline).toHaveLength(3);
    expect(model.timeline[0]?.type).toBe("match");
    expect(model.timeline[1]?.type).toBe("match");
    const last = model.timeline.at(-1);
    expect(last?.type).toBe("series");
    if (last?.type === "series") {
      expect(last.series.isActive).toBe(true);
      expect(last.series.matches).toHaveLength(0);
    }
  });

  it("replaces the pending pre-series row once active series match data is available", () => {
    expect.assertions(10);
    const pendingView = aFakeTrackerViewStateWith({
      matches: [],
      series: [],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo3",
        plannedMaps: [{ mode: "Slayer", map: "Live Fire" }],
        teams: [
          {
            id: 0,
            name: "Alpha",
            players: [{ discordId: null, discordName: "AlphaOne", gamertag: "AlphaTag", xboxId: null }],
          },
          {
            id: 1,
            name: "Beta",
            players: [{ discordId: null, discordName: "BetaOne", gamertag: "BetaTag", xboxId: null }],
          },
        ],
      },
    });

    const pendingModel = buildViewerRenderModel({ view: pendingView });
    expect(pendingModel.timeline).toHaveLength(1);
    expect(pendingModel.timeline[0]?.type).toBe("series");
    if (pendingModel.timeline[0]?.type === "series") {
      expect(pendingModel.timeline[0].series.matches).toHaveLength(0);
      expect(pendingModel.timeline[0].series.plannedMatches[0]?.played).toBe(false);
    }

    const activeSeriesView = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1" }), aFakeTrackerMatchSummaryWith({ matchId: "m2" })],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "series-live",
          title: "Alpha vs Beta",
          subtitle: "Bo3",
          matchIds: ["m1", "m2"],
        }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo3",
        plannedMaps: [{ mode: "Slayer", map: "Live Fire" }],
        teams: [
          {
            id: 0,
            name: "Alpha",
            players: [{ discordId: null, discordName: "AlphaOne", gamertag: "AlphaTag", xboxId: null }],
          },
          {
            id: 1,
            name: "Beta",
            players: [{ discordId: null, discordName: "BetaOne", gamertag: "BetaTag", xboxId: null }],
          },
        ],
      },
    });

    const activeModel = buildViewerRenderModel({ view: activeSeriesView });
    expect(activeModel.timeline).toHaveLength(1);
    expect(activeModel.timeline[0]?.type).toBe("series");
    if (activeModel.timeline[0]?.type === "series") {
      expect(activeModel.timeline[0].series.id).toBe("series-live");
      expect(activeModel.timeline[0].series.matches).toHaveLength(2);
      expect(activeModel.timeline[0].series.isActive).toBe(true);
      expect(activeModel.timeline[0].series.plannedMatches[0]?.played).toBe(true);
    }
  });

  it("renders active series row once the first linked match is available", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1" })],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "series-live",
          title: "Alpha vs Beta",
          subtitle: "Bo3",
          matchIds: ["m1"],
        }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo3",
        teams: [
          {
            id: 0,
            name: "Alpha",
            players: [{ discordId: null, discordName: "AlphaOne", gamertag: "AlphaTag", xboxId: null }],
          },
          {
            id: 1,
            name: "Beta",
            players: [{ discordId: null, discordName: "BetaOne", gamertag: "BetaTag", xboxId: null }],
          },
        ],
      },
    });

    const model = buildViewerRenderModel({ view });
    expect(model.timeline).toHaveLength(1);
    expect(model.timeline[0]?.type).toBe("series");
    if (model.timeline[0]?.type === "series") {
      expect(model.timeline[0].series.id).toBe("series-live");
      expect(model.timeline[0].series.matches.map((match) => match.matchId)).toEqual(["m1"]);
      expect(model.timeline[0].series.isActive).toBe(true);
    }
  });

  it("maps active series context teams onto the active series tab", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1" }), aFakeTrackerMatchSummaryWith({ matchId: "m2" })],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "series-1",
          title: "Alpha vs Beta",
          subtitle: "Bo3",
          matchIds: ["m1", "m2"],
        }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo3",
        teams: [
          {
            id: 0,
            name: "Alpha",
            players: [{ discordId: null, discordName: "A-Discord", gamertag: "A-Xbox", xboxId: null }],
          },
          {
            id: 1,
            name: "Beta",
            players: [{ discordId: null, discordName: null, gamertag: "B-Xbox", xboxId: null }],
          },
        ],
      },
    });

    const model = buildViewerRenderModel({ view });
    const seriesItem = model.timeline.find((item) => item.type === "series");

    expect(seriesItem?.type).toBe("series");
    if (seriesItem?.type === "series") {
      expect(seriesItem.series.teams).toHaveLength(2);
      expect(seriesItem.series.teams[0]?.name).toBe("Alpha");
      expect(seriesItem.series.teams[0]?.players[0]?.discordName).toBe("A-Discord");
      expect(seriesItem.series.teams[1]?.players[0]?.gamertag).toBe("B-Xbox");
    }
  });

  it("maps active series teams when active context subtitle is missing but title uniquely matches", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1" }), aFakeTrackerMatchSummaryWith({ matchId: "m2" })],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "series-1",
          title: "Alpha vs Beta",
          subtitle: "Bo3",
          matchIds: ["m1", "m2"],
        }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: null,
        teams: [
          {
            id: 0,
            name: "Alpha",
            players: [{ discordId: null, discordName: "A-Discord", gamertag: "A-Xbox", xboxId: null }],
          },
          {
            id: 1,
            name: "Beta",
            players: [{ discordId: null, discordName: null, gamertag: "B-Xbox", xboxId: null }],
          },
        ],
      },
    });

    const model = buildViewerRenderModel({ view });
    const seriesItem = model.timeline.find((item) => item.type === "series");

    expect(seriesItem?.type).toBe("series");
    if (seriesItem?.type === "series") {
      expect(seriesItem.series.isActive).toBe(true);
      expect(seriesItem.series.teams).toHaveLength(2);
      expect(seriesItem.series.teams[0]?.name).toBe("Alpha");
      expect(seriesItem.series.teams[1]?.name).toBe("Beta");
    }
  });

  it("maps guild icon url onto active series context and series timeline items", () => {
    const view = aFakeTrackerViewStateWith({
      matches: [aFakeTrackerMatchSummaryWith({ matchId: "m1" }), aFakeTrackerMatchSummaryWith({ matchId: "m2" })],
      series: [
        aFakeTrackerSeriesGroupWith({
          id: "series-1",
          title: "Alpha vs Beta",
          subtitle: "Bo3",
          guildIconUrl: "https://cdn.example.com/series-icon.png",
          matchIds: ["m1", "m2"],
        }),
      ],
      hasActiveSeries: true,
      activeSeriesContext: {
        title: "Alpha vs Beta",
        subtitle: "Bo3",
        guildIconUrl: "https://cdn.example.com/context-icon.png",
        teams: [],
      },
    });

    const model = buildViewerRenderModel({ view });
    const seriesItem = model.timeline.find((item) => item.type === "series");

    expect(model.activeSeriesContext?.guildIconUrl).toBe("https://cdn.example.com/context-icon.png");
    expect(seriesItem?.type).toBe("series");
    if (seriesItem?.type === "series") {
      expect(seriesItem.series.guildIconUrl).toBe("https://cdn.example.com/series-icon.png");
    }
  });
});

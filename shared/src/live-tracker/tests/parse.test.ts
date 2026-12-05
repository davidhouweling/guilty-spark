import { describe, expect, it } from "vitest";
import { sampleLiveTrackerStateMessage } from "../fakes/data";
import { tryParseLiveTrackerMessage } from "../parse";

describe("live tracker configured scores", () => {
  it("parses old, unavailable and configured snapshots", () => {
    const old = sampleLiveTrackerStateMessage;
    expect(tryParseLiveTrackerMessage(JSON.stringify(old))?.data.configuredScores).toBeUndefined();
    expect(
      tryParseLiveTrackerMessage(JSON.stringify({ ...old, data: { ...old.data, configuredScores: null } }))?.data
        .configuredScores,
    ).toBeNull();
    const configuredScores = {
      seriesScore: [2, 0],
      matches: { match: { gameScore: [40, 50], gameSubScore: [2, 1] } },
    };
    expect(
      tryParseLiveTrackerMessage(JSON.stringify({ ...old, data: { ...old.data, configuredScores } }))?.data
        .configuredScores,
    ).toEqual(configuredScores);
  });

  it("rejects malformed or labelled projection scores", () => {
    const old = sampleLiveTrackerStateMessage;
    for (const seriesScore of [["Team 1 2", "Team 2 0"], [2], [2, 0, 1]]) {
      expect(
        tryParseLiveTrackerMessage(
          JSON.stringify({ ...old, data: { ...old.data, configuredScores: { seriesScore, matches: {} } } }),
        ),
      ).toBeNull();
    }
  });
});

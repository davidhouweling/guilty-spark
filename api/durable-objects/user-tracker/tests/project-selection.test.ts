import { describe, expect, it } from "vitest";
import { aDirectoryWith, aTrackerWith } from "@guilty-spark/shared/contracts/individual-tracker/fakes/follow.fake";
import { projectSelection } from "../project-selection";

describe("projectSelection", () => {
  it("uses the validated player choice instead of legacy live flags", () => {
    const directory = aDirectoryWith();
    const result = projectSelection(directory, {
      type: "user",
      run: { userId: "owner", trackerId: "tracker-2", runId: "run-2" },
    });

    expect(result.liveTrackerId).toBe("tracker-2");
    expect(result.trackers.map((tracker) => tracker.isLive)).toEqual([false, true]);
    expect(directory.trackers.map((tracker) => tracker.isLive)).toEqual([true, false]);
    expect(result.streamerSettings).toEqual(directory.streamerSettings);
  });

  it("uses the first active player for display without marking it explicitly live", () => {
    const directory = aDirectoryWith({
      trackers: [
        aTrackerWith({ trackerId: "paused", status: "paused", isLive: true }),
        aTrackerWith({ trackerId: "default" }),
        aTrackerWith({ trackerId: "restarted", isLive: true }),
      ],
      liveTrackerId: "restarted",
    });
    const result = projectSelection(directory, null);

    expect(result.liveTrackerId).toBe("default");
    expect(result.trackers.map((tracker) => tracker.isLive)).toEqual([false, false, false]);
  });

  it("retains a terminal source choice over active players", () => {
    const directory = aDirectoryWith({
      trackers: [
        aTrackerWith({ trackerId: "player", isLive: true }),
        aTrackerWith({ type: "neatqueue", trackerId: "source", status: "stopped", gamertag: null }),
      ],
    });
    const result = projectSelection(directory, { type: "neatqueue", trackerId: "source" });

    expect(result.liveTrackerId).toBe("source");
    expect(result.trackers.map((tracker) => tracker.isLive)).toEqual([false, true]);
  });

  it("does not replace a selected source with a player if its entry is absent", () => {
    const result = projectSelection(aDirectoryWith(), { type: "neatqueue", trackerId: "source" });

    expect(result.liveTrackerId).toBe("source");
    expect(result.trackers.map((tracker) => tracker.isLive)).toEqual([false, false]);
  });

  it("does not mistake another tracker type or a stopped player for the selected player", () => {
    const directory = aDirectoryWith({
      trackers: [
        aTrackerWith({ type: "neatqueue", trackerId: "selected", gamertag: null, isLive: true }),
        aTrackerWith({ trackerId: "selected", status: "stopped" }),
        aTrackerWith({ trackerId: "default" }),
      ],
    });
    const result = projectSelection(directory, {
      type: "user",
      run: { userId: "owner", trackerId: "selected", runId: "run" },
    });

    expect(result.liveTrackerId).toBe("default");
    expect(result.trackers.map((tracker) => tracker.isLive)).toEqual([false, false, false]);
  });

  it("returns no display tracker when no active player or selected source is available", () => {
    const result = projectSelection(
      aDirectoryWith({ trackers: [aTrackerWith({ status: "paused", isLive: true })] }),
      null,
    );

    expect(result.liveTrackerId).toBeNull();
    expect(result.trackers[0]?.isLive).toBe(false);
  });
});

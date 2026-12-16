import { describe, expect, it } from "vitest";
import type { TrackerDirectory } from "@guilty-spark/shared/contracts/individual-tracker/follow";
import { aDirectoryWith, aTrackerWith } from "@guilty-spark/shared/contracts/individual-tracker/fakes/follow.fake";
import { ComponentLoaderStatus } from "../../../component-loader/component-loader";
import { FollowLiveOverlayPresenter } from "../follow-live-overlay-presenter";

describe("FollowLiveOverlayPresenter", () => {
  it("falls back to an isLive tracker when liveTrackerId does not match", () => {
    const directory: TrackerDirectory = aDirectoryWith({
      trackers: [
        aTrackerWith({ trackerId: "tracker-1", gamertag: "Spartan One", isLive: false }),
        aTrackerWith({ trackerId: "tracker-2", gamertag: "Spartan Two", isLive: true }),
      ],
      liveTrackerId: "tracker-missing",
    });
    const presenter = new FollowLiveOverlayPresenter();

    const overlay = presenter.present({
      gamertag: "Streamer",
      directory,
      directoryStatus: "connected",
    });

    expect(overlay.liveTrackerId).toBe("tracker-2");
    expect(overlay.liveTrackerView?.trackerId).toBe("tracker-2");
    expect(overlay.loadStatus).toBe(ComponentLoaderStatus.LOADED);
    expect(overlay.connectionHealth).toBe("healthy");
    expect(overlay.title).toBe("Streamer: Spartan Two overlay - Guilty Spark");
  });

  it("returns non-live overlay title when there is no live tracker", () => {
    const directory: TrackerDirectory = aDirectoryWith({
      trackers: [aTrackerWith({ trackerId: "tracker-1", gamertag: "Spartan One", isLive: false })],
      liveTrackerId: null,
    });
    const presenter = new FollowLiveOverlayPresenter();

    const overlay = presenter.present({
      gamertag: "Streamer",
      directory,
      directoryStatus: "connected",
    });

    expect(overlay.loadStatus).toBe(ComponentLoaderStatus.LOADED);
    expect(overlay.connectionHealth).toBe("healthy");
    expect(overlay.title).toBe("Streamer overlay - Guilty Spark");
  });

  it("uses the display name for a live tracker without a gamertag", () => {
    const directory: TrackerDirectory = aDirectoryWith({
      trackers: [
        aTrackerWith({ trackerId: "tracker-1", displayName: "NeatQueue series", gamertag: null, isLive: true }),
      ],
      liveTrackerId: "tracker-1",
    });
    const presenter = new FollowLiveOverlayPresenter();

    const overlay = presenter.present({
      gamertag: "Streamer",
      directory,
      directoryStatus: "connected",
    });

    expect(overlay.title).toBe("Streamer: NeatQueue series overlay - Guilty Spark");
  });

  it("keeps overlay in loading state instead of error when no directory data exists", () => {
    const presenter = new FollowLiveOverlayPresenter();

    const overlay = presenter.present({
      gamertag: "Streamer",
      directory: null,
      directoryStatus: "error",
    });

    expect(overlay.loadStatus).toBe(ComponentLoaderStatus.LOADING);
    expect(overlay.connectionHealth).toBe("degraded");
  });

  it("keeps connection health healthy while connecting", () => {
    const presenter = new FollowLiveOverlayPresenter();

    const overlay = presenter.present({
      gamertag: "Streamer",
      directory: null,
      directoryStatus: "connecting",
    });

    expect(overlay.connectionHealth).toBe("healthy");
  });
});

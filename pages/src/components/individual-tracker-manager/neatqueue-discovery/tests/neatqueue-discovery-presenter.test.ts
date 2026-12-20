import { describe, expect, it, vi } from "vitest";
import type { ActiveSeriesSummary } from "@guilty-spark/shared/contracts/neatqueue/active-series";
import { waitFor } from "@testing-library/react";
import {
  aFakeActiveSeriesSummaryWith,
  aFakeIndividualTrackerServiceWith,
  aFakeNeatQueueTrackerWith,
} from "../../../../services/individual-tracker/fakes/individual-tracker.fake";
import { NeatQueueDiscoveryPresenter } from "../neatqueue-discovery-presenter";
import { NeatQueueDiscoveryStore } from "../neatqueue-discovery-store";

function createHarness(options?: {
  readonly activeSeries?: readonly ActiveSeriesSummary[];
  readonly trackers?: ReturnType<typeof aFakeNeatQueueTrackerWith>[];
}): {
  readonly presenter: NeatQueueDiscoveryPresenter;
  readonly service: ReturnType<typeof aFakeIndividualTrackerServiceWith>;
  readonly onFollowed: () => Promise<void>;
} {
  const service = aFakeIndividualTrackerServiceWith({
    ...(options?.activeSeries != null ? { activeSeries: options.activeSeries } : {}),
    ...(options?.trackers != null ? { trackers: options.trackers } : {}),
  });
  const onFollowed = vi.fn<() => Promise<void>>(async () => Promise.resolve());
  const presenter = new NeatQueueDiscoveryPresenter({
    individualTrackerService: service,
    onFollowed,
    store: new NeatQueueDiscoveryStore(),
  });
  presenter.start();
  return { presenter, service, onFollowed };
}

function createDeferredValue<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = (): never => {
    throw new Error("Deferred promise was not initialized");
  };
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

describe("NeatQueueDiscoveryPresenter", () => {
  it("lists cross-server series, follows one, and prevents repeats", async () => {
    const series = aFakeActiveSeriesSummaryWith({
      guildId: "guild-2",
      queueNumber: 8,
      title: "Finals",
      trackerStartedAt: "2100-02-03T04:05:06.000Z",
    });
    const { presenter, service, onFollowed } = createHarness({ activeSeries: [series] });
    const followSpy = vi.spyOn(service, "followNeatQueueSeries");
    presenter.open();

    await waitFor(() => {
      expect(presenter.getSnapshot().series).toEqual([expect.objectContaining({ title: "Finals", isFollowed: false })]);
    });
    const [listedSeries] = presenter.getSnapshot().series;
    presenter.follow(listedSeries);
    await waitFor(() => {
      expect(presenter.getSnapshot().series[0]?.isFollowed).toBe(true);
    });
    presenter.follow(listedSeries);

    expect(followSpy).toHaveBeenCalledTimes(1);
    expect(followSpy).toHaveBeenCalledWith({
      guildId: "guild-2",
      queueNumber: 8,
      trackerStartedAt: "2100-02-03T04:05:06.000Z",
    });
    expect(onFollowed).toHaveBeenCalledOnce();
    expect(presenter.getSnapshot().successMessage).toBe("Now following Finals.");
    presenter.dispose();
  });

  it("marks already-followed series and presents an empty discovery result", async () => {
    const series = aFakeActiveSeriesSummaryWith();
    const tracker = aFakeNeatQueueTrackerWith({
      source: {
        guildId: series.guildId,
        queueNumber: series.queueNumber,
        startedAt: series.trackerStartedAt,
      },
    });
    const { presenter, service } = createHarness({ activeSeries: [series], trackers: [tracker] });
    const followSpy = vi.spyOn(service, "followNeatQueueSeries");
    presenter.open();
    await waitFor(() => {
      expect(presenter.getSnapshot().series[0]?.isFollowed).toBe(true);
    });

    const [alreadyFollowed] = presenter.getSnapshot().series;
    presenter.follow(alreadyFollowed);
    expect(followSpy).not.toHaveBeenCalled();

    vi.spyOn(service, "listActiveNeatQueueSeries").mockResolvedValue([]);
    presenter.refresh();
    await waitFor(() => {
      expect(presenter.getSnapshot()).toMatchObject({ isLoading: false, series: [] });
    });
    presenter.dispose();
  });

  it("surfaces follow failures without refreshing the manager", async () => {
    const { presenter, service, onFollowed } = createHarness();
    vi.spyOn(service, "followNeatQueueSeries").mockRejectedValue(new Error("Follow unavailable"));
    presenter.open();
    await waitFor(() => {
      expect(presenter.getSnapshot().series).toHaveLength(1);
    });

    const [series] = presenter.getSnapshot().series;
    presenter.follow(series);

    await waitFor(() => {
      expect(presenter.getSnapshot().errorMessage).toBe("Follow unavailable");
    });
    expect(presenter.getSnapshot().busySeriesKey).toBeNull();
    expect(presenter.getSnapshot().series[0]?.isFollowed).toBe(false);
    expect(onFollowed).not.toHaveBeenCalled();
    presenter.dispose();
  });

  it("surfaces discovery errors and ignores stale results after closing", async () => {
    const { presenter, service } = createHarness();
    vi.spyOn(service, "listActiveNeatQueueSeries").mockRejectedValueOnce(new Error("Discovery unavailable"));
    presenter.open();
    await waitFor(() => {
      expect(presenter.getSnapshot().errorMessage).toBe("Discovery unavailable");
    });

    const deferred = createDeferredValue<readonly ActiveSeriesSummary[]>();
    const discoverySpy = vi.spyOn(service, "listActiveNeatQueueSeries").mockReturnValue(deferred.promise);
    presenter.refresh();
    await waitFor(() => {
      expect(discoverySpy).toHaveBeenCalled();
    });
    presenter.close();
    deferred.resolve([aFakeActiveSeriesSummaryWith()]);
    await deferred.promise;

    expect(presenter.getSnapshot().isOpen).toBe(false);
    expect(presenter.getSnapshot().series).toEqual([]);
    presenter.dispose();
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Tracker, TrackerState } from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import type { TrackerLiveView } from "@guilty-spark/shared/contracts/individual-tracker/view";
import { act, waitFor } from "@testing-library/react";
import type { FakeIndividualTrackerService } from "../../../../services/individual-tracker/fakes/individual-tracker.fake";
import {
  aFakeTrackerWith,
  aFakeNeatQueueTrackerWith,
  aFakeIndividualTrackerServiceWith,
} from "../../../../services/individual-tracker/fakes/individual-tracker.fake";
import {
  aFakeTrackerLiveViewWith,
  aFakeIndividualTrackerViewServiceWith,
  aFakeTrackerViewStateWith,
} from "../../../../services/individual-tracker/fakes/view.fake";
import type { IndividualTrackerViewService } from "../../../../services/individual-tracker/view-types";
import { LiveTrackersPresenter } from "../live-trackers-presenter";
import { LiveTrackersStore } from "../live-trackers-store";

function aFakeTrackerState(opts: {
  trackerId: string;
  gamertag: string;
  status: Tracker["status"];
  isLive?: boolean;
  hasActiveSeries?: boolean;
}): TrackerState {
  return {
    userId: "u1",
    trackerId: opts.trackerId,
    xuid: "xuid-1",
    gamertag: opts.gamertag,
    status: opts.status,
    startTime: "2026-01-01T00:00:00.000Z",
    lastUpdateTime: "2026-01-01T00:00:00.000Z",
    idleTimeoutHours: 1,
    hasActiveSeries: opts.hasActiveSeries ?? false,
  };
}

function createDeferredPromise(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

interface Harness {
  service: FakeIndividualTrackerService;
  viewService: IndividualTrackerViewService;
  store: LiveTrackersStore;
  presenter: LiveTrackersPresenter;
  navigateTo: (url: string) => void;
  confirmDelete: (message: string) => boolean;
}

function aHarness(opts: {
  trackers?: Tracker[];
  xboxGamertag?: string | null;
  xboxXuid?: string | null;
  confirmDelete?: (message: string) => boolean;
}): Harness {
  const service = aFakeIndividualTrackerServiceWith({ trackers: opts.trackers });
  const viewService = aFakeIndividualTrackerViewServiceWith({
    view: aFakeTrackerViewStateWith({
      activeSeriesContext: {
        title: "Queue final",
        subtitle: "Best of 5",
        teams: [
          { id: 1, name: "Team Alpha", players: [], color: "mint" },
          { id: 2, name: "Team Beta", players: [] },
        ],
      },
    }),
  });
  const store = new LiveTrackersStore();
  const navigateTo = vi.fn<(url: string) => void>();
  const confirmDelete = opts.confirmDelete ?? ((): boolean => true);
  const presenter = new LiveTrackersPresenter({
    individualTrackerService: service,
    individualTrackerViewService: viewService,
    store,
    navigateTo,
    confirmDelete,
  });
  return { service, viewService, store, presenter, navigateTo, confirmDelete };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("LiveTrackersPresenter", () => {
  it("lists a NeatQueue tracker without treating it as the linked player", async () => {
    const source = aFakeNeatQueueTrackerWith({ title: "Chief", isLive: true });
    const { presenter } = aHarness({ trackers: [source], xboxGamertag: "Chief", xboxXuid: "xuid-1" });
    presenter.start();
    presenter.setSessionContext("u1", "Chief", "xuid-1");
    await presenter.refresh();

    const items = presenter.getTrackerItems();
    expect(items).toMatchObject([
      { type: "user", trackerId: null, label: "Chief", status: "not-started", isPinned: true },
      { type: "neatqueue", trackerId: "neatqueue-tracker", label: "Chief", status: "active", isLive: true },
    ]);
    const [, sourceItem] = items;
    const actions = presenter.getActions(sourceItem).map((action) => action.label);
    expect(actions).not.toContain("Match selection");
    expect(actions).not.toContain("Edit series");
    expect(actions).not.toContain("End series");
    presenter.dispose();
  });

  it("selects and removes followed sources through source-specific actions", async () => {
    const source = aFakeNeatQueueTrackerWith({ trackerId: "source-1", title: "Finals", isLive: false });
    const player = aFakeTrackerWith({ trackerId: "player-1", isLive: true });
    const { presenter, service } = aHarness({ trackers: [player, source] });
    const selectSpy = vi.spyOn(service, "selectNeatQueueSource");
    const removeSpy = vi.spyOn(service, "removeNeatQueueSource");
    const playerSelectSpy = vi.spyOn(service, "selectActive");
    const deleteSpy = vi.spyOn(service, "deleteTracker");

    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();
    const sourceItem = presenter.getTrackerItems().find((item) => item.type === "neatqueue");
    expect(sourceItem).toBeDefined();
    if (sourceItem == null) {
      return;
    }

    const actions = presenter.getActions(sourceItem);
    expect(actions.map((action) => action.label)).not.toContain("Stop tracker");
    actions.find((action) => action.label === "Set as live")?.onClick();
    await waitFor(() => {
      expect(selectSpy).toHaveBeenCalledWith("source-1");
    });
    expect(playerSelectSpy).not.toHaveBeenCalled();

    const refreshedSource = presenter.getTrackerItems().find((item) => item.type === "neatqueue");
    expect(refreshedSource?.isLive).toBe(true);
    const removeAction = presenter.getActions(sourceItem).find((action) => action.label === "Remove source");
    removeAction?.onClick();
    await waitFor(() => {
      expect(removeSpy).toHaveBeenCalledWith("source-1");
    });
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(presenter.getTrackerItems()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ trackerId: "source-1" })]),
    );
    presenter.dispose();
  });

  it("does not remove a followed source when removal is cancelled", async () => {
    const source = aFakeNeatQueueTrackerWith({ trackerId: "source-1", title: "Finals" });
    const confirmDelete = vi.fn<(message: string) => boolean>(() => false);
    const { presenter, service } = aHarness({ trackers: [source], confirmDelete });
    const removeSpy = vi.spyOn(service, "removeNeatQueueSource");
    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();

    const sourceItem = presenter.getTrackerItems().find((item) => item.type === "neatqueue");
    expect(sourceItem).toBeDefined();
    if (sourceItem != null) {
      presenter
        .getActions(sourceItem)
        .find((action) => action.label === "Remove source")
        ?.onClick();
    }

    expect(confirmDelete).toHaveBeenCalledWith("Remove Finals from your trackers? This cannot be undone.");
    expect(removeSpy).not.toHaveBeenCalled();
    presenter.dispose();
  });

  it("edits and resets only selected NeatQueue presentation overrides", async () => {
    const source = aFakeNeatQueueTrackerWith({ isLive: true });
    const { presenter, service, viewService } = aHarness({ trackers: [source] });
    const getViewSpy = vi.spyOn(viewService, "getView");
    const editSeriesSpy = vi.spyOn(service, "editSeries");

    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();

    const [item] = presenter.getTrackerItems();
    const customizeAction = presenter.getActions(item).find((action) => action.label === "Customize presentation");
    expect(customizeAction).toBeDefined();
    customizeAction?.onClick();

    await waitFor(() => {
      expect(getViewSpy).toHaveBeenCalledWith("neatqueue-tracker");
      expect(presenter.getSnapshot().neatQueuePresentationDialogState).toMatchObject({
        title: "Queue final",
        subtitle: "Best of 5",
        teams: [
          { id: 1, name: "Team Alpha" },
          { id: 2, name: "Team Beta" },
        ],
      });
    });

    presenter.resetNeatQueueTitle();
    presenter.resetNeatQueueSubtitle();
    presenter.resetNeatQueueTeamName(1);
    presenter.updateNeatQueueTeamName(2, "Custom team");
    presenter.updateNeatQueueTeamColor(1, null);
    presenter.updateNeatQueueTeamColor(2, "jade");
    presenter.saveNeatQueuePresentation();

    await waitFor(() => {
      expect(editSeriesSpy).toHaveBeenCalledWith("neatqueue-tracker", {
        titleOverride: null,
        subtitleOverride: null,
        teamNames: [
          { id: 1, name: null },
          { id: 2, name: "Custom team" },
        ],
        teamColors: [
          { id: 1, color: null },
          { id: 2, color: "jade" },
        ],
      });
    });
    await waitFor(() => {
      expect(presenter.getSnapshot().neatQueuePresentationDialogState).toBeNull();
    });
    presenter.dispose();
  });

  it.each(["title", "subtitle"] as const)("sends only an edited %s and omits reverted edits", async (field) => {
    const { presenter, service } = aHarness({});
    const edit = vi.spyOn(service, "editSeries");
    presenter.openNeatQueuePresentationDialog("source", "Queue");
    await waitFor(() => {
      expect(presenter.getNeatQueuePresentationDialog()?.isLoading).toBe(false);
    });
    const update =
      field === "title"
        ? presenter.updateNeatQueueTitle.bind(presenter)
        : presenter.updateNeatQueueSubtitle.bind(presenter);
    const initial = field === "title" ? "Queue final" : "Best of 5";
    update("Changed");
    expect(presenter.getNeatQueuePresentationDialog()?.canSave).toBe(true);
    update(initial);
    expect(presenter.getNeatQueuePresentationDialog()?.canSave).toBe(false);
    presenter.saveNeatQueuePresentation();
    expect(edit).not.toHaveBeenCalled();
    update("Changed");
    presenter.saveNeatQueuePresentation();
    await waitFor(() => {
      expect(edit).toHaveBeenCalledExactlyOnceWith("source", { [`${field}Override`]: "Changed" });
    });
    presenter.dispose();
  });

  it("enables saving color-only changes and omits reverted colors", async () => {
    const { presenter, service } = aHarness({});
    const edit = vi.spyOn(service, "editSeries");
    presenter.openNeatQueuePresentationDialog("source", "Queue");
    await waitFor(() => {
      expect(presenter.getNeatQueuePresentationDialog()?.isLoading).toBe(false);
    });
    presenter.updateNeatQueueTeamColor(1, null);
    expect(presenter.getNeatQueuePresentationDialog()?.canSave).toBe(true);
    presenter.updateNeatQueueTeamColor(1, "mint");
    expect(presenter.getNeatQueuePresentationDialog()?.canSave).toBe(false);
    presenter.saveNeatQueuePresentation();
    expect(edit).not.toHaveBeenCalled();
    presenter.updateNeatQueueTeamColor(2, "jade");
    presenter.saveNeatQueuePresentation();
    await waitFor(() => {
      expect(edit).toHaveBeenCalledExactlyOnceWith("source", { teamColors: [{ id: 2, color: "jade" }] });
    });
    presenter.dispose();
  });

  it("ignores an earlier load after closing and reopening the dialog", async () => {
    const { presenter, viewService } = aHarness({});
    const first = createDeferredPromise();
    vi.spyOn(viewService, "getView").mockImplementationOnce(async () => {
      await first.promise;
      return {
        view: aFakeTrackerViewStateWith({ activeSeriesContext: { title: "Stale", subtitle: null, teams: [] } }),
      };
    });
    presenter.openNeatQueuePresentationDialog("old", "Old");
    presenter.closeNeatQueuePresentationDialog();
    presenter.openNeatQueuePresentationDialog("new", "New");
    await waitFor(() => {
      expect(presenter.getNeatQueuePresentationDialog()?.title).toBe("Queue final");
    });
    await act(async () => {
      first.resolve();
      await first.promise;
    });
    expect(presenter.getNeatQueuePresentationDialog()).toMatchObject({ trackerLabel: "New", title: "Queue final" });
    presenter.dispose();
  });

  it.each(["close", "reset", "dispose"] as const)("ignores a failed load after %s", async (action) => {
    const { presenter, viewService } = aHarness({});
    const pending = createDeferredPromise();
    vi.spyOn(viewService, "getView").mockImplementationOnce(async () => {
      await pending.promise;
      throw new Error("Stale failure");
    });
    presenter.openNeatQueuePresentationDialog("source", "Queue");
    if (action === "close") {
      presenter.closeNeatQueuePresentationDialog();
    }
    if (action === "reset") {
      presenter.resetForUnauthenticated();
    }
    if (action === "dispose") {
      presenter.dispose();
    }
    const before = presenter.getSnapshot().neatQueuePresentationDialogState;
    await act(async () => {
      pending.resolve();
      await pending.promise;
    });
    expect(presenter.getSnapshot().neatQueuePresentationDialogState).toEqual(before);
    presenter.dispose();
  });

  it.each(["resolve", "reject"] as const)("ignores an old save that may %s after reset and reopen", async (outcome) => {
    const { presenter, service } = aHarness({});
    const pending = createDeferredPromise();
    vi.spyOn(service, "editSeries").mockImplementationOnce(async () => {
      await pending.promise;
      if (outcome === "reject") {
        throw new Error("Stale save error");
      }
    });
    presenter.openNeatQueuePresentationDialog("source", "Queue");
    await waitFor(() => {
      expect(presenter.getNeatQueuePresentationDialog()?.isLoading).toBe(false);
    });
    presenter.updateNeatQueueTitle("Old edit");
    presenter.saveNeatQueuePresentation();
    presenter.resetForUnauthenticated();
    presenter.openNeatQueuePresentationDialog("source", "Queue");
    await waitFor(() => {
      expect(presenter.getNeatQueuePresentationDialog()?.isLoading).toBe(false);
    });
    presenter.updateNeatQueueTitle("New edit");
    await act(async () => {
      pending.resolve();
      await pending.promise;
    });
    expect(presenter.getNeatQueuePresentationDialog()).toMatchObject({
      title: "New edit",
      canSave: true,
      isSaving: false,
      errorMessage: null,
    });
    presenter.dispose();
  });

  it("refresh populates trackerItems from the service tracker list", async () => {
    const tracker = aFakeTrackerWith({
      trackerId: "t1",
      gamertag: "Chief",
      status: "active",
      isLive: true,
      state: aFakeTrackerState({ trackerId: "t1", gamertag: "Chief", status: "active" }),
    });
    const { presenter } = aHarness({ trackers: [tracker], xboxGamertag: null });

    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();

    const items = presenter.getTrackerItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: "user", trackerId: "t1", label: "Chief", status: "active" });

    presenter.dispose();
  });

  it("getTrackerItems pins the current user's tracker and marks live correctly", async () => {
    const pinnedTracker = aFakeTrackerWith({
      trackerId: "t1",
      gamertag: "Chief",
      xuid: "xuid-1",
      status: "paused",
      isLive: false,
      state: aFakeTrackerState({ trackerId: "t1", gamertag: "Chief", status: "paused" }),
    });
    const liveTracker = aFakeTrackerWith({
      trackerId: "t2",
      gamertag: "Other",
      status: "active",
      isLive: true,
      state: aFakeTrackerState({ trackerId: "t2", gamertag: "Other", status: "active" }),
    });
    const { presenter } = aHarness({ trackers: [pinnedTracker, liveTracker], xboxGamertag: "Chief" });

    presenter.start();
    presenter.setSessionContext("u1", "Chief", "xuid-1");
    await presenter.refresh();

    const items = presenter.getTrackerItems();
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      trackerId: "t1",
      label: "Chief",
      status: "paused",
      isLive: false,
      isPinned: true,
    });
    expect(items[1]).toMatchObject({
      trackerId: "t2",
      label: "Other",
      status: "active",
      isLive: true,
      isPinned: false,
    });

    presenter.dispose();
  });

  it("getActions returns correct actions for an active tracker with no series", async () => {
    const tracker = aFakeTrackerWith({
      trackerId: "t1",
      gamertag: "Chief",
      status: "active",
      isLive: true,
      state: aFakeTrackerState({ trackerId: "t1", gamertag: "Chief", status: "active" }),
    });
    const { presenter } = aHarness({ trackers: [tracker] });

    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();

    const items = presenter.getTrackerItems();
    expect(items).toHaveLength(1);

    const actionLabels = presenter.getActions(items[0]).map((a) => a.label);
    expect(actionLabels).not.toContain("Pause");
    expect(actionLabels).toContain("Stop tracker");
    expect(actionLabels).not.toContain("End series");
    expect(actionLabels).toContain("Match selection");
    expect(actionLabels).toContain("Start series");
    expect(actionLabels).not.toContain("Resume");
    expect(actionLabels).not.toContain("Start tracker");

    presenter.dispose();
  });

  it("refreshTracker action calls service and toggles busy state", async () => {
    const tracker = aFakeTrackerWith({
      trackerId: "t1",
      gamertag: "Chief",
      status: "active",
      isLive: true,
      state: aFakeTrackerState({ trackerId: "t1", gamertag: "Chief", status: "active" }),
    });
    const { presenter, service } = aHarness({ trackers: [tracker] });
    const deferred = createDeferredPromise();
    const refreshTrackerSpy = vi.spyOn(service, "refreshTracker").mockImplementation(async () => deferred.promise);

    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();

    const [item] = presenter.getTrackerItems();
    expect(item).toBeDefined();
    const refreshAction = presenter.getActions(item).find((a) => a.label === "Refresh");
    expect(refreshAction).toBeDefined();
    if (refreshAction == null) {
      return;
    }

    refreshAction.onClick();

    expect(presenter.getSnapshot().busy).toBe(true);
    expect(presenter.getSnapshot().errorMessage).toBeNull();

    deferred.resolve();
    await waitFor(() => {
      expect(refreshTrackerSpy).toHaveBeenCalledWith("t1");
      expect(presenter.getSnapshot().busy).toBe(false);
    });
    expect(presenter.getSnapshot().errorMessage).toBeNull();

    presenter.dispose();
  });

  it("getActions includes End series but not Start series when tracker has an active series", async () => {
    const tracker = aFakeTrackerWith({
      trackerId: "t1",
      gamertag: "Chief",
      status: "active",
      isLive: true,
      state: aFakeTrackerState({ trackerId: "t1", gamertag: "Chief", status: "active", hasActiveSeries: true }),
    });
    const { presenter } = aHarness({ trackers: [tracker] });

    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();

    const items = presenter.getTrackerItems();
    const actionLabels = presenter.getActions(items[0]).map((a) => a.label);
    expect(actionLabels).toContain("End series");
    expect(actionLabels).not.toContain("Start series");

    presenter.dispose();
  });

  it("openAddDialog sets isAddDialogOpen to true; closeAddDialog clears it", () => {
    const { presenter } = aHarness({});

    presenter.start();
    expect(presenter.getSnapshot().isAddDialogOpen).toBe(false);

    presenter.openAddDialog();
    expect(presenter.getSnapshot().isAddDialogOpen).toBe(true);

    presenter.closeAddDialog();
    expect(presenter.getSnapshot().isAddDialogOpen).toBe(false);

    presenter.dispose();
  });

  it("Match selection action opens matchSelectionDialogState for active tracker with known xuid", async () => {
    const tracker = aFakeTrackerWith({
      trackerId: "t1",
      gamertag: "Chief",
      status: "active",
      isLive: true,
      state: aFakeTrackerState({ trackerId: "t1", gamertag: "Chief", status: "active" }),
    });
    const { presenter } = aHarness({ trackers: [tracker] });

    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();

    const [item] = presenter.getTrackerItems();
    expect(item).toBeDefined();

    const gameSelectionAction = presenter.getActions(item).find((a) => a.label === "Match selection");
    expect(gameSelectionAction).toBeDefined();
    if (gameSelectionAction == null) {
      return;
    }

    gameSelectionAction.onClick();

    const { matchSelectionDialogState } = presenter.getSnapshot();
    expect(matchSelectionDialogState).not.toBeNull();
    expect(matchSelectionDialogState?.trackerId).toBe("t1");
    expect(matchSelectionDialogState?.trackerLabel).toBe("Chief");
    expect(matchSelectionDialogState?.xuid).toBe("xuid-1");

    presenter.closeMatchSelectionDialog();
    expect(presenter.getSnapshot().matchSelectionDialogState).toBeNull();

    presenter.dispose();
  });

  it("Match selection action preserves live series title/subtitle metadata", async () => {
    const tracker = aFakeTrackerWith({
      trackerId: "t1",
      gamertag: "Chief",
      status: "active",
      isLive: true,
      state: aFakeTrackerState({ trackerId: "t1", gamertag: "Chief", status: "active" }),
    });
    const { presenter } = aHarness({ trackers: [tracker] });

    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();

    const liveView: TrackerLiveView = {
      trackerId: "t1",
      displayName: "Chief",
      gamertag: "Chief",
      status: "active",
      matches: [
        {
          matchId: "m1",
          startTime: "2026-01-01T00:00:00.000Z",
          endTime: "2026-01-01T00:10:00.000Z",
          mapAssetId: "map-a",
          mapVersionId: "map-v1",
          mapName: "Aquarius",
          modeAssetId: "mode-a",
          gameVariantCategory: 6,
          outcome: "Win",
          score: "50-40",
          teamCount: 2,
          killsDeathsAssistsKda: "10:7:4 (1.62)",
          damageDealtTakenRatio: "4,200:3,900 (1.08)",
          isMatchmaking: false,
        },
      ],
      series: [
        {
          id: "series-1",
          matchIds: ["m1"],
          score: "1-0",
          title: "Semifinals",
          subtitle: "Best of 3",
        },
      ],
      lastUpdateTime: "2026-01-01T00:11:00.000Z",
      lastMatchDiscoveredAt: null,
      hasActiveSeries: false,
      hasRecentCompletedSeries: true,
    };

    (presenter as unknown as { activeLiveView: TrackerLiveView | null }).activeLiveView = liveView;

    const [item] = presenter.getTrackerItems();
    const gameSelectionAction = presenter.getActions(item).find((a) => a.label === "Match selection");
    expect(gameSelectionAction).toBeDefined();
    if (gameSelectionAction == null) {
      return;
    }

    gameSelectionAction.onClick();

    expect(presenter.getSnapshot().matchSelectionDialogState?.initialSeriesGroups).toEqual([
      {
        matchIds: ["m1"],
        titleOverride: "Semifinals",
        subtitleOverride: "Best of 3",
      },
    ]);

    presenter.dispose();
  });

  it("Match selection action does not create overrides for default series labels", async () => {
    const tracker = aFakeTrackerWith({
      trackerId: "t1",
      gamertag: "Chief",
      status: "active",
      isLive: true,
      state: aFakeTrackerState({ trackerId: "t1", gamertag: "Chief", status: "active" }),
    });
    const { presenter } = aHarness({ trackers: [tracker] });

    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();

    const liveView: TrackerLiveView = {
      trackerId: "t1",
      displayName: "Chief",
      gamertag: "Chief",
      status: "active",
      matches: [
        {
          matchId: "m1",
          startTime: "2026-01-01T00:00:00.000Z",
          endTime: "2026-01-01T00:10:00.000Z",
          mapAssetId: "map-a",
          mapVersionId: "map-v1",
          mapName: "Aquarius",
          modeAssetId: "mode-a",
          gameVariantCategory: 6,
          outcome: "Win",
          score: "50-40",
          teamCount: 2,
          killsDeathsAssistsKda: "10:7:4 (1.62)",
          damageDealtTakenRatio: "4,200:3,900 (1.08)",
          isMatchmaking: false,
        },
      ],
      series: [
        {
          id: "series-1",
          matchIds: ["m1"],
          score: "1-0",
          title: "Eagle vs Cobra",
          subtitle: "Best of 1",
        },
      ],
      lastUpdateTime: "2026-01-01T00:11:00.000Z",
      lastMatchDiscoveredAt: null,
      hasActiveSeries: false,
      hasRecentCompletedSeries: true,
    };

    (presenter as unknown as { activeLiveView: TrackerLiveView | null }).activeLiveView = liveView;

    const [item] = presenter.getTrackerItems();
    const gameSelectionAction = presenter.getActions(item).find((a) => a.label === "Match selection");
    expect(gameSelectionAction).toBeDefined();
    if (gameSelectionAction == null) {
      return;
    }

    gameSelectionAction.onClick();

    expect(presenter.getSnapshot().matchSelectionDialogState?.initialSeriesGroups).toEqual([
      {
        matchIds: ["m1"],
        titleOverride: null,
        subtitleOverride: null,
      },
    ]);

    presenter.dispose();
  });

  it("Start series action opens manualSeriesDialogState for active tracker", async () => {
    const tracker = aFakeTrackerWith({
      trackerId: "t1",
      gamertag: "Chief",
      status: "active",
      isLive: true,
      state: aFakeTrackerState({ trackerId: "t1", gamertag: "Chief", status: "active" }),
    });
    const { presenter } = aHarness({ trackers: [tracker] });

    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();

    const [item] = presenter.getTrackerItems();
    expect(item).toBeDefined();

    const startSeriesAction = presenter.getActions(item).find((a) => a.label === "Start series");
    expect(startSeriesAction).toBeDefined();
    if (startSeriesAction == null) {
      return;
    }

    startSeriesAction.onClick();

    const { manualSeriesDialogState } = presenter.getSnapshot();
    expect(manualSeriesDialogState).not.toBeNull();
    expect(manualSeriesDialogState?.trackerId).toBe("t1");
    expect(manualSeriesDialogState?.trackerLabel).toBe("Chief");

    presenter.closeManualSeriesDialog();
    expect(presenter.getSnapshot().manualSeriesDialogState).toBeNull();

    presenter.dispose();
  });

  it("deleteTracker action calls service and refreshes", async () => {
    const tracker = aFakeTrackerWith({
      trackerId: "t1",
      gamertag: "Chief",
      status: "active",
      isLive: false,
      state: aFakeTrackerState({ trackerId: "t1", gamertag: "Chief", status: "active" }),
    });
    const { presenter, service } = aHarness({ trackers: [tracker] });
    const deleteTrackerSpy = vi.spyOn(service, "deleteTracker");

    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();

    const item = presenter.getTrackerItems().find((i) => i.trackerId === "t1");
    expect(item).toBeDefined();
    if (item == null) {
      return;
    }

    const deleteAction = presenter.getActions(item).find((a) => a.label === "Delete tracker");
    expect(deleteAction).toBeDefined();
    if (deleteAction == null) {
      return;
    }

    deleteAction.onClick();
    await Promise.resolve();
    await Promise.resolve();

    expect(deleteTrackerSpy).toHaveBeenCalledWith("t1");

    presenter.dispose();
  });

  it("shows a single started tracker without explicitly selecting it", async () => {
    const { service, presenter } = aHarness({ trackers: [] });

    presenter.start();
    presenter.setSessionContext("u1", "Chief", "xuid-1");
    await presenter.refresh();

    const selectActiveSpy = vi.spyOn(service, "selectActive");

    const items = presenter.getTrackerItems();
    const startAction = presenter.getActions(items[0]).find((a) => a.label === "Start tracker");
    expect(startAction).toBeDefined();
    if (startAction == null) {
      return;
    }

    startAction.onClick();
    await vi.waitFor(() => {
      expect(presenter.getSnapshot().activeTracker).not.toBeNull();
    });

    expect(selectActiveSpy).not.toHaveBeenCalled();

    presenter.dispose();
  });

  it("does not auto-select when there are multiple trackers after start", async () => {
    const existingTracker = aFakeTrackerWith({ trackerId: "t1", gamertag: "Arbiter", isLive: true });
    const { service, presenter } = aHarness({ trackers: [existingTracker] });

    presenter.start();
    presenter.setSessionContext("u1", "Chief", "xuid-1");
    await presenter.refresh();

    const selectActiveSpy = vi.spyOn(service, "selectActive");

    const items = presenter.getTrackerItems();
    const stoppedItem = items.find((i) => i.label === "Chief");
    expect(stoppedItem).toBeDefined();
    if (stoppedItem == null) {
      return;
    }

    const startAction = presenter.getActions(stoppedItem).find((a) => a.label === "Start tracker");
    expect(startAction).toBeDefined();
    if (startAction == null) {
      return;
    }

    startAction.onClick();
    await vi.waitFor(() => {
      expect(presenter.getSnapshot().runningTrackers.some((t) => t.type === "user" && t.gamertag === "Chief")).toBe(
        true,
      );
    });

    expect(selectActiveSpy).not.toHaveBeenCalled();

    presenter.dispose();
  });

  it("shows another active tracker without selecting it when current live tracker is stopped", async () => {
    const stoppedLiveTracker = aFakeTrackerWith({
      trackerId: "t1",
      gamertag: "Chief",
      status: "stopped",
      isLive: true,
      state: null,
    });
    const activeTracker = aFakeTrackerWith({
      trackerId: "t2",
      gamertag: "Arbiter",
      status: "active",
      isLive: false,
      state: aFakeTrackerState({ trackerId: "t2", gamertag: "Arbiter", status: "active" }),
    });
    const { presenter, service } = aHarness({ trackers: [stoppedLiveTracker, activeTracker] });
    const selectActiveSpy = vi.spyOn(service, "selectActive");

    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();

    expect(selectActiveSpy).not.toHaveBeenCalled();
    expect(presenter.getSnapshot().activeTracker?.trackerId).toBe("t2");

    presenter.dispose();
  });

  it("does not overwrite an omitted source selection on refresh and permits an explicit player choice", async () => {
    const player = aFakeTrackerWith({ trackerId: "t1", isLive: false });
    const { presenter, service } = aHarness({ trackers: [player] });
    const selectActive = vi.spyOn(service, "selectActive");
    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();
    await presenter.refresh();

    expect(selectActive).not.toHaveBeenCalled();
    const [item] = presenter.getTrackerItems();
    expect(item).toMatchObject({ trackerId: "t1", isLive: true });
    const action = presenter.getActions(item).find((candidate) => candidate.label === "Set as live");
    expect(action).toBeDefined();
    action?.onClick();
    await vi.waitFor(() => {
      expect(selectActive).toHaveBeenCalledWith("t1");
    });
    presenter.dispose();
  });

  it("updates explicit selection on accepted polls but not while a refresh is in flight", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const first = aFakeTrackerWith({ trackerId: "t1", isLive: true });
    const second = aFakeTrackerWith({ trackerId: "t2", isLive: false });
    const { presenter, service } = aHarness({ trackers: [first, second] });
    const originalConnect = service.connectToTracker.bind(service);
    const disconnect = vi.fn();
    let publish: (view: TrackerLiveView) => void = () => undefined;
    const connect = vi.spyOn(service, "connectToTracker").mockImplementation((userId, trackerId) => {
      const connection = originalConnect(userId, trackerId);
      vi.spyOn(connection, "disconnect").mockImplementation(disconnect);
      vi.spyOn(connection, "subscribe").mockImplementation((listener) => {
        publish = listener;
        return { unsubscribe: vi.fn() };
      });
      return connection;
    });
    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();

    const changed = [
      { ...first, isLive: false },
      { ...second, isLive: true },
    ];
    const poll = vi.spyOn(service, "getTrackers").mockResolvedValue({ trackers: changed, statuses: {} });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll).toHaveBeenCalledTimes(1);
    let [firstItem, secondItem] = presenter.getTrackerItems();
    expect(presenter.getActions(firstItem).map((action) => action.label)).toContain("Set as live");
    expect(presenter.getActions(secondItem).map((action) => action.label)).not.toContain("Set as live");
    expect(presenter.getSnapshot().activeTracker?.trackerId).toBe("t2");
    expect(connect).toHaveBeenLastCalledWith("u1", "t2");
    expect(disconnect).toHaveBeenCalledTimes(1);

    publish(aFakeTrackerLiveViewWith({ trackerId: "t2", status: "paused" }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(presenter.getSnapshot().activeTracker?.status).toBe("paused");
    expect(connect).toHaveBeenCalledTimes(2);

    const pending = Promise.withResolvers<{ trackers: Tracker[] }>();
    vi.spyOn(service, "listTrackers").mockReturnValueOnce(pending.promise);
    const refresh = presenter.refresh();
    poll.mockResolvedValueOnce({ trackers: [first, second], statuses: {} });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll).toHaveBeenCalledTimes(3);
    [firstItem, secondItem] = presenter.getTrackerItems();
    expect(presenter.getActions(firstItem).map((action) => action.label)).toContain("Set as live");
    expect(presenter.getActions(secondItem).map((action) => action.label)).not.toContain("Set as live");
    expect(presenter.getSnapshot().runningTrackers).toEqual(changed);
    expect(presenter.getSnapshot().activeTracker?.trackerId).toBe("t2");
    expect(connect).toHaveBeenCalledTimes(2);

    pending.resolve({ trackers: changed });
    await refresh;
    poll.mockResolvedValueOnce({
      trackers: [
        { ...first, isLive: false },
        { ...second, isLive: false },
      ],
      statuses: {},
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(presenter.getSnapshot().activeTracker?.trackerId).toBe("t1");
    expect(connect).toHaveBeenLastCalledWith("u1", "t1");
    expect(presenter.getActions(presenter.getTrackerItems()[0]).map((action) => action.label)).toContain("Set as live");
    presenter.dispose();
  });

  it.each(["reset", "dispose", "reset-and-reconnect", "dispose-and-restart"])(
    "ignores an outstanding poll after %s",
    async (action) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      const first = aFakeTrackerWith({ trackerId: "t1", isLive: true });
      const second = aFakeTrackerWith({ trackerId: "t2", isLive: false });
      const { presenter, service } = aHarness({ trackers: [first, second] });
      presenter.start();
      presenter.setSessionContext("u1", null, null);
      await presenter.refresh();
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof service.getTrackers>>>();
      vi.spyOn(service, "getTrackers").mockReturnValueOnce(pending.promise);
      await vi.advanceTimersByTimeAsync(30_000);
      if (action.startsWith("reset")) {
        presenter.resetForUnauthenticated();
        if (action === "reset-and-reconnect") {
          presenter.setSessionContext("u1", null, null);
          await presenter.refresh();
        }
      } else {
        presenter.dispose();
        if (action === "dispose-and-restart") {
          presenter.start();
        }
      }
      const snapshot = presenter.getSnapshot();
      pending.resolve({ trackers: [{ ...second, isLive: true }], statuses: {} });
      await vi.advanceTimersByTimeAsync(0);
      expect(presenter.getSnapshot()).toEqual(snapshot);
      presenter.dispose();
    },
  );

  it.each(["before", "during"])("ignores a poll started %s a completed refresh", async (timing) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const first = aFakeTrackerWith({ trackerId: "t1", isLive: true });
    const second = aFakeTrackerWith({ trackerId: "t2", isLive: false });
    const changed = [
      { ...first, isLive: false },
      { ...second, isLive: true },
    ];
    const { presenter, service } = aHarness({ trackers: [first, second] });
    const connect = vi.spyOn(service, "connectToTracker");
    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();
    const pendingPoll = Promise.withResolvers<Awaited<ReturnType<typeof service.getTrackers>>>();
    const pendingRefresh = Promise.withResolvers<{ trackers: Tracker[] }>();
    vi.spyOn(service, "getTrackers").mockReturnValueOnce(pendingPoll.promise);
    vi.spyOn(service, "listTrackers").mockReturnValueOnce(pendingRefresh.promise);
    if (timing === "before") {
      await vi.advanceTimersByTimeAsync(30_000);
    }
    const refresh = presenter.refresh();
    if (timing === "during") {
      await vi.advanceTimersByTimeAsync(30_000);
    }
    pendingRefresh.resolve({ trackers: changed });
    await refresh;
    pendingPoll.resolve({ trackers: [first, second], statuses: { t1: first.state } });
    await vi.advanceTimersByTimeAsync(0);
    expect(presenter.getSnapshot().runningTrackers).toEqual(changed);
    expect(presenter.getSnapshot().activeTracker?.trackerId).toBe("t2");
    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenLastCalledWith("u1", "t2");
    expect(presenter.getActions(presenter.getTrackerItems()[1]).map((action) => action.label)).not.toContain(
      "Set as live",
    );
    presenter.dispose();
  });

  it("ignores an older poll after a newer poll is accepted", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const first = aFakeTrackerWith({ trackerId: "t1", isLive: true });
    const second = aFakeTrackerWith({ trackerId: "t2", isLive: false });
    const { presenter, service } = aHarness({ trackers: [first, second] });
    const connect = vi.spyOn(service, "connectToTracker");
    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();
    const older = Promise.withResolvers<Awaited<ReturnType<typeof service.getTrackers>>>();
    vi.spyOn(service, "getTrackers")
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce({
        trackers: [
          { ...first, isLive: false },
          { ...second, isLive: true },
        ],
        statuses: {},
      });
    await vi.advanceTimersByTimeAsync(60_000);
    older.resolve({ trackers: [first, second], statuses: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(presenter.getSnapshot().activeTracker?.trackerId).toBe("t2");
    expect(connect).toHaveBeenCalledTimes(2);
    presenter.dispose();
  });

  it("offers player selection only for active runs", async () => {
    const active = aFakeTrackerWith({ trackerId: "active", isLive: false });
    const stopped = aFakeTrackerWith({ trackerId: "stopped", status: "stopped", isLive: false });
    const paused = aFakeTrackerWith({ trackerId: "paused", status: "paused", isLive: false });
    const { presenter } = aHarness({ trackers: [active, stopped, paused] });
    presenter.start();
    presenter.setSessionContext("u1", "Linked", "linked-xuid");
    await presenter.refresh();

    const [notStartedItem, activeItem, stoppedItem, pausedItem] = presenter.getTrackerItems();
    expect(presenter.getActions(notStartedItem).map((action) => action.label)).toContain("Start tracker");
    expect(presenter.getActions(notStartedItem).map((action) => action.label)).not.toContain("Set as live");
    expect(presenter.getActions(activeItem).map((action) => action.label)).toContain("Set as live");
    expect(presenter.getActions(stoppedItem).map((action) => action.label)).toContain("Start tracker");
    expect(presenter.getActions(stoppedItem).map((action) => action.label)).not.toContain("Set as live");
    expect(presenter.getActions(pausedItem).map((action) => action.label)).not.toContain("Set as live");
    presenter.dispose();
  });

  it("keeps activeTracker null when no active fallback exists", async () => {
    const stoppedLiveTracker = aFakeTrackerWith({
      trackerId: "t1",
      gamertag: "Chief",
      status: "stopped",
      isLive: true,
      state: null,
    });
    const pausedTracker = aFakeTrackerWith({
      trackerId: "t2",
      gamertag: "Arbiter",
      status: "paused",
      isLive: false,
      state: aFakeTrackerState({ trackerId: "t2", gamertag: "Arbiter", status: "paused" }),
    });
    const { presenter, service } = aHarness({ trackers: [stoppedLiveTracker, pausedTracker] });
    const selectActiveSpy = vi.spyOn(service, "selectActive");

    presenter.start();
    presenter.setSessionContext("u1", null, null);
    await presenter.refresh();

    expect(selectActiveSpy).not.toHaveBeenCalled();
    expect(presenter.getSnapshot().activeTracker).toBeNull();

    presenter.dispose();
  });

  it("resetForUnauthenticated clears all session state", async () => {
    const tracker = aFakeTrackerWith({ trackerId: "t1", gamertag: "Chief" });
    const { presenter, store } = aHarness({ trackers: [tracker] });

    presenter.start();
    presenter.setSessionContext("u1", "Chief", "xuid-1");
    await presenter.refresh();

    expect(presenter.getSnapshot().userId).toBe("u1");
    expect(presenter.getTrackerItems().length).toBeGreaterThan(0);

    presenter.resetForUnauthenticated();

    expect(presenter.getSnapshot().userId).toBeNull();
    expect(presenter.getSnapshot().xboxGamertag).toBeNull();
    expect(presenter.getSnapshot().errorMessage).toBeNull();
    expect(store.snapshot.runningTrackers).toHaveLength(0);

    presenter.dispose();
  });
});

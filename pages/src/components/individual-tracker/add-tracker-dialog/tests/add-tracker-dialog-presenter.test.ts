import { afterEach, describe, expect, it, vi } from "vitest";
import type { IndividualTrackerService } from "../../../../services/individual-tracker/types";
import {
  aFakeCondensedMatchHistoryEntryWith,
  aFakeIndividualTrackerServiceWith,
  aFakePreparedMatchHistoryEntryWith,
  aFakeTrackerSearchResultWith,
  aFakeTrackerWith,
} from "../../../../services/individual-tracker/fakes/individual-tracker.fake";
import { AddTrackerDialogStore } from "../add-tracker-dialog-store";
import { AddTrackerDialogPresenter } from "../add-tracker-dialog-presenter";

function buildPresenter(opts: { service?: IndividualTrackerService; onTrackerStarted?: () => void }): {
  store: AddTrackerDialogStore;
  presenter: AddTrackerDialogPresenter;
} {
  const store = new AddTrackerDialogStore();
  const presenter = new AddTrackerDialogPresenter({
    store,
    individualTrackerService: opts.service ?? aFakeIndividualTrackerServiceWith(),
    onTrackerStarted: opts.onTrackerStarted ?? vi.fn<() => void>(),
  });
  return { store, presenter };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("AddTrackerDialogPresenter", () => {
  describe("setQuery", () => {
    it("updates query in the store", () => {
      const { store, presenter } = buildPresenter({});

      presenter.setQuery("Chief");

      expect(store.getSnapshot().query).toBe("Chief");
    });

    it("does nothing when disposed", () => {
      const { store, presenter } = buildPresenter({});

      presenter.dispose();
      presenter.setQuery("Chief");

      expect(store.getSnapshot().query).toBe("");
    });
  });

  describe("search", () => {
    it("ignores a search response after close and reopen", async () => {
      let resolveSearch!: (result: null) => void;
      const service = aFakeIndividualTrackerServiceWith();
      const search = vi.spyOn(service, "searchGamertag").mockImplementation(
        async () =>
          new Promise<null>((resolve) => {
            resolveSearch = resolve;
          }),
      );
      const { store, presenter } = buildPresenter({ service });
      presenter.setQuery("Chief");
      presenter.search();
      presenter.setOpen(false);
      presenter.setOpen(true);
      presenter.setQuery("New query");
      resolveSearch(null);
      await search.mock.results[0]?.value;
      expect(store.getSnapshot().query).toBe("New query");
      expect(store.getSnapshot().searchError).toBeNull();
    });

    it("sets searching flag while searching", async () => {
      let resolveSearch!: (v: null) => void;
      const service = aFakeIndividualTrackerServiceWith({
        searchResult: null,
      });
      vi.spyOn(service, "searchGamertag").mockImplementation(
        async () =>
          new Promise<null>((resolve) => {
            resolveSearch = resolve;
          }),
      );

      const { store, presenter } = buildPresenter({ service });
      presenter.setQuery("Chief");
      presenter.search();

      expect(store.getSnapshot().searching).toBe(true);
      resolveSearch(null);
      await Promise.resolve();
    });

    it("sets searchError when no gamertag found", async () => {
      const service = aFakeIndividualTrackerServiceWith({ searchResult: null });
      const { store, presenter } = buildPresenter({ service });

      presenter.setQuery("NoSuchPlayer");
      presenter.search();

      await vi.waitFor(() => {
        expect(store.getSnapshot().searching).toBe(false);
      });

      expect(store.getSnapshot().searchError).toBe("No matching gamertag found.");
      expect(store.getSnapshot().result).toBeNull();
    });

    it("sets result and loads matches on success", async () => {
      const service = aFakeIndividualTrackerServiceWith({
        condensedMatchHistory: {
          matches: [aFakeCondensedMatchHistoryEntryWith({ matchId: "m1" })],
          suggestedGroupings: [],
        },
      });
      const rawHistorySpy = vi.spyOn(service, "getMatchHistory");
      const condensedHistorySpy = vi.spyOn(service, "getCondensedMatchHistory");
      const { store, presenter } = buildPresenter({ service });

      presenter.setQuery("Chief");
      presenter.search();

      await vi.waitFor(() => {
        expect(store.getSnapshot().result).not.toBeNull();
      });

      expect(store.getSnapshot().result?.gamertag).toBe("Fake Spartan");
      expect(store.getSnapshot().matches).toHaveLength(1);
      expect(store.getSnapshot().searching).toBe(false);
      expect(store.getSnapshot().loadingMatches).toBe(false);
      expect(condensedHistorySpy).toHaveBeenCalledWith({
        xuid: "2533274800000001",
        start: 0,
        count: 25,
        category: "all",
        includeUnavailableDetails: true,
      });
      expect(rawHistorySpy).not.toHaveBeenCalled();
    });

    it("keeps condensed match order, group metadata, and errors while paginating", async () => {
      const service = aFakeIndividualTrackerServiceWith();
      const condensedHistorySpy = vi
        .spyOn(service, "getCondensedMatchHistory")
        .mockResolvedValueOnce({
          matches: [
            aFakePreparedMatchHistoryEntryWith({
              matchId: "m1",
              mapName: "Live Fire",
              detailStatus: "unavailable",
            }),
            aFakePreparedMatchHistoryEntryWith({ matchId: "m2", mapName: "Aquarius" }),
          ],
          suggestedGroupings: [["m1", "m2"]],
        })
        .mockResolvedValueOnce({
          matches: [aFakePreparedMatchHistoryEntryWith({ matchId: "m3" })],
          suggestedGroupings: [],
        });
      const { store, presenter } = buildPresenter({ service });
      presenter.setQuery("Chief");
      presenter.search();

      await vi.waitFor(() => {
        expect(store.getSnapshot().matches).toHaveLength(2);
      });
      expect(store.getSnapshot().matches.map((match) => match.matchId)).toEqual(["m1", "m2"]);
      expect(store.getSnapshot().matches[0]?.mapName).toBe("Live Fire");
      expect(store.getSnapshot().activeGroupings).toEqual([["m1", "m2"]]);
      expect(AddTrackerDialogPresenter.present(store.getSnapshot()).hasUnavailableMatchDetails).toBe(true);
      presenter.setSeriesGroupTitle(0, "Finals");
      presenter.setSeriesGroupSubtitle(0, "Best of three");
      expect(store.getSnapshot().seriesGroups[0]).toMatchObject({
        titleOverride: "Finals",
        subtitleOverride: "Best of three",
      });

      await presenter.loadMore();

      expect(store.getSnapshot().matches.map((match) => match.matchId)).toEqual(["m1", "m2", "m3"]);
      expect(condensedHistorySpy).toHaveBeenNthCalledWith(2, {
        xuid: "2533274800000001",
        start: 2,
        count: 25,
        category: "all",
        includeUnavailableDetails: true,
      });
    });

    it("surfaces condensed history failures in the existing search error", async () => {
      const service = aFakeIndividualTrackerServiceWith();
      vi.spyOn(service, "getCondensedMatchHistory").mockRejectedValue(new Error("History unavailable"));
      const { store, presenter } = buildPresenter({ service });
      presenter.setQuery("Chief");
      presenter.search();

      await vi.waitFor(() => {
        expect(store.getSnapshot().searchError).toBe("History unavailable");
      });
    });

    it.each(["loading", "failed"])("clears the previous player's choices when new history is %s", async (status) => {
      let resolveHistory!: (value: Awaited<ReturnType<IndividualTrackerService["getCondensedMatchHistory"]>>) => void;
      let rejectHistory!: (error: Error) => void;
      const service = aFakeIndividualTrackerServiceWith();
      vi.spyOn(service, "searchGamertag").mockResolvedValue(
        aFakeTrackerSearchResultWith({ gamertag: "Player B", xuid: "player-b" }),
      );
      const history = vi.spyOn(service, "getCondensedMatchHistory").mockImplementation(
        async () =>
          new Promise((resolve, reject) => {
            resolveHistory = resolve;
            rejectHistory = reject;
          }),
      );
      const start = vi.spyOn(service, "startTracker");
      const { store, presenter } = buildPresenter({ service });
      store.batchUpdate({
        result: aFakeTrackerSearchResultWith({ xuid: "player-a" }),
        matches: [aFakePreparedMatchHistoryEntryWith({ matchId: "a1" })],
        activeGroupings: [["a1", "a2"]],
        selectedMatchIds: ["a1", "a2"],
        seriesGroups: [{ matchIds: ["a1", "a2"], titleOverride: "Finals", subtitleOverride: null }],
        hasMore: true,
      });
      presenter.setQuery("Player B");
      presenter.search();
      await vi.waitFor(() => {
        expect(store.getSnapshot().result?.xuid).toBe("player-b");
      });
      expect(store.getSnapshot()).toMatchObject({
        matches: [],
        activeGroupings: [],
        selectedMatchIds: [],
        seriesGroups: [],
        hasMore: false,
      });
      if (status === "failed") {
        rejectHistory(new Error("History unavailable"));
        await vi.waitFor(() => {
          expect(store.getSnapshot().searchError).toBe("History unavailable");
        });
      }
      presenter.startTracker();
      expect(start).toHaveBeenCalledExactlyOnceWith({ gamertag: "Player B", xuid: "player-b" });
      if (status === "loading") {
        resolveHistory({ matches: [], suggestedGroupings: [] });
        await history.mock.results[0]?.value;
      }
    });

    it("retains choices for the same XUID while history reloads", async () => {
      let resolveHistory!: (value: Awaited<ReturnType<IndividualTrackerService["getCondensedMatchHistory"]>>) => void;
      const service = aFakeIndividualTrackerServiceWith();
      vi.spyOn(service, "searchGamertag").mockResolvedValue(
        aFakeTrackerSearchResultWith({ gamertag: "Renamed", xuid: "same-player" }),
      );
      const history = vi.spyOn(service, "getCondensedMatchHistory").mockImplementation(
        async () =>
          new Promise((resolve) => {
            resolveHistory = resolve;
          }),
      );
      const { store, presenter } = buildPresenter({ service });
      store.batchUpdate({
        result: aFakeTrackerSearchResultWith({ xuid: "same-player" }),
        matches: [aFakePreparedMatchHistoryEntryWith({ matchId: "m1" })],
        selectedMatchIds: ["m1"],
      });
      presenter.setQuery("Same player");
      presenter.search();
      await vi.waitFor(() => {
        expect(history).toHaveBeenCalledOnce();
      });
      expect(store.getSnapshot().selectedMatchIds).toEqual(["m1"]);
      resolveHistory({ matches: [], suggestedGroupings: [] });
      await history.mock.results[0]?.value;
    });

    it("sets searchError when service throws", async () => {
      const service = aFakeIndividualTrackerServiceWith();
      vi.spyOn(service, "searchGamertag").mockRejectedValue(new Error("Network error"));

      const { store, presenter } = buildPresenter({ service });
      presenter.setQuery("Chief");
      presenter.search();

      await vi.waitFor(() => {
        expect(store.getSnapshot().searching).toBe(false);
      });

      expect(store.getSnapshot().searchError).toBe("Network error");
    });

    it("ignores stale responses after dispose", async () => {
      let resolveSearch!: (v: null) => void;
      const service = aFakeIndividualTrackerServiceWith({ searchResult: null });
      const search = vi.spyOn(service, "searchGamertag").mockImplementation(
        async () =>
          new Promise<null>((resolve) => {
            resolveSearch = resolve;
          }),
      );

      const { store, presenter } = buildPresenter({ service });
      presenter.setQuery("Chief");
      presenter.search();
      presenter.dispose();
      resolveSearch(null);

      await search.mock.results[0]?.value;

      expect(store.getSnapshot().searching).toBe(true);
    });
  });

  describe("toggleMatch", () => {
    it("adds a match to selectedMatchIds when not present", () => {
      const { store, presenter } = buildPresenter({});

      presenter.toggleMatch("m1");

      expect(store.getSnapshot().selectedMatchIds).toContain("m1");
    });

    it("removes a match from selectedMatchIds when already present", () => {
      const { store, presenter } = buildPresenter({});
      presenter.toggleMatch("m1");

      presenter.toggleMatch("m1");

      expect(store.getSnapshot().selectedMatchIds).not.toContain("m1");
    });
  });

  describe("breakGroup", () => {
    it("removes a single-element group from groupings", () => {
      const matches = [
        aFakePreparedMatchHistoryEntryWith({ matchId: "m1" }),
        aFakePreparedMatchHistoryEntryWith({ matchId: "m2" }),
      ];
      const service = aFakeIndividualTrackerServiceWith();
      const { store, presenter } = buildPresenter({ service });

      store.batchUpdate({
        matches,
        activeGroupings: [["m1", "m2"]],
        result: {
          gamertag: "Chief",
          xuid: "xuid-1",
          rankLabel: null,
          csrLabel: null,
          currentRankTier: null,
          currentRankSubTier: null,
          currentRankMeasurementMatchesRemaining: null,
          currentRankInitialMeasurementMatches: null,
          allTimePeakRankLabel: null,
          allTimePeakCsrLabel: null,
          allTimePeakRankTier: null,
          allTimePeakRankSubTier: null,
          seasonPeakCsrLabel: null,
          seasonPeakRankTier: null,
          seasonPeakRankSubTier: null,
          matchmadeMatchCount: null,
          customMatchCount: null,
        },
      });

      presenter.breakGroup("m1");

      expect(store.getSnapshot().activeGroupings).toHaveLength(0);
    });
  });

  describe("setHideShortGames", () => {
    it("updates hideShortGames in the store", () => {
      const { store, presenter } = buildPresenter({});

      presenter.setHideShortGames(false);

      expect(store.getSnapshot().hideShortGames).toBe(false);
    });
  });

  describe("startTracker", () => {
    it("blocks another start after an unconfirmed failure until the dialog closes", async () => {
      const service = aFakeIndividualTrackerServiceWith();
      const start = vi.spyOn(service, "startTracker").mockRejectedValue(new Error("Connection lost"));
      const onStartUnconfirmedClosed = vi.fn<() => void>();
      const store = new AddTrackerDialogStore();
      const presenter = new AddTrackerDialogPresenter({
        store,
        individualTrackerService: service,
        onTrackerStarted: vi.fn(),
        onStartUnconfirmedClosed,
      });
      store.batchUpdate({ result: aFakeTrackerSearchResultWith() });

      presenter.startTracker();
      await vi.waitFor(() => {
        expect(store.getSnapshot().startOutcomeUnknown).toBe(true);
      });
      expect(AddTrackerDialogPresenter.present(store.getSnapshot()).canStart).toBe(false);
      expect(AddTrackerDialogPresenter.present(store.getSnapshot()).searchError).toContain("inspect existing trackers");
      presenter.startTracker();
      presenter.reset();
      expect(start).toHaveBeenCalledOnce();
      expect(store.getSnapshot().startOutcomeUnknown).toBe(true);

      presenter.setOpen(false);
      expect(onStartUnconfirmedClosed).toHaveBeenCalledOnce();
      presenter.setOpen(true);
      expect(store.getSnapshot().startOutcomeUnknown).toBe(false);
      store.batchUpdate({ result: aFakeTrackerSearchResultWith() });
      expect(AddTrackerDialogPresenter.present(store.getSnapshot()).canStart).toBe(true);
    });

    it("refreshes and clears an unconfirmed start if the dialog was externally closed while starting", async () => {
      let rejectStart!: (reason: Error) => void;
      const service = aFakeIndividualTrackerServiceWith();
      vi.spyOn(service, "startTracker").mockImplementation(
        async () =>
          new Promise((_, reject) => {
            rejectStart = reject;
          }),
      );
      const onStartUnconfirmedClosed = vi.fn<() => void>();
      const store = new AddTrackerDialogStore();
      const presenter = new AddTrackerDialogPresenter({
        store,
        individualTrackerService: service,
        onTrackerStarted: vi.fn(),
        onStartUnconfirmedClosed,
      });
      store.batchUpdate({ result: aFakeTrackerSearchResultWith() });
      presenter.startTracker();
      presenter.setOpen(false);
      rejectStart(new Error("Connection lost"));
      await vi.waitFor(() => {
        expect(onStartUnconfirmedClosed).toHaveBeenCalledOnce();
      });
      expect(store.getSnapshot().startOutcomeUnknown).toBe(false);
      expect(store.getSnapshot().result).toBeNull();
    });

    it("reloads interrupted initial history after a failed start and ignores its stale response", async () => {
      let resolveHistory!: (value: Awaited<ReturnType<IndividualTrackerService["getCondensedMatchHistory"]>>) => void;
      const service = aFakeIndividualTrackerServiceWith();
      const history = vi
        .spyOn(service, "getCondensedMatchHistory")
        .mockImplementationOnce(
          async () =>
            new Promise((resolve) => {
              resolveHistory = resolve;
            }),
        )
        .mockResolvedValueOnce({
          matches: [aFakePreparedMatchHistoryEntryWith({ matchId: "reloaded" })],
          suggestedGroupings: [],
        });
      vi.spyOn(service, "startTracker").mockRejectedValue(new Error("Start failed"));
      const { store, presenter } = buildPresenter({ service });
      presenter.setQuery("Chief");
      presenter.search();
      await vi.waitFor(() => {
        expect(history).toHaveBeenCalledOnce();
      });

      presenter.startTracker();
      await vi.waitFor(() => {
        expect(store.getSnapshot().matches[0]?.matchId).toBe("reloaded");
      });
      expect(store.getSnapshot().searchError).toBe("Start failed");
      resolveHistory({ matches: [aFakePreparedMatchHistoryEntryWith({ matchId: "stale" })], suggestedGroupings: [] });
      await history.mock.results[0]?.value;
      expect(store.getSnapshot().matches[0]?.matchId).toBe("reloaded");
      expect(history).toHaveBeenCalledTimes(2);
    });

    it("reports both errors when reloading interrupted history also fails", async () => {
      let resolveHistory!: (value: Awaited<ReturnType<IndividualTrackerService["getCondensedMatchHistory"]>>) => void;
      const service = aFakeIndividualTrackerServiceWith();
      const history = vi
        .spyOn(service, "getCondensedMatchHistory")
        .mockImplementationOnce(
          async () =>
            new Promise((resolve) => {
              resolveHistory = resolve;
            }),
        )
        .mockRejectedValueOnce(new Error("History failed"));
      vi.spyOn(service, "startTracker").mockRejectedValue(new Error("Start failed"));
      const { store, presenter } = buildPresenter({ service });
      presenter.setQuery("Chief");
      presenter.search();
      await vi.waitFor(() => {
        expect(history).toHaveBeenCalledOnce();
      });

      presenter.startTracker();
      await vi.waitFor(() => {
        expect(store.getSnapshot().searchError).toBe("Start failed History failed");
      });
      expect(store.getSnapshot().loadingMatches).toBe(false);
      resolveHistory({ matches: [], suggestedGroupings: [] });
      await history.mock.results[0]?.value;
    });

    it("allows starting while history is loading and clears the stale loading state", () => {
      const service = aFakeIndividualTrackerServiceWith();
      const start = vi.spyOn(service, "startTracker");
      const { store, presenter } = buildPresenter({ service });
      store.batchUpdate({ result: aFakeTrackerSearchResultWith(), loadingMatches: true });
      expect(AddTrackerDialogPresenter.present(store.getSnapshot()).canStart).toBe(true);
      presenter.startTracker();
      expect(start).toHaveBeenCalledExactlyOnceWith({ gamertag: "Fake Spartan", xuid: "2533274800000001" });
      expect(store.getSnapshot().loadingMatches).toBe(false);
    });

    it("ignores an older history response after a failed start", async () => {
      let resolveHistory!: (value: Awaited<ReturnType<IndividualTrackerService["getCondensedMatchHistory"]>>) => void;
      const service = aFakeIndividualTrackerServiceWith();
      vi.spyOn(service, "getCondensedMatchHistory").mockImplementation(
        async () =>
          new Promise((resolve) => {
            resolveHistory = resolve;
          }),
      );
      vi.spyOn(service, "startTracker").mockRejectedValue(new Error("Start failed"));
      const { store, presenter } = buildPresenter({ service });
      store.batchUpdate({ result: aFakeTrackerSearchResultWith() });
      const loading = presenter.loadMore();
      presenter.startTracker();
      resolveHistory({ matches: [aFakePreparedMatchHistoryEntryWith()], suggestedGroupings: [] });
      await loading;
      await vi.waitFor(() => {
        expect(store.getSnapshot().searchError).toBe("Start failed");
      });
      expect(store.getSnapshot().matches).toEqual([]);
      expect(store.getSnapshot().loadingMatches).toBe(false);
    });

    it("locks choices and starts once with selected ids and partial groups", async () => {
      let resolveStart!: (value: Awaited<ReturnType<IndividualTrackerService["startTracker"]>>) => void;
      const service = aFakeIndividualTrackerServiceWith();
      const start = vi.spyOn(service, "startTracker").mockImplementation(
        async () =>
          new Promise((resolve) => {
            resolveStart = resolve;
          }),
      );
      const sync = vi.spyOn(service, "syncMatchesToTracker");
      const onTrackerStarted = vi.fn<() => void>();
      const { store, presenter } = buildPresenter({ service, onTrackerStarted });
      store.batchUpdate({
        result: aFakeTrackerSearchResultWith(),
        selectedMatchIds: ["m1", "m2", "m4"],
        seriesGroups: [
          { matchIds: ["m1", "m2", "m3"], titleOverride: "Finals", subtitleOverride: "BO3" },
          { matchIds: ["m4", "m5"], titleOverride: "Dropped", subtitleOverride: null },
        ],
      });

      presenter.startTracker();
      presenter.startTracker();
      presenter.toggleMatch("m1");
      presenter.setSeriesGroupTitle(0, "Changed");
      presenter.setQuery("Changed");
      expect(start).toHaveBeenCalledExactlyOnceWith({
        gamertag: "Fake Spartan",
        xuid: "2533274800000001",
        selection: {
          matchIds: ["m1", "m2", "m4"],
          seriesGroups: [{ matchIds: ["m1", "m2"], titleOverride: "Finals", subtitleOverride: "BO3" }],
        },
      });
      expect(store.getSnapshot().selectedMatchIds).toEqual(["m1", "m2", "m4"]);
      expect(store.getSnapshot().seriesGroups[0]?.titleOverride).toBe("Finals");
      expect(store.getSnapshot().query).toBe("");
      resolveStart({ tracker: aFakeTrackerWith(), importResult: { success: true } });
      await vi.waitFor(() => {
        expect(onTrackerStarted).toHaveBeenCalledOnce();
      });
      expect(sync).not.toHaveBeenCalled();
    });

    it.each([{ success: false, error: "offline" } as const, undefined])(
      "retains a tracker and retries only import after failure or missing result",
      async (importResult) => {
        const service = aFakeIndividualTrackerServiceWith();
        const start = vi.spyOn(service, "startTracker").mockResolvedValueOnce({
          tracker: aFakeTrackerWith(),
          ...(importResult == null ? {} : { importResult }),
        });
        const sync = vi.spyOn(service, "syncMatchesToTracker").mockRejectedValueOnce(new Error("still offline"));
        const onTrackerStarted = vi.fn<() => void>();
        const { store, presenter } = buildPresenter({ service, onTrackerStarted });
        store.batchUpdate({
          result: aFakeTrackerSearchResultWith(),
          selectedMatchIds: ["m1", "m2"],
          seriesGroups: [{ matchIds: ["m1", "m2", "m3"], titleOverride: "Finals", subtitleOverride: "BO3" }],
        });
        presenter.startTracker();
        await vi.waitFor(() => {
          expect(store.getSnapshot().importError).toContain("Tracker created, but importing past games failed:");
        });
        expect(onTrackerStarted).not.toHaveBeenCalled();
        presenter.setOpen(false);
        presenter.setQuery("Changed");
        presenter.setSeriesGroupTitle(0, "Changed");
        presenter.setOpen(true);
        presenter.startTracker();
        presenter.startTracker();
        await vi.waitFor(() => {
          expect(store.getSnapshot().importError).toContain("still offline");
        });
        presenter.startTracker();
        await vi.waitFor(() => {
          expect(onTrackerStarted).toHaveBeenCalledOnce();
        });
        expect(start).toHaveBeenCalledOnce();
        expect(sync).toHaveBeenCalledTimes(2);
        expect(sync).toHaveBeenCalledWith({
          trackerId: "fake-tracker-id",
          selectedMatchIds: ["m1", "m2"],
          seriesGroups: [{ matchIds: ["m1", "m2"], titleOverride: "Finals", subtitleOverride: "BO3" }],
          mergeExisting: true,
        });
        expect(sync.mock.calls[0]).toEqual(sync.mock.calls[1]);
      },
    );

    it("defers completion while externally closed and finishes only once after reopening", async () => {
      let resolveStart!: (value: Awaited<ReturnType<IndividualTrackerService["startTracker"]>>) => void;
      const service = aFakeIndividualTrackerServiceWith();
      const start = vi.spyOn(service, "startTracker").mockImplementation(
        async () =>
          new Promise((resolve) => {
            resolveStart = resolve;
          }),
      );
      const onTrackerStarted = vi.fn<() => void>();
      const { store, presenter } = buildPresenter({ service, onTrackerStarted });
      store.batchUpdate({ result: aFakeTrackerSearchResultWith(), selectedMatchIds: ["m1"] });
      presenter.startTracker();
      presenter.setOpen(false);
      resolveStart({ tracker: aFakeTrackerWith(), importResult: { success: true } });
      await vi.waitFor(() => {
        expect(store.getSnapshot().completion).toBe("pending");
      });
      expect(onTrackerStarted).not.toHaveBeenCalled();
      presenter.setOpen(true);
      presenter.startTracker();
      presenter.startTracker();
      expect(start).toHaveBeenCalledOnce();
      expect(onTrackerStarted).toHaveBeenCalledOnce();
    });

    it("ignores a start response after disposal", async () => {
      let resolveStart!: (value: Awaited<ReturnType<IndividualTrackerService["startTracker"]>>) => void;
      const service = aFakeIndividualTrackerServiceWith();
      const start = vi.spyOn(service, "startTracker").mockImplementation(
        async () =>
          new Promise((resolve) => {
            resolveStart = resolve;
          }),
      );
      const onTrackerStarted = vi.fn<() => void>();
      const { store, presenter } = buildPresenter({ service, onTrackerStarted });
      store.batchUpdate({ result: aFakeTrackerSearchResultWith(), selectedMatchIds: ["m1"] });
      presenter.startTracker();
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ selection: { matchIds: ["m1"], seriesGroups: [] } }),
      );
      presenter.dispose();
      resolveStart({ tracker: aFakeTrackerWith(), importResult: { success: true } });
      await start.mock.results[0]?.value;
      expect(onTrackerStarted).not.toHaveBeenCalled();
      expect(store.getSnapshot().busy).toBe(true);
    });

    it("ignores a retry completion after disposal", async () => {
      let resolveSync!: () => void;
      const service = aFakeIndividualTrackerServiceWith();
      vi.spyOn(service, "startTracker").mockResolvedValueOnce({
        tracker: aFakeTrackerWith(),
        importResult: { success: false, error: "offline" },
      });
      const sync = vi.spyOn(service, "syncMatchesToTracker").mockImplementation(
        async () =>
          new Promise<void>((resolve) => {
            resolveSync = resolve;
          }),
      );
      const onTrackerStarted = vi.fn<() => void>();
      const { store, presenter } = buildPresenter({ service, onTrackerStarted });
      store.batchUpdate({ result: aFakeTrackerSearchResultWith(), selectedMatchIds: ["m1"] });
      presenter.startTracker();
      await vi.waitFor(() => {
        expect(store.getSnapshot().importError).not.toBeNull();
      });
      presenter.startTracker();
      presenter.dispose();
      resolveSync();
      await sync.mock.results[0]?.value;
      expect(onTrackerStarted).not.toHaveBeenCalled();
      expect(store.getSnapshot().busy).toBe(true);
    });

    it("calls onTrackerStarted after a successful start", async () => {
      const onTrackerStarted = vi.fn<() => void>();
      const service = aFakeIndividualTrackerServiceWith();
      const { store, presenter } = buildPresenter({ service, onTrackerStarted });

      store.batchUpdate({
        result: {
          gamertag: "Chief",
          xuid: "xuid-1",
          rankLabel: null,
          csrLabel: null,
          currentRankTier: null,
          currentRankSubTier: null,
          currentRankMeasurementMatchesRemaining: null,
          currentRankInitialMeasurementMatches: null,
          allTimePeakRankLabel: null,
          allTimePeakCsrLabel: null,
          allTimePeakRankTier: null,
          allTimePeakRankSubTier: null,
          seasonPeakCsrLabel: null,
          seasonPeakRankTier: null,
          seasonPeakRankSubTier: null,
          matchmadeMatchCount: null,
          customMatchCount: null,
        },
      });

      presenter.startTracker();

      await vi.waitFor(() => {
        expect(onTrackerStarted).toHaveBeenCalledOnce();
      });

      expect(store.getSnapshot().busy).toBe(false);
    });

    it("sets searchError when startTracker throws", async () => {
      const service = aFakeIndividualTrackerServiceWith();
      vi.spyOn(service, "startTracker").mockRejectedValue(new Error("Start failed"));

      const { store, presenter } = buildPresenter({ service });

      store.batchUpdate({
        result: {
          gamertag: "Chief",
          xuid: "xuid-1",
          rankLabel: null,
          csrLabel: null,
          currentRankTier: null,
          currentRankSubTier: null,
          currentRankMeasurementMatchesRemaining: null,
          currentRankInitialMeasurementMatches: null,
          allTimePeakRankLabel: null,
          allTimePeakCsrLabel: null,
          allTimePeakRankTier: null,
          allTimePeakRankSubTier: null,
          seasonPeakCsrLabel: null,
          seasonPeakRankTier: null,
          seasonPeakRankSubTier: null,
          matchmadeMatchCount: null,
          customMatchCount: null,
        },
      });

      presenter.startTracker();

      await vi.waitFor(() => {
        expect(store.getSnapshot().busy).toBe(false);
      });

      expect(store.getSnapshot().searchError).toBe("Start failed");
    });

    it("does nothing when result is null", () => {
      const service = aFakeIndividualTrackerServiceWith();
      const startTrackerSpy = vi.spyOn(service, "startTracker");
      const { presenter } = buildPresenter({ service });

      presenter.startTracker();

      expect(startTrackerSpy).not.toHaveBeenCalled();
    });
  });

  describe("reset", () => {
    it("clears all state to defaults", () => {
      const { store, presenter } = buildPresenter({});

      store.batchUpdate({
        query: "Chief",
        searchError: "some error",
        result: {
          gamertag: "Chief",
          xuid: "xuid-1",
          rankLabel: null,
          csrLabel: null,
          currentRankTier: null,
          currentRankSubTier: null,
          currentRankMeasurementMatchesRemaining: null,
          currentRankInitialMeasurementMatches: null,
          allTimePeakRankLabel: null,
          allTimePeakCsrLabel: null,
          allTimePeakRankTier: null,
          allTimePeakRankSubTier: null,
          seasonPeakCsrLabel: null,
          seasonPeakRankTier: null,
          seasonPeakRankSubTier: null,
          matchmadeMatchCount: null,
          customMatchCount: null,
        },
      });

      presenter.reset();

      const snapshot = store.getSnapshot();
      expect(snapshot.query).toBe("");
      expect(snapshot.result).toBeNull();
      expect(snapshot.searchError).toBeNull();
      expect(snapshot.matches).toHaveLength(0);
    });
  });

  describe("present", () => {
    it("returns null visibleMatches when loading with no matches", () => {
      const snapshot = {
        query: "",
        searching: false,
        searchError: null,
        result: null,
        matches: [],
        activeGroupings: [],
        loadingMatches: true,
        hasMore: false,
        selectedMatchIds: [],
        seriesGroups: [],
        hideShortGames: true,
        busy: false,
        startOutcomeUnknown: false,
        completion: null,
        importing: false,
        importError: null,
      };

      const model = AddTrackerDialogPresenter.present(snapshot);

      expect(model.visibleMatches).toBeNull();
    });

    it("filters short matches when hideShortGames is true", () => {
      const snapshot = {
        query: "",
        searching: false,
        searchError: null,
        result: null,
        matches: [
          aFakePreparedMatchHistoryEntryWith({
            matchId: "short",
            startTimeIso: "2026-01-01T00:00:00.000Z",
            endTimeIso: "2026-01-01T00:01:00.000Z",
          }),
          aFakePreparedMatchHistoryEntryWith({ matchId: "long", durationIso: "PT10M" }),
        ],
        activeGroupings: [],
        loadingMatches: false,
        hasMore: false,
        selectedMatchIds: [],
        seriesGroups: [],
        hideShortGames: true,
        busy: false,
        startOutcomeUnknown: false,
        completion: null,
        importing: false,
        importError: null,
      };

      const model = AddTrackerDialogPresenter.present(snapshot);

      expect(model.visibleMatches).toHaveLength(1);
      expect(model.visibleMatches?.[0].matchId).toBe("long");
    });
  });
});

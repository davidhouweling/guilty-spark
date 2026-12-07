import type { IndividualTrackerSeriesGroup } from "../series-group-metadata";
import type {
  IndividualTrackerService,
  PreparedMatchHistoryEntry,
  TrackerSearchResult,
} from "../../../services/individual-tracker/types";
import { applyAddToAdjacentGroup, applyBreakFromGroup } from "../grouping-utils";
import { alignSeriesGroupsToGroupings } from "../series-group-metadata";
import { shouldHideShortDurationMatch } from "../match-duration-filter";
import type { AddTrackerDialogSnapshot, AddTrackerDialogStore } from "./add-tracker-dialog-store";

const MATCH_PAGE_SIZE = 25;

interface Config {
  readonly store: AddTrackerDialogStore;
  readonly individualTrackerService: IndividualTrackerService;
  readonly onTrackerStarted: () => void;
  readonly onStartUnconfirmedClosed?: (() => void) | undefined;
}

export interface AddTrackerDialogViewModel {
  readonly query: string;
  readonly searching: boolean;
  readonly searchError: string | null;
  readonly result: TrackerSearchResult | null;
  readonly visibleMatches: readonly PreparedMatchHistoryEntry[] | null;
  readonly hasUnavailableMatchDetails: boolean;
  readonly activeGroupings: readonly (readonly string[])[];
  readonly loadingMatches: boolean;
  readonly hasMore: boolean;
  readonly selectedMatchIds: ReadonlySet<string>;
  readonly seriesGroups: readonly IndividualTrackerSeriesGroup[];
  readonly hideShortGames: boolean;
  readonly busy: boolean;
  readonly completion: AddTrackerDialogSnapshot["completion"];
  readonly canStart: boolean;
}

export class AddTrackerDialogPresenter {
  private readonly config: Config;
  private isDisposed = false;
  private isOpen = true;
  private generation = 0;
  private initialMatchesGeneration: number | null = null;

  public constructor(config: Config) {
    this.config = config;
  }

  public static present(snapshot: AddTrackerDialogSnapshot): AddTrackerDialogViewModel {
    const selectedMatchIds = new Set(snapshot.selectedMatchIds);
    const visibleMatches =
      snapshot.loadingMatches && snapshot.matches.length === 0
        ? null
        : snapshot.hideShortGames
          ? snapshot.matches.filter((entry) => !shouldHideShortDurationMatch(entry))
          : snapshot.matches;
    return {
      query: snapshot.query,
      searching: snapshot.searching,
      searchError: snapshot.startOutcomeUnknown
        ? `${snapshot.searchError ?? "Failed to start tracker."} The tracker may have started. Close this dialog and inspect existing trackers before trying again.`
        : snapshot.searchError,
      result: snapshot.result,
      visibleMatches,
      hasUnavailableMatchDetails: snapshot.matches.some(
        (entry) => entry.detailStatus === "unavailable" || entry.detailStatus === "mismatched",
      ),
      activeGroupings: snapshot.activeGroupings,
      loadingMatches: snapshot.loadingMatches,
      hasMore: snapshot.hasMore,
      selectedMatchIds,
      seriesGroups: snapshot.seriesGroups,
      hideShortGames: snapshot.hideShortGames,
      busy: snapshot.busy,
      completion: snapshot.completion,
      canStart:
        snapshot.completion === "pending" ||
        (snapshot.completion == null && snapshot.result != null && !snapshot.busy && !snapshot.startOutcomeUnknown),
    };
  }

  public dispose(): void {
    this.isDisposed = true;
  }

  public setOpen(isOpen: boolean): void {
    if (this.isDisposed) {
      return;
    }
    this.isOpen = isOpen;
    const snapshot = this.config.store.getSnapshot();
    if (!isOpen && snapshot.completion === "notified") {
      this.config.store.batchUpdate({ completion: null });
    }
    if (!isOpen && !snapshot.busy && snapshot.completion !== "pending") {
      if (snapshot.startOutcomeUnknown) {
        this.config.onStartUnconfirmedClosed?.();
        this.config.store.batchUpdate({ startOutcomeUnknown: false });
      }
      this.reset();
    }
  }

  public reset(): void {
    if (this.isLocked() || this.config.store.getSnapshot().startOutcomeUnknown) {
      return;
    }
    this.generation++;
    this.config.store.batchUpdate({
      query: "",
      searching: false,
      searchError: null,
      result: null,
      matches: [],
      activeGroupings: [],
      loadingMatches: false,
      hasMore: false,
      selectedMatchIds: [],
      seriesGroups: [],
      hideShortGames: true,
      busy: false,
      startOutcomeUnknown: false,
      completion: null,
    });
  }

  public setQuery(query: string): void {
    if (this.isLocked()) {
      return;
    }
    this.config.store.setQuery(query);
  }

  public search(): void {
    if (this.isLocked()) {
      return;
    }
    const snapshot = this.config.store.getSnapshot();
    const normalized = snapshot.query.trim();
    if (normalized === "" || snapshot.searching || snapshot.loadingMatches) {
      return;
    }
    this.config.store.batchUpdate({ searching: true, searchError: null });
    this.runSearch(normalized);
  }

  public async loadMore(): Promise<void> {
    if (this.isLocked()) {
      return Promise.resolve();
    }
    const snapshot = this.config.store.getSnapshot();
    if (snapshot.result == null || snapshot.loadingMatches) {
      return Promise.resolve();
    }
    this.config.store.setLoadingMatches(true);
    return this.doLoadMore(snapshot.result.xuid, snapshot.matches.length);
  }

  public toggleMatch(matchId: string): void {
    if (this.isLocked()) {
      return;
    }
    const { selectedMatchIds } = this.config.store.getSnapshot();
    const next = selectedMatchIds.includes(matchId)
      ? selectedMatchIds.filter((id) => id !== matchId)
      : [...selectedMatchIds, matchId];
    this.config.store.setSelectedMatchIds(next);
  }

  public breakGroup(matchId: string): void {
    if (this.isLocked()) {
      return;
    }
    const { activeGroupings, matches } = this.config.store.getSnapshot();
    const nextGroupings = applyBreakFromGroup(activeGroupings, matches, matchId);
    this.applyGroupingsUpdate(nextGroupings);
  }

  public addToGroup(matchId: string, direction: "above" | "below"): void {
    if (this.isLocked()) {
      return;
    }
    const { activeGroupings, matches } = this.config.store.getSnapshot();
    const nextGroupings = applyAddToAdjacentGroup(activeGroupings, matches, matchId, direction);
    this.applyGroupingsUpdate(nextGroupings);
  }

  public setHideShortGames(hideShortGames: boolean): void {
    if (this.isLocked()) {
      return;
    }
    this.config.store.setHideShortGames(hideShortGames);
  }

  public setSeriesGroupTitle(groupIndex: number, value: string | null): void {
    if (this.isLocked()) {
      return;
    }
    const { seriesGroups } = this.config.store.getSnapshot();
    const next = seriesGroups.map((group, index) =>
      index === groupIndex ? { ...group, titleOverride: value } : group,
    );
    this.config.store.setSeriesGroups(next);
  }

  public setSeriesGroupSubtitle(groupIndex: number, value: string | null): void {
    if (this.isLocked()) {
      return;
    }
    const { seriesGroups } = this.config.store.getSnapshot();
    const next = seriesGroups.map((group, index) =>
      index === groupIndex ? { ...group, subtitleOverride: value } : group,
    );
    this.config.store.setSeriesGroups(next);
  }

  public startTracker(): void {
    if (this.isDisposed) {
      return;
    }
    const snapshot = this.config.store.getSnapshot();
    if (snapshot.completion === "pending") {
      this.finish();
      return;
    }
    if (snapshot.result == null || snapshot.busy || snapshot.completion != null || snapshot.startOutcomeUnknown) {
      return;
    }
    const resumeInitialMatches = this.initialMatchesGeneration === this.generation;
    this.generation++;
    this.config.store.batchUpdate({ busy: true, searchError: null, searching: false, loadingMatches: false });
    this.runStartTracker(snapshot.result.gamertag, snapshot.result.xuid, resumeInitialMatches);
  }

  private isLocked(): boolean {
    const snapshot = this.config.store.getSnapshot();
    return this.isDisposed || snapshot.busy || snapshot.completion != null;
  }

  private applyGroupingsUpdate(nextGroupings: readonly (readonly string[])[]): void {
    const { seriesGroups } = this.config.store.getSnapshot();
    const nextSeriesGroups = alignSeriesGroupsToGroupings(nextGroupings, seriesGroups);
    this.config.store.batchUpdate({
      activeGroupings: nextGroupings,
      seriesGroups: nextSeriesGroups,
    });
  }

  private runSearch(gamertag: string): void {
    void this.doSearch(gamertag);
  }

  private async doSearch(gamertag: string): Promise<void> {
    const { generation } = this;
    try {
      const found = await this.config.individualTrackerService.searchGamertag(gamertag);
      if (this.isDisposed || generation !== this.generation) {
        return;
      }
      if (found == null) {
        this.config.store.batchUpdate({
          searching: false,
          result: null,
          matches: [],
          selectedMatchIds: [],
          searchError: "No matching gamertag found.",
        });
        return;
      }
      this.config.store.batchUpdate({ searching: false, result: found, loadingMatches: true });
      this.runLoadInitialMatches(found.xuid);
    } catch (err: unknown) {
      if (this.isDisposed || generation !== this.generation) {
        return;
      }
      this.config.store.batchUpdate({
        searching: false,
        loadingMatches: false,
        searchError: err instanceof Error ? err.message : "Failed to search gamertag.",
      });
    }
  }

  private runLoadInitialMatches(xuid: string): void {
    this.initialMatchesGeneration = this.generation;
    void this.doLoadInitialMatches(xuid);
  }

  private async doLoadInitialMatches(xuid: string): Promise<void> {
    const { generation } = this;
    try {
      const firstResponse = await this.config.individualTrackerService.getCondensedMatchHistory({
        xuid,
        start: 0,
        count: MATCH_PAGE_SIZE,
        category: "all",
        includeUnavailableDetails: true,
      });
      if (this.isDisposed || generation !== this.generation) {
        return;
      }
      this.initialMatchesGeneration = null;
      const nextSeriesGroups = alignSeriesGroupsToGroupings(firstResponse.suggestedGroupings, []);
      this.config.store.batchUpdate({
        matches: firstResponse.matches,
        activeGroupings: firstResponse.suggestedGroupings,
        seriesGroups: nextSeriesGroups,
        hasMore: firstResponse.matches.length >= MATCH_PAGE_SIZE,
        selectedMatchIds: [],
        loadingMatches: false,
      });
    } catch (err: unknown) {
      if (this.isDisposed || generation !== this.generation) {
        return;
      }
      this.initialMatchesGeneration = null;
      const { searchError } = this.config.store.getSnapshot();
      const historyError = err instanceof Error ? err.message : "Failed to load match history.";
      this.config.store.batchUpdate({
        loadingMatches: false,
        searchError: searchError == null ? historyError : `${searchError} ${historyError}`,
      });
    }
  }

  private async doLoadMore(xuid: string, offset: number): Promise<void> {
    const { generation } = this;
    try {
      const nextResponse = await this.config.individualTrackerService.getCondensedMatchHistory({
        xuid,
        start: offset,
        count: MATCH_PAGE_SIZE,
        category: "all",
        includeUnavailableDetails: true,
      });
      if (this.isDisposed || generation !== this.generation) {
        return;
      }
      const currentMatches = this.config.store.getSnapshot().matches;
      this.config.store.batchUpdate({
        matches: [...currentMatches, ...nextResponse.matches],
        hasMore: nextResponse.matches.length >= MATCH_PAGE_SIZE,
        loadingMatches: false,
      });
    } catch {
      if (this.isDisposed || generation !== this.generation) {
        return;
      }
      this.config.store.setLoadingMatches(false);
    }
  }

  private runStartTracker(gamertag: string, xuid: string, resumeInitialMatches: boolean): void {
    void this.doStartTracker(gamertag, xuid, resumeInitialMatches);
  }

  private async doStartTracker(gamertag: string, xuid: string, resumeInitialMatches: boolean): Promise<void> {
    try {
      await this.config.individualTrackerService.startTracker({ gamertag, xuid });
      if (this.isDisposed) {
        return;
      }
    } catch (err: unknown) {
      if (this.isDisposed) {
        return;
      }
      this.config.store.batchUpdate({
        busy: false,
        searchError: err instanceof Error ? err.message : "Failed to start tracker.",
        loadingMatches: resumeInitialMatches,
        startOutcomeUnknown: true,
      });
      if (!this.isOpen) {
        this.setOpen(false);
        return;
      }
      if (resumeInitialMatches) {
        this.runLoadInitialMatches(xuid);
      }
      return;
    }
    this.finish();
  }

  private finish(): void {
    if (this.config.store.getSnapshot().completion === "notified") {
      return;
    }
    this.config.store.batchUpdate({ busy: false, completion: this.isOpen ? "notified" : "pending" });
    if (this.isOpen) {
      this.config.onTrackerStarted();
    }
  }
}

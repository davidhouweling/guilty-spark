import "@testing-library/jest-dom/vitest";

import type React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  IndividualTrackerService,
  PreparedMatchHistoryEntry,
  TrackerSearchResult,
} from "../../../../services/individual-tracker/types";
import {
  aFakeIndividualTrackerServiceWith,
  aFakeCondensedMatchHistoryEntryWith,
  aFakePreparedMatchHistoryEntryWith,
  aFakeTrackerWith,
} from "../../../../services/individual-tracker/fakes/individual-tracker.fake";
import { AddTrackerDialog } from "../add-tracker-dialog";
import { createAddTrackerDialogSection } from "../create";
import { aFakeIndividualTrackerViewServiceWith } from "../../../../services/individual-tracker/fakes/view.fake";
import { createLiveTrackersSection } from "../../../individual-tracker-manager/live-trackers/create";

vi.mock("../../../icons/rank-icon", () => ({
  RankIcon: (): React.ReactNode => <span data-testid="rank-icon" />,
}));

vi.mock("../../../icons/team-icon", () => ({
  TeamIcon: (): React.ReactNode => <span data-testid="team-icon" />,
}));

afterEach(() => {
  cleanup();
});

it("keeps the dialog open when close is rejected and blocks dismissal during start", async () => {
  let resolveStart!: (value: Awaited<ReturnType<IndividualTrackerService["startTracker"]>>) => void;
  const service = aFakeIndividualTrackerServiceWith();
  const start = vi.spyOn(service, "startTracker").mockImplementation(
    async () =>
      new Promise((resolve) => {
        resolveStart = resolve;
      }),
  );
  const onClose = vi.fn<() => void>();
  const onTrackerStarted = vi.fn<() => void>();
  const Section = createAddTrackerDialogSection({ individualTrackerService: service });
  render(
    <Section
      isOpen={true}
      onClose={onClose}
      onTrackerStarted={onTrackerStarted}
      onImportPendingClosed={vi.fn<() => void>()}
    />,
  );
  fireEvent.change(screen.getByLabelText("Gamertag"), { target: { value: "Chief" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Start tracker" })).toBeEnabled();
  });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onClose).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Start tracker" }));

  expect(screen.getByRole("button", { name: "Close Add Tracker" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Starting..." })).toBeDisabled();
  expect(screen.queryByLabelText("Gamertag")).not.toBeInTheDocument();
  fireEvent.keyDown(document, { key: "Escape" });
  const overlay = screen.getByRole("dialog").parentElement;
  if (overlay == null) {
    throw new Error("Missing dialog overlay");
  }
  fireEvent.mouseDown(overlay);
  expect(onClose).toHaveBeenCalledOnce();
  resolveStart({ tracker: aFakeTrackerWith() });
  await waitFor(() => {
    expect(onTrackerStarted).toHaveBeenCalledOnce();
  });
  expect(start).toHaveBeenCalledOnce();
});

it("directs users to inspect trackers and blocks starting again until closing", async () => {
  const service = aFakeIndividualTrackerServiceWith();
  const start = vi.spyOn(service, "startTracker").mockRejectedValue(new Error("Connection lost"));
  const onClose = vi.fn<() => void>();
  const onTrackerStarted = vi.fn<() => void>();
  const onStartUnconfirmedClosed = vi.fn<() => void>();
  const Section = createAddTrackerDialogSection({ individualTrackerService: service });
  const props = { onClose, onTrackerStarted, onStartUnconfirmedClosed, onImportPendingClosed: vi.fn<() => void>() };
  const { rerender } = render(<Section {...props} isOpen={true} />);
  fireEvent.change(screen.getByLabelText("Gamertag"), { target: { value: "Chief" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Start tracker" })).toBeEnabled();
  });
  fireEvent.click(screen.getByRole("button", { name: "Start tracker" }));
  expect(await screen.findByText(/inspect existing trackers before trying again/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Start tracker" })).toBeDisabled();
  expect(start).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onClose).toHaveBeenCalledOnce();
  rerender(<Section {...props} isOpen={false} />);
  expect(onStartUnconfirmedClosed).toHaveBeenCalledOnce();
  rerender(<Section {...props} isOpen={true} />);
  expect(screen.queryByText(/inspect existing trackers before trying again/)).not.toBeInTheDocument();
});

it("shows inspection guidance in the manager when the dialog closes before start fails", async () => {
  let rejectStart!: (reason: Error) => void;
  const service = aFakeIndividualTrackerServiceWith();
  vi.spyOn(service, "startTracker").mockImplementation(
    async () =>
      new Promise((_, reject) => {
        rejectStart = reject;
      }),
  );
  const { Component, controller } = createLiveTrackersSection({
    individualTrackerService: service,
    individualTrackerViewService: aFakeIndividualTrackerViewServiceWith(),
  });
  render(<Component />);
  act(() => {
    controller.setSessionContext("user", null, null);
  });
  fireEvent.click(screen.getByRole("button", { name: /Add tracker/i }));
  fireEvent.change(screen.getByLabelText("Gamertag"), { target: { value: "Chief" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Start tracker" })).toBeEnabled();
  });
  fireEvent.click(screen.getByRole("button", { name: "Start tracker" }));
  act(() => {
    controller.resetForUnauthenticated();
  });
  await waitFor(() => {
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
  act(() => {
    rejectStart(new Error("Connection lost"));
  });
  expect(await screen.findByText(/Inspect existing trackers before trying again/)).toBeVisible();
});

it("retries after a parent rejects closing the import failure", async () => {
  const service = aFakeIndividualTrackerServiceWith({
    condensedMatchHistory: {
      matches: [aFakeCondensedMatchHistoryEntryWith({ matchId: "m1" })],
      suggestedGroupings: [],
    },
  });
  vi.spyOn(service, "startTracker").mockResolvedValueOnce({
    tracker: aFakeTrackerWith(),
    importResult: { success: false, error: "offline" },
  });
  const onTrackerStarted = vi.fn<() => void>();
  const onImportPendingClosed = vi.fn<() => void>();
  const Section = createAddTrackerDialogSection({ individualTrackerService: service });
  const { container } = render(
    <Section
      isOpen={true}
      onClose={vi.fn<() => void>()}
      onTrackerStarted={onTrackerStarted}
      onImportPendingClosed={onImportPendingClosed}
    />,
  );
  fireEvent.change(screen.getByLabelText("Gamertag"), { target: { value: "Chief" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByText("Slayer: Live Fire");
  const match = container.querySelector<HTMLInputElement>("#match-m1");
  if (match == null) {
    throw new Error("Missing match selection");
  }
  fireEvent.click(match);
  fireEvent.click(screen.getByRole("button", { name: "Start tracker" }));
  await screen.findByRole("button", { name: "Retry import" });
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onImportPendingClosed).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Retry import" }));
  await waitFor(() => {
    expect(onTrackerStarted).toHaveBeenCalledOnce();
  });
});

it("refreshes once when import fails after the parent closes the busy dialog", async () => {
  let resolveStart!: (value: Awaited<ReturnType<IndividualTrackerService["startTracker"]>>) => void;
  const service = aFakeIndividualTrackerServiceWith({
    condensedMatchHistory: {
      matches: [aFakeCondensedMatchHistoryEntryWith({ matchId: "m1" })],
      suggestedGroupings: [],
    },
  });
  vi.spyOn(service, "startTracker").mockImplementation(
    async () =>
      new Promise((resolve) => {
        resolveStart = resolve;
      }),
  );
  const onImportPendingClosed = vi.fn<() => void>();
  const Section = createAddTrackerDialogSection({ individualTrackerService: service });
  const props = { onClose: vi.fn<() => void>(), onTrackerStarted: vi.fn<() => void>(), onImportPendingClosed };
  const { container, rerender } = render(<Section {...props} isOpen={true} />);
  fireEvent.change(screen.getByLabelText("Gamertag"), { target: { value: "Chief" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByText("Slayer: Live Fire");
  const match = container.querySelector<HTMLInputElement>("#match-m1");
  if (match == null) {
    throw new Error("Missing match selection");
  }
  fireEvent.click(match);
  fireEvent.click(screen.getByRole("button", { name: "Start tracker" }));
  rerender(<Section {...props} isOpen={false} />);
  expect(onImportPendingClosed).not.toHaveBeenCalled();
  act(() => {
    resolveStart({ tracker: aFakeTrackerWith(), importResult: { success: false, error: "offline" } });
  });
  await waitFor(() => {
    expect(onImportPendingClosed).toHaveBeenCalledOnce();
  });
  rerender(<Section {...props} isOpen={false} />);
  expect(onImportPendingClosed).toHaveBeenCalledOnce();
  rerender(<Section {...props} isOpen={true} />);
  expect(screen.getByRole("button", { name: "Retry import" })).toBeVisible();
  rerender(<Section {...props} isOpen={false} />);
  expect(onImportPendingClosed).toHaveBeenCalledTimes(2);
});

it("refreshes the manager on failed import close and retries after reopening", async () => {
  let resolveSync!: () => void;
  const service = aFakeIndividualTrackerServiceWith({
    trackers: [],
    condensedMatchHistory: {
      matches: [aFakeCondensedMatchHistoryEntryWith({ matchId: "m1" })],
      suggestedGroupings: [],
    },
  });
  const originalStart = service.startTracker.bind(service);
  const start = vi.spyOn(service, "startTracker").mockImplementationOnce(async (request) => ({
    ...(await originalStart(request)),
    importResult: { success: false, error: "offline" },
  }));
  const sync = vi.spyOn(service, "syncMatchesToTracker").mockImplementation(
    async () =>
      new Promise<void>((resolve) => {
        resolveSync = resolve;
      }),
  );
  const list = vi.spyOn(service, "listTrackers");
  const { Component, controller } = createLiveTrackersSection({
    individualTrackerService: service,
    individualTrackerViewService: aFakeIndividualTrackerViewServiceWith(),
  });
  const { container } = render(<Component />);
  act(() => {
    controller.setSessionContext("user", null, null);
  });
  await waitFor(() => {
    expect(list).toHaveBeenCalled();
  });
  fireEvent.click(screen.getByRole("button", { name: /Add tracker/i }));
  fireEvent.change(screen.getByLabelText("Gamertag"), { target: { value: "Chief" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByText("Slayer: Live Fire");
  const match = container.querySelector<HTMLInputElement>("#match-m1");
  if (match == null) {
    throw new Error("Missing match selection");
  }
  fireEvent.click(match);
  fireEvent.click(screen.getByRole("button", { name: "Start tracker" }));
  await screen.findByRole("button", { name: "Retry import" });
  expect(screen.getByText(/Tracker created, but importing past games failed: offline/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  const row = await screen.findByTestId("tracker-row");
  expect(within(row).getByText("Fake Spartan")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /Add tracker/i }));
  fireEvent.click(screen.getByRole("button", { name: "Retry import" }));
  await waitFor(() => {
    expect(sync).toHaveBeenCalledOnce();
  });
  expect(screen.getByRole("button", { name: "Importing..." })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Close Add Tracker" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  resolveSync();
  await waitFor(() => {
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
  expect(start).toHaveBeenCalledOnce();
  expect(sync).toHaveBeenCalledWith({
    trackerId: "fake-tracker-id",
    selectedMatchIds: ["m1"],
    seriesGroups: [],
    mergeExisting: true,
  });
});

function aFakeSearchResult(overrides?: Partial<TrackerSearchResult>): TrackerSearchResult {
  return {
    gamertag: "Chief",
    xuid: "xuid-1",
    rankLabel: "Gold 5",
    csrLabel: "1200",
    currentRankTier: "Gold",
    currentRankSubTier: 5,
    currentRankMeasurementMatchesRemaining: null,
    currentRankInitialMeasurementMatches: null,
    allTimePeakRankLabel: "Platinum 1",
    allTimePeakCsrLabel: "1300",
    allTimePeakRankTier: "Platinum",
    allTimePeakRankSubTier: 1,
    seasonPeakCsrLabel: "1250",
    seasonPeakRankTier: "Gold",
    seasonPeakRankSubTier: 6,
    matchmadeMatchCount: 20,
    customMatchCount: 8,
    ...overrides,
  };
}

function aFakeMatch(matchId: string): PreparedMatchHistoryEntry {
  return aFakePreparedMatchHistoryEntryWith({ matchId, mapName: "Aquarius" });
}

const defaultProps = {
  open: true,
  busy: false,
  importing: false,
  importError: null,
  completion: null,
  query: "",
  searching: false,
  searchError: null,
  result: null,
  visibleMatches: null,
  hasUnavailableMatchDetails: false,
  activeGroupings: [] as readonly (readonly string[])[],
  loadingMatches: false,
  hasMore: false,
  selectedMatchIds: new Set<string>(),
  seriesGroups: [] as const,
  hideShortGames: true,
  canStart: false,
  onClose: vi.fn<() => void>(),
  onQueryChange: vi.fn<(v: string) => void>(),
  onSearch: vi.fn<() => void>(),
  onMatchToggle: vi.fn<(id: string) => void>(),
  onLoadMore: vi.fn<() => Promise<void>>(async () => Promise.resolve()),
  onAddToAboveGroup: vi.fn<(id: string) => void>(),
  onAddToBelowGroup: vi.fn<(id: string) => void>(),
  onBreakFromGroup: vi.fn<(id: string) => void>(),
  onHideShortGamesChange: vi.fn<(v: boolean) => void>(),
  onSeriesGroupTitleChange: vi.fn<(i: number, v: string | null) => void>(),
  onSeriesGroupSubtitleChange: vi.fn<(i: number, v: string | null) => void>(),
  onStartTracker: vi.fn<() => void>(),
};

describe("AddTrackerDialog", () => {
  it("renders null when closed", () => {
    const { container } = render(<AddTrackerDialog {...defaultProps} open={false} />);

    expect(container).toBeEmptyDOMElement();
  });

  it("renders the dialog title when open", () => {
    render(<AddTrackerDialog {...defaultProps} />);

    expect(screen.getByText("Add Tracker")).toBeInTheDocument();
  });

  it("calls onQueryChange when the gamertag input changes", () => {
    const onQueryChange = vi.fn<(v: string) => void>();
    render(<AddTrackerDialog {...defaultProps} onQueryChange={onQueryChange} />);

    fireEvent.change(screen.getByLabelText("Gamertag"), { target: { value: "Chief" } });

    expect(onQueryChange).toHaveBeenCalledWith("Chief");
  });

  it("calls onSearch when Search is clicked", () => {
    const onSearch = vi.fn<() => void>();
    render(<AddTrackerDialog {...defaultProps} query="Chief" onSearch={onSearch} />);

    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    expect(onSearch).toHaveBeenCalledOnce();
  });

  it("disables Search button when query is empty", () => {
    render(<AddTrackerDialog {...defaultProps} query="" />);

    expect(screen.getByRole("button", { name: "Search" })).toBeDisabled();
  });

  it("shows the search error alert when searchError is set", () => {
    render(<AddTrackerDialog {...defaultProps} searchError="No matching gamertag found." />);

    expect(screen.getByText("No matching gamertag found.")).toBeInTheDocument();
  });

  it("shows the tracker summary when result is set", () => {
    render(<AddTrackerDialog {...defaultProps} result={aFakeSearchResult()} />);

    expect(screen.getByText("Current rank:")).toBeInTheDocument();
  });

  it("shows muted prompt when result is null", () => {
    render(<AddTrackerDialog {...defaultProps} result={null} />);

    expect(screen.getByText("Search for a gamertag first to load recent matches.")).toBeInTheDocument();
  });

  it("renders match cards when visibleMatches is set", () => {
    render(
      <AddTrackerDialog
        {...defaultProps}
        result={aFakeSearchResult()}
        visibleMatches={[aFakeMatch("m1")]}
        activeGroupings={[]}
        loadingMatches={false}
      />,
    );

    expect(screen.getByText("Slayer: Aquarius")).toBeInTheDocument();
  });

  it("warns when match details are unavailable", () => {
    render(
      <AddTrackerDialog
        {...defaultProps}
        result={aFakeSearchResult()}
        visibleMatches={[aFakePreparedMatchHistoryEntryWith({ matchId: "m1", detailStatus: "unavailable" })]}
        hasUnavailableMatchDetails={true}
      />,
    );

    expect(screen.getByText(/Some match details are unavailable/)).toBeInTheDocument();
  });

  it("calls onStartTracker when Start tracker is clicked", async () => {
    const onStartTracker = vi.fn<() => void>();
    render(<AddTrackerDialog {...defaultProps} canStart={true} onStartTracker={onStartTracker} />);

    fireEvent.click(screen.getByRole("button", { name: "Start tracker" }));

    await waitFor(() => {
      expect(onStartTracker).toHaveBeenCalledOnce();
    });
  });

  it("disables Start tracker when canStart is false", () => {
    render(<AddTrackerDialog {...defaultProps} canStart={false} />);

    expect(screen.getByRole("button", { name: "Start tracker" })).toBeDisabled();
  });

  it("calls onClose when Cancel is clicked", () => {
    const onClose = vi.fn<() => void>();
    render(<AddTrackerDialog {...defaultProps} onClose={onClose} />);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows busy label on Start tracker button when busy", () => {
    render(<AddTrackerDialog {...defaultProps} busy={true} canStart={true} />);

    expect(screen.getByRole("button", { name: "Starting..." })).toBeInTheDocument();
  });
});

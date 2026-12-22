import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { aFakeActiveSeriesSummaryWith } from "../../../../services/individual-tracker/fakes/individual-tracker.fake";
import type { NeatQueueDiscoverySnapshot } from "../types";
import { NeatQueueDiscoveryDialog } from "../neatqueue-discovery-dialog";

function aSnapshotWith(overrides: Partial<NeatQueueDiscoverySnapshot> = {}): NeatQueueDiscoverySnapshot {
  return {
    isOpen: true,
    isLoading: true,
    series: [],
    busySeriesKey: null,
    errorMessage: null,
    successMessage: null,
    ...overrides,
  };
}

describe("NeatQueueDiscoveryDialog", () => {
  it("announces loading and renders empty or error states without conflating them", () => {
    const props = {
      state: aSnapshotWith(),
      onClose: vi.fn(),
      onRefresh: vi.fn(),
      onFollow: vi.fn(),
    };
    const { rerender } = render(<NeatQueueDiscoveryDialog {...props} />);

    const dialog = screen.getByRole("dialog", { name: "Browse NeatQueue" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(screen.getByText("Loading active NeatQueue series...").closest("section")?.getAttribute("aria-live")).toBe(
      "polite",
    );

    rerender(<NeatQueueDiscoveryDialog {...props} state={aSnapshotWith({ isLoading: false })} />);
    expect(screen.getByText("No active NeatQueue series were found. Refresh to check again.").textContent).toContain(
      "No active NeatQueue series",
    );

    rerender(
      <NeatQueueDiscoveryDialog
        {...props}
        state={aSnapshotWith({ isLoading: false, errorMessage: "Discovery unavailable" })}
      />,
    );
    expect(screen.getByText("Discovery unavailable").textContent).toBe("Discovery unavailable");
    expect(screen.queryByText("No active NeatQueue series were found. Refresh to check again.")).toBeNull();
  });

  it("disables every follow action while one series is being followed", () => {
    const first = { ...aFakeActiveSeriesSummaryWith({ title: "Finals" }), key: "first", isFollowed: false };
    const second = { ...aFakeActiveSeriesSummaryWith({ title: "Semi-finals" }), key: "second", isFollowed: false };
    render(
      <NeatQueueDiscoveryDialog
        state={aSnapshotWith({ isLoading: false, series: [first, second], busySeriesKey: "first" })}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onFollow={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Following..." }).getAttribute("disabled")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Track series" }).getAttribute("disabled")).not.toBeNull();
  });
});

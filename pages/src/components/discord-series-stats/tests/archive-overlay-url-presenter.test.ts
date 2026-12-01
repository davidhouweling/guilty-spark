import { afterEach, describe, expect, it, vi } from "vitest";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { DEFAULT_ALL_SETTINGS } from "../../live-tracker/settings/types";
import { ArchiveOverlayUrlPresenter } from "../archive-overlay-url-presenter";
import { ArchiveOverlayUrlStore } from "../archive-overlay-url-store";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState({}, "", "/");
});

describe("ArchiveOverlayUrlPresenter", () => {
  it("copies the current archive URL and resets its copied state", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    window.history.replaceState({}, "", "/stats/discord/guild/queue?keep=yes#match-one");
    const store = new ArchiveOverlayUrlStore();
    const presenter = new ArchiveOverlayUrlPresenter({ store });

    expect(presenter.present(store.getSnapshot())).toEqual({ label: "Copy URL for OBS", disabled: false });
    presenter.copy(DEFAULT_ALL_SETTINGS, true);

    const copiedUrl = Preconditions.checkExists(writeText.mock.calls[0]?.[0], "Clipboard URL is missing");
    const url = new URL(copiedUrl);
    expect(url.pathname).toBe("/stats/discord/guild/queue");
    expect(url.searchParams.get("keep")).toBe("yes");
    expect(url.searchParams.get("viewMode")).toBe("streamer");
    expect(url.searchParams.get("viewPreview")).toBe("false");
    expect(url.hash).toBe("#match-one");

    await Promise.resolve();
    expect(presenter.present(store.getSnapshot())).toEqual({ label: "Copied!", disabled: true });

    vi.advanceTimersByTime(2000);
    expect(presenter.present(store.getSnapshot())).toEqual({ label: "Copy URL for OBS", disabled: false });
    presenter.dispose();
  });

  it("does not mark the URL copied when clipboard access fails", async () => {
    const error = new Error("Clipboard unavailable");
    const writeText = vi.fn<(text: string) => Promise<void>>().mockRejectedValue(error);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const store = new ArchiveOverlayUrlStore();
    const presenter = new ArchiveOverlayUrlPresenter({ store });

    presenter.copy(DEFAULT_ALL_SETTINGS, true);
    await Promise.resolve();

    expect(store.getSnapshot()).toEqual({ copied: false });
    expect(consoleError).toHaveBeenCalledWith("Failed to copy archive overlay URL:", error);
    presenter.dispose();
  });
});

import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import type { ReactElement } from "react";
import { Dialog } from "../../../dialog/dialog";
import { SeriesSettingsDialog } from "../../../series-settings/series-settings-dialog";
import { DEFAULT_ALL_SETTINGS } from "../types";

afterEach(cleanup);

function RemountingSettingsDialog(): ReactElement {
  const [isOpen, setIsOpen] = useState(false);
  const [isStreamerMode, setIsStreamerMode] = useState(false);
  const dialog = isOpen ? (
    <Dialog
      open
      title="Overlay Settings"
      onClose={(): void => {
        setIsOpen(false);
      }}
    >
      <button
        type="button"
        onClick={(): void => {
          setIsStreamerMode(true);
        }}
      >
        Switch display mode
      </button>
      <button
        type="button"
        onClick={(): void => {
          setIsOpen(false);
        }}
      >
        Close settings
      </button>
    </Dialog>
  ) : null;

  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label="Open overlay settings"
        onClick={(): void => {
          setIsOpen(true);
        }}
      >
        Settings
      </button>
      {isStreamerMode ? <section>{dialog}</section> : <div>{dialog}</div>}
    </>
  );
}

function StatefulLiveSettingsDialog(): ReactElement {
  const [settings, setSettings] = useState(DEFAULT_ALL_SETTINGS);
  const [isOpen, setIsOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={(): void => {
          setIsOpen(true);
        }}
      >
        Open overlay settings
      </button>
      <SeriesSettingsDialog
        context="live"
        isOpen={isOpen}
        settings={settings}
        viewMode="wide"
        onClose={(): void => {
          setIsOpen(false);
        }}
        onSettingsChange={setSettings}
        onViewModeChange={(): void => undefined}
        onViewPreviewChange={(): void => undefined}
      />
    </>
  );
}

describe("SeriesSettingsDialog", () => {
  it("preserves font slider order, values and full settings updates", () => {
    expect.assertions(11);
    const fontSizes = { queueInfo: 60, score: 70, teams: 80, tabs: 90, ticker: 100 };
    const settings = { ...DEFAULT_ALL_SETTINGS, global: { ...DEFAULT_ALL_SETTINGS.global, fontSizes } };
    const onSettingsChange = vi.fn();
    render(
      <SeriesSettingsDialog
        context="live"
        isOpen
        settings={settings}
        viewMode="wide"
        onClose={vi.fn()}
        onSettingsChange={onSettingsChange}
        onViewModeChange={vi.fn()}
        onViewPreviewChange={vi.fn()}
      />,
    );
    const sections = [
      ["Queue Info", "queueInfo", 60],
      ["Score", "score", 70],
      ["Teams", "teams", 80],
      ["Tabs", "tabs", 90],
      ["Info Ticker", "ticker", 100],
    ] as const;
    expect(screen.getAllByRole("slider").map((slider) => slider.getAttribute("aria-label"))).toEqual(
      sections.map(([label]) => `${label} font size`),
    );
    for (const [label, key, value] of sections) {
      const slider = screen.getByRole("slider", { name: `${label} font size` });
      expect(slider).toHaveValue(value.toString());
      fireEvent.change(slider, { target: { value: "120" } });
      expect(onSettingsChange).toHaveBeenLastCalledWith({
        ...settings,
        global: { ...settings.global, fontSizes: { ...fontSizes, [key]: 120 } },
      });
    }
  });

  it("retains live controls and callbacks in the shared dialog", () => {
    const onClose = vi.fn();
    const onViewModeChange = vi.fn();
    const onSettingsChange = vi.fn();
    render(
      <SeriesSettingsDialog
        context="live"
        isOpen
        settings={DEFAULT_ALL_SETTINGS}
        viewMode="wide"
        onClose={onClose}
        onSettingsChange={onSettingsChange}
        onViewModeChange={onViewModeChange}
        onViewPreviewChange={vi.fn()}
      />,
    );
    expect(screen.getByRole("dialog", { name: "Overlay Settings" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Team Colors" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Team Names" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Share Settings" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Streamer Overlay" }));
    expect(onViewModeChange).toHaveBeenCalledWith("streamer");
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Finals" } });
    expect(onSettingsChange).toHaveBeenCalledWith({
      ...DEFAULT_ALL_SETTINGS,
      series: { ...DEFAULT_ALL_SETTINGS.series, titleOverride: "Finals" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: /Disable toggling to player names/ }));
    expect(onSettingsChange).toHaveBeenLastCalledWith({
      ...DEFAULT_ALL_SETTINGS,
      series: { ...DEFAULT_ALL_SETTINGS.series, disableTeamPlayerNames: true },
    });
    const dialog = screen.getByRole("dialog", { name: "Overlay Settings" });
    const buttons = dialog.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
    const first = buttons.item(0);
    const last = buttons.item(buttons.length - 1);
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("preserves unrelated live settings when changing colors, display and ticker options", () => {
    const scrollDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
    try {
      const onSettingsChange = vi.fn();
      const props = {
        context: "live" as const,
        isOpen: true,
        viewMode: "wide" as const,
        availablePlayers: [{ id: "123", name: "Player" }],
        onClose: vi.fn(),
        onSettingsChange,
        onViewModeChange: vi.fn(),
        onViewPreviewChange: vi.fn(),
      };
      const settings = DEFAULT_ALL_SETTINGS;
      const { rerender } = render(<SeriesSettingsDialog {...props} settings={settings} />);

      fireEvent.click(screen.getByRole("button", { name: "Select Eagle Team Color" }));
      fireEvent.click(screen.getByRole("button", { name: "Jade" }));
      expect(onSettingsChange).toHaveBeenLastCalledWith({
        ...settings,
        global: {
          ...settings.global,
          colors: {
            ...settings.global.colors,
            observerView: { ...settings.global.colors.observerView, eagleColor: "jade" },
          },
        },
      });
      fireEvent.click(screen.getByRole("button", { name: "Player View" }));
      expect(onSettingsChange).toHaveBeenLastCalledWith({
        ...settings,
        global: { ...settings.global, colors: { ...settings.global.colors, mode: "player" } },
      });

      const playerSettings = {
        ...settings,
        global: { ...settings.global, colors: { ...settings.global.colors, mode: "player" as const } },
      };
      rerender(<SeriesSettingsDialog {...props} settings={playerSettings} />);
      fireEvent.change(screen.getByLabelText("Select Your Player"), { target: { value: "123" } });
      expect(onSettingsChange).toHaveBeenLastCalledWith({
        ...playerSettings,
        global: {
          ...playerSettings.global,
          colors: {
            ...playerSettings.global.colors,
            playerView: { ...playerSettings.global.colors.playerView, selectedPlayerId: "123" },
          },
        },
      });
      fireEvent.click(screen.getByRole("checkbox", { name: "Show Score" }));
      expect(onSettingsChange).toHaveBeenLastCalledWith({
        ...playerSettings,
        global: {
          ...playerSettings.global,
          display: { ...playerSettings.global.display, showScore: false },
        },
      });
      fireEvent.click(screen.getByRole("checkbox", { name: /Show Objective Statistics/ }));
      expect(onSettingsChange).toHaveBeenLastCalledWith({
        ...playerSettings,
        global: {
          ...playerSettings.global,
          ticker: { ...playerSettings.global.ticker, showObjectiveStats: true },
        },
      });
    } finally {
      if (scrollDescriptor == null) {
        Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      } else {
        Object.defineProperty(Element.prototype, "scrollIntoView", scrollDescriptor);
      }
    }
  });

  it("selects view modes and only shows the live preview control in streamer mode", () => {
    const onViewModeChange = vi.fn();
    const onViewPreviewChange = vi.fn();
    const props = {
      context: "live" as const,
      isOpen: true,
      settings: DEFAULT_ALL_SETTINGS,
      onClose: vi.fn(),
      onSettingsChange: vi.fn(),
      onViewModeChange,
      onViewPreviewChange,
    };
    const { rerender } = render(<SeriesSettingsDialog {...props} viewMode="standard" />);

    expect(screen.getByText("Select how to display the tracker")).toBeInTheDocument();
    expect(screen.queryByText("Select how to display the archived series")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /Preview overlay background/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Narrow View" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Wide View" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("checkbox", { name: /Preview Mode/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Wide View" }));
    expect(onViewModeChange).toHaveBeenLastCalledWith("wide");

    rerender(<SeriesSettingsDialog {...props} viewMode="wide" />);
    expect(screen.getByRole("button", { name: "Wide View" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Narrow View" }));
    expect(onViewModeChange).toHaveBeenLastCalledWith("standard");
    fireEvent.click(screen.getByRole("button", { name: "Streamer Overlay" }));
    expect(onViewModeChange).toHaveBeenLastCalledWith("streamer");

    rerender(<SeriesSettingsDialog {...props} viewMode="streamer" />);
    expect(screen.getByRole("button", { name: "Streamer Overlay" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("checkbox", { name: "Preview Mode (press F11 to toggle full screen)" }));
    expect(onViewPreviewChange).toHaveBeenCalledWith(true);
    expect(props.onSettingsChange).not.toHaveBeenCalled();
  });

  it("returns focus to the current settings trigger after the dialog remounts across display modes", () => {
    render(<RemountingSettingsDialog />);
    const trigger = screen.getByRole("button", { name: "Open overlay settings" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Switch display mode" }));
    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    expect(trigger).toHaveFocus();
  });

  it("keeps the live title input focused while settings updates rerender the dialog", async () => {
    const user = userEvent.setup();
    render(<StatefulLiveSettingsDialog />);

    await user.click(screen.getByRole("button", { name: "Open overlay settings" }));
    const titleInput = screen.getByRole("textbox", { name: "Title" });
    await user.type(titleInput, "Finals");

    expect(titleInput).toHaveValue("Finals");
    expect(titleInput).toHaveFocus();
  });
});

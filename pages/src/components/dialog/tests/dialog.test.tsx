import "@testing-library/jest-dom/vitest";

import { useState } from "react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { Dialog } from "../dialog";

function DialogLauncher(): ReactElement {
  const [isOpen, setIsOpen] = useState(false);

  return (
    <>
      <button type="button" aria-haspopup="dialog">
        Settings
      </button>
      <button
        type="button"
        onClick={(): void => {
          setIsOpen(true);
        }}
      >
        Open head to head
      </button>
      <Dialog
        open={isOpen}
        title="Head to head"
        onClose={(): void => {
          setIsOpen(false);
        }}
      >
        <p>Matchup details</p>
      </Dialog>
    </>
  );
}

function EditableDialog(): ReactElement {
  const [title, setTitle] = useState("");

  return (
    <>
      <button type="button" aria-haspopup="dialog">
        Settings
      </button>
      <Dialog open title="Series Settings" onClose={() => undefined}>
        <label htmlFor="series-title">Series title</label>
        <input
          id="series-title"
          value={title}
          onChange={(event): void => {
            setTitle(event.currentTarget.value);
          }}
        />
      </Dialog>
    </>
  );
}

afterEach(() => {
  cleanup();
});

describe("Dialog", () => {
  it("renders nothing when closed", () => {
    render(
      <Dialog open={false} title="Add tracker" onClose={() => undefined}>
        <p>Body content</p>
      </Dialog>,
    );

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText("Body content")).not.toBeInTheDocument();
  });

  it("renders an accessible dialog labelled by its title when open", () => {
    render(
      <Dialog open title="Add tracker" onClose={() => undefined}>
        <p>Body content</p>
      </Dialog>,
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleName("Add tracker");
    expect(screen.getByText("Body content")).toBeInTheDocument();
  });

  it("calls onClose when Escape is pressed", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    render(
      <Dialog open title="Add tracker" onClose={onClose}>
        <p>Body content</p>
      </Dialog>,
    );

    await user.keyboard("{Escape}");

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("calls onClose when the overlay is clicked", async () => {
    expect.assertions(2);
    const user = userEvent.setup();
    const onClose = vi.fn();

    render(
      <Dialog open title="Add tracker" onClose={onClose}>
        <p>Body content</p>
      </Dialog>,
    );

    const overlay = screen.getByRole("dialog").parentElement;
    expect(overlay).not.toBeNull();
    if (overlay !== null) {
      await user.click(overlay);
    }

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("calls onClose when the close button is clicked", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    render(
      <Dialog open title="Add tracker" onClose={onClose}>
        <p>Body content</p>
      </Dialog>,
    );

    await user.click(screen.getByRole("button", { name: "Close Add tracker" }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("blocks all dismissal paths while disabled and restores them when enabled", () => {
    const onClose = vi.fn<() => void>();
    const { rerender } = render(
      <Dialog open title="Add tracker" onClose={onClose} closeDisabled={true}>
        <button type="button">Action</button>
      </Dialog>,
    );
    const close = screen.getByRole("button", { name: "Close Add tracker" });
    const overlay = screen.getByRole("dialog").parentElement;
    if (overlay == null) {
      throw new Error("Missing dialog overlay");
    }

    expect(close).toBeDisabled();
    fireEvent.click(close);
    fireEvent.mouseDown(overlay);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    rerender(
      <Dialog open title="Add tracker" onClose={onClose} closeDisabled={false}>
        <button type="button">Action</button>
      </Dialog>,
    );
    expect(close).toBeEnabled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps focus inside when closing and all other controls become disabled", () => {
    const onClose = vi.fn<() => void>();
    const { rerender } = render(
      <Dialog open title="Add tracker" onClose={onClose} footer={<button type="button">Start</button>}>
        <p>Body content</p>
      </Dialog>,
    );
    screen.getByRole("button", { name: "Close Add tracker" }).focus();
    rerender(
      <Dialog
        open
        title="Add tracker"
        onClose={onClose}
        closeDisabled={true}
        footer={
          <button type="button" disabled>
            Start
          </button>
        }
      >
        <p>Body content</p>
      </Dialog>,
    );

    fireEvent.keyDown(document, { key: "Tab" });
    expect(screen.getByRole("dialog")).toHaveFocus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps keyboard focus within the dialog", () => {
    render(
      <Dialog open title="Add tracker" onClose={() => undefined}>
        <button type="button">Last control</button>
      </Dialog>,
    );

    const first = screen.getByRole("button", { name: "Close Add tracker" });
    const last = screen.getByRole("button", { name: "Last control" });
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();
  });

  it("restores focus to the opener when another dialog trigger is present", async () => {
    const user = userEvent.setup();
    render(<DialogLauncher />);

    const opener = screen.getByRole("button", { name: "Open head to head" });
    await user.click(opener);
    await user.click(screen.getByRole("button", { name: "Close Head to head" }));

    expect(opener).toHaveFocus();
  });

  it("falls back to the previously focused element when the explicit target is disconnected", () => {
    const returnFocusRef = { current: document.createElement("button") };
    const { rerender } = render(
      <>
        <button type="button">Opener</button>
        <Dialog open={false} title="Settings" onClose={() => undefined} returnFocusRef={returnFocusRef}>
          <p>Settings content</p>
        </Dialog>
      </>,
    );
    const opener = screen.getByRole("button", { name: "Opener" });
    opener.focus();
    rerender(
      <>
        <button type="button">Opener</button>
        <Dialog open title="Settings" onClose={() => undefined} returnFocusRef={returnFocusRef}>
          <p>Settings content</p>
        </Dialog>
      </>,
    );
    rerender(
      <>
        <button type="button">Opener</button>
        <Dialog open={false} title="Settings" onClose={() => undefined} returnFocusRef={returnFocusRef}>
          <p>Settings content</p>
        </Dialog>
      </>,
    );
    expect(opener).toHaveFocus();
  });

  it("falls back to a dialog trigger when neither focus target is usable", () => {
    const returnFocusRef = { current: document.createElement("button") };
    const { rerender } = render(
      <>
        <button type="button" aria-haspopup="dialog">
          Settings
        </button>
        <Dialog open title="Settings" onClose={() => undefined} returnFocusRef={returnFocusRef}>
          <p>Settings content</p>
        </Dialog>
      </>,
    );
    rerender(
      <>
        <button type="button" aria-haspopup="dialog">
          Settings
        </button>
        <Dialog open={false} title="Settings" onClose={() => undefined} returnFocusRef={returnFocusRef}>
          <p>Settings content</p>
        </Dialog>
      </>,
    );
    expect(screen.getByRole("button", { name: "Settings" })).toHaveFocus();
  });

  it("keeps focus in the title input while typing", async () => {
    const user = userEvent.setup();
    render(<EditableDialog />);

    const titleInput = screen.getByRole("textbox", { name: "Series title" });
    await user.type(titleInput, "Updated title");

    expect(titleInput).toHaveValue("Updated title");
    expect(titleInput).toHaveFocus();
  });

  it("does not call onClose when content inside the panel is clicked", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    render(
      <Dialog open title="Add tracker" onClose={onClose}>
        <p>Body content</p>
      </Dialog>,
    );

    await user.click(screen.getByText("Body content"));

    expect(onClose).not.toHaveBeenCalled();
  });
});

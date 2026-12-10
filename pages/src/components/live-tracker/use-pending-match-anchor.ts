import { useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { PendingMatchAnchor } from "./types";
export function usePendingMatchAnchor(inherited?: RefObject<PendingMatchAnchor>): RefObject<PendingMatchAnchor> {
  const own = useRef<PendingMatchAnchor>({
    hash: typeof window === "undefined" ? "" : window.location.hash,
    timedOut: false,
  });
  const [, setTimedOut] = useState(false);
  const pending = inherited ?? own;
  useLayoutEffect(() => {
    if (inherited != null) {
      return;
    }
    const cancel = (): void => {
      pending.current.hash = "";
    };
    const cancelForScrollKey = (event: KeyboardEvent): void => {
      if (["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) {
        cancel();
      }
    };
    const events = ["hashchange", "scroll", "wheel", "touchmove", "pointerdown"];
    for (const event of events) {
      window.addEventListener(event, cancel);
    }
    window.addEventListener("keydown", cancelForScrollKey);
    const timer = window.setTimeout(() => {
      if (pending.current.hash !== "") {
        pending.current.timedOut = true;
        setTimedOut(true);
      }
    }, 10_000);
    return (): void => {
      window.clearTimeout(timer);
      for (const event of events) {
        window.removeEventListener(event, cancel);
      }
      window.removeEventListener("keydown", cancelForScrollKey);
    };
  }, [inherited, pending]);
  return pending;
}

import { useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";

export function usePendingMatchAnchor(inherited?: RefObject<string>): RefObject<string> {
  const own = useRef(typeof window === "undefined" ? "" : window.location.hash);
  const pending = inherited ?? own;

  useLayoutEffect(() => {
    if (inherited != null) {
      return;
    }
    const cancel = (): void => {
      pending.current = "";
    };
    const cancelForScrollKey = (event: KeyboardEvent): void => {
      if (["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) {
        cancel();
      }
    };
    const cancelForHashChange = (): void => {
      if (window.location.hash !== pending.current) {
        cancel();
      }
    };
    // A scroll event alone can be caused by browser layout or history restoration.
    window.addEventListener("hashchange", cancelForHashChange);
    window.addEventListener("wheel", cancel);
    window.addEventListener("touchmove", cancel);
    window.addEventListener("pointerdown", cancel);
    window.addEventListener("keydown", cancelForScrollKey);
    return (): void => {
      window.removeEventListener("hashchange", cancelForHashChange);
      window.removeEventListener("wheel", cancel);
      window.removeEventListener("touchmove", cancel);
      window.removeEventListener("pointerdown", cancel);
      window.removeEventListener("keydown", cancelForScrollKey);
    };
  }, [inherited, pending]);

  return pending;
}

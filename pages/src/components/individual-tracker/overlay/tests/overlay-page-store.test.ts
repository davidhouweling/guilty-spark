import { describe, expect, it } from "vitest";
import { OverlayPageStore } from "../overlay-page-store";

describe("OverlayPageStore", () => {
  it("updates selected match and stores match states", () => {
    const store = new OverlayPageStore();

    store.setSelectedMatchId("match-1");
    store.setMatchStatsState("match-1", { status: "loading" });

    const snapshot = store.getSnapshot();
    expect(snapshot.selectedMatchId).toBe("match-1");
    expect(snapshot.matchStatsByMatchId.get("match-1")?.status).toBe("loading");
  });

  it("resets to empty snapshot", () => {
    const store = new OverlayPageStore();

    store.setSelectedMatchId("match-1");
    store.setMatchStatsState("match-1", { status: "error", message: "boom" });

    store.reset();

    const snapshot = store.getSnapshot();
    expect(snapshot.selectedMatchId).toBeNull();
    expect(snapshot.matchStatsByMatchId.size).toBe(0);
  });
});

import type { MockInstance } from "vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { aFakeDurableObjectNamespaceWith } from "../../../base/fakes/do.fake";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import { aFakeUserTrackerDOWith } from "../../../durable-objects/user-tracker/fakes/user-tracker-do.fake";
import type { FakeUserTrackerDO } from "../../../durable-objects/user-tracker/fakes/user-tracker-do.fake";
import type { DatabaseService } from "../../../services/database/database";
import { aFakeIndividualTrackersRow } from "../../../services/database/fakes/database.fake";
import { installFakeServicesWith } from "../../../services/fakes/services";
import type { Services } from "../../../services/install";
import { resolveSelectedTrackerOwner } from "../resolve-selected-tracker-owner";

describe("resolveSelectedTrackerOwner", () => {
  let env: Env;
  let services: Services;
  let userTracker: FakeUserTrackerDO;
  let getTracker: MockInstance<DatabaseService["getIndividualTracker"]>;

  beforeEach(() => {
    userTracker = aFakeUserTrackerDOWith();
    env = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userTracker) });
    services = installFakeServicesWith({ env });
    getTracker = vi.spyOn(services.databaseService, "getIndividualTracker");
    getTracker.mockResolvedValue(aFakeIndividualTrackersRow({ TrackerId: "tracker", UserId: "owner", IsLive: 0 }));
  });

  it("uses only the explicitly selected player run regardless of the legacy flag", async () => {
    const idFromName = vi.spyOn(env.USER_TRACKER_DO, "idFromName");
    vi.mocked(userTracker.getExplicitSelection).mockResolvedValue({
      type: "user",
      run: { userId: "owner", trackerId: "tracker", runId: "run" },
      [Symbol.dispose]: vi.fn(),
    });

    expect(await resolveSelectedTrackerOwner(env, services, "tracker", "stats")).toBe("owner");
    expect(userTracker.getExplicitSelection).toHaveBeenCalledWith("owner");
    expect(idFromName).toHaveBeenCalledWith("owner");
  });

  it("does not grant credentials to absent, source, or different selections", async () => {
    expect.assertions(5);
    getTracker.mockResolvedValue(aFakeIndividualTrackersRow({ TrackerId: "tracker", UserId: "owner", IsLive: 1 }));
    const getSelection = vi.mocked(userTracker.getExplicitSelection);
    getSelection
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ type: "neatqueue", trackerId: "tracker", [Symbol.dispose]: vi.fn() })
      .mockResolvedValueOnce({
        type: "user",
        run: { userId: "owner", trackerId: "other", runId: "run" },
        [Symbol.dispose]: vi.fn(),
      })
      .mockResolvedValueOnce({
        type: "user",
        run: { userId: "other", trackerId: "tracker", runId: "run" },
        [Symbol.dispose]: vi.fn(),
      })
      .mockResolvedValueOnce({
        type: "user",
        run: { userId: "owner", trackerId: "tracker", runId: "" },
        [Symbol.dispose]: vi.fn(),
      });

    for (let i = 0; i < 5; i++) {
      expect(await resolveSelectedTrackerOwner(env, services, "tracker", "stats")).toBeNull();
    }
  });

  it("does not query selection for an absent or mismatched tracker", async () => {
    getTracker.mockResolvedValueOnce(null).mockResolvedValueOnce(aFakeIndividualTrackersRow({ TrackerId: "other" }));
    expect(await resolveSelectedTrackerOwner(env, services, undefined, "stats")).toBeNull();
    expect(await resolveSelectedTrackerOwner(env, services, "missing", "stats")).toBeNull();
    expect(await resolveSelectedTrackerOwner(env, services, "tracker", "stats")).toBeNull();
    expect(userTracker.getExplicitSelection).not.toHaveBeenCalled();
  });

  it.each(["tracker", "selection"])("fails closed and logs a %s lookup failure", async (failure) => {
    const error = new Error("unavailable");
    if (failure === "tracker") {
      getTracker.mockRejectedValue(error);
    } else {
      vi.mocked(userTracker.getExplicitSelection).mockRejectedValue(error);
    }
    const logError = vi.spyOn(services.logService, "error");
    expect(await resolveSelectedTrackerOwner(env, services, "tracker", "stats")).toBeNull();
    expect(logError).toHaveBeenCalledWith(
      error,
      new Map([
        ["context", "stats"],
        ["trackerId", "tracker"],
      ]),
    );
  });
});

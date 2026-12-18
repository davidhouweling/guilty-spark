import type { MockInstance } from "vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { aFakeIndividualTrackersRow } from "../../../services/database/fakes/database.fake";
import { installFakeServicesWith } from "../../../services/fakes/services";
import type { Services } from "../../../services/install";
import type { DatabaseService } from "../../../services/database/database";
import type { UserTokenProvider } from "../../../services/halo/user-token-provider";
import { resolveTrackerHaloService } from "../resolve-tracker-halo-service";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import { aFakeDurableObjectNamespaceWith } from "../../../base/fakes/do.fake";
import { aFakeUserTrackerDOWith } from "../../../durable-objects/user-tracker/fakes/user-tracker-do.fake";

describe("resolveTrackerHaloService", () => {
  let services: Services;
  let getTracker: MockInstance<DatabaseService["getIndividualTracker"]>;
  let getClient: MockInstance<UserTokenProvider["getClientForUser"]>;
  let env: Env;
  let userDO: ReturnType<typeof aFakeUserTrackerDOWith>;

  beforeEach(() => {
    userDO = aFakeUserTrackerDOWith();
    env = aFakeEnvWith({ USER_TRACKER_DO: aFakeDurableObjectNamespaceWith(userDO) });
    services = installFakeServicesWith();
    getTracker = vi.spyOn(services.databaseService, "getIndividualTracker");
    getClient = vi.spyOn(services.userTokenProvider, "getClientForUser");
  });

  it("uses the bot when the tracker is missing or inactive", async () => {
    getTracker
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(aFakeIndividualTrackersRow({ TrackerId: "inactive", IsLive: 1 }));
    expect(await resolveTrackerHaloService(env, services, "missing", "context")).toBe(services.haloService);
    expect(await resolveTrackerHaloService(env, services, "inactive", "context")).toBe(services.haloService);
    expect(getClient).not.toHaveBeenCalled();
  });

  it("uses the bot when selection authority is unavailable even with a legacy live flag", async () => {
    getTracker.mockResolvedValue(aFakeIndividualTrackersRow({ TrackerId: "tracker", UserId: "owner", IsLive: 1 }));
    vi.spyOn(userDO, "getExplicitSelection").mockRejectedValue(new Error("unavailable"));
    expect(await resolveTrackerHaloService(env, services, "tracker", "context")).toBe(services.haloService);
    expect(getClient).not.toHaveBeenCalled();
  });

  it("uses the bot when the live owner is signed out", async () => {
    getTracker.mockResolvedValue(aFakeIndividualTrackersRow({ TrackerId: "tracker", UserId: "owner", IsLive: 0 }));
    vi.spyOn(userDO, "getExplicitSelection").mockResolvedValue({
      type: "user",
      run: { userId: "owner", trackerId: "tracker", runId: "run" },
      [Symbol.dispose]: vi.fn(),
    });
    getClient.mockResolvedValue(null);
    expect(await resolveTrackerHaloService(env, services, "tracker", "context")).toBe(services.haloService);
    expect(getClient).toHaveBeenCalledWith("owner");
  });

  it.each(["tracker", "credentials"])("logs %s lookup failure and falls back to bot", async (failure) => {
    const error = new Error("failed");
    getTracker.mockResolvedValue(aFakeIndividualTrackersRow({ TrackerId: "tracker", UserId: "owner", IsLive: 1 }));
    vi.spyOn(userDO, "getExplicitSelection").mockResolvedValue({
      type: "user",
      run: { userId: "owner", trackerId: "tracker", runId: "run" },
      [Symbol.dispose]: vi.fn(),
    });
    if (failure === "tracker") {
      getTracker.mockRejectedValue(error);
    } else {
      getClient.mockRejectedValue(error);
    }
    const logError = vi.spyOn(services.logService, "error");
    expect(await resolveTrackerHaloService(env, services, "tracker", "context")).toBe(services.haloService);
    expect(logError).toHaveBeenCalledWith(
      error,
      new Map([
        ["context", "context"],
        ["trackerId", "tracker"],
      ]),
    );
  });
});

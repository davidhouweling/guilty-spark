import type { Services } from "../../services/install";
import type { HaloService } from "../../services/halo/halo";
import { resolveSelectedTrackerOwner } from "./resolve-selected-tracker-owner";

export async function resolveTrackerHaloService(
  env: Env,
  services: Pick<Services, "haloService" | "databaseService" | "userTokenProvider" | "logService">,
  trackerId: string | undefined,
  context: string,
): Promise<HaloService> {
  const { haloService, userTokenProvider, logService } = services;
  if (trackerId == null) {
    return haloService;
  }

  try {
    const owner = await resolveSelectedTrackerOwner(env, services, trackerId, context);
    if (owner != null) {
      const userClient = await userTokenProvider.getClientForUser(owner);
      if (userClient != null) {
        return haloService.withUserClient(userClient);
      }
    }
  } catch (error) {
    logService.error(
      error,
      new Map([
        ["context", context],
        ["trackerId", trackerId],
      ]),
    );
  }
  return haloService;
}

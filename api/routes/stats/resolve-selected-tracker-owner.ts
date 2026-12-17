import type { Services } from "../../services/install";

// For the coordinated selection cutover; callers must retain their own session checks.
export async function resolveSelectedTrackerOwner(
  env: Env,
  services: Pick<Services, "databaseService" | "logService">,
  trackerId: string | undefined,
  context: string,
): Promise<string | null> {
  if (trackerId == null) {
    return null;
  }

  try {
    const tracker = await services.databaseService.getIndividualTracker(trackerId);
    if (tracker?.TrackerId !== trackerId) {
      return null;
    }

    const id = env.USER_TRACKER_DO.idFromName(tracker.UserId);
    const selection = await env.USER_TRACKER_DO.get(id).getExplicitSelection(tracker.UserId);
    if (
      selection?.type === "user" &&
      selection.run.userId === tracker.UserId &&
      selection.run.trackerId === trackerId &&
      selection.run.runId !== ""
    ) {
      return tracker.UserId;
    }
  } catch (error) {
    services.logService.error(
      error,
      new Map([
        ["context", context],
        ["trackerId", trackerId],
      ]),
    );
  }
  return null;
}

import { parseJsonBody } from "@guilty-spark/shared/base/request-parsing";
import { errorContract } from "@guilty-spark/shared/contracts/error";
import {
  followNeatQueueContract,
  followNeatQueueRequestSchema,
  removeNeatQueueSourceContract,
  removeNeatQueueSourceRequestSchema,
  selectNeatQueueSourceContract,
  selectNeatQueueSourceRequestSchema,
} from "@guilty-spark/shared/contracts/individual-tracker/follow";
import {
  followNeatQueueSeries,
  NeatQueueDirectoryUpdateError,
  NeatQueueSeriesNotFoundError,
  NeatQueueSeriesSessionChangedError,
} from "../../individual-tracker/follow-neatqueue-series";
import { requireSession } from "../base/require-session";
import type { RoutesRegisterHandler } from "../base/types";

export const trackerFollowRoutesRegisterHandler: RoutesRegisterHandler = (router, installServices) => {
  router.post("/api/individual-tracker/manage/follow-neatqueue", async (request, env: Env) => {
    const { authService, neatQueueService, logService } = installServices({ env });
    try {
      const auth = await requireSession(request, authService);
      if (!auth.ok) {
        return auth.response;
      }
      const parsed = await parseJsonBody(request, followNeatQueueRequestSchema, "Invalid follow request");
      if (!parsed.success) {
        return parsed.response;
      }
      const { trackerId } = await followNeatQueueSeries({
        env,
        neatQueueService,
        userId: auth.session.userId,
        ...parsed.data,
      });
      return followNeatQueueContract.toResponse({ trackerId }, { noStore: true });
    } catch (error) {
      if (error instanceof NeatQueueSeriesNotFoundError) {
        return errorContract.toResponse(
          { error: "NeatQueue series is no longer available" },
          { status: 404, noStore: true },
        );
      }
      if (error instanceof NeatQueueSeriesSessionChangedError) {
        return errorContract.toResponse({ error: "NeatQueue series session changed" }, { status: 409, noStore: true });
      }
      logService.error(error, new Map([["context", "Follow NeatQueue series error"]]));
      const message =
        error instanceof NeatQueueDirectoryUpdateError
          ? "Source tracker started, but the directory update failed. Check your trackers."
          : "Failed to follow NeatQueue series";
      return errorContract.toResponse({ error: message }, { status: 500, noStore: true });
    }
  });

  router.post("/api/individual-tracker/manage/select-neatqueue", async (request, env: Env) => {
    const { authService, logService } = installServices({ env });
    try {
      const auth = await requireSession(request, authService);
      if (!auth.ok) {
        return auth.response;
      }
      const parsed = await parseJsonBody(request, selectNeatQueueSourceRequestSchema, "Invalid source selection");
      if (!parsed.success) {
        return parsed.response;
      }
      const { userId } = auth.session;
      const userTracker = env.USER_TRACKER_DO.get(env.USER_TRACKER_DO.idFromName(userId));
      await userTracker.initializeOwner(userId);
      if (!(await userTracker.hasSourceReference(userId, parsed.data.trackerId))) {
        return errorContract.toResponse({ error: "Source tracker not found" }, { status: 404, noStore: true });
      }
      const result = await userTracker.selectSourceReference(userId, parsed.data.trackerId);
      if (result.status !== "refreshed") {
        logService.error(new Error(result.error), new Map([["context", "Source selection directory update error"]]));
        return errorContract.toResponse(
          { error: "Source selection saved, but the directory update failed. Check your trackers." },
          { status: 500, noStore: true },
        );
      }
      return selectNeatQueueSourceContract.toResponse({ success: true }, { noStore: true });
    } catch (error) {
      logService.error(error, new Map([["context", "Source selection error"]]));
      return errorContract.toResponse({ error: "Failed to select source tracker" }, { status: 500, noStore: true });
    }
  });

  router.post("/api/individual-tracker/manage/remove-neatqueue", async (request, env: Env) => {
    const { authService, logService } = installServices({ env });
    let stopAttempted = false;
    let stopped = false;
    try {
      const auth = await requireSession(request, authService);
      if (!auth.ok) {
        return auth.response;
      }
      const parsed = await parseJsonBody(request, removeNeatQueueSourceRequestSchema, "Invalid source removal");
      if (!parsed.success) {
        return parsed.response;
      }
      const { userId } = auth.session;
      const { trackerId } = parsed.data;
      const userTracker = env.USER_TRACKER_DO.get(env.USER_TRACKER_DO.idFromName(userId));
      await userTracker.initializeOwner(userId);
      if (!(await userTracker.hasSourceReference(userId, trackerId))) {
        return errorContract.toResponse({ error: "Source tracker not found" }, { status: 404, noStore: true });
      }
      const tracker = env.INDIVIDUAL_TRACKER_DO.get(env.INDIVIDUAL_TRACKER_DO.idFromName(`${userId}:${trackerId}`));
      stopAttempted = true;
      if (!(await tracker.removeSourceTracker(userId, trackerId))) {
        return errorContract.toResponse({ error: "Source tracker does not match" }, { status: 409, noStore: true });
      }
      stopped = true;
      const result = await userTracker.removeSourceReference(userId, trackerId);
      if (result.status !== "refreshed") {
        logService.error(new Error(result.error), new Map([["context", "Source removal directory update error"]]));
        return errorContract.toResponse(
          { error: "Source tracker removed, but the directory update failed. Check your trackers." },
          { status: 500, noStore: true },
        );
      }
      return removeNeatQueueSourceContract.toResponse({ success: true }, { noStore: true });
    } catch (error) {
      logService.error(error, new Map([["context", "Source removal error"]]));
      const message = stopped
        ? "Source tracker stopped, but reference removal failed. Retry removal."
        : stopAttempted
          ? "Source tracker removal failed; it may have stopped. Retry removal."
          : "Failed to remove source tracker";
      return errorContract.toResponse({ error: message }, { status: 500, noStore: true });
    }
  });
};

import { parseJsonBody } from "@guilty-spark/shared/base/request-parsing";
import { errorContract } from "@guilty-spark/shared/contracts/error";
import {
  followNeatQueueContract,
  followNeatQueueRequestSchema,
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
};

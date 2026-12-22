import { parsePathParams } from "@guilty-spark/shared/base/request-parsing";
import { errorContract } from "@guilty-spark/shared/contracts/error";
import { trackerParamsSchema } from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import { trackerViewContract } from "@guilty-spark/shared/contracts/individual-tracker/view";
import {
  DEFAULT_INDIVIDUAL_STATS_HIGHLIGHTS_STAT_SLOTS,
  INDIVIDUAL_STATS_HIGHLIGHTS_DEFAULT_SLOT_COUNT,
} from "@guilty-spark/shared/individual-tracker/streamer-view-settings";
import { fetchTrackerDoViewState, selectedPlayerTrackerId, toTrackerView } from "../../individual-tracker/mapper";
import { hasSourceReference } from "../../individual-tracker/source-reference";
import { parseTrackerPathParams } from "../../individual-tracker/tracker-path-params";
import { requireSession } from "../base/require-session";
import type { RoutesRegisterHandler } from "../base/types";

export const trackerViewRoutesRegisterHandler: RoutesRegisterHandler = (router, installServices) => {
  router.get("/api/individual-tracker/:trackerId/view", async (request, env: Env) => {
    const services = installServices({ env });
    const { authService, databaseService, individualTrackerService, logService } = services;

    try {
      const sessionResult = await requireSession(request, authService);
      if (!sessionResult.ok) {
        return sessionResult.response;
      }

      const parsedParams = parseTrackerPathParams(request.params);
      if (!parsedParams.success) {
        return parsedParams.response;
      }
      const { trackerId } = parsedParams.data;
      const { userId } = sessionResult.session;

      const row = await databaseService.getIndividualTracker(trackerId);
      const isPlayer = row?.UserId === userId;
      if (!isPlayer && !(await hasSourceReference(env, userId, trackerId))) {
        return errorContract.toResponse({ error: "Tracker not found" }, { status: 404, noStore: true });
      }

      const streamerSettings = await individualTrackerService.getSettingsForView(userId);
      const statsHighlightSlots =
        streamerSettings.visibleSections?.statsHighlightSlots ??
        DEFAULT_INDIVIDUAL_STATS_HIGHLIGHTS_STAT_SLOTS.slice(0, INDIVIDUAL_STATS_HIGHLIGHTS_DEFAULT_SLOT_COUNT);
      const doState = await fetchTrackerDoViewState(env, userId, trackerId, statsHighlightSlots);

      if (isPlayer) {
        const selectedTrackerId = await selectedPlayerTrackerId(env, userId);
        return trackerViewContract.toResponse(
          { view: toTrackerView(row, doState, streamerSettings, selectedTrackerId) },
          { noStore: true },
        );
      }
      if (doState == null) {
        return errorContract.toResponse({ error: "Tracker not found" }, { status: 404, noStore: true });
      }
      const userTracker = env.USER_TRACKER_DO.get(env.USER_TRACKER_DO.idFromName(userId));
      const selection = await userTracker.getExplicitSelection(userId);
      return trackerViewContract.toResponse(
        {
          view: {
            ...doState,
            streamerSettings,
            isLive:
              selection?.type === "neatqueue" && selection.trackerId === trackerId && doState.status !== "stopped",
          },
        },
        { noStore: true },
      );
    } catch (error) {
      logService.error(error, new Map([["context", "Individual tracker view error"]]));
      return errorContract.toResponse({ error: "Failed to fetch tracker view" }, { status: 500, noStore: true });
    }
  });

  router.get("/api/individual-tracker/:trackerId/ws", async (request, env: Env) => {
    const services = installServices({ env });
    const { authService, databaseService, individualTrackerService, logService } = services;

    try {
      const sessionResult = await requireSession(request, authService);
      if (!sessionResult.ok) {
        return sessionResult.response;
      }

      const parsedParams = parsePathParams(request.params, trackerParamsSchema, "Invalid tracker id");
      if (!parsedParams.success) {
        return parsedParams.response;
      }
      const { trackerId } = parsedParams.data;

      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }

      const row = await databaseService.getIndividualTracker(trackerId);
      if (row == null) {
        return errorContract.toResponse({ error: "Tracker not found" }, { status: 404, noStore: true });
      }
      if (row.UserId !== sessionResult.session.userId) {
        return errorContract.toResponse({ error: "Tracker not found" }, { status: 404, noStore: true });
      }

      const streamerSettings = await individualTrackerService.getSettingsForView(row.UserId);
      const statsHighlightSlots =
        streamerSettings.visibleSections?.statsHighlightSlots ??
        DEFAULT_INDIVIDUAL_STATS_HIGHLIGHTS_STAT_SLOTS.slice(0, INDIVIDUAL_STATS_HIGHLIGHTS_DEFAULT_SLOT_COUNT);

      const doId = env.INDIVIDUAL_TRACKER_DO.idFromName(`${row.UserId}:${trackerId}`);
      const stub = env.INDIVIDUAL_TRACKER_DO.get(doId);

      const forwardedUrl = new URL(request.url);
      forwardedUrl.pathname = "/websocket";
      forwardedUrl.searchParams.set("statsHighlightSlots", JSON.stringify(statsHighlightSlots));

      return await stub.fetch(new Request(forwardedUrl.toString(), { headers: request.headers }));
    } catch (error) {
      logService.error(error, new Map([["context", "Individual tracker WebSocket error"]]));
      return new Response("Internal Server Error", { status: 500 });
    }
  });
};

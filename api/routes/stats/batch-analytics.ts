import { parseQueryParams } from "@guilty-spark/shared/base/request-parsing";
import {
  batchMatchAnalyticsContract,
  batchMatchAnalyticsQuerySchema,
} from "@guilty-spark/shared/contracts/stats/batch-match-analytics";
import { AnalyticsService } from "../../services/analytics/analytics";
import { HaloFilmService } from "../../services/halo/halo-film";
import type { RoutesRegisterHandler } from "../base/types";
import { normalizeTrackerId } from "./normalize-tracker-id";
import { resolveSelectedTrackerOwner } from "./resolve-selected-tracker-owner";

export const batchMatchAnalyticsRoute: RoutesRegisterHandler = (router, installServices) => {
  router.get("/api/stats/match-analytics", async (request, env: Env) => {
    const services = installServices({ env });
    const { haloService, logService, databaseService, userTokenProvider, authService } = services;

    const url = new URL(request.url);
    const queryParams = parseQueryParams(url, batchMatchAnalyticsQuerySchema, "Invalid query parameters");
    if (!queryParams.success) {
      return queryParams.response;
    }

    const { matchIds: rawMatchIds, modules } = queryParams.data;
    const matchIds = [...new Set(rawMatchIds)];
    const trackerId = normalizeTrackerId(url.searchParams.get("trackerId"));

    let resolvedAnalyticsService = services.analyticsService;
    let credentialSource = "bot";
    if (trackerId != null) {
      try {
        const owner = await resolveSelectedTrackerOwner(
          env,
          services,
          trackerId,
          "Failed to resolve user credentials for batch analytics tracker",
        );
        if (owner != null) {
          const session = await authService.validateSession(request);
          if (session?.userId === owner) {
            const userTokenContext = await userTokenProvider.getContextForUser(owner);
            if (userTokenContext != null) {
              const { client: userClient } = userTokenContext;
              const userHaloService = haloService.withUserClient(userClient);
              const userFilmService = new HaloFilmService({
                env,
                client: userClient,
              });
              resolvedAnalyticsService = new AnalyticsService({
                databaseService,
                haloService: userHaloService,
                haloFilmService: userFilmService,
                logService,
              });
              credentialSource = `user:${owner}`;
            }
          }
        }
      } catch (error) {
        logService.error(
          error,
          new Map([
            ["context", "Failed to resolve user credentials for batch analytics tracker"],
            ["trackerId", trackerId],
          ]),
        );
      }
    }

    const results = await resolvedAnalyticsService.getBatchMatchAnalytics(matchIds, modules);

    const failureCount = Object.values(results).filter((v) => v === null).length;
    if (failureCount > 0) {
      services.logService.warn(
        `${failureCount.toString()}/${matchIds.length.toString()} match analytics fetches failed`,
        new Map([
          ["route", "stats:match-analytics-batch"],
          ["credentialSource", credentialSource],
        ]),
      );
    }

    return batchMatchAnalyticsContract.toResponse({ results }, { noStore: true });
  });
};

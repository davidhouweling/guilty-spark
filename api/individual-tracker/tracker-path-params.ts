import { parsePathParams } from "@guilty-spark/shared/base/request-parsing";
import type { ParsedBodyResult } from "@guilty-spark/shared/base/request-parsing";
import { errorContract } from "@guilty-spark/shared/contracts/error";
import { trackerParamsSchema } from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import type { TrackerParams } from "@guilty-spark/shared/contracts/individual-tracker/tracker";

export function parseTrackerPathParams(params: Record<string, string | undefined>): ParsedBodyResult<TrackerParams> {
  const parsed = parsePathParams(params, trackerParamsSchema, "Invalid tracker id");
  if (!parsed.success) {
    return parsed;
  }
  try {
    return { success: true, data: { trackerId: decodeURIComponent(parsed.data.trackerId) } };
  } catch (error) {
    if (!(error instanceof URIError)) {
      throw error;
    }
    return {
      success: false,
      response: errorContract.toResponse({ error: "Invalid tracker id" }, { status: 400, noStore: true }),
    };
  }
}

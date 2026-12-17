import type {
  IndividualTrackerDoState,
  IndividualTrackerStartRequest,
} from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/lifecycle";
import type { UserTrackerDO } from "../durable-objects/user-tracker/user-tracker-do";
import type { ActiveSeriesForObserver } from "../services/neatqueue/types";
import type { NeatQueueService } from "../services/neatqueue/neatqueue";
import { startTrackerDo } from "./start-tracker-do";

export class NeatQueueSeriesNotFoundError extends Error {}

export class NeatQueueSeriesSessionChangedError extends Error {}

export class NeatQueueDirectoryUpdateError extends Error {}

function sourceTrackerId(guildId: string, queueNumber: number, trackerStartedAt: string): string {
  return `neatqueue-${guildId}-${queueNumber.toString()}-${encodeURIComponent(trackerStartedAt)}`;
}

function getSearchStartTime(seriesStartedAt: string | undefined, trackerStartedAt: string): string {
  if (seriesStartedAt != null && !Number.isNaN(Date.parse(seriesStartedAt))) {
    return seriesStartedAt;
  }
  return trackerStartedAt;
}

function toSourceStartRequest(
  userId: string,
  trackerId: string,
  source: ActiveSeriesForObserver,
): IndividualTrackerStartRequest {
  const searchStartTime = getSearchStartTime(source.seriesContext.startedAt, source.snapshot.startedAt);
  return {
    type: "neatqueue",
    userId,
    trackerId,
    searchStartTime,
    seriesSeed: {
      queue: { guildId: source.guildId, queueNumber: source.queueNumber },
      title: source.seriesContext.title,
      subtitle: source.seriesContext.subtitle,
      guildIconUrl: source.seriesContext.guildIconUrl,
      startedAt: source.snapshot.startedAt,
      searchStartTime,
      teams: source.snapshot.teams.map((team) => ({
        id: team.id,
        name: team.name,
        players: team.players.map((player) => ({
          discordId: null,
          discordName: null,
          gamertag: player.gamertag,
          xboxId: player.xboxId,
        })),
      })),
      matchIds: source.snapshot.matchIds,
      plannedMaps: source.snapshot.plannedMaps,
    },
  };
}

function userTrackerStub(env: Env, userId: string): DurableObjectStub<UserTrackerDO> {
  const namespace = env.USER_TRACKER_DO;
  return namespace.get(namespace.idFromName(userId));
}

export async function followNeatQueueSeries(options: {
  env: Env;
  neatQueueService: NeatQueueService;
  userId: string;
  guildId: string;
  queueNumber: number;
  trackerStartedAt: string;
}): Promise<{ trackerId: string; state: IndividualTrackerDoState }> {
  const source = await options.neatQueueService.findActiveSeriesForObserver(options.guildId, options.queueNumber);
  if (source == null) {
    throw new NeatQueueSeriesNotFoundError("NeatQueue series is no longer available");
  }
  if (source.snapshot.startedAt !== options.trackerStartedAt) {
    throw new NeatQueueSeriesSessionChangedError("NeatQueue series session changed");
  }
  if (Number.isNaN(Date.parse(source.snapshot.startedAt))) {
    throw new Error("NeatQueue source tracker has an invalid session timestamp");
  }

  const trackerId = sourceTrackerId(source.guildId, source.queueNumber, source.snapshot.startedAt);
  const userTracker = userTrackerStub(options.env, options.userId);
  await userTracker.initializeOwner(options.userId);
  const state = await startTrackerDo(options.env, toSourceStartRequest(options.userId, trackerId, source));
  let reference: Awaited<ReturnType<UserTrackerDO["addSourceReference"]>>;
  try {
    reference = await userTracker.addSourceReference(options.userId, trackerId);
  } catch (error) {
    throw new NeatQueueDirectoryUpdateError("Source started but user directory update failed", { cause: error });
  }
  if (reference.status !== "refreshed") {
    throw new NeatQueueDirectoryUpdateError(
      `Source started but user directory ${reference.status}: ${reference.error}`,
    );
  }
  return { trackerId, state };
}

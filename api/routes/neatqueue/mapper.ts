import type { ActiveSeriesSummary } from "@guilty-spark/shared/contracts/neatqueue/active-series";
import type { ActiveSeriesForObserver } from "../../services/neatqueue/types";

export function toActiveSeriesSummary(entry: ActiveSeriesForObserver): ActiveSeriesSummary {
  return {
    guildId: entry.guildId,
    queueNumber: entry.queueNumber,
    title: entry.seriesContext.title,
    subtitle: entry.seriesContext.subtitle,
    guildIconUrl: entry.seriesContext.guildIconUrl,
    ...(entry.seriesContext.startedAt !== undefined ? { startedAt: entry.seriesContext.startedAt } : {}),
    trackerStartedAt: entry.snapshot.startedAt,
    teams: entry.snapshot.teams,
  };
}

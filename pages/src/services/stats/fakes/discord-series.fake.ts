import { aFakeSeriesDetailResponseWith } from "@guilty-spark/shared/contracts/stats/fakes/detail.fake";
import type {
  DiscordSeriesStatsDetailResult,
  DiscordSeriesStatsLookupResult,
  DiscordSeriesStatsService,
} from "../discord-series-types";

interface FakeDiscordSeriesStatsServiceOptions {
  readonly detailResult: DiscordSeriesStatsDetailResult;
  readonly lookupResult: DiscordSeriesStatsLookupResult;
}

export function aFakeDiscordSeriesStatsLookupResultWith(
  overrides: Partial<DiscordSeriesStatsLookupResult> = {},
): DiscordSeriesStatsLookupResult {
  return {
    status: 200,
    retryAfterSeconds: null,
    ...overrides,
  };
}

export function aFakeDiscordSeriesStatsDetailResultWith(
  overrides: Partial<DiscordSeriesStatsDetailResult> = {},
): DiscordSeriesStatsDetailResult {
  return {
    status: 200,
    data: aFakeSeriesDetailResponseWith(),
    retryAfterSeconds: null,
    ...overrides,
  };
}

export class FakeDiscordSeriesStatsService implements DiscordSeriesStatsService {
  private readonly detailResult: DiscordSeriesStatsDetailResult;
  private readonly lookupResult: DiscordSeriesStatsLookupResult;

  constructor(options?: Partial<FakeDiscordSeriesStatsServiceOptions>) {
    this.detailResult = options?.detailResult ?? aFakeDiscordSeriesStatsDetailResultWith();
    this.lookupResult = options?.lookupResult ?? aFakeDiscordSeriesStatsLookupResultWith();
  }

  async getDetail(): Promise<DiscordSeriesStatsDetailResult> {
    return Promise.resolve(this.detailResult);
  }

  async getLookup(): Promise<DiscordSeriesStatsLookupResult> {
    return Promise.resolve(this.lookupResult);
  }
}

export function aFakeDiscordSeriesStatsServiceWith(
  overrides: Partial<FakeDiscordSeriesStatsServiceOptions> = {},
): FakeDiscordSeriesStatsService {
  return new FakeDiscordSeriesStatsService(overrides);
}

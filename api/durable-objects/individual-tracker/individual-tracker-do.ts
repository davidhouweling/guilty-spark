import * as Sentry from "@sentry/cloudflare";
// eslint-disable-next-line import-x/no-unresolved -- Workers runtime built-in
import { DurableObject } from "cloudflare:workers";
import { addMilliseconds, compareAsc, differenceInHours, differenceInMinutes, differenceInSeconds } from "date-fns";
import { z } from "zod";
import { MatchType } from "halo-infinite-api";
import type { PlayerMatchHistory, MatchStats, PlaylistCsrContainer } from "halo-infinite-api";
import { errorContract } from "@guilty-spark/shared/contracts/error";
import { trackerViewMessageContract } from "@guilty-spark/shared/contracts/individual-tracker/view";
import {
  INDIVIDUAL_TRACKER_IDLE_TIMEOUT_HOURS,
  editSeriesContract,
  editSeriesRequestSchema,
  endSeriesContract,
  resumeSeriesContract,
  selectMatchesContract,
  selectMatchesRequestSchema,
  startSeriesContract,
  startSeriesRequestSchema,
} from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import type {
  SelectMatchesRequest,
  TrackerImportResult,
} from "@guilty-spark/shared/contracts/individual-tracker/tracker";
import {
  individualTrackerStartContract,
  individualTrackerStartRequestSchema,
  individualTrackerStopContract,
} from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/lifecycle";
import type {
  IndividualTrackerDoState,
  IndividualTrackerSeriesSeed,
} from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/lifecycle";
import {
  followSeriesContract,
  followSeriesRequestSchema,
} from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/follow-series";
import {
  individualTrackerStatusContract,
  individualTrackerRefreshContract,
  individualTrackerViewStateContract,
} from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/management";
import {
  individualTrackerNudgeContract,
  nudgePayloadSchema,
} from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/nudge";
import type {
  SeriesEndedPayload,
  SeriesQueueIdentity,
  SeriesSubstitutedPayload,
} from "@guilty-spark/shared/contracts/durable-objects/individual-tracker/nudge";
import type {
  LiveTrackerObserverSnapshot,
  LiveTrackerTerminalObserverSnapshot,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-snapshot";
import type { LiveTrackerObserverFollowerRequest } from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-followers";
import {
  liveTrackerTerminalDeliveryContract,
  liveTrackerTerminalObserverSnapshotSchema,
} from "@guilty-spark/shared/contracts/durable-objects/live-tracker/observer-snapshot";
import {
  analyzeMatchGroupings,
  buildMatchScore,
  buildTeamRosterSignature,
  computeSeriesSummaryStats,
  computeTrackedPlayerSummaryStats,
  getMatchOutcomeLabel,
  UNKNOWN_DAMAGE_RATIO_DISPLAY,
  UNKNOWN_KDA_DISPLAY,
} from "@guilty-spark/shared/halo/match-enrichment";
import { getPlayerXuid } from "@guilty-spark/shared/halo/match-stats";
import { isHaloAuthError } from "@guilty-spark/shared/halo/auth-errors";
import { computeSeriesTeamWins } from "@guilty-spark/shared/halo/series-score";
import type { MatchTeamRoster, SeriesTeamRoster } from "@guilty-spark/shared/halo/series-team-identity";
import { resolveSeriesTeamMapping } from "@guilty-spark/shared/halo/series-team-identity";
import {
  buildSeriesGroupKey,
  getDefaultSeriesGroupSubtitle,
  getDefaultSeriesGroupTitle,
} from "@guilty-spark/shared/individual-tracker/series-grouping";
import { getDurationInSeconds, MINIMUM_COMPLETE_MATCH_DURATION_SECONDS } from "@guilty-spark/shared/halo/duration";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { parseJsonBody } from "@guilty-spark/shared/base/request-parsing";
import { UnreachableError } from "@guilty-spark/shared/base/unreachable-error";
import {
  DEFAULT_INDIVIDUAL_STATS_HIGHLIGHTS_STAT_SLOTS,
  INDIVIDUAL_STATS_HIGHLIGHTS_DEFAULT_SLOT_COUNT,
  INDIVIDUAL_STATS_HIGHLIGHTS_MAX_SLOT_COUNT,
  isIndividualStatsHighlightOption,
} from "@guilty-spark/shared/individual-tracker/streamer-view-settings";
import type { IndividualStatsHighlightOption } from "@guilty-spark/shared/individual-tracker/streamer-view-settings";
import type { StatsHighlightItem } from "@guilty-spark/shared/individual-tracker/stats-highlights-compute";
import type { HaloService } from "../../services/halo/halo";
import type { PlayerEsraData } from "../../services/halo/types";
import type { JsonAny, LogService } from "../../services/log/types";
import { installServices as installServicesImpl } from "../../services/install";
import type { Services } from "../../services/install";
import { CloudflareWebSocketHibernationAdapter } from "../../base/websocket-hibernation-adapter";
import type { WebSocketHibernationAdapter } from "../../base/websocket-hibernation-adapter";
import type {
  IndividualTrackerInternalState,
  PlayerTrackerRun,
  IndividualTrackerMatchSummary,
  FollowedMatchHydration,
  IndividualTrackerSeriesGroup,
  IndividualTrackerSeriesGroupOverride,
  IndividualTrackerViewState,
  PreSeriesPlayerInfo,
  ActiveSeries,
  SeriesPlayer,
  SeriesTeam,
} from "./types";
import { accumulatePlayerStats, computeStatsHighlights, getActiveMatchIds } from "./stats-highlights";
import { buildTrackerMatchSummary } from "./match-summary";
import { getSourceMatch, hydrateFollowedMatchSummaries } from "./followed-match-summaries";

// Unlike the live tracker (service account), this polls using the tracker owner's personal
// token, so a much shorter interval is acceptable here.
const DISPLAY_INTERVAL_MS = 30 * 1000;
const EXECUTION_BUFFER_MS = 8 * 1000;
const ALARM_INTERVAL_MS = DISPLAY_INTERVAL_MS - EXECUTION_BUFFER_MS;

const NORMAL_INTERVAL_MINUTES = 0.5;
const CONSECUTIVE_ERROR_INTERVAL_MINUTES = 0.5;
const MAX_BACKOFF_INTERVAL_MINUTES = 3;
const REGISTRY_STOP_RETRY_INTERVAL_MS = 60_000;

const STALE_EMPTY_SERIES_MINUTES = 15;

const PLAYER_MATCHES_PAGE_SIZE = 25;
const MAX_MATCHES_TO_FETCH = 100;

const STATE_STORAGE_KEY = "individualTrackerState";

const statsHighlightSlotsQuerySchema = z.object({
  statsHighlightSlots: z.string().optional(),
});

const statsHighlightSlotsPayloadSchema = z
  .preprocess((value) => {
    if (typeof value !== "string") {
      return value;
    }

    try {
      return JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  }, z.array(z.string()).optional())
  .transform((slots): readonly IndividualStatsHighlightOption[] =>
    (slots ?? []).filter(isIndividualStatsHighlightOption).slice(0, INDIVIDUAL_STATS_HIGHLIGHTS_MAX_SLOT_COUNT),
  );

function parseStatsHighlightSlots(url: URL): readonly IndividualStatsHighlightOption[] {
  const parsedQuery = statsHighlightSlotsQuerySchema.safeParse(Object.fromEntries(url.searchParams.entries()));
  if (!parsedQuery.success) {
    return [];
  }

  const rawSlots = parsedQuery.data.statsHighlightSlots;
  if (rawSlots == null) {
    return [];
  }

  const parsedSlots = statsHighlightSlotsPayloadSchema.safeParse(rawSlots);
  if (!parsedSlots.success) {
    return [];
  }

  return parsedSlots.data;
}

const DEFAULT_WEBSOCKET_STATS_HIGHLIGHT_SLOTS = DEFAULT_INDIVIDUAL_STATS_HIGHLIGHTS_STAT_SLOTS.slice(
  0,
  INDIVIDUAL_STATS_HIGHLIGHTS_DEFAULT_SLOT_COUNT,
);

function shouldEnrichSummary(summary: IndividualTrackerMatchSummary): boolean {
  return (
    summary.teamOutcomes === null ||
    summary.killsDeathsAssistsKda == null ||
    summary.damageDealtTakenRatio == null ||
    ((summary.kills == null ||
      summary.deaths == null ||
      summary.assists == null ||
      summary.damageDealt == null ||
      summary.damageTaken == null) &&
      summary.teamOutcomes.length > 0 &&
      summary.killsDeathsAssistsKda !== UNKNOWN_KDA_DISPLAY &&
      summary.damageDealtTakenRatio !== UNKNOWN_DAMAGE_RATIO_DISPLAY)
  );
}

function parseTeamRosterSignature(signature: string): Map<number, ReadonlySet<string>> | null {
  const rosters = new Map<number, ReadonlySet<string>>();

  for (const teamEntry of signature.split("|")) {
    const [teamIdRaw, playersRaw] = teamEntry.split(":");
    if (teamIdRaw == null || playersRaw == null) {
      return null;
    }

    const teamId = Number(teamIdRaw);
    if (!Number.isInteger(teamId) || teamId < 0) {
      return null;
    }

    rosters.set(teamId, new Set(playersRaw === "" ? [] : playersRaw.split(",")));
  }

  return rosters;
}

function normalizedSeriesGamertag(gamertag: string | null): string {
  return gamertag?.trim().toLowerCase() ?? "";
}

function preserveSeriesPlayerCapture(previous: SeriesPlayer, incoming: SeriesPlayer): SeriesPlayer {
  return {
    ...previous,
    discordId: previous.discordId ?? incoming.discordId,
    discordName: previous.discordName ?? incoming.discordName,
    gamertag: previous.gamertag ?? incoming.gamertag,
    xboxId: previous.xboxId ?? incoming.xboxId,
  };
}

function preserveManualSeriesCaptures(previous: readonly SeriesTeam[], incoming: SeriesTeam[]): SeriesTeam[] {
  const oldPlayers = previous.flatMap((team) => team.players);
  const newPlayers = incoming.flatMap((team) => team.players);
  const preserved = new Map<SeriesPlayer, SeriesPlayer>();
  for (const player of newPlayers) {
    const xuid = player.xboxId;
    if (xuid == null || xuid === "" || newPlayers.filter((candidate) => candidate.xboxId === xuid).length !== 1) {
      continue;
    }
    const matches = oldPlayers.filter((candidate) => candidate.xboxId === xuid);
    const old = matches.length === 1 ? matches[0] : undefined;
    if (old == null) {
      continue;
    }
    preserved.set(player, preserveSeriesPlayerCapture(old, player));
  }
  return incoming.map((team) => ({ ...team, players: team.players.map((player) => preserved.get(player) ?? player) }));
}

interface ExpectedSeriesTeamRoster {
  playerCount: number;
  knownXuids: ReadonlySet<string>;
}

function getExpectedSeriesTeamRosters(
  teams: readonly SeriesTeam[] | undefined,
): Map<number, ExpectedSeriesTeamRoster> | null {
  if (teams == null || teams.length === 0) {
    return null;
  }

  const expectedRosters = new Map<number, ExpectedSeriesTeamRoster>();
  for (const team of teams) {
    const playerCount = team.players.length;
    if (playerCount === 0) {
      return null;
    }

    const knownXuids = new Set(
      team.players.map((player) => player.xboxId).filter((xboxId): xboxId is string => xboxId != null && xboxId !== ""),
    );
    expectedRosters.set(team.id, { playerCount, knownXuids });
  }

  return expectedRosters;
}

function hasKnownIdentitiesForAllTeams(expectedRosters: ReadonlyMap<number, ExpectedSeriesTeamRoster>): boolean {
  return Array.from(expectedRosters.values()).every((roster) => roster.knownXuids.size > 0);
}

// Resolves a discovered match's raw TeamIds to the current NeatQueue series baseline by roster
// content (not raw TeamId), allowing sides to swap without inferring player substitutions.
function resolveActualToSeriesTeamId(
  expectedRosters: ReadonlyMap<number, ExpectedSeriesTeamRoster>,
  actualRosters: ReadonlyMap<number, ReadonlySet<string>>,
): ReadonlyMap<number, number> | null {
  const seriesTeamRosters: SeriesTeamRoster[] = Array.from(expectedRosters.entries()).map(([teamId, expected]) => ({
    seriesTeamId: teamId,
    xuids: expected.knownXuids,
    unidentifiedPlayerCount: expected.playerCount - expected.knownXuids.size,
  }));
  const matchTeamRosters: MatchTeamRoster[] = Array.from(actualRosters.entries()).map(([matchTeamId, xuids]) => ({
    matchTeamId,
    xuids,
  }));

  const resolution = resolveSeriesTeamMapping(seriesTeamRosters, matchTeamRosters);

  return resolution == null ? null : new Map(resolution.map((entry) => [entry.matchTeamId, entry.seriesTeamId]));
}

function countOverlap(left: ReadonlySet<string>, right: ReadonlySet<string> | undefined): number {
  return Array.from(left).filter((xuid) => right?.has(xuid) === true).length;
}

// Matches played before a substitution can't resolve exactly against the latest roster, so orient
// them by whichever side pairing shares more known players.
function resolveActualToSeriesTeamIdByOverlap(
  expectedRosters: ReadonlyMap<number, ExpectedSeriesTeamRoster>,
  actualRosters: ReadonlyMap<number, ReadonlySet<string>>,
): ReadonlyMap<number, number> | null {
  const seriesTeamIds = Array.from(expectedRosters.keys()).sort((left, right) => left - right);
  const matchTeamIds = Array.from(actualRosters.keys()).sort((left, right) => left - right);
  const [seriesTeamA, seriesTeamB] = seriesTeamIds;
  const [matchTeamA, matchTeamB] = matchTeamIds;
  if (
    seriesTeamIds.length !== 2 ||
    matchTeamIds.length !== 2 ||
    seriesTeamA == null ||
    seriesTeamB == null ||
    matchTeamA == null ||
    matchTeamB == null
  ) {
    return null;
  }

  const knownXuidsA = Preconditions.checkExists(expectedRosters.get(seriesTeamA)).knownXuids;
  const knownXuidsB = Preconditions.checkExists(expectedRosters.get(seriesTeamB)).knownXuids;
  const sameSideOverlap =
    countOverlap(knownXuidsA, actualRosters.get(matchTeamA)) + countOverlap(knownXuidsB, actualRosters.get(matchTeamB));
  const swappedSideOverlap =
    countOverlap(knownXuidsA, actualRosters.get(matchTeamB)) + countOverlap(knownXuidsB, actualRosters.get(matchTeamA));

  if (sameSideOverlap === swappedSideOverlap) {
    return null;
  }

  return sameSideOverlap > swappedSideOverlap
    ? new Map([
        [matchTeamA, seriesTeamA],
        [matchTeamB, seriesTeamB],
      ])
    : new Map([
        [matchTeamA, seriesTeamB],
        [matchTeamB, seriesTeamA],
      ]);
}

// Matches a discovered match against the current NeatQueue series roster by team identity.
// Falls back to a count-only comparison for any team with no resolved player identities (e.g. no
// linked Xbox accounts), since there is nothing to compare identities against.
function matchesExpectedSeriesRoster(
  summary: IndividualTrackerMatchSummary,
  expectedRosters: ReadonlyMap<number, ExpectedSeriesTeamRoster>,
): boolean {
  if (summary.teamRosterSignature == null) {
    return false;
  }

  const actualRosters = parseTeamRosterSignature(summary.teamRosterSignature);
  if (actualRosters?.size !== expectedRosters.size) {
    return false;
  }

  if (!hasKnownIdentitiesForAllTeams(expectedRosters)) {
    for (const [teamId, expected] of expectedRosters.entries()) {
      if (actualRosters.get(teamId)?.size !== expected.playerCount) {
        return false;
      }
    }
    return true;
  }

  return resolveActualToSeriesTeamId(expectedRosters, actualRosters) != null;
}

// Reorders a match's team outcomes so array position tracks the series' stable team identity
// (seriesTeamId), not the match's own raw TeamId, so a team swapping sides mid-series doesn't get
// attributed to the wrong side when accumulating series wins.
function getCanonicalTeamOutcomes(
  summary: IndividualTrackerMatchSummary,
  teams: readonly SeriesTeam[] | undefined,
): number[] {
  const rawOutcomes = summary.teamOutcomes ?? [];
  const expectedRosters = getExpectedSeriesTeamRosters(teams);
  if (
    expectedRosters == null ||
    summary.teamRosterSignature == null ||
    !hasKnownIdentitiesForAllTeams(expectedRosters)
  ) {
    return rawOutcomes;
  }

  const actualRosters = parseTeamRosterSignature(summary.teamRosterSignature);
  if (actualRosters?.size !== rawOutcomes.length) {
    return rawOutcomes;
  }

  const matchTeamIdToSeriesTeamId =
    resolveActualToSeriesTeamId(expectedRosters, actualRosters) ??
    resolveActualToSeriesTeamIdByOverlap(expectedRosters, actualRosters);
  if (matchTeamIdToSeriesTeamId == null) {
    return rawOutcomes;
  }

  const sortedMatchTeamIds = Array.from(actualRosters.keys()).sort((left, right) => left - right);
  const rawOutcomeByMatchTeamId = new Map(sortedMatchTeamIds.map((teamId, index) => [teamId, rawOutcomes[index]]));
  const seriesTeamIdToMatchTeamId = new Map(
    Array.from(matchTeamIdToSeriesTeamId.entries(), ([matchTeamId, seriesTeamId]) => [seriesTeamId, matchTeamId]),
  );

  return Array.from(expectedRosters.keys())
    .sort((left, right) => left - right)
    .map((seriesTeamId) => {
      const matchTeamId = seriesTeamIdToMatchTeamId.get(seriesTeamId);
      return matchTeamId != null ? (rawOutcomeByMatchTeamId.get(matchTeamId) ?? 0) : 0;
    });
}

function isEligibleForActiveSeries(
  summary: IndividualTrackerMatchSummary,
  matchDurationSeconds: number,
  activeSeries: ActiveSeries,
): boolean {
  if (matchDurationSeconds < MINIMUM_COMPLETE_MATCH_DURATION_SECONDS) {
    return false;
  }

  if (summary.isMatchmaking) {
    return false;
  }

  if (summary.teamOutcomes?.length !== 2) {
    return false;
  }

  const expectedRosters = getExpectedSeriesTeamRosters(activeSeries.teams);
  if (expectedRosters == null) {
    return true;
  }

  return matchesExpectedSeriesRoster(summary, expectedRosters);
}

function shouldEndSeriesForUnrelatedMatchmakingMatch(activeSeries: ActiveSeries): boolean {
  if (activeSeries.matchIds.length > 0) {
    return true;
  }

  const minutesSinceStart = differenceInMinutes(new Date(), new Date(activeSeries.startedAt));
  if (!Number.isFinite(minutesSinceStart)) {
    return true;
  }

  return minutesSinceStart >= STALE_EMPTY_SERIES_MINUTES;
}

function isParseableTimestamp(value: string): boolean {
  return !Number.isNaN(Date.parse(value));
}

function isSameQueue(left: SeriesQueueIdentity, right: SeriesQueueIdentity): boolean {
  return left.guildId === right.guildId && left.queueNumber === right.queueNumber;
}

interface SeriesGrouping {
  readonly matchIds: readonly string[];
  readonly seriesContext: ActiveSeries | undefined;
}

// Series contexts own their match membership (vetted against the roster at the time each match was
// attached). Re-deriving it from roster auto-groupings or the latest roster would split or drop
// matches played before a substitution.
function buildSeriesGroupings(
  state: IndividualTrackerInternalState,
  visibleMatchIds: ReadonlySet<string>,
  autoGroupings: readonly string[][],
): SeriesGrouping[] {
  const seriesContexts = [
    ...(state.activeSeries != null ? [state.activeSeries] : []),
    ...(state.completedSeries ?? []).slice().reverse(),
  ];
  const contextGroupings: SeriesGrouping[] = [];
  const claimedMatchIds = new Set<string>();
  for (const seriesContext of seriesContexts) {
    const matchIds = seriesContext.matchIds.filter(
      (matchId) => visibleMatchIds.has(matchId) && !claimedMatchIds.has(matchId),
    );
    const keepEmptyGroup =
      (seriesContext.endReason != null && seriesContext.matchIds.length === 0) ||
      (seriesContext.endReason === "stopped" && seriesContext.followedSource != null);
    if (seriesContext !== state.activeSeries && matchIds.length === 0 && !keepEmptyGroup) {
      continue;
    }
    for (const matchId of matchIds) {
      claimedMatchIds.add(matchId);
    }
    contextGroupings.push({ matchIds, seriesContext });
  }

  const unclaimedAutoGroupings: SeriesGrouping[] = [];
  for (const matchIds of autoGroupings) {
    let unclaimedSegment: string[] = [];
    for (const matchId of matchIds) {
      if (claimedMatchIds.has(matchId)) {
        if (unclaimedSegment.length >= 2) {
          unclaimedAutoGroupings.push({ matchIds: unclaimedSegment, seriesContext: undefined });
        }
        unclaimedSegment = [];
        continue;
      }
      unclaimedSegment.push(matchId);
    }
    if (unclaimedSegment.length >= 2) {
      unclaimedAutoGroupings.push({ matchIds: unclaimedSegment, seriesContext: undefined });
    }
  }

  return [...contextGroupings, ...unclaimedAutoGroupings];
}

function normalizeRankTier(rankTier: string | null | undefined): string | null {
  if (rankTier == null || rankTier === "") {
    return null;
  }

  return rankTier;
}

interface ManualSeriesTeamInput {
  name: string;
  members: readonly string[];
}

interface ManualSeriesResolvedUser {
  xuid: string;
  gamertag: string;
}

type DiscordAssociation = Awaited<ReturnType<Services["databaseService"]["getDiscordAssociationsByXboxId"]>>[number];

interface ManualSeriesEnrichmentData {
  rankedArenaCsrs: Map<string, PlaylistCsrContainer>;
  esras: Map<string, PlayerEsraData>;
  associationByXuid: Map<string, DiscordAssociation>;
  linkedIdentityByXuid: Map<string, string | null>;
}

export class IndividualTrackerDO extends DurableObject<Env> {
  private readonly state: DurableObjectState;
  private readonly services: Services;
  private readonly logService: LogService;
  private readonly webSocketAdapter: WebSocketHibernationAdapter;
  private userHaloService: HaloService | null = null;
  private userHaloServiceUserId: string | null = null;
  private statsHighlightsCacheKey: string | undefined;
  private cachedStatsHighlights: readonly StatsHighlightItem[] | undefined;
  private cachedResolvedRosterCount: number | undefined;
  // Serializes state-mutating handlers (alarm + write fetch actions) against each other without
  // blocking read-only actions (status/view-state/websocket) behind a potentially multi-second
  // alarm poll - state.blockConcurrencyWhile blocks ALL events to the instance, not just writers,
  // and holding it across the poll's external Halo API calls is a documented anti-pattern.
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    state: DurableObjectState,
    env: Env,
    installServices = installServicesImpl,
    webSocketAdapter: WebSocketHibernationAdapter = new CloudflareWebSocketHibernationAdapter(),
  ) {
    super(state, env);
    this.state = state;

    this.services = installServices({ env });
    this.logService = this.services.logService;
    this.webSocketAdapter = webSocketAdapter;
  }

  public override async fetch(request: Request): Promise<Response> {
    const operation = Sentry.withScope(async () => {
      const url = new URL(request.url);
      const action = url.pathname.split("/").pop();

      Sentry.setTag("durableObject", "IndividualTrackerDO");
      Sentry.setTag("action", action ?? "unknown");
      Sentry.setContext("request", {
        url: request.url,
        method: request.method,
      });

      this.logService.debug("IndividualTrackerDO: fetch", new Map([["action", action ?? "unknown"]]));

      try {
        switch (action) {
          case "start": {
            return await this.#withStateLock(async () => this.#handleStartAndImport(request));
          }
          case "stop": {
            return await this.#withStateLock(async () => this.#handleStop());
          }
          case "status": {
            return await this.#handleStatus();
          }
          case "view-state": {
            return await this.#handleViewState(request);
          }
          case "select-matches": {
            return await this.#withStateLock(async () => this.#handleSelectMatches(request));
          }
          case "start-series": {
            return await this.#withStateLock(async () => this.#handleStartSeries(request));
          }
          case "follow-series": {
            return await this.#withStateLock(async () => this.#handleFollowSeries(request));
          }
          case "followed-terminal": {
            return await this.#withStateLock(async () => this.#handleFollowedTerminal(request));
          }
          case "end-series": {
            return await this.#withStateLock(async () => this.#handleEndSeries());
          }
          case "edit-series": {
            return await this.#withStateLock(async () => this.#handleEditSeries(request));
          }
          case "resume-series": {
            return await this.#withStateLock(async () => this.#handleResumeSeries());
          }
          case "refresh": {
            return await this.#withStateLock(async () => this.#handleRefresh());
          }
          case "nudge": {
            return await this.#withStateLock(async () => this.#handleNudge(request));
          }
          case "websocket": {
            return await this.#handleWebSocket(request);
          }
          case undefined: {
            return new Response("Bad Request", { status: 400 });
          }
          default: {
            return new Response("Not Found", { status: 404 });
          }
        }
      } catch (error) {
        this.logService.error(
          error,
          new Map([
            ["context", "IndividualTrackerDO fetch error"],
            ["action", action ?? "unknown"],
            ["url", url.pathname],
          ]),
        );
        return new Response("Internal Server Error", { status: 500 });
      }
    });
    const action = new URL(request.url).pathname.split("/").pop();
    if (action === "start" || action === "select-matches") {
      this.state.waitUntil(operation);
    }
    return await operation;
  }

  // Guards against the alarm-driven poll (which awaits many external Halo API calls while
  // holding an in-memory copy of tracker state) racing a nudge/write request that reads state
  // and writes it back concurrently - without this, whichever setState() lands last would
  // silently overwrite the other's changes since state is a single JSON blob with no CAS.
  // A plain promise-chain mutex (not blockConcurrencyWhile) so only callers that opt in via this
  // method wait on each other; read-only fetch actions never touch writeQueue and run immediately.
  async #withStateLock<T>(fn: () => Promise<T>): Promise<T> {
    const runAfterPrevious = this.writeQueue.then(fn, fn);
    this.writeQueue = runAfterPrevious.then(
      () => undefined,
      () => undefined,
    );
    return await runAfterPrevious;
  }

  // Internal, dormant selection primitives. Results describe the run at this read,
  // not a lease across subsequent I/O; consumers must fail closed on RPC errors.
  public async getPlayerRun(userId: string, trackerId: string): Promise<PlayerTrackerRun | null> {
    return await this.#withStateLock(async () => {
      const state = await this.#getState();
      if (
        state?.type !== "user" ||
        state.userId !== userId ||
        state.trackerId !== trackerId ||
        state.status !== "active" ||
        state.playerRunId == null ||
        state.playerRunId === ""
      ) {
        return null;
      }
      return { userId, trackerId, runId: state.playerRunId };
    });
  }

  public async validatePlayerRun(run: PlayerTrackerRun): Promise<boolean> {
    const current = await this.getPlayerRun(run.userId, run.trackerId);
    if (current == null) {
      return false;
    }
    return current.runId === run.runId;
  }

  public async removeSourceTracker(userId: string, trackerId: string): Promise<boolean> {
    return await this.#withStateLock(async () => {
      const state = await this.#getState();
      if (state == null) {
        return true;
      }
      if (state.type !== "neatqueue" || state.userId !== userId || state.trackerId !== trackerId) {
        return false;
      }
      const series = state.activeSeries ?? state.completedSeries?.findLast((item) => item.followedSource != null);
      await this.#handleStop();
      if (series?.followedSource != null && series.queue != null) {
        await this.#unregisterFollower(series.queue.guildId, series.queue.queueNumber, {
          startedAt: series.startedAt,
          followerId: this.state.id.toString(),
        });
      }
      return true;
    });
  }

  public override async alarm(): Promise<void> {
    await this.#withStateLock(async () => this.#runAlarm());
  }

  async #runAlarm(): Promise<void> {
    await Sentry.withScope(async () => {
      Sentry.setTag("durableObject", "IndividualTrackerDO");
      Sentry.setTag("method", "alarm");

      const trackerState = await this.#getState();
      if (trackerState == null) {
        return;
      }
      Sentry.setContext("trackerState", {
        userId: trackerState.userId,
        trackerId: trackerState.trackerId,
        gamertag: trackerState.gamertag,
        checkCount: trackerState.checkCount,
        errorCount: trackerState.errorState.consecutiveErrors,
      });

      if (trackerState.status === "stopped") {
        if (trackerState.type !== "neatqueue") {
          await this.#retryRegistryStop(trackerState);
        }
        return;
      }
      if (trackerState.status !== "active") {
        return;
      }

      if (trackerState.type === "neatqueue") {
        if (trackerState.activeSeries?.followedSource == null) {
          await this.state.storage.deleteAlarm();
          return;
        }
        await this.#pollAndPersist(trackerState, false, "IndividualTracker source-only alarm poll failed");
        return;
      }

      const lastActivity = new Date(
        Math.max(
          new Date(trackerState.startTime).getTime(),
          trackerState.lastMatchDiscoveredAt == null
            ? new Date(trackerState.startTime).getTime()
            : new Date(trackerState.lastMatchDiscoveredAt).getTime(),
        ),
      );

      this.logService.info(
        "IndividualTracker: alarm triggered",
        new Map<string, JsonAny>([
          ["trackerId", trackerState.trackerId],
          ["gamertag", trackerState.gamertag],
          ["checkCount", trackerState.checkCount],
          ["consecutiveErrors", trackerState.errorState.consecutiveErrors],
          ["lastActivity", lastActivity.toISOString()],
        ]),
      );
      if (differenceInHours(new Date(), lastActivity) >= INDIVIDUAL_TRACKER_IDLE_TIMEOUT_HOURS) {
        this.logService.info(
          "IndividualTracker: idle timeout reached, stopping tracker",
          new Map<string, JsonAny>([
            ["trackerId", trackerState.trackerId],
            ["gamertag", trackerState.gamertag],
            ["idleTimeoutHours", INDIVIDUAL_TRACKER_IDLE_TIMEOUT_HOURS],
          ]),
        );
        trackerState.status = "stopped";
        trackerState.lastUpdateTime = new Date().toISOString();
        await this.state.storage.deleteAlarm();
        await this.#setState(trackerState);
        await this.#broadcastViewState(trackerState);
        this.#closeWebSockets("Tracker idle timeout");
        await this.#retryRegistryStop(trackerState);
        return;
      }

      await this.#pollAndPersist(trackerState, false, "IndividualTracker alarm poll failed");
    });
  }

  async #pollAndPersist(
    trackerState: IndividualTrackerInternalState,
    broadcastWhenUnchanged: boolean,
    errorContext: string,
  ): Promise<void> {
    let discoveredNewMatch = false;
    if (trackerState.type !== "neatqueue") {
      try {
        discoveredNewMatch = await this.#pollWithMarker(trackerState);
      } catch (error) {
        this.logService.error(error, new Map([["context", errorContext]]));
        this.#handleError(trackerState, error);
      }
    }
    const followedSeries = trackerState.activeSeries;
    if (followedSeries?.followedSource != null) {
      const followedSyncOutcome = { contextChangedBeforeHydrationFailure: false };
      try {
        discoveredNewMatch = (await this.#syncFollowedSeries(trackerState, followedSyncOutcome)) || discoveredNewMatch;
      } catch (error) {
        this.logService.error(error, new Map([["context", "IndividualTracker followed series sync failed"]]));
        this.#handleError(trackerState, error);
        discoveredNewMatch =
          followedSyncOutcome.contextChangedBeforeHydrationFailure ||
          followedSeries.endReason === "stopped" ||
          discoveredNewMatch;
      }
    }

    const shouldNotifyUserTracker = broadcastWhenUnchanged || discoveredNewMatch;

    await this.#setState(trackerState);
    if (shouldNotifyUserTracker) {
      this.#notifyUserTracker(trackerState);
    }
    if (shouldNotifyUserTracker) {
      await this.#broadcastViewState(trackerState);
    }
    if (trackerState.type === "neatqueue" && trackerState.activeSeries?.followedSource == null) {
      await this.state.storage.deleteAlarm();
      return;
    }
    await this.state.storage.setAlarm(addMilliseconds(new Date(), this.#getNextAlarmInterval(trackerState)).getTime());
  }

  async #syncFollowedSeries(
    state: IndividualTrackerInternalState,
    syncOutcome: { contextChangedBeforeHydrationFailure: boolean },
  ): Promise<boolean> {
    const series = Preconditions.checkExists(state.activeSeries);
    const followed = Preconditions.checkExists(series.followedSource);
    const queue = Preconditions.checkExists(series.queue);
    const snapshot = await this.#lookupFollowedSnapshot(state, series, queue);
    const before = JSON.stringify([series, state.selectedMatchIds]);
    followed.matchIds = [...snapshot.matchIds];
    this.#updateFollowedSeriesContext(series, snapshot);
    const contextChanged = before !== JSON.stringify([series, state.selectedMatchIds]);
    let hydration: FollowedMatchHydration;
    try {
      hydration = await this.#hydrateFollowedMatches(state, snapshot.matchIds);
    } catch (error) {
      if (contextChanged) {
        state.lastUpdateTime = new Date().toISOString();
        syncOutcome.contextChangedBeforeHydrationFailure = true;
      }
      throw error;
    }
    const { summaryChanged, newlyDiscovered } = this.#mergeFollowedSummaries(
      state,
      series,
      followed.matchIds,
      hydration,
    );
    const totalsChanged = await this.#recomputeFollowedTotals(state);
    const changed = totalsChanged || summaryChanged || before !== JSON.stringify([series, state.selectedMatchIds]);
    if (changed) {
      state.lastUpdateTime = new Date().toISOString();
    }
    if (newlyDiscovered.length > 0) {
      state.lastMatchDiscoveredAt = state.lastUpdateTime;
    }
    if (state.type === "neatqueue") {
      this.#resetPollErrors(state);
    }
    return changed;
  }

  async #lookupFollowedSnapshot(
    state: IndividualTrackerInternalState,
    series: ActiveSeries,
    queue: SeriesQueueIdentity,
  ): Promise<LiveTrackerObserverSnapshot> {
    const followed = Preconditions.checkExists(series.followedSource);
    try {
      const snapshot = await this.#getFollowedSnapshot(queue, series.startedAt);
      followed.consecutiveLookupFailures = 0;
      return snapshot;
    } catch (error) {
      followed.consecutiveLookupFailures = (followed.consecutiveLookupFailures ?? 0) + 1;
      if (followed.consecutiveLookupFailures >= 3) {
        series.endReason = "stopped";
        series.matchIds = [
          ...new Set([...series.matchIds, ...followed.matchIds.filter((id) => state.discoveredMatches[id] != null)]),
        ];
        this.#retireActiveSeries(state);
      }
      throw error;
    }
  }

  async #getFollowedSnapshot(queue: SeriesQueueIdentity, startedAt: string): Promise<LiveTrackerObserverSnapshot> {
    const snapshot = await this.services.liveTrackerService.getObserverSnapshot(queue.guildId, queue.queueNumber);
    if (snapshot == null) {
      throw new Error("Followed live tracker is unavailable");
    }
    if (!isSameQueue(queue, snapshot)) {
      throw new Error("Live tracker snapshot does not match the followed queue");
    }
    if (snapshot.startedAt !== startedAt) {
      throw new Error("Live tracker snapshot does not match the followed session");
    }
    return snapshot;
  }

  async #hydrateFollowedMatches(
    state: IndividualTrackerInternalState,
    matchIds: readonly string[],
  ): Promise<FollowedMatchHydration> {
    const missingIds = matchIds.filter((id) => state.discoveredMatches[id] == null);
    const incompleteIds = matchIds.filter((id) => {
      const summary = state.discoveredMatches[id];
      return (
        summary != null &&
        (summary.score === "" ||
          summary.teamOutcomes == null ||
          summary.mapName === "" ||
          summary.mapBackgroundUrl === "" ||
          shouldEnrichSummary(summary))
      );
    });
    const summaries = await hydrateFollowedMatchSummaries(
      [...missingIds, ...incompleteIds],
      state.xuid,
      this.env,
      this.services.haloService,
      this.logService,
      new Set(incompleteIds.filter((id) => state.discoveredMatches[id]?.mapBackgroundUrl === "")),
    );
    this.#preserveFollowedMapMetadata(state, summaries);
    return { missingIds, incompleteIds, summaries };
  }

  #preserveFollowedMapMetadata(
    state: IndividualTrackerInternalState,
    summaries: Map<string, IndividualTrackerMatchSummary>,
  ): void {
    for (const [id, summary] of summaries) {
      const previousName = state.discoveredMatches[id]?.mapName;
      if (summary.mapName === "" && previousName != null && previousName !== "") {
        summary.mapName = previousName;
      }
      const previousBackground = state.discoveredMatches[id]?.mapBackgroundUrl;
      if (summary.mapBackgroundUrl === "" && previousBackground != null && previousBackground !== "") {
        summary.mapBackgroundUrl = previousBackground;
      }
    }
  }

  #updateFollowedSeriesContext(
    series: ActiveSeries,
    snapshot: LiveTrackerObserverSnapshot | LiveTrackerTerminalObserverSnapshot,
  ): void {
    const followed = Preconditions.checkExists(series.followedSource);
    followed.sourceTeamNames = snapshot.teams.map(({ id, name }) => ({ id, name }));
    series.teams = snapshot.teams.map((team) => {
      const color = followed.teamColorOverrides?.find((override) => override.id === team.id)?.color;
      return {
        ...team,
        name: followed.teamNameOverrides.find((override) => override.id === team.id)?.name ?? team.name,
        ...(color != null ? { color } : {}),
        players: team.players.map((player) => ({ ...player, discordId: null, discordName: null })),
      };
    });
    series.plannedMaps = snapshot.plannedMaps;
  }

  #mergeFollowedSummaries(
    state: IndividualTrackerInternalState,
    series: ActiveSeries,
    sourceMatchIds: readonly string[],
    { summaries, missingIds, incompleteIds }: FollowedMatchHydration,
  ): { summaryChanged: boolean; newlyDiscovered: string[] } {
    const summaryChanged = [...summaries].some(
      ([id, summary]) => JSON.stringify(summary) !== JSON.stringify(state.discoveredMatches[id]),
    );
    this.#mergeHydratedMatches(state, summaries);
    series.matchIds = sourceMatchIds.filter((id) => state.discoveredMatches[id] != null);
    const newlyDiscovered = missingIds.filter((id) => summaries.has(id));
    state.selectedMatchIds = [...new Set([...state.selectedMatchIds, ...newlyDiscovered])].sort();
    if (summaryChanged && incompleteIds.some((id) => state.selectedMatchIds.includes(id) && summaries.has(id))) {
      state.accumulatedMatchIds = [];
    }
    if (summaryChanged) {
      this.cachedResolvedRosterCount = undefined;
      this.cachedStatsHighlights = undefined;
    }
    return { summaryChanged, newlyDiscovered };
  }

  async #recomputeFollowedTotals(state: IndividualTrackerInternalState): Promise<boolean> {
    const totalsBefore = JSON.stringify([state.accumulatedPlayerTotals, state.accumulatedMatchIds]);
    try {
      await this.#recomputeAccumulatedTotals(state);
    } catch (error) {
      this.logService.error(error, new Map([["context", "IndividualTracker followed series totals failed"]]));
    }
    const totalsChanged = totalsBefore !== JSON.stringify([state.accumulatedPlayerTotals, state.accumulatedMatchIds]);
    if (totalsChanged) {
      this.cachedStatsHighlights = undefined;
    }
    return totalsChanged;
  }

  async #pollWithMarker(trackerState: IndividualTrackerInternalState): Promise<boolean> {
    if (trackerState.type === "neatqueue" || trackerState.xuid == null) {
      return false;
    }
    this.logService.info(
      "IndividualTracker: polling for new matches with marker strategy",
      new Map([
        ["trackerId", trackerState.trackerId],
        ["gamertag", trackerState.gamertag],
        ["lastSeenMatchId", trackerState.lastSeenMatchId ?? "none"],
      ]),
    );

    await this.#getUserHaloService(trackerState.userId);
    const { allMatches, markerFound, markerFoundAtIndex } = await this.#fetchPlayerMatchesPagesWithMarker(trackerState);

    let discoveredNewMatch = false;
    let viewChanged = false;
    const newlyDiscovered = new Set<string>();
    const searchStart = new Date(trackerState.searchStartTime);
    const strategy = markerFound ? "marker" : trackerState.lastSeenMatchId != null ? "fallback" : "initial";
    const matchesToProcess = this.#getMatchesToProcessBeforeMarker(allMatches, markerFound, markerFoundAtIndex);
    const matchesToProcessInTimeOrder = [...matchesToProcess].reverse();
    const knownIds = new Set(trackerState.matchIds);
    const seriesToHeal = trackerState.activeSeries;
    // A completed series' late-discovered final game must not also be attached to the next series.
    const seriesClaimedMatchIds = new Set([
      ...(trackerState.activeSeries?.matchIds ?? []),
      ...(trackerState.completedSeries ?? []).flatMap((series) => [
        ...series.matchIds,
        ...(series.followedSource?.matchIds ?? []),
        ...(series.followedSource?.terminalSnapshot?.matchIds ?? []),
      ]),
    ]);

    let skippedAlreadyKnown = 0;
    let skippedBeforeStart = 0;

    for (const match of matchesToProcessInTimeOrder) {
      const matchId = match.MatchId;

      if (knownIds.has(matchId)) {
        skippedAlreadyKnown++;
        continue;
      }

      if (new Date(match.MatchInfo.StartTime) < searchStart) {
        skippedBeforeStart++;
        continue;
      }

      const playlist = match.MatchInfo.Playlist;
      const isMatchmakingMatch = playlist != null;
      const [matchmakingPlaylist, mapName, mapBackgroundUrl] = await Promise.all([
        playlist != null
          ? this.#resolveMatchmakingPlaylistName(playlist.AssetId, playlist.VersionId)
          : Promise.resolve(null),
        this.#resolveMapName(match.MatchInfo.MapVariant.AssetId, match.MatchInfo.MapVariant.VersionId),
        this.#resolveMapBackgroundUrl(match.MatchInfo.MapVariant.AssetId, match.MatchInfo.MapVariant.VersionId),
      ]);

      const outcome = getMatchOutcomeLabel(match.Outcome);
      const summary: IndividualTrackerMatchSummary = {
        matchId,
        startTime: match.MatchInfo.StartTime,
        endTime: match.MatchInfo.EndTime,
        mapAssetId: match.MatchInfo.MapVariant.AssetId,
        mapVersionId: match.MatchInfo.MapVariant.VersionId,
        mapName,
        mapBackgroundUrl,
        modeAssetId: match.MatchInfo.UgcGameVariant.AssetId,
        gameVariantCategory: match.MatchInfo.GameVariantCategory,
        outcome,
        score: "",
        killsDeathsAssistsKda: UNKNOWN_KDA_DISPLAY,
        damageDealtTakenRatio: UNKNOWN_DAMAGE_RATIO_DISPLAY,
        isMatchmaking: isMatchmakingMatch,
        ...(matchmakingPlaylist != null ? { matchmakingPlaylist } : {}),
        teamRosterSignature: null,
        teamOutcomes: null,
      };
      await this.#enrichScore(summary, trackerState.xuid);
      trackerState.discoveredMatches[matchId] = summary;
      trackerState.matchIds.push(matchId);
      knownIds.add(matchId);
      const durationSeconds = getDurationInSeconds(match.MatchInfo.Duration);
      if (durationSeconds >= MINIMUM_COMPLETE_MATCH_DURATION_SECONDS) {
        trackerState.selectedMatchIds.push(matchId);
      }
      if (
        trackerState.activeSeries != null &&
        trackerState.activeSeries.followedSource == null &&
        !seriesClaimedMatchIds.has(matchId)
      ) {
        const isSeriesEligible = isEligibleForActiveSeries(summary, durationSeconds, trackerState.activeSeries);
        if (isSeriesEligible) {
          trackerState.activeSeries.matchIds.push(matchId);
          seriesClaimedMatchIds.add(matchId);
        } else if (isMatchmakingMatch) {
          if (shouldEndSeriesForUnrelatedMatchmakingMatch(trackerState.activeSeries)) {
            if (trackerState.activeSeries.matchIds.length > 0) {
              this.#retireActiveSeries(trackerState);
            } else {
              delete trackerState.activeSeries;
            }
            this.logService.info(
              "IndividualTracker: series ended after matchmaking match was discovered",
              new Map([
                ["trackerId", trackerState.trackerId],
                ["gamertag", trackerState.gamertag],
                ["matchId", matchId],
              ]),
            );
          } else {
            this.logService.debug(
              "IndividualTracker: matchmaking match discovered before series recorded any matches, series left active",
              new Map([
                ["trackerId", trackerState.trackerId],
                ["gamertag", trackerState.gamertag],
                ["matchId", matchId],
              ]),
            );
          }
        }
      }
      newlyDiscovered.add(matchId);
      discoveredNewMatch = true;
      this.logService.info(
        "IndividualTracker: added new match to tracker",
        new Map([
          ["trackerId", trackerState.trackerId],
          ["gamertag", trackerState.gamertag],
          ["matchId", matchId],
          ["mapName", summary.mapName],
          ["score", summary.score],
        ]),
      );
    }

    if (newlyDiscovered.size > 0) {
      trackerState.selectedMatchIds = trackerState.selectedMatchIds.sort();
    }

    this.logService.info(
      "IndividualTracker: poll marker filter summary",
      new Map<string, JsonAny>([
        ["trackerId", trackerState.trackerId],
        ["gamertag", trackerState.gamertag],
        ["strategy", strategy],
        ["totalFetched", allMatches.length],
        ["processedRange", matchesToProcess.length],
        ["skippedAlreadyKnown", skippedAlreadyKnown],
        ["skippedBeforeStart", skippedBeforeStart],
        ["newlyDiscovered", newlyDiscovered.size],
      ]),
    );

    this.#updateLastSeenMatchIdMarker(trackerState, allMatches);

    for (const matchId of trackerState.matchIds) {
      if (newlyDiscovered.has(matchId)) {
        continue;
      }
      const summary = trackerState.discoveredMatches[matchId];
      if (summary == null) {
        continue;
      }

      if (shouldEnrichSummary(summary)) {
        const enriched = await this.#enrichScore(summary, trackerState.xuid);
        if (enriched) {
          viewChanged = true;
        }
      }
    }

    if (await this.#healSeriesPlayerIdentities(trackerState, seriesToHeal)) {
      viewChanged = true;
    }

    for (const matchId of trackerState.matchIds) {
      const summary = trackerState.discoveredMatches[matchId];
      if (summary == null) {
        continue;
      }
      if (
        trackerState.activeSeries != null &&
        trackerState.activeSeries.followedSource == null &&
        !seriesClaimedMatchIds.has(matchId)
      ) {
        const durationSeconds = differenceInSeconds(new Date(summary.endTime), new Date(summary.startTime));
        // NaN/negative durations (e.g. missing or malformed timestamps) must not silently bypass
        // isEligibleForActiveSeries's minimum-duration guard (`NaN < minimum` is false).
        if (
          Number.isFinite(durationSeconds) &&
          durationSeconds >= 0 &&
          isEligibleForActiveSeries(summary, durationSeconds, trackerState.activeSeries)
        ) {
          trackerState.activeSeries.matchIds.push(matchId);
          seriesClaimedMatchIds.add(matchId);
          viewChanged = true;
          this.logService.info(
            "IndividualTracker: retroactively attached backfilled match to active series",
            new Map([
              ["trackerId", trackerState.trackerId],
              ["gamertag", trackerState.gamertag],
              ["matchId", matchId],
            ]),
          );
        }
      }

      if (
        newlyDiscovered.has(matchId) ||
        trackerState.activeSeries?.followedSource?.matchIds.includes(matchId) === true
      ) {
        continue;
      }
      if (summary.mapName === "") {
        const mapName = await this.#resolveMapName(summary.mapAssetId, summary.mapVersionId);
        if (mapName !== "") {
          summary.mapName = mapName;
          viewChanged = true;
        }
      }

      if (summary.mapBackgroundUrl === "") {
        const mapBackgroundUrl = await this.#resolveMapBackgroundUrl(summary.mapAssetId, summary.mapVersionId);
        if (mapBackgroundUrl !== "") {
          summary.mapBackgroundUrl = mapBackgroundUrl;
          viewChanged = true;
        }
      }
    }

    const now = new Date().toISOString();
    if (discoveredNewMatch) {
      trackerState.lastMatchDiscoveredAt = now;
    }
    if (viewChanged) {
      discoveredNewMatch = true;
    }

    const totalsBefore = JSON.stringify([trackerState.accumulatedPlayerTotals, trackerState.accumulatedMatchIds]);
    await this.#recomputeAccumulatedTotals(trackerState);
    if (
      trackerState.activeSeries?.followedSource != null &&
      totalsBefore !== JSON.stringify([trackerState.accumulatedPlayerTotals, trackerState.accumulatedMatchIds])
    ) {
      this.cachedStatsHighlights = undefined;
      discoveredNewMatch = true;
    }

    trackerState.checkCount += 1;
    trackerState.lastUpdateTime = now;
    trackerState.lastSuccessfulFetch = now;
    this.#resetPollErrors(trackerState, now);

    this.logService.info(
      "IndividualTracker: poll with marker complete",
      new Map<string, JsonAny>([
        ["trackerId", trackerState.trackerId],
        ["gamertag", trackerState.gamertag],
        ["newMatches", newlyDiscovered.size],
        ["totalMatches", trackerState.matchIds.length],
        ["checkCount", trackerState.checkCount],
      ]),
    );

    return discoveredNewMatch;
  }

  async #fetchPlayerMatchesPagesWithMarker(trackerState: IndividualTrackerInternalState): Promise<{
    allMatches: PlayerMatchHistory[];
    markerFound: boolean;
    markerFoundAtIndex: number;
  }> {
    if (trackerState.type === "neatqueue" || trackerState.xuid == null) {
      return { allMatches: [], markerFound: false, markerFoundAtIndex: -1 };
    }
    const allMatches: PlayerMatchHistory[] = [];
    let markerFound = false;
    let markerFoundAtIndex = -1;
    const maxPages = Math.ceil(MAX_MATCHES_TO_FETCH / PLAYER_MATCHES_PAGE_SIZE);

    for (let page = 0; page < maxPages; page++) {
      const start = page * PLAYER_MATCHES_PAGE_SIZE;
      try {
        const pageMatches = await this.#haloService.getPlayerMatches(
          trackerState.xuid,
          MatchType.All,
          PLAYER_MATCHES_PAGE_SIZE,
          start,
        );

        if (pageMatches.length === 0) {
          break;
        }

        allMatches.push(...pageMatches);

        const markerResult = this.#scanPageForMarker(pageMatches, allMatches, trackerState.lastSeenMatchId);
        if (markerResult !== null) {
          markerFound = true;
          markerFoundAtIndex = markerResult;
          break;
        }
      } catch (error) {
        this.logService.error(
          error,
          new Map<string, JsonAny>([
            ["context", "IndividualTracker failed to retrieve player matches page"],
            ["trackerId", trackerState.trackerId],
            ["gamertag", trackerState.gamertag],
            ["page", page],
          ]),
        );
        if (this.#isAuthError(error)) {
          this.#clearUserHaloService();
        }
        throw error;
      }
    }

    this.logService.info(
      "IndividualTracker: fetched matches with marker scan",
      new Map<string, JsonAny>([
        ["trackerId", trackerState.trackerId],
        ["gamertag", trackerState.gamertag],
        ["totalFetched", allMatches.length],
        ["markerFound", markerFound],
        ["markerFoundAtIndex", markerFoundAtIndex],
      ]),
    );

    return { allMatches, markerFound, markerFoundAtIndex };
  }

  #scanPageForMarker(
    pageMatches: PlayerMatchHistory[],
    allMatches: PlayerMatchHistory[],
    lastSeenMatchId: string | undefined,
  ): number | null {
    if (lastSeenMatchId == null) {
      return null;
    }

    const markerIndex = pageMatches.findIndex((m) => m.MatchId === lastSeenMatchId);
    if (markerIndex !== -1) {
      return allMatches.length - pageMatches.length + markerIndex;
    }
    return null;
  }

  #getMatchesToProcessBeforeMarker(
    allMatches: PlayerMatchHistory[],
    markerFound: boolean,
    markerFoundAtIndex: number,
  ): PlayerMatchHistory[] {
    if (markerFound && markerFoundAtIndex >= 0) {
      return allMatches.slice(0, markerFoundAtIndex);
    }
    return allMatches;
  }

  #updateLastSeenMatchIdMarker(trackerState: IndividualTrackerInternalState, allMatches: PlayerMatchHistory[]): void {
    if (allMatches.length > 0) {
      const newestMatch = Preconditions.checkExists(allMatches[0]);
      trackerState.lastSeenMatchId = newestMatch.MatchId;
    }
  }

  async #enrichScore(summary: IndividualTrackerMatchSummary, trackedXuid: string | null): Promise<boolean> {
    if (trackedXuid == null) {
      return false;
    }
    let matchStats: MatchStats;
    try {
      matchStats = Preconditions.checkExists((await this.#haloService.getMatchDetails([summary.matchId]))[0]);
    } catch (error) {
      if (this.#isAuthError(error)) {
        this.#clearUserHaloService();
        throw error;
      }
      this.logService.warn(
        error,
        new Map([
          ["context", "IndividualTracker: getMatchDetails failed"],
          ["matchId", summary.matchId],
        ]),
      );
      return false;
    }

    summary.score = buildMatchScore(matchStats);
    summary.teamCount = matchStats.Teams.length;
    const trackedPlayerSummaryStats = computeTrackedPlayerSummaryStats(matchStats, trackedXuid);
    summary.killsDeathsAssistsKda = trackedPlayerSummaryStats.killsDeathsAssistsKda;
    summary.damageDealtTakenRatio = trackedPlayerSummaryStats.damageDealtTakenRatio;
    if (
      trackedPlayerSummaryStats.kills != null &&
      trackedPlayerSummaryStats.deaths != null &&
      trackedPlayerSummaryStats.assists != null &&
      trackedPlayerSummaryStats.damageDealt != null &&
      trackedPlayerSummaryStats.damageTaken != null
    ) {
      summary.kills = trackedPlayerSummaryStats.kills;
      summary.deaths = trackedPlayerSummaryStats.deaths;
      summary.assists = trackedPlayerSummaryStats.assists;
      summary.damageDealt = trackedPlayerSummaryStats.damageDealt;
      summary.damageTaken = trackedPlayerSummaryStats.damageTaken;
    } else {
      delete summary.kills;
      delete summary.deaths;
      delete summary.assists;
      delete summary.damageDealt;
      delete summary.damageTaken;
    }
    const newRosterSignature = buildTeamRosterSignature(matchStats);
    if (summary.teamRosterSignature == null && newRosterSignature != null) {
      this.cachedResolvedRosterCount = (this.cachedResolvedRosterCount ?? 0) + 1;
    }
    summary.teamRosterSignature = newRosterSignature;
    summary.teamOutcomes = matchStats.Teams.map((team) => team.Outcome);

    return true;
  }

  async #healSeriesPlayerIdentities(
    state: IndividualTrackerInternalState,
    series: IndividualTrackerInternalState["activeSeries"],
  ): Promise<boolean> {
    if (series == null || series.queue != null) {
      return false;
    }
    const players = series.teams.flatMap((team) => team.players);
    if (!players.some((player) => (player.xboxId == null) !== (normalizedSeriesGamertag(player.gamertag) === ""))) {
      return false;
    }
    const xuids = new Set<string>();
    for (const summary of Object.values(state.discoveredMatches)) {
      if (summary.isMatchmaking || summary.teamRosterSignature == null) {
        continue;
      }
      const rosters = parseTeamRosterSignature(summary.teamRosterSignature);
      for (const roster of rosters?.values() ?? []) {
        for (const xuid of roster) {
          xuids.add(xuid);
        }
      }
    }
    if (xuids.size === 0) {
      return false;
    }
    let users: ManualSeriesResolvedUser[];
    try {
      users = await this.#haloService.getUsersByXuids([...xuids], { propagateFailures: true });
    } catch (error) {
      if (this.#isAuthError(error)) {
        this.#clearUserHaloService();
        throw error;
      }
      this.logService.warn(error, new Map([["context", "IndividualTracker: series identity lookup failed"]]));
      return false;
    }
    let changed = false;
    for (const player of players) {
      const tag = normalizedSeriesGamertag(player.gamertag);
      if (tag === "" && player.xboxId != null && xuids.has(player.xboxId)) {
        const matches = users.filter(
          (user) => user.xuid === player.xboxId && normalizedSeriesGamertag(user.gamertag) !== "",
        );
        const user = matches.length === 1 ? matches[0] : undefined;
        if (
          user != null &&
          players.filter((other) => other.xboxId === player.xboxId).length === 1 &&
          users.filter((other) => normalizedSeriesGamertag(other.gamertag) === normalizedSeriesGamertag(user.gamertag))
            .length === 1 &&
          !players.some((other) => normalizedSeriesGamertag(other.gamertag) === normalizedSeriesGamertag(user.gamertag))
        ) {
          player.gamertag = user.gamertag;
          changed = true;
        }
        continue;
      }
      if (
        player.xboxId != null ||
        tag === "" ||
        players.filter((p) => normalizedSeriesGamertag(p.gamertag) === tag).length !== 1
      ) {
        continue;
      }
      const matches = users.filter((user) => xuids.has(user.xuid) && normalizedSeriesGamertag(user.gamertag) === tag);
      const user = matches.length === 1 ? matches[0] : undefined;
      if (
        user == null ||
        users.filter((other) => other.xuid === user.xuid).length !== 1 ||
        players.some((other) => other.xboxId === user.xuid)
      ) {
        continue;
      }
      player.xboxId = user.xuid;
      changed = true;
    }
    return changed;
  }

  #hasPendingRecompute(trackerState: IndividualTrackerInternalState): boolean {
    return trackerState.selectedMatchIds.join(",") !== (trackerState.accumulatedMatchIds ?? []).join(",");
  }

  async #recomputeAccumulatedTotals(trackerState: IndividualTrackerInternalState): Promise<void> {
    if (trackerState.type === "neatqueue" || trackerState.xuid == null) {
      return;
    }
    if (!this.#hasPendingRecompute(trackerState)) {
      return;
    }

    delete trackerState.accumulatedPlayerTotals;
    trackerState.accumulatedMatchIds = [];

    for (const matchId of trackerState.selectedMatchIds) {
      const summary = trackerState.discoveredMatches[matchId];
      const belongsToStoppedFollow =
        trackerState.completedSeries?.some(
          (series) =>
            series.endReason === "stopped" &&
            series.followedSource?.terminalSnapshot == null &&
            series.followedSource?.matchIds.includes(matchId) === true,
        ) === true;
      if (
        (trackerState.activeSeries?.followedSource?.matchIds.includes(matchId) === true ||
          (belongsToStoppedFollow && summary?.teamOutcomes != null && summary.teamOutcomes.length > 0)) &&
        summary?.outcome === "Unknown" &&
        summary.kills == null &&
        summary.teamOutcomes != null
      ) {
        trackerState.accumulatedMatchIds.push(matchId);
        continue;
      }
      let matchStats: MatchStats;
      try {
        if (trackerState.activeSeries?.followedSource?.matchIds.includes(matchId) === true) {
          matchStats = Preconditions.checkExists(
            await getSourceMatch(matchId, this.env, this.services.haloService, this.logService),
          );
        } else {
          const haloService = await this.#getUserHaloService(trackerState.userId);
          matchStats = Preconditions.checkExists((await haloService.getMatchDetails([matchId]))[0]);
        }
      } catch (error) {
        if (this.#isAuthError(error)) {
          this.#clearUserHaloService();
          throw error;
        }
        this.logService.warn(
          error,
          new Map([
            ["context", "IndividualTracker: recomputeAccumulatedTotals getMatchDetails failed"],
            ["matchId", matchId],
          ]),
        );
        continue;
      }
      if (accumulatePlayerStats(trackerState, matchStats)) {
        trackerState.accumulatedMatchIds.push(matchId);
      }
    }
  }

  async #resolveMapName(assetId: string, versionId: string): Promise<string> {
    try {
      return await this.#haloService.getMapName(assetId, versionId);
    } catch (error) {
      if (this.#isAuthError(error)) {
        this.#clearUserHaloService();
        throw error;
      }
      this.logService.warn(
        error,
        new Map([
          ["context", "IndividualTracker: getMapName failed"],
          ["assetId", assetId],
          ["versionId", versionId],
        ]),
      );
      return "";
    }
  }

  async #resolveMapBackgroundUrl(assetId: string, versionId: string): Promise<string> {
    try {
      return (await this.#haloService.getMapThumbnailUrl(assetId, versionId)) ?? "data:,";
    } catch (error) {
      if (this.#isAuthError(error)) {
        this.#clearUserHaloService();
        throw error;
      }
      this.logService.warn(
        error,
        new Map([
          ["context", "IndividualTracker: getMapThumbnailUrl failed"],
          ["assetId", assetId],
          ["versionId", versionId],
        ]),
      );
      return "data:,";
    }
  }

  async #resolveMatchmakingPlaylistName(
    assetId: string | undefined,
    versionId: string | undefined,
  ): Promise<string | null> {
    if (assetId == null || versionId == null) {
      return null;
    }

    try {
      const playlistName = await this.#haloService.getPlaylistName(assetId, versionId);
      return playlistName === "" ? null : playlistName;
    } catch (error) {
      if (this.#isAuthError(error)) {
        this.#clearUserHaloService();
        throw error;
      }
      this.logService.warn(
        error,
        new Map([
          ["context", "IndividualTracker: getPlaylistName failed"],
          ["assetId", assetId],
          ["versionId", versionId],
        ]),
      );
      return null;
    }
  }

  async #retryRegistryStop(trackerState: IndividualTrackerInternalState): Promise<void> {
    if (await this.#markRegistryStopped(trackerState)) {
      await this.state.storage.deleteAlarm();
      await this.state.storage.delete(STATE_STORAGE_KEY);
    } else {
      await this.state.storage.setAlarm(Date.now() + REGISTRY_STOP_RETRY_INTERVAL_MS);
    }
    this.#notifyUserTracker(trackerState);
  }

  async #markRegistryStopped(trackerState: IndividualTrackerInternalState): Promise<boolean> {
    try {
      const row = await this.services.databaseService.getIndividualTracker(trackerState.trackerId);
      if (row != null) {
        await this.services.individualTrackerService.markTrackerStatus(row, "stopped");
      }
      return true;
    } catch (error) {
      this.logService.warn(
        error,
        new Map([
          ["context", "IndividualTracker: failed to mark registry stopped on idle timeout"],
          ["trackerId", trackerState.trackerId],
          ["gamertag", trackerState.gamertag],
        ]),
      );
      return false;
    }
  }

  async #getUserHaloService(userId: string): Promise<HaloService> {
    if (this.userHaloService != null) {
      return this.userHaloService;
    }

    const client = await this.services.userTokenProvider.getClientForUser(userId);
    if (client == null) {
      throw new Error("No Halo credentials available for tracker owner");
    }

    this.userHaloService = this.services.haloService.withUserClient(client);
    this.userHaloServiceUserId = userId;
    return this.userHaloService;
  }

  #clearUserHaloService(): void {
    if (this.userHaloServiceUserId != null) {
      this.services.userTokenProvider.clearCachedClient(this.userHaloServiceUserId);
    }
    this.userHaloService = null;
    this.userHaloServiceUserId = null;
  }

  get #haloService(): HaloService {
    return Preconditions.checkExists(this.userHaloService);
  }

  async #fetchRankedArenaCsr(xuid: string): Promise<PlaylistCsrContainer | null> {
    try {
      const result = await this.#haloService.getRankedArenaCsrs([xuid]);
      return result.get(xuid) ?? null;
    } catch (err: unknown) {
      if (this.#isAuthError(err)) {
        this.#clearUserHaloService();
      }
      this.logService.warn(
        err,
        new Map([
          ["context", "IndividualTracker: getRankedArenaCsrs failed"],
          ["xuid", xuid],
        ]),
      );
      return null;
    }
  }

  async #fetchPlayerEsra(xuid: string): Promise<PlayerEsraData | null> {
    try {
      return await this.#haloService.getPlayerEsra(xuid);
    } catch (err: unknown) {
      if (this.#isAuthError(err)) {
        this.#clearUserHaloService();
      }
      this.logService.warn(
        err,
        new Map([
          ["context", "IndividualTracker: getPlayerEsra failed"],
          ["xuid", xuid],
        ]),
      );
      return null;
    }
  }

  #isAuthError(error: unknown): boolean {
    return isHaloAuthError(error);
  }

  #handleError(trackerState: IndividualTrackerInternalState, error: unknown): void {
    trackerState.errorState.consecutiveErrors += 1;
    trackerState.errorState.lastErrorMessage = error instanceof Error ? error.message : String(error);
    trackerState.errorState.backoffMinutes = Math.min(
      NORMAL_INTERVAL_MINUTES + trackerState.errorState.consecutiveErrors * CONSECUTIVE_ERROR_INTERVAL_MINUTES,
      MAX_BACKOFF_INTERVAL_MINUTES,
    );
    trackerState.lastUpdateTime = new Date().toISOString();
  }

  #resetPollErrors(state: IndividualTrackerInternalState, now = new Date().toISOString()): void {
    state.errorState.consecutiveErrors = 0;
    state.errorState.backoffMinutes = NORMAL_INTERVAL_MINUTES;
    state.errorState.lastSuccessTime = now;
    state.errorState.lastErrorMessage = undefined;
  }

  #getNextAlarmInterval(trackerState: IndividualTrackerInternalState): number {
    const lookupFailures = trackerState.activeSeries?.followedSource?.consecutiveLookupFailures ?? 0;
    const lookupBackoff = Math.min(
      NORMAL_INTERVAL_MINUTES + lookupFailures * CONSECUTIVE_ERROR_INTERVAL_MINUTES,
      MAX_BACKOFF_INTERVAL_MINUTES,
    );
    if (trackerState.errorState.consecutiveErrors > 0 || lookupFailures > 0) {
      return Math.max(trackerState.errorState.backoffMinutes, lookupBackoff) * 60 * 1000;
    }
    return ALARM_INTERVAL_MS;
  }

  async #handleStartAndImport(request: Request): Promise<Response> {
    const parsed = await parseJsonBody(request.clone(), individualTrackerStartRequestSchema, "Invalid start request");
    if (!parsed.success) {
      return parsed.response;
    }
    const response = await this.#handleStart(request);
    if (!response.ok || parsed.data.type === "neatqueue" || parsed.data.selection == null) {
      return response;
    }
    const started = await individualTrackerStartContract.fromResponse(response);
    const importResult = await this.#importSelection(parsed.data.selection);
    return individualTrackerStartContract.toResponse({ ...started, importResult });
  }

  async #importSelection(selection: SelectMatchesRequest): Promise<TrackerImportResult> {
    try {
      const response = await this.#handleSelectMatches(
        new Request("http://do/select-matches", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(selection),
        }),
      );
      if (!response.ok) {
        if (response.status === 400) {
          const failure = errorContract.safeParse(await response.json());
          if (failure.success) {
            return { success: false, error: failure.data.error };
          }
        }
        throw new Error(`Failed to import selected matches: DO status ${response.status.toString()}`);
      }
      await selectMatchesContract.fromResponse(response);
      return { success: true };
    } catch (error) {
      this.logService.error(error, new Map([["context", "IndividualTrackerDO start import error"]]));
      return { success: false, error: "Failed to import selected matches" };
    }
  }

  async #handleStart(request: Request): Promise<Response> {
    const parsed = await parseJsonBody(request, individualTrackerStartRequestSchema, "Invalid start request");
    if (!parsed.success) {
      return parsed.response;
    }
    const body = parsed.data;
    const now = new Date().toISOString();
    const isSourceOnly = body.type === "neatqueue";

    if (isSourceOnly) {
      const existing = await this.#getState();
      if (existing != null) {
        const existingQueue = existing.activeSeries?.queue;
        const existingStartedAt = existing.activeSeries?.startedAt;
        const seedQueue = body.seriesSeed.queue;
        const sameSession =
          existing.type === "neatqueue" &&
          existingQueue != null &&
          isSameQueue(existingQueue, seedQueue) &&
          existingStartedAt === body.seriesSeed.startedAt;
        if (sameSession) {
          if ((await this.state.storage.getAlarm()) == null) {
            await this.state.storage.setAlarm(Date.now());
          }
          return individualTrackerStartContract.toResponse({
            success: true,
            state: this.#sanitizeState(existing),
          });
        }
        return new Response("Tracker session changed", { status: 409 });
      }
    }

    // Player /start already replaces state, even for an identical request.
    // Only that replacement creates a run; continuing/import retry paths retain it.
    const trackerState: IndividualTrackerInternalState = {
      type: isSourceOnly ? "neatqueue" : "user",
      ...(!isSourceOnly ? { playerRunId: crypto.randomUUID() } : {}),
      userId: body.userId,
      trackerId: body.trackerId,
      xuid: isSourceOnly ? null : body.xuid,
      gamertag: isSourceOnly ? null : body.gamertag,
      status: "active",
      startTime: now,
      lastUpdateTime: now,
      searchStartTime: body.searchStartTime,
      lastMatchDiscoveredAt: undefined,
      checkCount: 0,
      matchIds: [],
      discoveredMatches: {},
      selectedMatchIds: [],
      idleTimeoutHours: INDIVIDUAL_TRACKER_IDLE_TIMEOUT_HOURS,
      errorState: {
        consecutiveErrors: 0,
        backoffMinutes: NORMAL_INTERVAL_MINUTES,
        lastSuccessTime: now,
        lastErrorMessage: undefined,
      },
    };

    if (isSourceOnly) {
      const seed = body.seriesSeed;
      const { queue } = seed;
      const follower = { startedAt: seed.startedAt, followerId: this.state.id.toString() };
      await this.services.liveTrackerService.updateObserverFollower(
        queue.guildId,
        queue.queueNumber,
        follower,
        "register",
      );
      try {
        await this.#applySeriesSeed(trackerState, seed);
        await this.#setState(trackerState);
      } catch (error) {
        await this.#unregisterFollower(queue.guildId, queue.queueNumber, follower);
        throw error;
      }
    } else {
      if (body.seriesSeed != null) {
        await this.#applySeriesSeed(trackerState, body.seriesSeed);
      }
      await this.#setState(trackerState);
    }
    this.#notifyUserTracker(trackerState);
    const firstAlarmDelayMs = body.seriesSeed != null ? 0 : ALARM_INTERVAL_MS;
    await this.state.storage.setAlarm(addMilliseconds(new Date(), firstAlarmDelayMs).getTime());

    this.logService.info(
      "IndividualTracker: tracker started",
      new Map([
        ["userId", body.userId],
        ["trackerId", body.trackerId],
        ["gamertag", "gamertag" in body ? body.gamertag : "neutral"],
        ["searchStartTime", trackerState.searchStartTime],
        ["seededSeries", String(body.seriesSeed != null)],
        ["seededMatchCount", (body.seriesSeed?.matchIds.length ?? 0).toString()],
      ]),
    );

    return individualTrackerStartContract.toResponse({ success: true, state: this.#sanitizeState(trackerState) });
  }

  async #applySeriesSeed(
    trackerState: IndividualTrackerInternalState,
    seriesSeed: IndividualTrackerSeriesSeed,
  ): Promise<void> {
    const seedSearchStartTime = seriesSeed.searchStartTime ?? seriesSeed.startedAt;
    if (
      isParseableTimestamp(seedSearchStartTime) &&
      new Date(seedSearchStartTime) < new Date(trackerState.searchStartTime)
    ) {
      trackerState.searchStartTime = seedSearchStartTime;
    }

    if (trackerState.type === "neatqueue") {
      const queue = Preconditions.checkExists(seriesSeed.queue, "Source-only series seed requires a queue");
      trackerState.activeSeries = {
        queue,
        followedSource: {
          matchIds: [...seriesSeed.matchIds],
          sourceTitle: seriesSeed.title,
          sourceSubtitle: seriesSeed.subtitle,
          sourceTeamNames: seriesSeed.teams.map((team) => ({ id: team.id, name: team.name })),
          teamNameOverrides: [],
        },
        title: seriesSeed.title,
        subtitle: seriesSeed.subtitle,
        guildIconUrl: seriesSeed.guildIconUrl,
        teams: seriesSeed.teams.map((team) => ({
          ...team,
          players: team.players.map((player) => ({
            ...player,
            discordId: null,
            discordName: null,
          })),
        })),
        matchIds: [],
        startedAt: seriesSeed.startedAt,
        isActive: true,
        ...(seriesSeed.plannedMaps != null ? { plannedMaps: seriesSeed.plannedMaps } : {}),
      };
      if (seriesSeed.matchIds.length === 0) {
        return;
      }
      try {
        const hydration = await this.#hydrateFollowedMatches(trackerState, seriesSeed.matchIds);
        const series = Preconditions.checkExists(trackerState.activeSeries);
        this.#mergeFollowedSummaries(trackerState, series, seriesSeed.matchIds, hydration);
        await this.#recomputeFollowedTotals(trackerState);
      } catch (error) {
        this.logService.warn(
          "IndividualTracker: source-only seed hydration failed, matches will be discovered by source polling",
          new Map([
            ["trackerId", trackerState.trackerId],
            ["error", String(error)],
          ]),
        );
      }
      return;
    }

    trackerState.activeSeries = {
      ...(seriesSeed.queue != null ? { queue: seriesSeed.queue } : {}),
      title: seriesSeed.title,
      subtitle: seriesSeed.subtitle,
      guildIconUrl: seriesSeed.guildIconUrl,
      teams: seriesSeed.teams,
      matchIds: [],
      startedAt: isParseableTimestamp(seriesSeed.startedAt) ? seriesSeed.startedAt : new Date().toISOString(),
      isActive: true,
      ...(seriesSeed.plannedMaps != null ? { plannedMaps: seriesSeed.plannedMaps } : {}),
    };

    if (seriesSeed.matchIds.length === 0) {
      return;
    }

    try {
      const hydrationResult = await this.#hydrateMatchSummaries(trackerState, seriesSeed.matchIds);
      if (!hydrationResult.success) {
        this.logService.warn(
          "IndividualTracker: series seed hydration failed, matches will be discovered by polling",
          new Map([
            ["trackerId", trackerState.trackerId],
            ["failingIds", hydrationResult.failingIds.join(",")],
          ]),
        );
        return;
      }

      this.#mergeHydratedMatches(trackerState, hydrationResult.summaries);
      const seededMatchIds = new Set(seriesSeed.matchIds);
      for (const matchId of seriesSeed.matchIds) {
        if (!trackerState.selectedMatchIds.includes(matchId)) {
          trackerState.selectedMatchIds.push(matchId);
        }
      }
      trackerState.selectedMatchIds.sort();
      trackerState.activeSeries.matchIds = trackerState.matchIds.filter((id) => seededMatchIds.has(id));
    } catch (error) {
      this.logService.warn(
        "IndividualTracker: series seed hydration errored, matches will be discovered by polling",
        new Map([
          ["trackerId", trackerState.trackerId],
          ["error", String(error)],
        ]),
      );
    }
  }

  async #handleStop(): Promise<Response> {
    const trackerState = await this.#getState();

    await this.state.storage.deleteAlarm();
    await this.state.storage.delete(STATE_STORAGE_KEY);

    if (trackerState != null) {
      trackerState.status = "stopped";
      trackerState.lastUpdateTime = new Date().toISOString();
      await this.#broadcastViewState(trackerState);
      this.#closeWebSockets("Tracker stopped");
      this.logService.info(
        "IndividualTracker: tracker stopped",
        new Map([
          ["trackerId", trackerState.trackerId],
          ["gamertag", trackerState.gamertag],
        ]),
      );
    }

    return individualTrackerStopContract.toResponse({ success: true });
  }

  async #handleSelectMatches(request: Request): Promise<Response> {
    const trackerState = await this.#getState();
    if (trackerState == null) {
      return new Response("Not Found", { status: 404 });
    }

    const parsed = await parseJsonBody(request, selectMatchesRequestSchema, "Invalid select-matches request");
    if (!parsed.success) {
      return parsed.response;
    }
    const body = parsed.data;

    const incoming = [
      ...new Set(body.mergeExisting === true ? [...trackerState.selectedMatchIds, ...body.matchIds] : body.matchIds),
    ].sort();
    const seriesGroups =
      body.mergeExisting === true
        ? this.#mergeSeriesGroupOverrides(trackerState.seriesGroupOverrides ?? [], body.seriesGroups)
        : body.seriesGroups;
    const selectionChanged = incoming.join(",") !== trackerState.selectedMatchIds.join(",");
    const seriesGroupsChanged = this.#detectSeriesGroupChanges(trackerState, seriesGroups);

    const knownSummaries = new Map(Object.entries(trackerState.discoveredMatches));
    const needsHydration = [...new Set(body.matchIds)].filter((id) => !knownSummaries.has(id));

    if (needsHydration.length > 0) {
      const hydrationResult = await this.#hydrateMatchSummaries(trackerState, needsHydration);
      if (!hydrationResult.success) {
        return errorContract.toResponse(
          { error: `Failed to hydrate matches: ${hydrationResult.failingIds.join(", ")}` },
          { status: 400, noStore: true },
        );
      }
      this.#mergeHydratedMatches(trackerState, hydrationResult.summaries);
    }

    const hasHydration = needsHydration.length > 0;
    const unchanged = !hasHydration && !selectionChanged && !seriesGroupsChanged;

    if (unchanged) {
      return selectMatchesContract.toResponse({ success: true });
    }

    this.#applySelectMatchesChanges(
      trackerState,
      incoming,
      seriesGroups,
      selectionChanged,
      body.mergeExisting === true,
    );

    await this.#setState(trackerState);
    this.#notifyUserTracker(trackerState);
    await this.#broadcastViewState(trackerState);
    if (selectionChanged && trackerState.status === "active") {
      await this.state.storage.setAlarm(Date.now());
    }

    this.logService.info(
      "IndividualTracker: match selection updated",
      new Map<string, JsonAny>([
        ["trackerId", trackerState.trackerId],
        ["gamertag", trackerState.gamertag],
        ["selectedCount", incoming.length],
        ["seriesGroupCount", seriesGroups.length],
      ]),
    );

    return selectMatchesContract.toResponse({ success: true });
  }

  #mergeSeriesGroupOverrides(
    existing: IndividualTrackerSeriesGroupOverride[],
    incoming: IndividualTrackerSeriesGroupOverride[],
  ): IndividualTrackerSeriesGroupOverride[] {
    const groups = new Map(existing.map((group) => [buildSeriesGroupKey(group.matchIds), group]));
    for (const group of incoming) {
      groups.set(buildSeriesGroupKey(group.matchIds), group);
    }
    return [...groups.values()];
  }

  #detectSeriesGroupChanges(
    trackerState: IndividualTrackerInternalState,
    incomingSeriesGroups: IndividualTrackerSeriesGroupOverride[],
  ): boolean {
    const existingSeriesGroupOverrides = trackerState.seriesGroupOverrides ?? [];
    return (
      existingSeriesGroupOverrides.length !== incomingSeriesGroups.length ||
      !this.#seriesGroupsAreEquivalent(existingSeriesGroupOverrides, incomingSeriesGroups)
    );
  }

  #mergeHydratedMatches(
    trackerState: IndividualTrackerInternalState,
    hydratedSummaries: Map<string, IndividualTrackerMatchSummary>,
  ): void {
    for (const [matchId, summary] of hydratedSummaries) {
      trackerState.discoveredMatches[matchId] = summary;
      if (!trackerState.matchIds.includes(matchId)) {
        trackerState.matchIds.push(matchId);
      }
    }

    trackerState.matchIds.sort((left, right) => {
      const leftSummary = trackerState.discoveredMatches[left];
      const rightSummary = trackerState.discoveredMatches[right];

      if (leftSummary != null && rightSummary != null) {
        return compareAsc(new Date(leftSummary.startTime), new Date(rightSummary.startTime));
      }

      if (leftSummary == null) {
        return 1;
      }
      if (rightSummary == null) {
        return -1;
      }

      return left.localeCompare(right);
    });
  }

  #applySelectMatchesChanges(
    trackerState: IndividualTrackerInternalState,
    incomingMatchIds: string[],
    incomingSeriesGroups: IndividualTrackerSeriesGroupOverride[],
    selectionChanged: boolean,
    mergeExisting: boolean,
  ): void {
    trackerState.selectedMatchIds = incomingMatchIds;
    trackerState.seriesGroupOverrides = incomingSeriesGroups.map((group) => ({
      matchIds: [...group.matchIds],
      titleOverride: group.titleOverride,
      subtitleOverride: group.subtitleOverride,
    }));

    if (selectionChanged && !mergeExisting && trackerState.activeSeries != null) {
      const syncedMatchIdSet = new Set(incomingMatchIds);
      trackerState.activeSeries.matchIds = trackerState.activeSeries.matchIds.filter((id) => syncedMatchIdSet.has(id));
    }

    if (selectionChanged && trackerState.status === "active") {
      delete trackerState.accumulatedPlayerTotals;
      trackerState.accumulatedMatchIds = [];
    }
  }

  async #hydrateMatchSummaries(
    trackerState: IndividualTrackerInternalState,
    matchIds: string[],
  ): Promise<
    { success: true; summaries: Map<string, IndividualTrackerMatchSummary> } | { success: false; failingIds: string[] }
  > {
    await this.#getUserHaloService(trackerState.userId);

    const matchStatsById = await this.#fetchMatchDetailsForIds(matchIds);
    const validation = this.#validateAndCollectMatches(
      trackerState,
      matchIds,
      matchStatsById.failingIds,
      matchStatsById.summaries,
    );
    const [mapNameResults, mapBackgroundUrls, matchmakingPlaylists] = await Promise.all([
      this.#resolveMapNamesForMatches(validation.validatedMatches),
      this.#resolveMapBackgroundsForMatches(validation.validatedMatches),
      this.#resolveMatchmakingPlaylistsForMatches(validation.validatedMatches),
    ]);
    const result = this.#buildMatchSummaries(
      validation.validatedMatches,
      validation.failingIds,
      mapNameResults,
      mapBackgroundUrls,
      matchmakingPlaylists,
    );

    return result;
  }

  async #fetchMatchDetailsForIds(
    matchIds: string[],
  ): Promise<{ summaries: Map<string, MatchStats>; failingIds: string[] }> {
    const matchPromises = matchIds.map(async (matchId) =>
      this.#haloService.getMatchDetails([matchId]).then((results) => {
        if (results.length === 0) {
          throw new Error(`No match details returned for ${matchId}`);
        }
        return results[0];
      }),
    );

    const matchResults = await Promise.allSettled(matchPromises);

    const summaries = new Map<string, MatchStats>();
    const failingIds: string[] = [];

    for (let i = 0; i < matchResults.length; i++) {
      const matchId = matchIds[i];
      if (matchId == null) {
        continue;
      }

      const result = matchResults[i];
      if (result == null) {
        continue;
      }

      if (result.status === "rejected") {
        if (this.#isAuthError(result.reason)) {
          this.#clearUserHaloService();
          throw result.reason;
        }
        this.logService.warn(
          result.reason,
          new Map([
            ["context", "IndividualTracker: getMatchDetails failed for ID"],
            ["matchId", matchId],
          ]),
        );
        failingIds.push(matchId);
        continue;
      }

      const matchStats = result.value;
      if (matchStats != null) {
        summaries.set(matchId, matchStats);
      }
    }

    return { summaries, failingIds };
  }

  #validateAndCollectMatches(
    trackerState: IndividualTrackerInternalState,
    matchIds: string[],
    initialFailingIds: string[],
    matchStatsById: Map<string, MatchStats>,
  ): {
    validatedMatches: {
      matchId: string;
      matchStats: MatchStats;
      playerEntry: MatchStats["Players"][0];
    }[];
    failingIds: string[];
  } {
    const failingIds: string[] = [...initialFailingIds];
    const validatedMatches: {
      matchId: string;
      matchStats: MatchStats;
      playerEntry: MatchStats["Players"][0];
    }[] = [];

    for (const matchId of matchIds) {
      if (initialFailingIds.includes(matchId)) {
        continue;
      }
      const matchStats = matchStatsById.get(matchId);

      try {
        if (matchStats == null) {
          failingIds.push(matchId);
          continue;
        }

        const playerEntry = matchStats.Players.find((p) => getPlayerXuid(p) === trackerState.xuid);
        if (playerEntry == null) {
          failingIds.push(matchId);
          continue;
        }

        validatedMatches.push({ matchId, matchStats, playerEntry });
      } catch (error) {
        if (this.#isAuthError(error)) {
          this.#clearUserHaloService();
          throw error;
        }
        this.logService.warn(
          error,
          new Map([
            ["context", "IndividualTracker: hydrateMatchSummaries validation failed"],
            ["matchId", matchId],
          ]),
        );
        failingIds.push(matchId);
      }
    }

    return { validatedMatches, failingIds };
  }

  async #resolveMapNamesForMatches(
    validatedMatches: {
      matchId: string;
      matchStats: MatchStats;
      playerEntry: MatchStats["Players"][0];
    }[],
  ): Promise<PromiseSettledResult<string>[]> {
    const mapNamePromises = validatedMatches.map(async (m) =>
      this.#resolveMapName(m.matchStats.MatchInfo.MapVariant.AssetId, m.matchStats.MatchInfo.MapVariant.VersionId),
    );
    return Promise.allSettled(mapNamePromises);
  }

  async #resolveMapBackgroundsForMatches(
    validatedMatches: {
      matchId: string;
      matchStats: MatchStats;
      playerEntry: MatchStats["Players"][0];
    }[],
  ): Promise<string[]> {
    const mapBackgroundPromises = validatedMatches.map(async (m) =>
      this.#resolveMapBackgroundUrl(
        m.matchStats.MatchInfo.MapVariant.AssetId,
        m.matchStats.MatchInfo.MapVariant.VersionId,
      ),
    );
    return Promise.all(mapBackgroundPromises);
  }

  async #resolveMatchmakingPlaylistsForMatches(
    validatedMatches: {
      matchId: string;
      matchStats: MatchStats;
      playerEntry: MatchStats["Players"][0];
    }[],
  ): Promise<(string | null)[]> {
    const matchmakingPlaylistsPromises = validatedMatches.map(async ({ matchStats }) =>
      matchStats.MatchInfo.Playlist != null
        ? this.#resolveMatchmakingPlaylistName(
            matchStats.MatchInfo.Playlist.AssetId,
            matchStats.MatchInfo.Playlist.VersionId,
          )
        : null,
    );
    return Promise.all(matchmakingPlaylistsPromises);
  }

  #buildMatchSummaries(
    validatedMatches: {
      matchId: string;
      matchStats: MatchStats;
      playerEntry: MatchStats["Players"][0];
    }[],
    initialFailingIds: string[],
    mapNameResults: PromiseSettledResult<string>[],
    mapBackgroundUrls: string[],
    matchmakingPlaylists: (string | null)[],
  ):
    | { success: true; summaries: Map<string, IndividualTrackerMatchSummary> }
    | { success: false; failingIds: string[] } {
    const summaries = new Map<string, IndividualTrackerMatchSummary>();
    const failingIds: string[] = [...initialFailingIds];

    for (let i = 0; i < validatedMatches.length; i++) {
      const validated = validatedMatches[i];
      if (validated == null) {
        continue;
      }

      const { matchId, matchStats, playerEntry } = validated;
      const mapNameResult = mapNameResults[i];
      if (mapNameResult == null) {
        continue;
      }
      const mapBackgroundUrl = mapBackgroundUrls[i] ?? "data:,";

      if (mapNameResult.status === "rejected") {
        if (this.#isAuthError(mapNameResult.reason)) {
          this.#clearUserHaloService();
          throw mapNameResult.reason;
        }
        this.logService.warn(
          mapNameResult.reason,
          new Map([
            ["context", "IndividualTracker: map name resolution failed"],
            ["matchId", matchId],
          ]),
        );
        failingIds.push(matchId);
        continue;
      }

      const mapName = mapNameResult.value;
      const matchmakingPlaylist = matchmakingPlaylists[i] ?? null;

      summaries.set(
        matchId,
        buildTrackerMatchSummary({
          matchId,
          match: matchStats,
          player: playerEntry,
          mapName,
          mapBackgroundUrl,
          matchmakingPlaylist,
        }),
      );
    }

    if (failingIds.length > 0) {
      return { success: false, failingIds };
    }

    return { success: true, summaries };
  }

  #seriesGroupsAreEquivalent(
    existing: IndividualTrackerSeriesGroupOverride[],
    incoming: IndividualTrackerSeriesGroupOverride[],
  ): boolean {
    if (existing.length !== incoming.length) {
      return false;
    }

    const existingKeys = new Set(existing.map((group) => this.#buildSeriesGroupComparisonKey(group)));
    const incomingKeys = new Set(incoming.map((group) => this.#buildSeriesGroupComparisonKey(group)));

    if (existingKeys.size !== incomingKeys.size) {
      return false;
    }

    for (const key of existingKeys) {
      if (!incomingKeys.has(key)) {
        return false;
      }
    }

    return true;
  }

  #buildSeriesGroupComparisonKey(group: IndividualTrackerSeriesGroupOverride): string {
    const matchIdKey = buildSeriesGroupKey(group.matchIds);
    const titleKey = JSON.stringify(group.titleOverride);
    const subtitleKey = JSON.stringify(group.subtitleOverride);
    return `${matchIdKey}:${titleKey}:${subtitleKey}`;
  }

  async #buildManualSeriesTeams(
    state: IndividualTrackerInternalState,
    teams: readonly ManualSeriesTeamInput[],
  ): Promise<SeriesTeam[]> {
    const fallbackTeams = this.#toFallbackManualSeriesTeams(teams);
    const normalizedGamertags = this.#collectNormalizedGamertags(teams);

    if (normalizedGamertags.size === 0) {
      return fallbackTeams;
    }

    const hasUserService = await this.#tryPrimeUserHaloServiceForManualSeries(state);
    if (!hasUserService) {
      return fallbackTeams;
    }

    const usersByGamertag = await this.#resolveUsersByGamertag(normalizedGamertags, state.trackerId);

    const uniqueXuids = [...new Set([...usersByGamertag.values()].map((user) => user.xuid))];
    if (uniqueXuids.length === 0) {
      return fallbackTeams;
    }

    const enrichment = await this.#fetchManualSeriesEnrichment(uniqueXuids, state.trackerId);

    return teams.map((team, teamIndex) => ({
      id: teamIndex,
      name: team.name,
      players: team.members.map((memberGamertag) =>
        this.#toManualSeriesPlayer(memberGamertag, usersByGamertag, enrichment),
      ),
    }));
  }

  #toFallbackManualSeriesTeams(teams: readonly ManualSeriesTeamInput[]): SeriesTeam[] {
    return teams.map((team, teamIndex) => ({
      id: teamIndex,
      name: team.name,
      players: team.members.map((memberGamertag) => ({
        discordId: null,
        discordName: null,
        gamertag: memberGamertag,
        xboxId: null,
      })),
    }));
  }

  #collectNormalizedGamertags(teams: readonly ManualSeriesTeamInput[]): Set<string> {
    const normalizedGamertags = new Set<string>();
    for (const team of teams) {
      for (const memberGamertag of team.members) {
        const normalizedGamertag = memberGamertag.trim();
        if (normalizedGamertag !== "") {
          normalizedGamertags.add(normalizedGamertag);
        }
      }
    }

    return normalizedGamertags;
  }

  async #tryPrimeUserHaloServiceForManualSeries(state: IndividualTrackerInternalState): Promise<boolean> {
    try {
      await this.#getUserHaloService(state.userId);
      return true;
    } catch (error: unknown) {
      this.logService.warn(
        error,
        new Map([
          ["context", "IndividualTracker: getUserHaloService failed in buildManualSeriesTeams"],
          ["userId", state.userId],
          ["trackerId", state.trackerId],
        ]),
      );
      return false;
    }
  }

  async #resolveUsersByGamertag(
    normalizedGamertags: ReadonlySet<string>,
    trackerId: string,
  ): Promise<Map<string, ManualSeriesResolvedUser>> {
    const usersByGamertag = new Map<string, ManualSeriesResolvedUser>();

    for (const normalizedGamertag of normalizedGamertags) {
      try {
        const user = await this.#haloService.getUserByGamertag(normalizedGamertag);
        usersByGamertag.set(normalizedGamertag, user);
      } catch (error: unknown) {
        this.logService.warn(
          error,
          new Map([
            ["context", "IndividualTracker: getUserByGamertag failed in buildManualSeriesTeams"],
            ["gamertag", normalizedGamertag],
            ["trackerId", trackerId],
          ]),
        );
      }
    }

    return usersByGamertag;
  }

  async #fetchManualSeriesEnrichment(uniqueXuids: string[], trackerId: string): Promise<ManualSeriesEnrichmentData> {
    const [rankedArenaCsrs, esras, discordAssociations, linkedIdentityByXuid] = await Promise.all([
      this.#haloService.getRankedArenaCsrs(uniqueXuids).catch((error: unknown) => {
        this.logService.warn(
          error,
          new Map([
            ["context", "IndividualTracker: getRankedArenaCsrs failed in buildManualSeriesTeams"],
            ["trackerId", trackerId],
          ]),
        );
        return new Map<string, PlaylistCsrContainer>();
      }),
      this.#haloService.getPlayersEsras(uniqueXuids).catch((error: unknown) => {
        this.logService.warn(
          error,
          new Map([
            ["context", "IndividualTracker: getPlayersEsras failed in buildManualSeriesTeams"],
            ["trackerId", trackerId],
          ]),
        );
        return new Map<string, PlayerEsraData>();
      }),
      this.services.databaseService.getDiscordAssociationsByXboxId(uniqueXuids).catch((error: unknown) => {
        this.logService.warn(
          error,
          new Map([
            ["context", "IndividualTracker: getDiscordAssociationsByXboxId failed in buildManualSeriesTeams"],
            ["trackerId", trackerId],
          ]),
        );
        return [];
      }),
      this.#fetchLinkedIdentityByXuid(uniqueXuids, trackerId),
    ]);

    return {
      rankedArenaCsrs,
      esras,
      associationByXuid: new Map(discordAssociations.map((association) => [association.XboxId, association])),
      linkedIdentityByXuid,
    };
  }

  async #fetchLinkedIdentityByXuid(
    uniqueXuids: readonly string[],
    trackerId: string,
  ): Promise<Map<string, string | null>> {
    const linkedIdentityByXuid = new Map<string, string | null>();

    await Promise.all(
      uniqueXuids.map(async (xuid) => {
        try {
          const linkedIdentity = await this.services.databaseService.getLinkedIdentityByProvider("xbox", xuid);
          linkedIdentityByXuid.set(xuid, linkedIdentity?.UserId ?? null);
        } catch (error: unknown) {
          this.logService.warn(
            error,
            new Map([
              ["context", "IndividualTracker: getLinkedIdentityByProvider failed in buildManualSeriesTeams"],
              ["xuid", xuid],
              ["trackerId", trackerId],
            ]),
          );
          linkedIdentityByXuid.set(xuid, null);
        }
      }),
    );

    return linkedIdentityByXuid;
  }

  #toManualSeriesPlayer(
    memberGamertag: string,
    usersByGamertag: ReadonlyMap<string, ManualSeriesResolvedUser>,
    enrichment: ManualSeriesEnrichmentData,
  ): SeriesPlayer {
    const normalizedGamertag = memberGamertag.trim();
    const user = usersByGamertag.get(normalizedGamertag);
    if (user == null) {
      return {
        discordId: null,
        discordName: null,
        gamertag: memberGamertag,
        xboxId: null,
      };
    }

    const association = enrichment.associationByXuid.get(user.xuid);
    const csr = enrichment.rankedArenaCsrs.get(user.xuid);
    const esra = enrichment.esras.get(user.xuid);

    return {
      discordId: association?.DiscordId ?? enrichment.linkedIdentityByXuid.get(user.xuid) ?? null,
      discordName: association?.DiscordDisplayNameSearched ?? null,
      gamertag: user.gamertag,
      xboxId: user.xuid,
      currentRank: csr?.Current.Value ?? null,
      currentRankTier: normalizeRankTier(csr?.Current.Tier),
      currentRankSubTier: csr?.Current.SubTier ?? null,
      currentRankMeasurementMatchesRemaining: csr?.Current.MeasurementMatchesRemaining ?? null,
      currentRankInitialMeasurementMatches: csr?.Current.InitialMeasurementMatches ?? null,
      allTimePeakRank: csr?.AllTimeMax.Value ?? null,
      esra: esra?.esra ?? null,
      lastRankedGamePlayed: esra?.lastRankedGamePlayed ?? null,
    };
  }

  async #handleStartSeries(request: Request): Promise<Response> {
    const trackerState = await this.#getState();
    if (trackerState == null) {
      return new Response("Not Found", { status: 404 });
    }

    const parsed = await parseJsonBody(request, startSeriesRequestSchema, "Invalid start-series request");
    if (!parsed.success) {
      return parsed.response;
    }
    const body = parsed.data;

    const teams = await this.#buildManualSeriesTeams(trackerState, body.teams);

    this.#retireActiveSeries(trackerState);
    trackerState.activeSeries = {
      title: body.titleOverride ?? getDefaultSeriesGroupTitle(),
      subtitle: body.subtitleOverride,
      guildIconUrl: null,
      teams,
      matchIds: body.matchIds ?? [],
      ...(body.plannedMaps != null ? { plannedMaps: body.plannedMaps } : {}),
      startedAt: new Date().toISOString(),
      isActive: true,
    };
    trackerState.lastUpdateTime = new Date().toISOString();

    await this.#setState(trackerState);
    this.#notifyUserTracker(trackerState);
    await this.#broadcastViewState(trackerState);

    this.logService.info(
      "IndividualTracker: series started",
      new Map([
        ["trackerId", trackerState.trackerId],
        ["gamertag", trackerState.gamertag],
      ]),
    );

    return startSeriesContract.toResponse({ success: true });
  }

  async #handleFollowSeries(request: Request): Promise<Response> {
    const state = await this.#getState();
    if (state == null) {
      return new Response("Not Found", { status: 404 });
    }
    const parsed = await parseJsonBody(request, followSeriesRequestSchema, "Invalid follow-series request");
    if (!parsed.success) {
      return parsed.response;
    }
    const { guildId, queueNumber, title, subtitle, guildIconUrl, trackerStartedAt } = parsed.data;
    const queue = { guildId, queueNumber };
    if (state.activeSeries?.followedSource != null && state.activeSeries.queue != null) {
      if (isSameQueue(state.activeSeries.queue, queue) && state.activeSeries.startedAt === trackerStartedAt) {
        return followSeriesContract.toResponse({ success: true });
      }
    }
    const source = await this.services.liveTrackerService.getObserverSnapshot(guildId, queueNumber);
    if (source == null) {
      return new Response("Live tracker not found", { status: 404 });
    }
    if (source.guildId !== guildId || source.queueNumber !== queueNumber) {
      throw new Error("Live tracker snapshot does not match the requested queue");
    }
    if (source.startedAt !== trackerStartedAt) {
      return new Response("Live tracker session changed", { status: 409 });
    }
    // The state lock holds terminal deliveries until the followed state is persisted.
    const follower = { startedAt: source.startedAt, followerId: this.state.id.toString() };
    await this.services.liveTrackerService.updateObserverFollower(guildId, queueNumber, follower, "register");
    this.#retireActiveSeries(state);
    state.activeSeries = {
      queue,
      followedSource: {
        matchIds: [...source.matchIds],
        sourceTitle: title,
        sourceSubtitle: subtitle,
        sourceTeamNames: source.teams.map(({ id, name }) => ({ id, name })),
        teamNameOverrides: [],
      },
      title,
      subtitle,
      guildIconUrl,
      teams: source.teams.map((team) => ({
        ...team,
        players: team.players.map((player) => ({ ...player, discordId: null, discordName: null })),
      })),
      matchIds: [],
      startedAt: source.startedAt,
      isActive: true,
      plannedMaps: source.plannedMaps,
    };
    state.lastUpdateTime = new Date().toISOString();
    try {
      await this.#setState(state);
    } catch (error) {
      await this.#unregisterFollower(guildId, queueNumber, follower);
      throw error;
    }
    await this.state.storage.setAlarm(Date.now());
    this.#notifyUserTracker(state);
    await this.#broadcastViewState(state);
    return followSeriesContract.toResponse({ success: true });
  }

  async #unregisterFollower(
    guildId: string,
    queueNumber: number,
    follower: LiveTrackerObserverFollowerRequest,
  ): Promise<void> {
    try {
      await this.services.liveTrackerService.updateObserverFollower(guildId, queueNumber, follower, "unregister");
    } catch (error) {
      this.logService.warn(
        "IndividualTracker: Failed to remove follower registration",
        new Map([["error", String(error)]]),
      );
    }
  }

  async #handleFollowedTerminal(request: Request): Promise<Response> {
    const parsed = await parseJsonBody(request, liveTrackerTerminalObserverSnapshotSchema, "Invalid terminal snapshot");
    if (!parsed.success) {
      return parsed.response;
    }
    const state = await this.#getState();
    const series = state?.activeSeries;
    const snapshot = parsed.data;
    if (
      state?.status !== "active" ||
      series?.followedSource == null ||
      series.queue == null ||
      !isSameQueue(series.queue, snapshot) ||
      series.startedAt !== snapshot.startedAt
    ) {
      return liveTrackerTerminalDeliveryContract.toResponse({ success: true, applied: false });
    }

    await this.#applyFollowedTerminal(state, series, snapshot);
    await this.#setState(state);
    if (state.type === "neatqueue") {
      try {
        await this.state.storage.deleteAlarm();
      } catch (error) {
        this.logService.warn(
          error,
          new Map([["context", "IndividualTracker: failed to delete alarm after terminal delivery"]]),
        );
      }
    }
    this.#notifyUserTracker(state);
    await this.#broadcastViewState(state);
    return liveTrackerTerminalDeliveryContract.toResponse({ success: true, applied: true });
  }

  async #applyFollowedTerminal(
    state: IndividualTrackerInternalState,
    series: ActiveSeries,
    snapshot: LiveTrackerTerminalObserverSnapshot,
  ): Promise<void> {
    const followed = Preconditions.checkExists(series.followedSource);
    for (const matchId of snapshot.matchIds) {
      let hydration: FollowedMatchHydration;
      try {
        hydration = await this.#hydrateFollowedMatches(state, [matchId]);
      } catch (error) {
        this.logService.warn(
          "IndividualTracker: terminal match hydration failed",
          new Map([
            ["matchId", matchId],
            ["error", String(error)],
          ]),
        );
        continue;
      }
      const { newlyDiscovered } = this.#mergeFollowedSummaries(state, series, snapshot.matchIds, hydration);
      if (newlyDiscovered.length > 0) {
        state.lastMatchDiscoveredAt = new Date().toISOString();
      }
    }
    series.matchIds = snapshot.matchIds.filter((id) => state.discoveredMatches[id] != null);
    followed.matchIds = [...snapshot.matchIds];
    followed.terminalSnapshot = {
      ...snapshot,
      knownResultsIncomplete:
        snapshot.knownResultsIncomplete ||
        snapshot.matchIds.some((id) => {
          const summary = state.discoveredMatches[id];
          return summary == null || summary.score === "" || summary.teamOutcomes == null;
        }),
    };
    this.#updateFollowedSeriesContext(series, snapshot);
    series.endReason = snapshot.status;
    state.lastUpdateTime = new Date().toISOString();
    await this.#recomputeFollowedTotals(state);
    this.#retireActiveSeries(state);
  }

  async #handleEndSeries(): Promise<Response> {
    const trackerState = await this.#getState();
    if (trackerState == null) {
      return new Response("Not Found", { status: 404 });
    }

    if (trackerState.activeSeries == null) {
      return new Response("No active series", { status: 409 });
    }

    this.#retireActiveSeries(trackerState);
    trackerState.lastUpdateTime = new Date().toISOString();

    await this.#setState(trackerState);
    this.#notifyUserTracker(trackerState);
    await this.#broadcastViewState(trackerState);

    this.logService.info(
      "IndividualTracker: series ended",
      new Map([
        ["trackerId", trackerState.trackerId],
        ["gamertag", trackerState.gamertag],
      ]),
    );

    return endSeriesContract.toResponse({ success: true });
  }

  async #handleEditSeries(request: Request): Promise<Response> {
    const trackerState = await this.#getState();
    if (trackerState?.activeSeries == null) {
      return new Response("No active series", { status: 409 });
    }

    const parsed = await parseJsonBody(request, editSeriesRequestSchema, "Invalid edit-series request");
    if (!parsed.success) {
      return parsed.response;
    }
    const body = parsed.data;
    const series = trackerState.activeSeries;
    const followed = series.followedSource;
    if (followed != null && body.teams !== undefined) {
      return new Response("A followed series roster cannot be edited", { status: 400 });
    }
    if (body.teamColors !== undefined) {
      if (followed == null) {
        return new Response("Team color overrides require a followed series", { status: 400 });
      }
      if (body.teamColors.some((team) => !followed.sourceTeamNames.some((source) => source.id === team.id))) {
        return new Response("Unknown source team", { status: 400 });
      }
    }
    if (body.teamNames !== undefined) {
      if (followed == null) {
        return new Response("Team name overrides require a followed series", { status: 400 });
      }
      if (body.teamNames.some((team) => !followed.sourceTeamNames.some((source) => source.id === team.id))) {
        return new Response("Unknown source team", { status: 400 });
      }
      this.#updateFollowedTeamNames(series, body.teamNames);
    }
    if (body.teamColors !== undefined && followed != null) {
      const overrides = [...(followed.teamColorOverrides ?? [])];
      for (const { id, color } of body.teamColors) {
        const index = overrides.findIndex((entry) => entry.id === id);
        if (index >= 0) {
          overrides.splice(index, 1);
        }
        if (color != null) {
          overrides.push({ id, color });
        }
        const team = Preconditions.checkExists(series.teams.find((entry) => entry.id === id));
        if (color == null) {
          delete team.color;
        } else {
          team.color = color;
        }
      }
      followed.teamColorOverrides = overrides;
    }
    if (body.titleOverride !== undefined) {
      series.title = body.titleOverride ?? (followed == null ? getDefaultSeriesGroupTitle() : followed.sourceTitle);
    }
    if (body.subtitleOverride !== undefined) {
      series.subtitle = body.subtitleOverride ?? (followed == null ? null : followed.sourceSubtitle);
    }
    if (body.teams !== undefined) {
      const teams = await this.#buildManualSeriesTeams(trackerState, body.teams);
      trackerState.activeSeries.teams = preserveManualSeriesCaptures(trackerState.activeSeries.teams, teams);
    }

    trackerState.lastUpdateTime = new Date().toISOString();

    await this.#setState(trackerState);
    this.#notifyUserTracker(trackerState);
    await this.#broadcastViewState(trackerState);

    return editSeriesContract.toResponse({ success: true });
  }

  #updateFollowedTeamNames(series: ActiveSeries, names: { id: number; name: string | null }[]): void {
    const followed = Preconditions.checkExists(series.followedSource);
    const sourceNames = followed.sourceTeamNames;
    const overrides = [...followed.teamNameOverrides];
    for (const { id, name } of names) {
      const index = overrides.findIndex((override) => override.id === id);
      if (index >= 0) {
        overrides.splice(index, 1);
      }
      if (name != null) {
        overrides.push({ id, name });
      }
      const team = Preconditions.checkExists(
        series.teams.find((entry) => entry.id === id),
        "Missing source team",
      );
      team.name = name ?? Preconditions.checkExists(sourceNames.find((entry) => entry.id === id)).name;
    }
    followed.teamNameOverrides = overrides;
  }

  async #handleResumeSeries(): Promise<Response> {
    const trackerState = await this.#getState();
    if (trackerState == null) {
      return new Response("No completed series to resume", { status: 422 });
    }

    if (trackerState.activeSeries != null) {
      return new Response("Active series already exists", { status: 409 });
    }

    if (trackerState.completedSeries == null || trackerState.completedSeries.length === 0) {
      return new Response("No completed series to resume", { status: 422 });
    }

    const resumed = Preconditions.checkExists(
      trackerState.completedSeries.at(-1),
      "completedSeries was unexpectedly empty",
    );
    if (resumed.followedSource?.terminalSnapshot != null || resumed.endReason != null) {
      return new Response("No completed series to resume", { status: 422 });
    }
    trackerState.completedSeries.pop();
    trackerState.activeSeries = { ...resumed, isActive: true };
    trackerState.lastUpdateTime = new Date().toISOString();

    await this.#setState(trackerState);
    await this.#broadcastViewState(trackerState);

    this.logService.info(
      "IndividualTracker: series resumed",
      new Map([
        ["trackerId", trackerState.trackerId],
        ["gamertag", trackerState.gamertag],
      ]),
    );

    return resumeSeriesContract.toResponse({ success: true });
  }

  async #handleNudge(request: Request): Promise<Response> {
    const trackerState = await this.#getState();
    if (trackerState == null) {
      return new Response("Not Found", { status: 404 });
    }

    const parsed = await parseJsonBody(request, nudgePayloadSchema, "Invalid nudge request");
    if (!parsed.success) {
      return parsed.response;
    }
    const payload = parsed.data;

    const { activeSeries } = trackerState;
    if (activeSeries?.followedSource != null) {
      if (
        payload.type !== "ended" ||
        payload.queue == null ||
        activeSeries.queue == null ||
        isSameQueue(activeSeries.queue, payload.queue)
      ) {
        return individualTrackerNudgeContract.toResponse({ success: true });
      }
      const endedSeries = (trackerState.completedSeries ?? []).findLast(
        (series) => series.queue != null && payload.queue != null && isSameQueue(series.queue, payload.queue),
      );
      if (endedSeries == null || endedSeries.followedSource != null) {
        return individualTrackerNudgeContract.toResponse({ success: true });
      }
    }

    this.logService.debug(
      "IndividualTracker: nudge received",
      new Map([
        ["trackerId", trackerState.trackerId],
        ["gamertag", trackerState.gamertag],
        ["payloadType", payload.type],
        ["hasActiveSeries", String(trackerState.activeSeries != null)],
      ]),
    );

    switch (payload.type) {
      case "maps-updated": {
        if (trackerState.activeSeries != null) {
          trackerState.activeSeries.plannedMaps = payload.maps;
        }
        break;
      }
      case "ended": {
        const hadActiveSeries = trackerState.activeSeries != null;
        this.#applyEndedNudge(trackerState, payload);
        this.logService.info(
          "IndividualTracker: series ended via nudge",
          new Map([
            ["trackerId", trackerState.trackerId],
            ["gamertag", trackerState.gamertag],
            ["hadActiveSeries", String(hadActiveSeries)],
          ]),
        );
        break;
      }
      case "substituted": {
        const trackedXuid = trackerState.xuid;
        const trackedGamertag = trackerState.gamertag;
        const isTrackedPlayerOut =
          (payload.playerOut.xboxId != null && trackedXuid === payload.playerOut.xboxId) ||
          trackedGamertag === payload.playerOut.gamertag;
        const isTrackedPlayerIn =
          (payload.playerIn.xboxId != null && trackedXuid === payload.playerIn.xboxId) ||
          trackedGamertag === payload.playerIn.gamertag;

        if (isTrackedPlayerOut) {
          this.#retireActiveSeries(trackerState);
          this.logService.info(
            "IndividualTracker: series retired (tracked player subbed out via nudge)",
            new Map([
              ["trackerId", trackerState.trackerId],
              ["gamertag", trackerState.gamertag],
            ]),
          );
        } else if (isTrackedPlayerIn && trackerState.activeSeries == null) {
          const completedSeries = trackerState.completedSeries ?? [];
          const resumedSeries: ActiveSeries | null = completedSeries.at(-1) ?? null;

          if (
            resumedSeries != null &&
            resumedSeries.followedSource?.terminalSnapshot == null &&
            resumedSeries.endReason == null
          ) {
            const seriesWithoutPlannedMaps = { ...resumedSeries };
            delete seriesWithoutPlannedMaps.plannedMaps;
            trackerState.activeSeries = this.#applySubstitutionToSeries(
              {
                ...seriesWithoutPlannedMaps,
                matchIds: [],
                startedAt: new Date().toISOString(),
                isActive: true,
              },
              payload,
            );
            trackerState.completedSeries = completedSeries.filter((s) => s !== resumedSeries);
          } else {
            trackerState.activeSeries = {
              title: "Series",
              subtitle: null,
              guildIconUrl: null,
              teams: [],
              matchIds: [],
              startedAt: new Date().toISOString(),
              isActive: true,
            };
          }

          this.logService.info(
            "IndividualTracker: series resumed/created (tracked player subbed in via nudge)",
            new Map([
              ["trackerId", trackerState.trackerId],
              ["gamertag", trackerState.gamertag],
            ]),
          );
        } else if (trackerState.activeSeries != null) {
          trackerState.activeSeries = this.#applySubstitutionToSeries(trackerState.activeSeries, payload);

          this.logService.debug(
            "IndividualTracker: team roster updated via nudge substitution",
            new Map([
              ["trackerId", trackerState.trackerId],
              ["teamId", String(payload.teamId)],
            ]),
          );
        } else {
          this.logService.debug(
            "IndividualTracker: substitution nudge ignored (tracked player not involved and no active series)",
            new Map([
              ["trackerId", trackerState.trackerId],
              ["gamertag", trackerState.gamertag],
            ]),
          );
        }

        break;
      }
      case "started": {
        this.#retireActiveSeries(trackerState);

        const startedAt =
          payload.startedAt != null && isParseableTimestamp(payload.startedAt)
            ? payload.startedAt
            : new Date().toISOString();
        trackerState.activeSeries = {
          ...(payload.queue != null ? { queue: payload.queue } : {}),
          title: payload.title,
          subtitle: payload.subtitle,
          guildIconUrl: payload.guildIconUrl,
          teams: payload.teams,
          matchIds: [],
          startedAt,
          isActive: true,
          ...(payload.plannedMaps != null ? { plannedMaps: payload.plannedMaps } : {}),
        };
        if (payload.searchStartTime != null && isParseableTimestamp(payload.searchStartTime)) {
          trackerState.searchStartTime = payload.searchStartTime;
        } else if (payload.startedAt != null && isParseableTimestamp(payload.startedAt)) {
          trackerState.searchStartTime = payload.startedAt;
        }
        delete trackerState.preSeriesPlayerInfoLatestMatchId;
        delete trackerState.preSeriesPlayerInfo;

        this.logService.info(
          "IndividualTracker: series started via nudge",
          new Map([
            ["trackerId", trackerState.trackerId],
            ["gamertag", trackerState.gamertag],
            ["title", payload.title],
          ]),
        );

        break;
      }
      default: {
        throw new UnreachableError(payload);
      }
    }

    trackerState.lastUpdateTime = new Date().toISOString();

    await this.#setState(trackerState);
    this.#notifyUserTracker(trackerState);
    await this.#broadcastViewState(trackerState);
    if (trackerState.status === "active") {
      await this.state.storage.setAlarm(Date.now());
    }

    return individualTrackerNudgeContract.toResponse({ success: true });
  }

  async #handleRefresh(): Promise<Response> {
    const trackerState = await this.#getState();
    if (trackerState == null) {
      return new Response("Not Found", { status: 404 });
    }

    if (trackerState.status !== "active") {
      return errorContract.toResponse(
        { error: "Only active trackers can be refreshed" },
        { status: 409, noStore: true },
      );
    }

    await this.#pollAndPersist(trackerState, true, "IndividualTracker manual refresh failed");

    return individualTrackerRefreshContract.toResponse({ success: true });
  }

  async #handleStatus(): Promise<Response> {
    const trackerState = await this.#getState();
    return individualTrackerStatusContract.toResponse({
      state: trackerState == null ? null : this.#sanitizeState(trackerState),
    });
  }

  async #handleViewState(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const statsHighlightSlots = parseStatsHighlightSlots(url);

    const trackerState = await this.#getState();
    const statsHighlights =
      trackerState != null && statsHighlightSlots.length > 0
        ? await this.#buildStatsHighlights(trackerState, statsHighlightSlots)
        : undefined;
    const preSeriesPlayerInfo = trackerState != null ? await this.#getPreSeriesPlayerInfo(trackerState) : undefined;

    if (trackerState == null) {
      return individualTrackerViewStateContract.toResponse({ state: null });
    }
    const viewState = this.#toViewState(trackerState);
    return individualTrackerViewStateContract.toResponse({
      state: {
        ...viewState,
        ...(statsHighlights != null ? { statsHighlights: [...statsHighlights] } : {}),
        ...(preSeriesPlayerInfo != null ? { preSeriesPlayerInfo } : {}),
      },
    });
  }

  #getPreSeriesPlayerInfoCacheKey(state: IndividualTrackerInternalState): string | null {
    return state.lastSeenMatchId ?? state.matchIds.at(-1) ?? null;
  }

  async #getPreSeriesPlayerInfo(
    state: IndividualTrackerInternalState,
    persist = true,
  ): Promise<PreSeriesPlayerInfo | undefined> {
    if (state.type === "neatqueue") {
      return undefined;
    }

    const cacheKey = this.#getPreSeriesPlayerInfoCacheKey(state);
    if (state.preSeriesPlayerInfoLatestMatchId === cacheKey) {
      return state.preSeriesPlayerInfo;
    }

    const preSeriesPlayerInfo = await this.#buildPreSeriesPlayerInfo(state);
    if (!persist) {
      return preSeriesPlayerInfo;
    }

    await this.#persistPreSeriesPlayerInfo(cacheKey, preSeriesPlayerInfo);
    return preSeriesPlayerInfo;
  }

  // Called from the "read-only" view-state path, so this can't just write the caller's
  // in-memory state snapshot - that would race an in-flight alarm/nudge write and silently
  // discard its changes (the exact bug this write lock exists to prevent). Re-reads the latest
  // persisted state inside the lock and merges only these two cache fields into it.
  async #persistPreSeriesPlayerInfo(
    cacheKey: string | null,
    preSeriesPlayerInfo: PreSeriesPlayerInfo | undefined,
  ): Promise<void> {
    await this.#withStateLock(async () => {
      const latestState = await this.#getState();
      if (latestState == null) {
        return;
      }

      if (preSeriesPlayerInfo !== undefined) {
        latestState.preSeriesPlayerInfo = preSeriesPlayerInfo;
      } else {
        delete latestState.preSeriesPlayerInfo;
      }
      latestState.preSeriesPlayerInfoLatestMatchId = cacheKey;
      await this.#setState(latestState);
    });
  }

  // Called from the websocket upgrade path, which is otherwise read-only - same reasoning as
  // persistPreSeriesPlayerInfo above: re-reads fresh state inside the lock so this doesn't race
  // and clobber a concurrent alarm/nudge write.
  async #persistWebsocketStatsHighlightSlots(slots: readonly IndividualStatsHighlightOption[]): Promise<void> {
    await this.#withStateLock(async () => {
      const latestState = await this.#getState();
      if (latestState == null) {
        return;
      }

      latestState.websocketStatsHighlightSlots = slots;
      await this.#setState(latestState);
    });
  }

  async #buildPreSeriesPlayerInfo(state: IndividualTrackerInternalState): Promise<PreSeriesPlayerInfo | undefined> {
    if (state.type === "neatqueue" || state.xuid == null) {
      return undefined;
    }
    try {
      await this.#getUserHaloService(state.userId);
    } catch (err: unknown) {
      this.logService.warn(
        err,
        new Map([
          ["context", "IndividualTracker: getUserHaloService failed in buildPreSeriesPlayerInfo"],
          ["userId", state.userId],
          ["xuid", state.xuid],
        ]),
      );
      return undefined;
    }

    const [csrContainer, esraData] = await Promise.all([
      this.#fetchRankedArenaCsr(state.xuid),
      this.#fetchPlayerEsra(state.xuid),
    ]);

    const currentRank = csrContainer?.Current.Value;
    const allTimePeakRank = csrContainer?.AllTimeMax.Value;
    const esra = esraData?.esra;

    const info: PreSeriesPlayerInfo = {
      currentRank: currentRank != null && currentRank > 0 ? currentRank : null,
      currentRankTier: normalizeRankTier(csrContainer?.Current.Tier),
      currentRankSubTier: csrContainer?.Current.SubTier ?? null,
      currentRankMeasurementMatchesRemaining: csrContainer?.Current.MeasurementMatchesRemaining ?? null,
      currentRankInitialMeasurementMatches: csrContainer?.Current.InitialMeasurementMatches ?? null,
      allTimePeakRank: allTimePeakRank != null && allTimePeakRank > 0 ? allTimePeakRank : null,
      esra: esra != null && esra >= 0 ? esra : null,
      lastRankedGamePlayed: esraData?.lastRankedGamePlayed ?? null,
    };

    if (
      info.currentRank == null &&
      info.allTimePeakRank == null &&
      info.esra == null &&
      info.lastRankedGamePlayed == null
    ) {
      return undefined;
    }

    return info;
  }

  async #buildStatsHighlights(
    state: IndividualTrackerInternalState,
    statsHighlightSlots: readonly IndividualStatsHighlightOption[],
  ): Promise<readonly StatsHighlightItem[]> {
    if (state.type === "neatqueue" || state.xuid == null) {
      return [];
    }
    const hasRankSlot =
      statsHighlightSlots.includes("current-rank") ||
      statsHighlightSlots.includes("season-peak") ||
      statsHighlightSlots.includes("all-time-peak");
    const hasEsraSlot = statsHighlightSlots.includes("esra");

    if (!hasRankSlot && !hasEsraSlot) {
      const latestMatchId = state.matchIds.at(-1) ?? "";
      const accumulatedCount = state.accumulatedMatchIds?.length ?? 0;
      this.cachedResolvedRosterCount ??= Object.values(state.discoveredMatches).filter(
        (s) => s.teamRosterSignature != null,
      ).length;
      const selectionKey = state.selectedMatchIds.join(",");
      const cacheKey = `${latestMatchId}:${accumulatedCount.toString()}:${this.cachedResolvedRosterCount.toString()}:${JSON.stringify(statsHighlightSlots)}:${selectionKey}`;

      if (this.statsHighlightsCacheKey === cacheKey && this.cachedStatsHighlights != null) {
        return this.cachedStatsHighlights;
      }

      const stats = computeStatsHighlights(state, statsHighlightSlots, undefined, undefined);
      this.statsHighlightsCacheKey = cacheKey;
      this.cachedStatsHighlights = stats;
      return stats;
    }

    try {
      await this.#getUserHaloService(state.userId);
    } catch (err: unknown) {
      this.logService.warn(
        err,
        new Map([
          ["context", "IndividualTracker: getUserHaloService failed in buildStatsHighlights"],
          ["userId", state.userId],
          ["xuid", state.xuid],
        ]),
      );
      return computeStatsHighlights(state, statsHighlightSlots, null, null);
    }

    const [csrContainer, esraData] = await Promise.all([
      hasRankSlot ? this.#fetchRankedArenaCsr(state.xuid) : Promise.resolve(null),
      hasEsraSlot ? this.#fetchPlayerEsra(state.xuid) : Promise.resolve(null),
    ]);

    return computeStatsHighlights(state, statsHighlightSlots, csrContainer, esraData);
  }

  async #getState(): Promise<IndividualTrackerInternalState | null> {
    const state = await this.state.storage.get<IndividualTrackerInternalState>(STATE_STORAGE_KEY);
    return state ?? null;
  }

  async #setState(state: IndividualTrackerInternalState): Promise<void> {
    await this.state.storage.put(STATE_STORAGE_KEY, state);
  }

  #notifyUserTracker(state: IndividualTrackerInternalState): void {
    void this.#notifyUserTrackerAsync(state);
  }

  async #notifyUserTrackerAsync(state: IndividualTrackerInternalState): Promise<void> {
    try {
      const doId = this.env.USER_TRACKER_DO.idFromName(state.userId);
      const stub = this.env.USER_TRACKER_DO.get(doId);
      const response = await stub.fetch(
        new Request("http://do/nudge", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            userId: state.userId,
            trackerId: state.trackerId,
            lastUpdateTime: state.lastUpdateTime,
          }),
        }),
      );

      if (!response.ok) {
        this.logService.warn(
          `UserTracker nudge returned status ${response.status.toString()}`,
          new Map([
            ["context", "IndividualTracker: UserTracker nudge error"],
            ["userId", state.userId],
            ["trackerId", state.trackerId],
            ["status", response.status.toString()],
          ]),
        );
      }
    } catch (error) {
      this.logService.warn(
        error,
        new Map([
          ["context", "IndividualTracker: UserTracker nudge exception"],
          ["userId", state.userId],
          ["trackerId", state.trackerId],
        ]),
      );
    }
  }

  #applySubstitutionToSeries(series: ActiveSeries, payload: SeriesSubstitutedPayload): ActiveSeries {
    const matchesPlayerOut = (player: SeriesPlayer): boolean => {
      if (payload.playerOut.xboxId != null && player.xboxId != null) {
        return player.xboxId === payload.playerOut.xboxId;
      }

      if (payload.playerOut.discordId != null && player.discordId != null) {
        return player.discordId === payload.playerOut.discordId;
      }

      return player.gamertag != null && player.gamertag === payload.playerOut.gamertag;
    };

    const updatedTeams = series.teams.map((team, teamIndex) => {
      const normalizedTeamId = teamIndex;
      if (normalizedTeamId === payload.teamId || team.id === payload.teamId) {
        return {
          ...team,
          id: normalizedTeamId,
          players: team.players.map((player) => (matchesPlayerOut(player) ? payload.playerIn : player)),
        };
      }

      return {
        ...team,
        id: normalizedTeamId,
      };
    });

    return {
      ...series,
      teams: updatedTeams,
    };
  }

  #applyEndedNudge(state: IndividualTrackerInternalState, payload: SeriesEndedPayload): void {
    const { activeSeries } = state;
    const { queue } = payload;
    const stoppedFollowedSeries =
      queue == null
        ? undefined
        : (state.completedSeries ?? []).findLast(
            (series) =>
              series.endReason === "stopped" &&
              series.followedSource != null &&
              series.queue != null &&
              isSameQueue(series.queue, queue),
          );
    const protectsQueueLessActiveSeries =
      activeSeries != null && activeSeries.queue == null && stoppedFollowedSeries != null;
    const endsActiveSeries =
      activeSeries != null &&
      !protectsQueueLessActiveSeries &&
      (payload.queue == null || activeSeries.queue == null || isSameQueue(activeSeries.queue, payload.queue));
    const endedSeries = protectsQueueLessActiveSeries
      ? stoppedFollowedSeries
      : endsActiveSeries
        ? activeSeries
        : (state.completedSeries ?? []).findLast(
            (series) => series.queue != null && payload.queue != null && isSameQueue(series.queue, payload.queue),
          );

    if (
      endedSeries != null &&
      endedSeries.followedSource?.terminalSnapshot == null &&
      endedSeries.endReason == null &&
      payload.matchIds != null &&
      payload.matchIds.length > 0
    ) {
      endedSeries.matchIds = [...payload.matchIds];
    }
    if (endsActiveSeries) {
      this.#retireActiveSeries(state);
    }
  }

  #retireActiveSeries(state: IndividualTrackerInternalState): void {
    if (state.activeSeries == null) {
      return;
    }
    if (state.activeSeries.matchIds.length > 0 || state.activeSeries.endReason != null) {
      state.completedSeries = [...(state.completedSeries ?? []), { ...state.activeSeries, isActive: false }];
    }
    delete state.activeSeries;
  }

  #sanitizeState(state: IndividualTrackerInternalState): IndividualTrackerDoState {
    if (state.type === "neatqueue") {
      return {
        type: "neatqueue",
        userId: state.userId,
        trackerId: state.trackerId,
        status: state.status,
        startTime: state.startTime,
        lastUpdateTime: state.lastUpdateTime,
        searchStartTime: state.searchStartTime,
        idleTimeoutHours: INDIVIDUAL_TRACKER_IDLE_TIMEOUT_HOURS,
        hasActiveSeries: state.activeSeries != null,
      };
    }
    return {
      type: state.type,
      userId: state.userId,
      trackerId: state.trackerId,
      xuid: Preconditions.checkExists(state.xuid, "User tracker state requires an XUID"),
      gamertag: Preconditions.checkExists(state.gamertag, "User tracker state requires a gamertag"),
      status: state.status,
      startTime: state.startTime,
      lastUpdateTime: state.lastUpdateTime,
      searchStartTime: state.searchStartTime,
      idleTimeoutHours: INDIVIDUAL_TRACKER_IDLE_TIMEOUT_HOURS,
      hasActiveSeries: state.activeSeries != null,
    };
  }

  #toViewState(state: IndividualTrackerInternalState): IndividualTrackerViewState {
    const activeIds = getActiveMatchIds(state);
    const summaries = state.matchIds
      .filter((matchId) => activeIds.has(matchId))
      .map((matchId) => state.discoveredMatches[matchId])
      .filter((match): match is IndividualTrackerMatchSummary => match != null)
      .sort((left, right) => compareAsc(new Date(left.startTime), new Date(right.startTime)));

    const summariesById = new Map(summaries.map((summary) => [summary.matchId, summary]));

    const autoGroupings = analyzeMatchGroupings(
      summaries.map((summary) => ({
        matchId: summary.matchId,
        isMatchmaking: summary.isMatchmaking,
        teamRosterSignature: summary.teamRosterSignature,
      })),
    );

    const groupings = buildSeriesGroupings(state, new Set(summariesById.keys()), autoGroupings);

    const seriesGroupOverridesByKey = new Map<string, IndividualTrackerSeriesGroupOverride>();
    for (const override of state.seriesGroupOverrides ?? []) {
      seriesGroupOverridesByKey.set(buildSeriesGroupKey(override.matchIds), override);
    }

    const series = groupings.map(({ matchIds, seriesContext }): IndividualTrackerSeriesGroup => {
      const matchIdSet = new Set(matchIds);
      const seriesSummariesForSeriesList = summaries.filter((summary) => matchIdSet.has(summary.matchId));
      const seriesGroupOverride = seriesGroupOverridesByKey.get(buildSeriesGroupKey(matchIds));
      const teams = seriesContext?.teams;

      const teamWins = computeSeriesTeamWins(
        seriesSummariesForSeriesList.map((summary) => ({
          startTime: summary.startTime,
          mapAssetId: summary.mapAssetId,
          mapVersionId: summary.mapVersionId,
          gameVariantCategory: summary.gameVariantCategory,
          teamOutcomes: getCanonicalTeamOutcomes(summary, teams),
        })),
      );
      const seriesSummaryStats = computeSeriesSummaryStats(seriesSummariesForSeriesList);

      const defaultTitle = getDefaultSeriesGroupTitle();
      const defaultSubtitle = getDefaultSeriesGroupSubtitle(
        seriesSummariesForSeriesList.map((summary) => ({
          startTime: summary.startTime,
          mapAssetId: summary.mapAssetId,
          mapVersionId: summary.mapVersionId,
          gameVariantCategory: summary.gameVariantCategory,
          outcome: summary.outcome,
        })),
      );

      const title = seriesContext?.title ?? seriesGroupOverride?.titleOverride ?? defaultTitle;
      const subtitle = seriesContext?.subtitle ?? seriesGroupOverride?.subtitleOverride ?? defaultSubtitle;
      const guildIconUrl = seriesContext?.guildIconUrl ?? null;
      const followedSource = seriesContext?.followedSource;
      const stoppedWithoutTerminal = seriesContext?.endReason === "stopped" && followedSource?.terminalSnapshot == null;
      const knownResultsIncomplete =
        followedSource?.terminalSnapshot?.knownResultsIncomplete === true ||
        (followedSource?.matchIds.some((id) => {
          const summary = state.discoveredMatches[id];
          return (
            summary == null ||
            (stoppedWithoutTerminal &&
              (!seriesContext.matchIds.includes(id) || summary.score === "" || summary.teamOutcomes == null))
          );
        }) ??
          false);
      let seriesId = `series:${buildSeriesGroupKey(matchIds)}`;
      if (matchIds.length === 0 && seriesContext?.endReason != null) {
        const queue = Preconditions.checkExists(seriesContext.queue);
        seriesId = `series:source:${queue.guildId}:${queue.queueNumber.toString()}:${seriesContext.startedAt}`;
      }

      return {
        id: seriesId,
        matchIds: seriesSummariesForSeriesList.map((summary) => summary.matchId),
        matchBackgroundUrls: seriesSummariesForSeriesList.map((summary) => summary.mapBackgroundUrl || "data:,"),
        score: teamWins.length === 0 ? "0:0" : teamWins.join(":"),
        killsDeathsAssistsKda: seriesSummaryStats.killsDeathsAssistsKda,
        damageDealtTakenRatio: seriesSummaryStats.damageDealtTakenRatio,
        title,
        subtitle,
        guildIconUrl,
        ...(teams !== undefined ? { teams } : {}),
        ...(seriesContext?.plannedMaps != null ? { plannedMaps: seriesContext.plannedMaps } : {}),
        ...(seriesContext?.endReason != null
          ? {
              sourceOutcome: seriesContext.endReason,
              sourceStartedAt: seriesContext.startedAt,
              knownResultsIncomplete,
            }
          : {}),
      };
    });

    const lastTrackedMatchId = state.matchIds.at(-1);
    const lastCompletedSeries = state.completedSeries?.at(-1);
    const completedSourceTitle = state.type === "neatqueue" ? lastCompletedSeries?.title : undefined;
    const hasRecentCompletedSeries =
      state.activeSeries == null &&
      lastTrackedMatchId != null &&
      lastCompletedSeries?.followedSource?.terminalSnapshot == null &&
      lastCompletedSeries?.endReason == null &&
      (lastCompletedSeries?.matchIds.includes(lastTrackedMatchId) ?? false);

    return {
      trackerId: state.trackerId,
      displayName: state.gamertag ?? state.activeSeries?.title ?? completedSourceTitle ?? "NeatQueue source",
      gamertag: state.gamertag,
      status: state.status,
      matches: summaries.map((summary) => ({
        matchId: summary.matchId,
        startTime: summary.startTime,
        endTime: summary.endTime,
        mapAssetId: summary.mapAssetId,
        mapVersionId: summary.mapVersionId,
        mapName: summary.mapName,
        mapBackgroundUrl: summary.mapBackgroundUrl,
        modeAssetId: summary.modeAssetId,
        gameVariantCategory: summary.gameVariantCategory,
        outcome: summary.outcome,
        score: summary.score,
        teamCount: summary.teamCount ?? 0,
        killsDeathsAssistsKda: summary.killsDeathsAssistsKda ?? UNKNOWN_KDA_DISPLAY,
        damageDealtTakenRatio: summary.damageDealtTakenRatio ?? UNKNOWN_DAMAGE_RATIO_DISPLAY,
        isMatchmaking: summary.isMatchmaking,
        ...(summary.matchmakingPlaylist != null ? { matchmakingPlaylist: summary.matchmakingPlaylist } : {}),
      })),
      series,
      lastUpdateTime: state.lastUpdateTime,
      lastMatchDiscoveredAt: state.lastMatchDiscoveredAt ?? null,
      hasActiveSeries: state.activeSeries != null,
      hasRecentCompletedSeries,
      ...(state.lastSuccessfulFetch !== undefined ? { lastSuccessfulFetch: state.lastSuccessfulFetch } : {}),
      ...(state.activeSeries != null
        ? {
            activeSeriesContext: {
              title: state.activeSeries.title,
              subtitle: state.activeSeries.subtitle,
              guildIconUrl: state.activeSeries.guildIconUrl,
              startedAt: state.activeSeries.startedAt,
              teams: state.activeSeries.teams,
              ...(state.activeSeries.plannedMaps != null ? { plannedMaps: state.activeSeries.plannedMaps } : {}),
            },
          }
        : {}),
    };
  }

  async #buildRealtimeViewState(state: IndividualTrackerInternalState): Promise<IndividualTrackerViewState> {
    const statsHighlightSlots = state.websocketStatsHighlightSlots ?? DEFAULT_WEBSOCKET_STATS_HIGHLIGHT_SLOTS;
    const statsHighlights =
      statsHighlightSlots.length > 0 ? await this.#buildStatsHighlights(state, statsHighlightSlots) : [];
    const preSeriesPlayerInfo = await this.#getPreSeriesPlayerInfo(state, false);

    return {
      ...this.#toViewState(state),
      statsHighlights: [...statsHighlights],
      ...(preSeriesPlayerInfo != null ? { preSeriesPlayerInfo } : {}),
    };
  }

  async #viewMessage(state: IndividualTrackerInternalState): Promise<string> {
    const view = await this.#buildRealtimeViewState(state);
    return trackerViewMessageContract.serialize({ type: "view", view });
  }

  async #handleWebSocket(request: Request): Promise<Response> {
    const upgradeHeader = request.headers.get("Upgrade");
    if (upgradeHeader !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const trackerState = await this.#getState();
    const url = new URL(request.url);
    if (url.searchParams.has("statsHighlightSlots") && trackerState != null) {
      // Persisted (not an instance field) so the configured slots survive DO hibernation -
      // otherwise a hibernate/wake cycle would silently reset the streamer's view to defaults.
      const slots = parseStatsHighlightSlots(url);
      // Mutate the local copy so this request's own initial view message reflects the new slots
      // immediately, without waiting on the write lock below.
      trackerState.websocketStatsHighlightSlots = slots;
      await this.#persistWebsocketStatsHighlightSlots(slots);
    }

    this.logService.info(
      "IndividualTracker: WebSocket connection requested",
      new Map([
        ["trackerId", trackerState?.trackerId ?? "unknown"],
        ["gamertag", trackerState?.gamertag ?? "unknown"],
      ]),
    );
    try {
      const initialMessage = trackerState != null ? await this.#viewMessage(trackerState) : undefined;
      const response = this.webSocketAdapter.upgrade(this.state, initialMessage);
      this.logService.info(
        "IndividualTracker: WebSocket connection established",
        new Map([
          ["trackerId", trackerState?.trackerId ?? "unknown"],
          ["gamertag", trackerState?.gamertag ?? "unknown"],
        ]),
      );
      return response;
    } catch (error) {
      this.logService.error(error, new Map([["context", "IndividualTracker: failed to establish WebSocket"]]));
      return new Response("Failed to establish WebSocket connection", { status: 500 });
    }
  }

  public override webSocketMessage(_ws: WebSocket, message: string | ArrayBuffer): void {
    this.logService.debug(
      "IndividualTracker: WebSocket message received (ignored)",
      new Map([["messageType", typeof message]]),
    );
  }

  public override webSocketClose(_ws: WebSocket, code: number, reason: string, wasClean: boolean): void {
    this.logService.debug(
      "IndividualTracker: WebSocket client disconnected",
      new Map<string, JsonAny>([
        ["code", code],
        ["reason", reason],
        ["wasClean", wasClean],
      ]),
    );
  }

  public override webSocketError(_ws: WebSocket, error: unknown): void {
    this.logService.warn(error, new Map([["context", "IndividualTracker: WebSocket error"]]));
  }

  async #broadcastViewState(state: IndividualTrackerInternalState): Promise<void> {
    try {
      this.webSocketAdapter.broadcast(this.state, await this.#viewMessage(state));
    } catch (error: unknown) {
      this.logService.warn(error, new Map([["context", "IndividualTracker: failed to broadcast view state"]]));
    }
  }

  #closeWebSockets(reason: string): void {
    this.webSocketAdapter.closeAll(this.state, 1000, reason);
  }
}

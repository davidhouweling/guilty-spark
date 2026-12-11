import type { HaloInfiniteClient } from "halo-infinite-api";
import { z } from "zod";
import {
  buildHaloProxyCacheControl,
  isHaloProxyOperationName,
  parseHaloProxyArgsFromUrl,
  resolveHaloProxyOperation,
} from "@guilty-spark/shared/halo/halo-infinite-proxy-operations";
import type { HaloProxyOperationName } from "@guilty-spark/shared/halo/halo-infinite-proxy-operations";
import { unwrapXuid } from "@guilty-spark/shared/halo/match-stats";
import type { Services } from "../../services/install";
import type { SessionTokenPayload } from "../../services/auth/types";
import type { RoutesRegisterHandler } from "../base/types";

type InstallServices = ({ env }: { env: Env }) => Services;

interface ResolvedHaloProxyClient {
  readonly client: HaloInfiniteClient;
}

type HaloProxyResult =
  | { readonly ok: true; readonly result: unknown; readonly cacheable: boolean }
  | { readonly ok: false; readonly response: Response };

const getUsersArgsSchema = z.tuple([z.array(z.string())]).rest(z.unknown());

type ResolveHaloProxyClientResult =
  | { readonly ok: true; readonly resolved: ResolvedHaloProxyClient }
  | { readonly ok: false; readonly response: Response };

async function resolveOwnerClient(request: Request, services: Services): Promise<HaloInfiniteClient | null> {
  const gamertag = new URL(request.url).searchParams.get("gamertag");
  if (gamertag == null || gamertag === "") {
    return null;
  }

  try {
    const identity = await services.databaseService.findActiveXboxIdentityByGamertag(gamertag);
    if (identity == null) {
      return null;
    }
    return await services.userTokenProvider.getClientForUser(identity.UserId);
  } catch {
    return null;
  }
}

export async function resolveHaloProxyClient(
  request: Request,
  services: Services,
): Promise<ResolveHaloProxyClientResult> {
  const sessionWithMetadata = await services.authService.validateSessionWithAuthMetadata(request);
  if (sessionWithMetadata !== null) {
    const { session } = sessionWithMetadata;
    const cachedXstsToken = await services.authService.getCachedHaloXstsTokenForAuthMetadata(
      sessionWithMetadata.authMetadata,
    );
    if (cachedXstsToken != null) {
      const { client } = services.userTokenProvider.createContextFromXstsToken(
        session.userId,
        cachedXstsToken.XSTSToken,
      );
      return { ok: true, resolved: { client } };
    }

    let microsoftAccessToken = session.accessToken;

    if (session.isExpired) {
      let refreshedSessionPayload: SessionTokenPayload | null;
      try {
        refreshedSessionPayload = await services.authService.refreshSession(session);
      } catch {
        const response = new Response("Unauthorized", { status: 401 });
        services.authService.clearSessionCookie(response);
        return { ok: false, response };
      }

      if (refreshedSessionPayload === null) {
        const response = new Response("Unauthorized", { status: 401 });
        services.authService.clearSessionCookie(response);
        return { ok: false, response };
      }

      microsoftAccessToken = refreshedSessionPayload.accessToken;
    }

    const xstsTokenInfo = await services.xboxService.exchangeMicrosoftAccessTokenForXstsToken(microsoftAccessToken);
    await services.authService.cacheHaloXstsTokenForSessionAuthMetadata(
      session.sessionId,
      sessionWithMetadata.authMetadata,
      xstsTokenInfo,
    );
    const { client } = services.userTokenProvider.createContextFromXstsToken(session.userId, xstsTokenInfo.XSTSToken);
    return { ok: true, resolved: { client } };
  }

  const ownerClient = await resolveOwnerClient(request, services);
  if (ownerClient != null) {
    return { ok: true, resolved: { client: ownerClient } };
  }

  return { ok: true, resolved: { client: services.haloInfiniteClient } };
}

function toCacheKey(request: Request): string {
  const url = new URL(request.url);
  url.searchParams.delete("gamertag");
  return url.toString();
}

function readHaloProxyArgs(request: Request): { ok: true; args: unknown[] } | { ok: false; response: Response } {
  const parsed = parseHaloProxyArgsFromUrl(new URL(request.url));
  if (!parsed.ok) {
    return { ok: false, response: new Response(parsed.error, { status: 400 }) };
  }
  return { ok: true, args: parsed.args };
}

function callHaloProxyOperation(
  client: HaloInfiniteClient,
  operation: HaloProxyOperationName,
  args: unknown[],
): unknown {
  const method: (...callArgs: never[]) => unknown = client[operation].bind(client);
  return Reflect.apply(method, client, args);
}

function hasEveryRequestedUser(xuids: readonly string[], users: readonly { xuid: string }[]): boolean {
  const returnedXuids = new Set(users.map(({ xuid }) => xuid));
  return xuids.every((xuid) => returnedXuids.has(unwrapXuid(xuid)));
}

async function getUsersFromPerPlayerCache(services: Services, args: unknown[]): Promise<HaloProxyResult> {
  const parsed = getUsersArgsSchema.safeParse(args);
  if (!parsed.success) {
    return { ok: false, response: new Response("Invalid query arguments", { status: 400 }) };
  }

  const [xuids] = parsed.data;
  const users = await services.haloService.getUsersByXuids(xuids);
  const result = users.map(({ xuid, gamertag }) => ({ xuid, gamertag }));
  return { ok: true, result, cacheable: hasEveryRequestedUser(xuids, result) };
}

async function callHaloProxyOperationWithResolvedClient(
  request: Request,
  services: Services,
  operation: HaloProxyOperationName,
  args: unknown[],
): Promise<HaloProxyResult> {
  const clientResult = await resolveHaloProxyClient(request, services);
  if (!clientResult.ok) {
    return clientResult;
  }

  return {
    ok: true,
    result: await callHaloProxyOperation(clientResult.resolved.client, operation, args),
    cacheable: true,
  };
}

async function resolveHaloProxyResult(
  request: Request,
  services: Services,
  operation: HaloProxyOperationName,
  args: unknown[],
): Promise<HaloProxyResult> {
  if (operation === "getUsers") {
    return getUsersFromPerPlayerCache(services, args);
  }

  return callHaloProxyOperationWithResolvedClient(request, services, operation, args);
}

export const haloProxyRoutesRegisterHandler: RoutesRegisterHandler = (router, installServices: InstallServices) => {
  router.all("/proxy/halo-infinite/:operation", async (request, env: Env, ctx: ExecutionContext) => {
    const services = installServices({ env });
    const { logService } = services;
    try {
      const { operation } = request.params;
      if (operation == null || !isHaloProxyOperationName(operation)) {
        return new Response(`Operation not found: ${operation ?? ""}`, { status: 404 });
      }

      const operationDefinition = resolveHaloProxyOperation(operation);
      if (operationDefinition === null) {
        return new Response(`Operation not found: ${operation}`, { status: 404 });
      }

      if (request.method !== operationDefinition.httpMethod) {
        return new Response("Method not allowed", { status: 405 });
      }

      const cache = caches.default;
      const cacheKey = toCacheKey(request);
      const cached = await cache.match(cacheKey);
      if (cached) {
        return cached;
      }

      const argsResult = readHaloProxyArgs(request);
      if (!argsResult.ok) {
        return argsResult.response;
      }

      const proxyResult = await resolveHaloProxyResult(request, services, operation, argsResult.args);
      if (!proxyResult.ok) {
        return proxyResult.response;
      }

      if (!proxyResult.cacheable) {
        return Response.json(proxyResult.result, { status: 200, headers: { "Cache-Control": "no-store" } });
      }

      const response = Response.json(proxyResult.result, {
        status: 200,
        headers: { "Cache-Control": buildHaloProxyCacheControl(operationDefinition) },
      });

      ctx.waitUntil(cache.put(cacheKey, response.clone()));

      return response;
    } catch (error) {
      logService.error(error instanceof Error ? error : new Error(String(error)), new Map([["route", "halo-proxy"]]));
      return Response.json({ error: "Proxy request failed" }, { status: 500 });
    }
  });
};

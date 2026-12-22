import type { AutoRouterType, CorsPair, IRequest } from "itty-router";
import { AutoRouter, cors } from "itty-router";

export type ApiRouter = AutoRouterType<IRequest, [Env, ExecutionContext?], Response>;

const ALLOWED_ORIGINS = [
  "http://localhost:4321", // Development
  "https://dev.guilty-spark.app", // Development
  "https://staging.guilty-spark.app", // Staging
  "https://guilty-spark.app", // Production
  "https://www.guilty-spark.app", // Production (www)
];

// The prefix and "-guilty-spark-web" must fit a 63-character DNS label.
const PREVIEW_ORIGIN = /^https:\/\/[a-z0-9][a-z0-9-]{0,45}-guilty-spark-web\.howling-dev\.workers\.dev$/;

function createCorsHandlers(env: Env): CorsPair {
  return cors({
    origin: (origin) =>
      origin === env.PAGES_URL ||
      (env.BROWSER_ORIGIN_POLICY === "standard" && (ALLOWED_ORIGINS.includes(origin) || PREVIEW_ORIGIN.test(origin)))
        ? origin
        : undefined,
    credentials: true,
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type"],
    maxAge: 86400, // 24 hours
  });
}

function restrictBrowserOrigin(request: IRequest, env: Env): Response | undefined {
  const origin = request.headers.get("Origin");
  if (env.BROWSER_ORIGIN_POLICY !== "standard" && origin != null && origin !== env.PAGES_URL) {
    return new Response("Origin not allowed", { status: 403 });
  }
  return undefined;
}

function preflight(request: IRequest, env: Env): ReturnType<CorsPair["preflight"]> {
  return createCorsHandlers(env).preflight(request);
}

function corsify(response: Response, request: IRequest, env: Env): Response {
  return createCorsHandlers(env).corsify(response, request);
}

export function createApiRouter(): ApiRouter {
  return AutoRouter<IRequest, [Env, ExecutionContext?], Response>({
    before: [restrictBrowserOrigin, preflight],
    finally: [corsify],
  });
}

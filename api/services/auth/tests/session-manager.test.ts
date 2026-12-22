import { describe, it, expect } from "vitest";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { SessionManager } from "../session-manager";

describe("SessionManager", () => {
  it("creates and validates a signed opaque value", async () => {
    const sessionSecret = "a".repeat(64); // 32 bytes = 64 hex chars
    const manager = new SessionManager(sessionSecret);

    const value = "session-123";
    const token = await manager.createSignedToken(value);

    expect(token).toContain(".");
    const [payloadPart, signature] = token.split(".");
    expect(payloadPart).toBeTruthy();
    expect(signature).toBeTruthy();

    const validated = await manager.validateSignedToken(token);
    expect(validated).toBe(value);
  });

  it("rejects tampered token", async () => {
    const sessionSecret = "b".repeat(64);
    const manager = new SessionManager(sessionSecret);

    const token = await manager.createSignedToken("session-123");

    const [payloadPart] = token.split(".");
    const tamperedToken = `${payloadPart ?? ""}.fake-signature`;

    const validated = await manager.validateSignedToken(tamperedToken);
    expect(validated).toBeNull();
  });

  it("rejects invalid token format", async () => {
    const sessionSecret = "d".repeat(64);
    const manager = new SessionManager(sessionSecret);

    const validated = await manager.validateSignedToken("invalid-format");
    expect(validated).toBeNull();
  });

  it("throws on invalid session secret length", () => {
    expect(() => new SessionManager("too-short")).toThrow();
  });

  it("throws on non-hex session secret", () => {
    expect(() => new SessionManager("z".repeat(64))).toThrow();
  });

  it("sets session cookie with correct attributes", () => {
    const sessionSecret = "e".repeat(64);
    const manager = new SessionManager(sessionSecret);

    const response = new Response();
    manager.setSessionCookie(response, "test-token");

    const setCookies = response.headers.getSetCookie();
    const sessionCookie = Preconditions.checkExists(
      setCookies.find((cookie) => cookie.startsWith("auth-session=")),
      "auth-session cookie",
    );
    const presenceCookie = Preconditions.checkExists(
      setCookies.find((cookie) => cookie.startsWith("auth-presence=")),
      "auth-presence cookie",
    );

    expect(sessionCookie).toContain("auth-session=test-token");
    expect(sessionCookie).toContain("HttpOnly");
    expect(sessionCookie).toContain("Secure");
    expect(sessionCookie).toContain("SameSite=Strict");
    expect(sessionCookie).toContain("Path=/");
    expect(sessionCookie).toContain("Max-Age=2592000");

    expect(presenceCookie).toContain("auth-presence=1");
    expect(presenceCookie).not.toContain("HttpOnly");
    expect(presenceCookie).toContain("Secure");
    expect(presenceCookie).toContain("SameSite=Strict");
  });

  it("sets session cookie with a Domain attribute when cookieDomain is configured", () => {
    const sessionSecret = "6".repeat(64);
    const manager = new SessionManager(sessionSecret, "guilty-spark.app");

    const response = new Response();
    manager.setSessionCookie(response, "test-token");

    const setCookies = response.headers.getSetCookie();
    const sessionCookie = Preconditions.checkExists(
      setCookies.find((cookie) => cookie.startsWith("auth-session=")),
      "auth-session cookie",
    );
    const presenceCookie = Preconditions.checkExists(
      setCookies.find((cookie) => cookie.startsWith("auth-presence=")),
      "auth-presence cookie",
    );

    expect(sessionCookie).toContain("Domain=guilty-spark.app");
    expect(presenceCookie).toContain("Domain=guilty-spark.app");
  });

  it("omits the Domain attribute when cookieDomain is not configured", () => {
    const sessionSecret = "7".repeat(64);
    const manager = new SessionManager(sessionSecret);

    const response = new Response();
    manager.setSessionCookie(response, "test-token");

    const setCookies = response.headers.getSetCookie();
    const sessionCookie = Preconditions.checkExists(
      setCookies.find((cookie) => cookie.startsWith("auth-session=")),
      "auth-session cookie",
    );
    const presenceCookie = Preconditions.checkExists(
      setCookies.find((cookie) => cookie.startsWith("auth-presence=")),
      "auth-presence cookie",
    );

    expect(sessionCookie).not.toContain("Domain=");
    expect(presenceCookie).not.toContain("Domain=");
  });

  it("isolates a host-only session from sibling workers while sharing the presence hint", () => {
    const manager = new SessionManager("e".repeat(64), "howling-dev.workers.dev", true);
    const response = new Response();

    manager.setSessionCookie(response, "preview-token");

    const cookies = response.headers.getSetCookie();
    const sessionCookie = Preconditions.checkExists(
      cookies.find((cookie) => cookie.startsWith("__Host-auth-session=")),
      "preview session cookie",
    );
    const presenceCookie = Preconditions.checkExists(
      cookies.find((cookie) => cookie.startsWith("auth-presence=1")),
      "preview presence cookie",
    );
    expect(sessionCookie).toContain("__Host-auth-session=preview-token");
    expect(sessionCookie).toContain("Path=/");
    expect(sessionCookie).toContain("Secure");
    expect(sessionCookie).toContain("HttpOnly");
    expect(sessionCookie).not.toContain("Domain=");
    expect(cookies.filter((cookie) => cookie.startsWith("__Host-auth-session="))).toHaveLength(1);
    expect(presenceCookie).toContain("Domain=howling-dev.workers.dev");

    const request = new Request("https://guilty-spark-preview.howling-dev.workers.dev", {
      headers: { Cookie: "auth-session=sibling-token; __Host-auth-session=preview-token" },
    });
    expect(manager.extractSessionToken(request)).toBe("preview-token");
  });

  it("clears the host-only preview session and shared presence hint", () => {
    const manager = new SessionManager("e".repeat(64), "howling-dev.workers.dev", true);
    const response = new Response();

    manager.clearSessionCookie(response);

    const cookies = response.headers.getSetCookie();
    const sessionCookies = cookies.filter((cookie) => cookie.startsWith("__Host-auth-session="));
    const presenceCookies = cookies.filter((cookie) => cookie.startsWith("auth-presence="));
    expect(sessionCookies).toHaveLength(1);
    expect(sessionCookies[0]).toContain("Max-Age=0");
    expect(sessionCookies[0]).not.toContain("Domain=");
    expect(
      presenceCookies.some(
        (cookie) => cookie.includes("Domain=howling-dev.workers.dev") && cookie.includes("Max-Age=0"),
      ),
    ).toBe(true);
  });

  it("clears session cookie with a matching Domain attribute when cookieDomain is configured", () => {
    const sessionSecret = "8".repeat(64);
    const manager = new SessionManager(sessionSecret, "guilty-spark.app");

    const response = new Response();
    manager.clearSessionCookie(response);

    const setCookies = response.headers.getSetCookie();
    const sessionCookie = Preconditions.checkExists(
      setCookies.find((cookie) => cookie.startsWith("auth-session=")),
      "auth-session cookie",
    );
    const presenceCookie = Preconditions.checkExists(
      setCookies.find((cookie) => cookie.startsWith("auth-presence=")),
      "auth-presence cookie",
    );

    expect(sessionCookie).toContain("Domain=guilty-spark.app");
    expect(presenceCookie).toContain("Domain=guilty-spark.app");
  });

  it("also clears the legacy host-only cookies when setting a domain-scoped session cookie", () => {
    const sessionSecret = "a1".repeat(32);
    const manager = new SessionManager(sessionSecret, "guilty-spark.app");

    const response = new Response();
    manager.setSessionCookie(response, "test-token");

    const setCookies = response.headers.getSetCookie();
    const sessionCookies = setCookies.filter((cookie) => cookie.startsWith("auth-session="));
    const presenceCookies = setCookies.filter((cookie) => cookie.startsWith("auth-presence="));

    expect(sessionCookies).toHaveLength(2);
    expect(
      sessionCookies.some((cookie) => cookie.includes("Domain=guilty-spark.app") && cookie.includes("test-token")),
    ).toBe(true);
    expect(sessionCookies.some((cookie) => !cookie.includes("Domain=") && cookie.includes("Max-Age=0"))).toBe(true);

    expect(presenceCookies).toHaveLength(2);
    expect(
      presenceCookies.some(
        (cookie) => cookie.includes("Domain=guilty-spark.app") && cookie.includes("auth-presence=1"),
      ),
    ).toBe(true);
    expect(presenceCookies.some((cookie) => !cookie.includes("Domain=") && cookie.includes("Max-Age=0"))).toBe(true);
  });

  it("does not emit legacy clear cookies when cookieDomain is not configured", () => {
    const sessionSecret = "a2".repeat(32);
    const manager = new SessionManager(sessionSecret);

    const response = new Response();
    manager.setSessionCookie(response, "test-token");

    const setCookies = response.headers.getSetCookie();
    expect(setCookies.filter((cookie) => cookie.startsWith("auth-session="))).toHaveLength(1);
    expect(setCookies.filter((cookie) => cookie.startsWith("auth-presence="))).toHaveLength(1);
  });

  it("also clears the legacy host-only cookies when clearing a domain-scoped session cookie", () => {
    const sessionSecret = "a3".repeat(32);
    const manager = new SessionManager(sessionSecret, "guilty-spark.app");

    const response = new Response();
    manager.clearSessionCookie(response);

    const setCookies = response.headers.getSetCookie();
    const sessionCookies = setCookies.filter((cookie) => cookie.startsWith("auth-session="));
    const presenceCookies = setCookies.filter((cookie) => cookie.startsWith("auth-presence="));

    expect(sessionCookies).toHaveLength(2);
    expect(sessionCookies.every((cookie) => cookie.includes("Max-Age=0"))).toBe(true);
    expect(sessionCookies.some((cookie) => cookie.includes("Domain=guilty-spark.app"))).toBe(true);
    expect(sessionCookies.some((cookie) => !cookie.includes("Domain="))).toBe(true);

    expect(presenceCookies).toHaveLength(2);
    expect(presenceCookies.every((cookie) => cookie.includes("Max-Age=0"))).toBe(true);
    expect(presenceCookies.some((cookie) => cookie.includes("Domain=guilty-spark.app"))).toBe(true);
    expect(presenceCookies.some((cookie) => !cookie.includes("Domain="))).toBe(true);
  });

  it("does not apply cookieDomain to the PKCE state cookie", () => {
    const sessionSecret = "9".repeat(64);
    const manager = new SessionManager(sessionSecret, "guilty-spark.app");

    const response = new Response();
    manager.setPkceStateCookie(response, "signed-pkce-token");

    const setCookie = response.headers.get("Set-Cookie");
    expect(setCookie).not.toContain("Domain=");
  });

  it("clears session cookie on logout", () => {
    const sessionSecret = "f".repeat(64);
    const manager = new SessionManager(sessionSecret);

    const response = new Response();
    manager.clearSessionCookie(response);

    const setCookies = response.headers.getSetCookie();
    const sessionCookie = Preconditions.checkExists(
      setCookies.find((cookie) => cookie.startsWith("auth-session=")),
      "auth-session cookie",
    );
    const presenceCookie = Preconditions.checkExists(
      setCookies.find((cookie) => cookie.startsWith("auth-presence=")),
      "auth-presence cookie",
    );

    expect(sessionCookie).toContain("Max-Age=0");
    expect(sessionCookie).toContain("Expires=Thu, 01 Jan 1970");
    expect(presenceCookie).toContain("Max-Age=0");
    expect(presenceCookie).toContain("Expires=Thu, 01 Jan 1970");
  });

  it("extracts session token from request cookies", () => {
    const sessionSecret = "1".repeat(64);
    const manager = new SessionManager(sessionSecret);

    const request = new Request("http://localhost", {
      headers: {
        Cookie: "other=value; auth-session=test-token-value; another=data",
      },
    });

    const token = manager.extractSessionToken(request);
    expect(token).toBe("test-token-value");
  });

  it("returns null when session cookie not found", () => {
    const sessionSecret = "2".repeat(64);
    const manager = new SessionManager(sessionSecret);

    const request = new Request("http://localhost", {
      headers: {
        Cookie: "other=value; another=data",
      },
    });

    const token = manager.extractSessionToken(request);
    expect(token).toBeNull();
  });

  it("returns null when no cookies present", () => {
    const sessionSecret = "3".repeat(64);
    const manager = new SessionManager(sessionSecret);

    const request = new Request("http://localhost");

    const token = manager.extractSessionToken(request);
    expect(token).toBeNull();
  });

  it("sets and extracts PKCE state cookies", () => {
    const sessionSecret = "4".repeat(64);
    const manager = new SessionManager(sessionSecret);

    const response = new Response();
    const signedToken = "signed-pkce-token";

    manager.setPkceStateCookie(response, signedToken);

    const setCookie = response.headers.get("Set-Cookie");
    expect(setCookie).toContain("auth-pkce-state=signed-pkce-token");
    expect(setCookie).toContain("SameSite=Lax");

    const request = new Request("http://localhost", {
      headers: {
        Cookie: `auth-pkce-state=${signedToken}`,
      },
    });

    expect(manager.extractPkceStateToken(request)).toBe(signedToken);
  });

  it("isolates preview PKCE state from sibling Worker cookies", () => {
    const manager = new SessionManager("4".repeat(64), "howling-dev.workers.dev", true);
    const response = new Response();

    manager.setPkceStateCookie(response, "preview-token");

    const cookie = response.headers.get("Set-Cookie");
    expect(cookie).toContain("__Host-auth-pkce-state=preview-token");
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).not.toContain("Domain=");

    const request = new Request("https://guilty-spark-preview.howling-dev.workers.dev", {
      headers: { Cookie: "auth-pkce-state=sibling-token; __Host-auth-pkce-state=preview-token" },
    });
    expect(manager.extractPkceStateToken(request)).toBe("preview-token");

    const clearResponse = new Response();
    manager.clearPkceStateCookie(clearResponse);
    const clearedCookie = clearResponse.headers.get("Set-Cookie");
    expect(clearedCookie).toContain("__Host-auth-pkce-state=;");
    expect(clearedCookie).toContain("Path=/");
    expect(clearedCookie).toContain("Secure");
    expect(clearedCookie).toContain("SameSite=Lax");
    expect(clearedCookie).toContain("Max-Age=0");
    expect(clearedCookie).not.toContain("Domain=");
  });

  it.each(["guilty-spark.app", "staging.guilty-spark.app"])("keeps the existing PKCE cookie name for %s", (domain) => {
    const manager = new SessionManager("4".repeat(64), domain);
    const response = new Response();

    manager.setPkceStateCookie(response, "token");
    expect(response.headers.get("Set-Cookie")).toContain("auth-pkce-state=token");

    const request = new Request("https://example.com", { headers: { Cookie: "auth-pkce-state=token" } });
    expect(manager.extractPkceStateToken(request)).toBe("token");

    const clearResponse = new Response();
    manager.clearPkceStateCookie(clearResponse);
    expect(clearResponse.headers.get("Set-Cookie")).toContain("auth-pkce-state=;");
  });
});

import { Preconditions } from "@guilty-spark/shared/base/preconditions";

const SESSION_COOKIE_NAME = "auth-session";
const HOST_SESSION_COOKIE_NAME = "__Host-auth-session";
const SESSION_HINT_COOKIE_NAME = "auth-presence";
const SESSION_HINT_COOKIE_VALUE = "1";
const PKCE_COOKIE_NAME = "auth-pkce-state";
const HOST_PKCE_COOKIE_NAME = "__Host-auth-pkce-state";
export const SESSION_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // 30 days
const PKCE_COOKIE_MAX_AGE_SECONDS = 10 * 60;

/**
 * Session management: create, sign, validate, and serialize session tokens.
 * Uses HMAC-SHA256 for signing (not encryption; relies on HTTPS for confidentiality).
 */
export class SessionManager {
  private readonly sessionSecret: Uint8Array;
  private readonly cookieDomain: string | undefined;
  private readonly sessionCookieHostOnly: boolean;

  public constructor(sessionSecretHex: string, cookieDomain?: string, sessionCookieHostOnly = false) {
    // Convert hex string to Uint8Array
    const secret = Preconditions.checkExists(sessionSecretHex, "sessionSecretHex");
    if (secret.length !== 64 || !/^[0-9a-f]+$/i.test(secret)) {
      // 32 bytes = 64 hex chars
      throw new Error("sessionSecret must be exactly 64 valid hex characters (32 bytes)");
    }

    const decodedSecret = Buffer.from(secret, "hex");
    if (decodedSecret.length !== 32) {
      throw new Error("sessionSecret must decode to exactly 32 bytes");
    }

    this.sessionSecret = new Uint8Array(decodedSecret);
    this.cookieDomain = cookieDomain != null && cookieDomain !== "" ? cookieDomain : undefined;
    this.sessionCookieHostOnly = sessionCookieHostOnly;
  }

  /**
   * Create a signed token for an opaque value.
   * Format: value_base64.signature_base64
   */
  public async createSignedToken(value: string): Promise<string> {
    const payloadBase64 = Buffer.from(value).toString("base64");

    // HMAC-SHA256(sessionSecret, payloadBase64)
    const encoder = new TextEncoder();
    const dataToSign = encoder.encode(payloadBase64);

    const key = await crypto.subtle.importKey("raw", this.sessionSecret, { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
    ]);

    const signatureBuffer = await crypto.subtle.sign("HMAC", key, dataToSign);
    const signatureBase64 = Buffer.from(signatureBuffer).toString("base64");

    return `${payloadBase64}.${signatureBase64}`;
  }

  /**
   * Verify and parse a signed token.
   * Returns the original value if valid, otherwise null.
   */
  public async validateSignedToken(token: string): Promise<string | null> {
    try {
      const [payloadBase64, signatureBase64] = token.split(".");
      if (
        typeof payloadBase64 !== "string" ||
        payloadBase64 === "" ||
        typeof signatureBase64 !== "string" ||
        signatureBase64 === ""
      ) {
        return null;
      }

      // Verify signature
      const encoder = new TextEncoder();
      const dataToVerify = encoder.encode(payloadBase64);
      const providedSignature = Buffer.from(signatureBase64, "base64");

      const key = await crypto.subtle.importKey("raw", this.sessionSecret, { name: "HMAC", hash: "SHA-256" }, false, [
        "verify",
      ]);

      const isValid = await crypto.subtle.verify("HMAC", key, providedSignature, dataToVerify);

      if (!isValid) {
        return null;
      }

      // Parse payload
      return Buffer.from(payloadBase64, "base64").toString("utf-8");
    } catch {
      return null;
    }
  }

  public setCookie(
    response: Response,
    cookieName: string,
    token: string,
    expiresAt: number,
    maxAgeSeconds = SESSION_COOKIE_MAX_AGE_SECONDS,
    sameSite: "Lax" | "Strict" = "Strict",
    domain?: string,
  ): void {
    const expiresDate = new Date(expiresAt);
    const domainAttribute = domain != null && domain !== "" ? `; Domain=${domain}` : "";
    const cookieValue = `${cookieName}=${token}; Path=/; HttpOnly; Secure; SameSite=${sameSite}; Max-Age=${maxAgeSeconds.toString()}; Expires=${expiresDate.toUTCString()}${domainAttribute}`;

    response.headers.append("Set-Cookie", cookieValue);
  }

  public clearCookie(
    response: Response,
    cookieName: string,
    sameSite: "Lax" | "Strict" = "Strict",
    domain?: string,
  ): void {
    const domainAttribute = domain != null && domain !== "" ? `; Domain=${domain}` : "";
    const cookieValue = `${cookieName}=; Path=/; HttpOnly; Secure; SameSite=${sameSite}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${domainAttribute}`;

    response.headers.append("Set-Cookie", cookieValue);
  }

  private setReadableCookie(
    response: Response,
    cookieName: string,
    value: string,
    expiresAt: number,
    maxAgeSeconds = SESSION_COOKIE_MAX_AGE_SECONDS,
    sameSite: "Lax" | "Strict" = "Strict",
    domain?: string,
  ): void {
    const expiresDate = new Date(expiresAt);
    const domainAttribute = domain != null && domain !== "" ? `; Domain=${domain}` : "";
    const cookieValue = `${cookieName}=${value}; Path=/; Secure; SameSite=${sameSite}; Max-Age=${maxAgeSeconds.toString()}; Expires=${expiresDate.toUTCString()}${domainAttribute}`;

    response.headers.append("Set-Cookie", cookieValue);
  }

  private clearReadableCookie(
    response: Response,
    cookieName: string,
    sameSite: "Lax" | "Strict" = "Strict",
    domain?: string,
  ): void {
    const domainAttribute = domain != null && domain !== "" ? `; Domain=${domain}` : "";
    const cookieValue = `${cookieName}=; Path=/; Secure; SameSite=${sameSite}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${domainAttribute}`;

    response.headers.append("Set-Cookie", cookieValue);
  }

  /**
   * Set a signed session token in an HttpOnly, Secure, SameSite cookie.
   */
  public setSessionCookie(response: Response, token: string): void {
    const expiresAt = Date.now() + SESSION_COOKIE_MAX_AGE_SECONDS * 1000;
    this.setCookie(
      response,
      this.sessionCookieName,
      token,
      expiresAt,
      SESSION_COOKIE_MAX_AGE_SECONDS,
      "Strict",
      this.sessionCookieHostOnly ? undefined : this.cookieDomain,
    );
    this.setReadableCookie(
      response,
      SESSION_HINT_COOKIE_NAME,
      SESSION_HINT_COOKIE_VALUE,
      expiresAt,
      SESSION_COOKIE_MAX_AGE_SECONDS,
      "Strict",
      this.cookieDomain,
    );
    this.clearLegacyHostOnlySessionCookies(response);
  }

  /**
   * Clear the session cookie.
   */
  public clearSessionCookie(response: Response): void {
    this.clearCookie(
      response,
      this.sessionCookieName,
      "Strict",
      this.sessionCookieHostOnly ? undefined : this.cookieDomain,
    );
    this.clearReadableCookie(response, SESSION_HINT_COOKIE_NAME, "Strict", this.cookieDomain);
    this.clearLegacyHostOnlySessionCookies(response);
  }

  /**
   * Cookies set before cookieDomain was introduced are host-only (no Domain attribute) and
   * share a name with the domain-scoped cookie, so a browser can hold both at once. Expire
   * the host-only variant when a domain is configured. A host-only session uses a distinct
   * __Host- name, so it must not be cleared here.
   */
  private clearLegacyHostOnlySessionCookies(response: Response): void {
    if (this.cookieDomain == null) {
      return;
    }

    if (!this.sessionCookieHostOnly) {
      this.clearCookie(response, SESSION_COOKIE_NAME, "Strict");
    }
    this.clearReadableCookie(response, SESSION_HINT_COOKIE_NAME, "Strict");
  }

  public setPkceStateCookie(response: Response, token: string): void {
    const expiresAt = Date.now() + PKCE_COOKIE_MAX_AGE_SECONDS * 1000;
    this.setCookie(response, this.pkceCookieName, token, expiresAt, PKCE_COOKIE_MAX_AGE_SECONDS, "Lax");
  }

  public clearPkceStateCookie(response: Response): void {
    this.clearCookie(response, this.pkceCookieName, "Lax");
  }

  /**
   * Extract session token from request cookies.
   */
  public extractSessionToken(request: Request): string | null {
    const cookieHeader = request.headers.get("Cookie");
    if (cookieHeader == null) {
      return null;
    }

    const cookies = cookieHeader.split(";").map((c) => c.trim());
    const sessionCookie = cookies.find((c) => c.startsWith(`${this.sessionCookieName}=`));

    if (sessionCookie == null) {
      return null;
    }

    return sessionCookie.substring(`${this.sessionCookieName}=`.length);
  }

  private get sessionCookieName(): string {
    return this.sessionCookieHostOnly ? HOST_SESSION_COOKIE_NAME : SESSION_COOKIE_NAME;
  }

  private get pkceCookieName(): string {
    return this.sessionCookieHostOnly ? HOST_PKCE_COOKIE_NAME : PKCE_COOKIE_NAME;
  }

  public extractPkceStateToken(request: Request): string | null {
    const cookieHeader = request.headers.get("Cookie");
    if (cookieHeader == null) {
      return null;
    }

    const cookies = cookieHeader.split(";").map((c) => c.trim());
    const stateCookie = cookies.find((c) => c.startsWith(`${this.pkceCookieName}=`));

    if (stateCookie == null) {
      return null;
    }

    return stateCookie.substring(`${this.pkceCookieName}=`.length);
  }
}

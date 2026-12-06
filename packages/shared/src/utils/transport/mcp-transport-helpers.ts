// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * MCP Transport Helpers
 *
 * Pure logic functions extracted from the 3 nearly-identical transport files.
 * These helpers are framework-agnostic (no Hono dependency) so they can live
 * in @cesteral/shared while each server keeps its Hono wiring.
 */

import { SUPPORTED_SCOPES } from "../../auth/tool-scopes.js";
import { createHash, randomBytes } from "crypto";
import type { Logger } from "pino";
import type { AuthResult, AuthStrategy, SessionAuthContext } from "../../auth/auth-strategy.js";
import { keepsSessionAuthorization } from "../../auth/session-widening.js";

// ---------------------------------------------------------------------------
// Session ID validation
// ---------------------------------------------------------------------------

// Accept only session IDs the server itself could have minted:
// `generateSessionId()` produces exactly 64 hex chars (randomBytes(32)). Per the
// MCP Streamable HTTP spec the client only ever echoes back the server-assigned
// `Mcp-Session-Id` — it never invents one — so a stricter pattern rejects no
// conformant client while keeping arbitrary attacker-chosen identifiers out of
// session lookup path. Unknown ids require a new initialize request.
const SESSION_ID_PATTERN = /^[a-f0-9]{64}$/i;

export function isValidSessionId(id: string): boolean {
  return SESSION_ID_PATTERN.test(id);
}

export function generateSessionId(): string {
  return randomBytes(32).toString("hex");
}

// ---------------------------------------------------------------------------
// MCP Protocol version validation
// ---------------------------------------------------------------------------

/** Sessionful (initialize + Mcp-Session-Id) era, served by the legacy path. */
export const LEGACY_PROTOCOL_VERSIONS = ["2025-03-26", "2025-06-18", "2025-11-25"] as const;

/** Stateless era (SEP-2567/2575), served per request by the SDK's `createMcpHandler`. */
export const MODERN_PROTOCOL_VERSION = "2026-07-28";

/** Every revision the endpoint serves; this is what the server card advertises. */
export const SUPPORTED_PROTOCOL_VERSIONS = [
  ...LEGACY_PROTOCOL_VERSIONS,
  MODERN_PROTOCOL_VERSION,
] as const;

/**
 * Validates the `MCP-Protocol-Version` header of a 2025-era request. A request
 * that names the modern revision never reaches this check: it is routed to the
 * stateless handler, which answers a version problem itself (#243).
 */
export function validateProtocolVersion(version: string): boolean {
  return (LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(version);
}

/**
 * Store key for a stateless (2026-07-28) request's per-principal services.
 *
 * The modern era has no `Mcp-Session-Id`, so the services that hold an
 * authenticated API client are keyed on who the caller is: a domain-separated
 * hash of the credential fingerprint. The key never travels on the wire, and
 * it cannot collide with a legacy session id, which is exactly 64 hex chars
 * (`isValidSessionId` rejects this shape). `undefined` (`none` mode, no
 * credential to fingerprint) maps to one shared anonymous principal.
 */
export function principalSessionKey(credentialFingerprint: string | undefined): string {
  if (!credentialFingerprint) return "principal-anonymous";
  const digest = createHash("sha256")
    .update(`cesteral-principal-v1:${credentialFingerprint}`)
    .digest("hex");
  return `principal-${digest.slice(0, 32)}`;
}

// ---------------------------------------------------------------------------
// CORS origin resolution
// ---------------------------------------------------------------------------

export function buildAllowedOrigins(
  allowedOriginsConfig: string | undefined,
  nodeEnv: string,
  logger: Logger
): string | string[] {
  if (allowedOriginsConfig) {
    const origins = allowedOriginsConfig
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean);
    logger.info({ origins }, "CORS configured with explicit origins");
    return origins;
  }
  if (nodeEnv === "production") {
    logger.warn(
      "No MCP_ALLOWED_ORIGINS configured in production — CORS will reject all cross-origin requests. " +
        "Set MCP_ALLOWED_ORIGINS to a comma-separated list of allowed origins."
    );
    return [];
  }
  return "*";
}

// ---------------------------------------------------------------------------
// DNS-rebinding protection (Host / Origin validation)
// ---------------------------------------------------------------------------
//
// The MCP Streamable HTTP transport spec's security warning: a server MUST
// validate Origin, and a locally running server SHOULD bind only to localhost.
// Binding 127.0.0.1 alone does not stop DNS rebinding — the attacker's page
// resolves its own hostname to 127.0.0.1, so the browser's request arrives on
// the loopback socket carrying `Host: evil.example` and `Origin:
// http://evil.example`. Only the headers tell the two apart.
//
// Posture (see `createDnsRebindingPolicy`):
//   - `MCP_ALLOWED_HOSTS` set → Host must match it, whatever the bind address.
//   - loopback bind, no allow-list → Host must be a loopback name, and an
//     Origin, when present and `MCP_ALLOWED_ORIGINS` is unset, must be a
//     loopback origin. This is the self-host default (`getDefaultHost()` is
//     127.0.0.1 outside production), and it is what the SDK's own
//     `createMcpExpressApp` does for a localhost host.
//   - any other bind (hosted Cloud Run binds 0.0.0.0) with no allow-list →
//     Host is not checked, exactly as before. Cloud Run is reached through its
//     own run.app / custom-domain hostnames, which a default cannot know.

/** Hostnames (lower-cased, IPv6 bracketed) that name the loopback interface. */
function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h === "[::1]") return true;
  return /^127(?:\.\d{1,3}){3}$/.test(h);
}

/** Whether the address the server binds to is loopback-only. */
export function isLoopbackBindHost(bindHost: string): boolean {
  const h = bindHost.trim().toLowerCase();
  if (h === "::1" || h === "[::1]" || h === "::ffff:127.0.0.1") return true;
  return isLoopbackHostname(h);
}

// A Host header is `hostname[:port]` or `[ipv6][:port]` — nothing else. Parsing
// it with `new URL` would accept `evil.example@localhost` (userinfo) as
// hostname `localhost`, so anything outside this grammar is rejected outright.
const HOST_HEADER_PATTERN = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

/** Split a Host header into lower-cased `{ host, hostname }`; undefined if malformed. */
function parseHostHeader(value: string): { host: string; hostname: string } | undefined {
  const host = value.trim().toLowerCase();
  if (!HOST_HEADER_PATTERN.test(host)) return undefined;
  const hostname = host.startsWith("[")
    ? host.slice(0, host.indexOf("]") + 1)
    : host.replace(/:\d+$/, "");
  return { host, hostname };
}

/**
 * Parse `MCP_ALLOWED_HOSTS` (comma-separated). An entry with a port
 * (`mcp.example.com:8443`) must match the Host header exactly; an entry without
 * one (`mcp.example.com`, `[::1]`) matches that hostname on any port — the
 * port-agnostic rule of the SDK's `hostHeaderValidation`. Returns undefined
 * when unset or empty, so an empty value cannot silently reject everything.
 */
export function parseAllowedHosts(config: string | undefined): string[] | undefined {
  if (!config) return undefined;
  const hosts = config
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return hosts.length > 0 ? hosts : undefined;
}

export type DnsRebindingMode = "allowed-hosts" | "loopback" | "off";

export interface DnsRebindingPolicy {
  /** Which Host rule applies: an explicit allow-list, loopback-only, or none. */
  mode: DnsRebindingMode;
  /** Null when the request may proceed, otherwise which header failed. */
  check(headers: { host?: string; origin?: string }): "host" | "origin" | null;
}

/**
 * Build the Host/Origin policy for `/mcp` from the bind address and the two
 * allow-lists. `allowedOrigin` is `buildAllowedOrigins`' result, so an explicit
 * `MCP_ALLOWED_ORIGINS` (or production's empty list) keeps its existing
 * meaning; only the `"*"` (unset, non-production) case gains a loopback rule.
 */
export function createDnsRebindingPolicy(opts: {
  bindHost: string;
  allowedHosts: string[] | undefined;
  allowedOrigin: string | string[];
}): DnsRebindingPolicy {
  const loopback = isLoopbackBindHost(opts.bindHost);
  const allowedHosts = opts.allowedHosts;
  const mode: DnsRebindingMode = allowedHosts ? "allowed-hosts" : loopback ? "loopback" : "off";

  const hostAllowed = (raw: string | undefined): boolean => {
    if (mode === "off") return true;
    const parsed = raw ? parseHostHeader(raw) : undefined;
    if (!parsed) return false;
    if (allowedHosts) {
      return allowedHosts.includes(parsed.host) || allowedHosts.includes(parsed.hostname);
    }
    return isLoopbackHostname(parsed.hostname);
  };

  const originAllowed = (origin: string | undefined): boolean => {
    if (!origin) return true; // non-browser clients send none
    if (opts.allowedOrigin !== "*") {
      return Array.isArray(opts.allowedOrigin) && opts.allowedOrigin.includes(origin);
    }
    if (!loopback) return true;
    // Loopback bind, no origin allow-list: only a loopback page may call.
    // `Origin: null` (file://, sandboxed iframes) fails to parse and is refused.
    try {
      const url = new URL(origin);
      return (
        (url.protocol === "http:" || url.protocol === "https:") && isLoopbackHostname(url.hostname)
      );
    } catch {
      return false;
    }
  };

  return {
    mode,
    check({ host, origin }) {
      if (!hostAllowed(host)) return "host";
      if (!originAllowed(origin)) return "origin";
      return null;
    },
  };
}

// ---------------------------------------------------------------------------
// Headers extraction
// ---------------------------------------------------------------------------

export function extractHeadersMap(rawHeaders: Headers): Record<string, string> {
  return Object.fromEntries([...rawHeaders.entries()].map(([k, v]) => [k, v]));
}

/**
 * Extract a single header value from a headers record, handling case-insensitive
 * lookup and array values. Shared across all platform auth adapters.
 */
export function extractHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0];
  return value;
}

// ---------------------------------------------------------------------------
// RFC 9728 OAuth Protected Resource Metadata
// ---------------------------------------------------------------------------

const PROTECTED_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";

/**
 * Authorization servers this resource trusts, from `MCP_AUTHORIZATION_SERVERS`
 * (comma-separated issuer URLs). Entries that are not absolute https URLs are
 * dropped (http is tolerated for localhost only) — a malformed issuer in the
 * metadata document would send clients somewhere nobody intended.
 */
export function parseAuthorizationServers(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => {
      try {
        const url = new URL(entry);
        if (url.protocol === "https:") return true;
        return (
          url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")
        );
      } catch {
        return false;
      }
    });
}

/**
 * RFC 9728 §3.3: the metadata URL is the resource's origin plus the well-known
 * path. `MCP_RESOURCE_URI` wins when it is an absolute URL (it is what the
 * token audience is checked against); otherwise the request's own origin.
 */
function protectedResourceMetadataUrl(requestUrl: string): string | undefined {
  for (const candidate of [process.env.MCP_RESOURCE_URI, requestUrl]) {
    if (!candidate) continue;
    try {
      return new URL(PROTECTED_RESOURCE_METADATA_PATH, new URL(candidate).origin).href;
    } catch {
      // not an absolute URL (e.g. the "cesteral-services" audience default)
    }
  }
  return undefined;
}

/** Modes whose credential is an `Authorization: Bearer` JWT and that serve RFC 9728 metadata. */
export function servesProtectedResourceMetadata(authMode: string): boolean {
  return authMode === "jwt" || authMode === "oauth";
}

export function oauthProtectedResourceBody(
  authMode: string,
  requestUrl: string
): { body: Record<string, unknown>; status: number } {
  if (servesProtectedResourceMetadata(authMode)) {
    const resourceUri =
      process.env.MCP_RESOURCE_URI || requestUrl.replace(PROTECTED_RESOURCE_METADATA_PATH, "");

    const body: Record<string, unknown> = {
      resource: resourceUri,
      bearer_methods_supported: ["header"],
      scopes_supported: [...SUPPORTED_SCOPES],
    };

    // MCP authorization (2025-06-18 onward) requires `authorization_servers`
    // in this document: it is how a client finds where to obtain a token.
    // Without MCP_AUTHORIZATION_SERVERS it is omitted rather than invented,
    // and `warnIfProtectedResourceMetadataIncomplete` flags it at startup
    // (#246).
    const authorizationServers = parseAuthorizationServers(process.env.MCP_AUTHORIZATION_SERVERS);
    // In oauth mode the verified issuer is itself the authorization server
    // clients must use, so it is the default when none is listed explicitly.
    if (authMode === "oauth" && authorizationServers.length === 0) {
      authorizationServers.push(...parseAuthorizationServers(process.env.MCP_OAUTH_ISSUER));
    }
    if (authorizationServers.length > 0) {
      body.authorization_servers = authorizationServers;
    }

    if (process.env.MCP_RESOURCE_DOCS_URI) {
      body.resource_documentation = process.env.MCP_RESOURCE_DOCS_URI;
    }

    return { body, status: 200 };
  }
  return {
    body: { error: "OAuth not configured on this server" },
    status: 404,
  };
}

/**
 * Log once at startup when jwt mode serves a Protected Resource Metadata
 * document that names no authorization server — spec-compliant clients can
 * then find no way to obtain a token (#246).
 */
export function warnIfProtectedResourceMetadataIncomplete(authMode: string, logger: Logger): void {
  if (authMode !== "jwt") return;
  if (parseAuthorizationServers(process.env.MCP_AUTHORIZATION_SERVERS).length > 0) return;
  logger.warn(
    { event: "oauth_prm_incomplete" },
    "MCP_AUTH_MODE=jwt but MCP_AUTHORIZATION_SERVERS is unset or invalid: " +
      "/.well-known/oauth-protected-resource names no authorization server, so " +
      "MCP OAuth clients cannot discover where to obtain a token. Tokens must be issued out of band."
  );
}

/**
 * RFC 6750 §3 challenge for a 401 from `/mcp`, or `undefined` for modes whose
 * credential is not an `Authorization: Bearer` token (the *-headers and
 * ttd-token modes carry platform credentials in custom headers, so a Bearer
 * challenge would misdirect the client).
 *
 * In jwt mode the challenge carries `resource_metadata` (RFC 9728 §5.1), which
 * MCP clients use in preference to probing the well-known URL.
 */
export function wwwAuthenticateChallenge(authMode: string, requestUrl: string): string | undefined {
  if (servesProtectedResourceMetadata(authMode)) {
    const metadataUrl = protectedResourceMetadataUrl(requestUrl);
    return metadataUrl
      ? `Bearer realm="mcp", resource_metadata="${metadataUrl}"`
      : `Bearer realm="mcp"`;
  }
  if (authMode.endsWith("-bearer")) {
    return `Bearer realm="mcp"`;
  }
  return undefined;
}

/**
 * RFC 6750 §3.1 challenge for a 403 `insufficient_scope` (SEP-2350 step-up):
 * names the scope the call needs so a client can re-authorize for it. Carries
 * `resource_metadata` (RFC 9728 §5.1) when the metadata URL is known.
 */
export function insufficientScopeChallenge(requiredScope: string, requestUrl: string): string {
  const metadataUrl = protectedResourceMetadataUrl(requestUrl);
  return (
    `Bearer error="insufficient_scope", scope="${requiredScope}"` +
    (metadataUrl ? `, resource_metadata="${metadataUrl}"` : "")
  );
}

// ---------------------------------------------------------------------------
// Session reuse validation
// ---------------------------------------------------------------------------

/** Maximum age of full credential verification, independent of idle timeout. */
export const SESSION_REVALIDATION_MAX_AGE_MS = 5 * 60 * 1000;

interface SessionFingerprintStore {
  // A custom store without timestamps is revalidated on every reuse.
  getValidatedAt?(sessionId: string): number | undefined;
  setValidatedAt?(sessionId: string, timestamp: number): void;
  validateFingerprint(sessionId: string, fingerprint: string): boolean;
  getFingerprint(sessionId: string): string | undefined;
  /**
   * Presence check for the session's services. Lets reuse validation tell a
   * live in-store session apart from an absent session, so the fail-closed guard below only
   * fires for sessions that actually hold credentials.
   */
  get(sessionId: string): unknown;
  // Both are needed to take a widened token; a custom store without them
  // refuses every changed credential.
  getAuthContext?(sessionId: string): SessionAuthContext | undefined;
  rebindSession?(sessionId: string, authContext: SessionAuthContext): void;
}

export interface SessionReuseResult {
  valid: boolean;
  /** The session was rebound to this request's token, which only adds permissions. */
  widened?: boolean;
  reason?: string;
  authResult?: AuthResult;
  storedFingerprint?: string;
  requestFingerprint?: string;
}

/**
 * Rebind a held session to a changed credential that keeps every permission the
 * session has, for the same principal (see `auth/session-widening.ts`), after
 * verifying that credential in full. Returns the verification on success.
 *
 * Tool handlers read the stored context when they run, so a request already in
 * flight on the older token sees the wider advertiser list from this point. It
 * is the same principal, who has just proved they hold it; scopes are checked
 * against each request's own token.
 */
async function takeWidenedCredential(
  authStrategy: AuthStrategy,
  sessionServiceStore: SessionFingerprintStore,
  headers: Record<string, string>,
  sessionId: string,
  requestFingerprint: string,
  verified: AuthResult | undefined
): Promise<AuthResult | undefined> {
  if (!sessionServiceStore.getAuthContext || !sessionServiceStore.rebindSession) return undefined;
  let next: AuthResult;
  try {
    next = verified ?? (await authStrategy.verify(headers));
  } catch {
    return undefined;
  }
  if (next.credentialFingerprint !== requestFingerprint) return undefined;

  // Read after the await and rebind with none in between: a concurrent request
  // may have rebound or deleted the session in the meantime.
  const previous = sessionServiceStore.getAuthContext(sessionId);
  if (!previous || !keepsSessionAuthorization(previous, next)) return undefined;
  sessionServiceStore.rebindSession(sessionId, {
    authInfo: next.authInfo,
    credentialFingerprint: requestFingerprint,
    allowedAdvertisers: next.allowedAdvertisers,
    accountUnbound: next.accountUnbound,
  });
  sessionServiceStore.setValidatedAt?.(sessionId, Date.now());
  return next;
}

/**
 * Validate that a reused session belongs to the same credential holder.
 * Uses fingerprints between full verifications, with a non-sliding five-minute age.
 */
export async function validateSessionReuse(
  authStrategy: AuthStrategy,
  sessionServiceStore: SessionFingerprintStore,
  headers: Record<string, string>,
  sessionId: string
): Promise<SessionReuseResult> {
  let authResult: AuthResult | undefined;
  let requestFingerprint: string | undefined;

  try {
    if (authStrategy.getCredentialFingerprint) {
      requestFingerprint = await authStrategy.getCredentialFingerprint(headers);
    }
  } catch (error: any) {
    return {
      valid: false,
      reason: `Authentication failed on session reuse: ${error?.message ?? "unknown error"}`,
    };
  }

  if (!requestFingerprint) {
    try {
      authResult = await authStrategy.verify(headers);
      requestFingerprint = authResult.credentialFingerprint;
    } catch (error: any) {
      return {
        valid: false,
        reason: `Authentication failed on session reuse: ${error?.message ?? "unknown error"}`,
      };
    }
  }

  if (
    requestFingerprint &&
    !sessionServiceStore.validateFingerprint(sessionId, requestFingerprint)
  ) {
    const storedFingerprint = sessionServiceStore.getFingerprint(sessionId);
    const widened = await takeWidenedCredential(
      authStrategy,
      sessionServiceStore,
      headers,
      sessionId,
      requestFingerprint,
      authResult
    );
    if (widened) {
      return {
        valid: true,
        widened: true,
        authResult: widened,
        storedFingerprint,
        requestFingerprint,
      };
    }
    return {
      valid: false,
      reason: "Credential fingerprint mismatch — possible session hijacking attempt",
      storedFingerprint,
      requestFingerprint,
    };
  }

  // Fail closed on an unbound live session. `validateFingerprint` returns true
  // when no fingerprint is stored — legitimate for `none`-mode / stdio sessions
  // that never produce one (there, the caller has no fingerprint either). But if
  // the caller DID present fingerprintable credentials (`requestFingerprint` is
  // set) while the session already holds services yet has no stored fingerprint,
  // that session was created without credential binding. Allowing reuse would let
  // any credentialed caller ride another holder's session (defeating the binding
  // the fingerprint exists to enforce). Reject. Absent sessions and genuine `none` mode (no request
  // fingerprint) are unaffected by this binding check.
  if (
    requestFingerprint &&
    sessionServiceStore.get(sessionId) !== undefined &&
    sessionServiceStore.getFingerprint(sessionId) === undefined
  ) {
    return {
      valid: false,
      reason: "Session is not credential-bound — refusing credentialed reuse",
      requestFingerprint,
    };
  }

  const now = Date.now();
  const validatedAt = sessionServiceStore.getValidatedAt?.(sessionId);
  if (
    !authResult &&
    sessionServiceStore.get(sessionId) !== undefined &&
    (validatedAt === undefined ||
      now < validatedAt ||
      now - validatedAt >= SESSION_REVALIDATION_MAX_AGE_MS)
  ) {
    try {
      authResult = await authStrategy.verify(headers);
      // Recheck the verified fingerprint as well as the lightweight extraction.
      // A credentialed session cannot accept a verification that drops its binding.
      if (authResult.credentialFingerprint !== requestFingerprint) {
        return {
          valid: false,
          reason: "Verified credential fingerprint mismatch",
          requestFingerprint,
        };
      }
    } catch (error: unknown) {
      return {
        valid: false,
        reason: `Authentication failed on session revalidation: ${error instanceof Error ? error.message : "unknown error"}`,
      };
    }
  }
  if (authResult) sessionServiceStore.setValidatedAt?.(sessionId, now);

  return {
    valid: true,
    authResult,
    requestFingerprint,
  };
}

// ---------------------------------------------------------------------------
// Session Manager
// ---------------------------------------------------------------------------

/**
 * Minimal interface that SessionServiceStore must satisfy for the
 * SessionManager to clean up session services on timeout/shutdown.
 */
export interface SessionServiceStoreLike {
  delete(sessionId: string): void;
  readonly size: number;
}

interface SessionManagerOptions {
  onBeforeCleanup?: (sessionId: string) => Promise<void>;
  /**
   * Optional logger. When provided, best-effort cleanup failures
   * (`onBeforeCleanup` and `server.close()`) are logged at `warn` instead of
   * being silently swallowed — so a persistent cleanup failure (e.g. a leaking
   * spill bucket) is observable rather than invisible until cost/orphans show
   * up. Cleanup still never throws regardless of whether a logger is set.
   */
  logger?: Logger;
}

/**
 * Manages MCP server instances and session lifecycle:
 * - Tracks session creation timestamps for timeout sweeps
 * - Caches MCP server instances per session
 * - Provides cleanup, sweep, and shutdown helpers
 */
export class SessionManager<TMcpServer extends { close(): Promise<void> }> {
  readonly sessionCreatedAt = new Map<string, number>();
  readonly sessionLastActivity = new Map<string, number>();
  readonly sessionServers = new Map<string, TMcpServer>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly sessionServiceStore: SessionServiceStoreLike,
    private readonly options?: SessionManagerOptions
  ) {}

  trackSession(sessionId: string): void {
    const now = Date.now();
    this.sessionCreatedAt.set(sessionId, now);
    this.sessionLastActivity.set(sessionId, now);
  }

  /**
   * Update the last-activity timestamp for a session.
   * Call this on every inbound request to extend the idle timeout.
   */
  touchSession(sessionId: string): void {
    if (this.sessionCreatedAt.has(sessionId)) {
      this.sessionLastActivity.set(sessionId, Date.now());
    }
  }

  getServer(sessionId: string): TMcpServer | undefined {
    return this.sessionServers.get(sessionId);
  }

  setServer(sessionId: string, server: TMcpServer): void {
    this.sessionServers.set(sessionId, server);
  }

  async cleanupSession(sessionId: string): Promise<void> {
    if (this.options?.onBeforeCleanup) {
      await this.options.onBeforeCleanup(sessionId).catch((err) => {
        this.options?.logger?.warn(
          { err, sessionId },
          "onBeforeCleanup hook failed during session cleanup (continuing)"
        );
      });
    }

    await this.detachSession(sessionId);
    this.sessionServiceStore.delete(sessionId);
  }

  /**
   * Remove transport-side session state (cached MCP server, timestamps)
   * WITHOUT touching the service store. This is the half of cleanup that a
   * store-initiated delete needs: when something deletes a session directly
   * from the SessionServiceStore (e.g. a tool handler dropping a session whose
   * refresh token was rejected upstream), the transport must forget the id too
   * so the next request gets 404 and the client re-initializes. Idempotent.
   */
  async detachSession(sessionId: string): Promise<void> {
    const cachedServer = this.sessionServers.get(sessionId);
    if (cachedServer) {
      this.sessionServers.delete(sessionId);
      await cachedServer.close().catch((err) => {
        this.options?.logger?.warn(
          { err, sessionId },
          "MCP server close failed during session cleanup (continuing)"
        );
      });
    }
    this.sessionCreatedAt.delete(sessionId);
    this.sessionLastActivity.delete(sessionId);
  }

  startSweep(timeoutMs: number, logger: Logger): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = setInterval(() => {
      const now = Date.now();
      const sessionIds = Array.from(this.sessionCreatedAt.keys());
      for (const sessionId of sessionIds) {
        const lastActivity = this.sessionLastActivity.get(sessionId) ?? 0;
        const idleMs = now - lastActivity;
        if (idleMs > timeoutMs) {
          logger.info({ sessionId, idleMs }, "Session timed out (idle) — cleaning up");
          this.cleanupSession(sessionId).catch((err) => {
            logger.warn({ err, sessionId }, "Idle session cleanup failed");
          });
        }
      }
    }, 60_000);
    this.sweepTimer.unref();
  }

  async shutdown(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }

    if (this.options?.onBeforeCleanup) {
      const sessionIds = new Set<string>([
        ...this.sessionCreatedAt.keys(),
        ...this.sessionServers.keys(),
      ]);
      for (const sessionId of sessionIds) {
        await this.options.onBeforeCleanup(sessionId).catch((err) => {
          this.options?.logger?.warn(
            { err, sessionId },
            "onBeforeCleanup hook failed during shutdown (continuing)"
          );
        });
      }
    }

    for (const [sessionId, cachedServer] of this.sessionServers) {
      await cachedServer.close().catch((err) => {
        this.options?.logger?.warn(
          { err, sessionId },
          "MCP server close failed during shutdown (continuing)"
        );
      });
    }
    this.sessionServers.clear();
    this.sessionCreatedAt.clear();
    this.sessionLastActivity.clear();
  }
}

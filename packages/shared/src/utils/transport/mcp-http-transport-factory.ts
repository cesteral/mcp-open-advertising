// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Shared MCP HTTP Transport Factory
 *
 * Eliminates ~380 lines of duplicated transport boilerplate across the 5 MCP
 * servers. Each server provides a small configuration object with
 * platform-specific hooks (auth strategy, CORS headers, session creation).
 */

import { readFileSync } from "fs";
import { AsyncLocalStorage } from "node:async_hooks";

import {
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  isLegacyRequest,
  type McpServer,
} from "@modelcontextprotocol/server";
import { type ServerType, serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import type { Logger } from "pino";
import {
  UNTRUSTED_CONTENT_DECLARATION,
  type UntrustedPathReporting,
} from "../mcp/untrusted-content.js";
import {
  ALLOWED_ACCOUNTS_HEADER,
  ACCOUNT_SELECTION_DECLARATION,
  headerDefersToMeta,
  parseAllowedAccountsHeader,
} from "../mcp/assert-account-scope.js";
import { runInServingEra } from "../mcp/serving-era.js";
import { buildOperationalEnvelope, type TerminalOperation } from "./operational-envelope.js";
import type { WriteDurationInput } from "./write-duration.js";
import { resolveInteractionLogMode } from "../observability/interaction-logger.js";
import type { RateLimiter } from "../http/rate-limiter.js";

import {
  createRequestContext,
  runWithRequestContext,
  extractRequestId,
} from "../observability/request-context.js";
import { registerActiveSessionsGauge, recordAuthValidation } from "../observability/metrics.js";
import {
  isValidSessionId,
  generateSessionId,
  validateProtocolVersion,
  SUPPORTED_PROTOCOL_VERSIONS,
  buildAllowedOrigins,
  createDnsRebindingPolicy,
  parseAllowedHosts,
  extractHeadersMap,
  validateSessionReuse,
  oauthProtectedResourceBody,
  warnIfProtectedResourceMetadataIncomplete,
  wwwAuthenticateChallenge,
  insufficientScopeChallenge,
  servesProtectedResourceMetadata,
  SessionManager,
  principalSessionKey,
} from "./mcp-transport-helpers.js";
import { JsonRpcErrorCode, isAuthSettingError } from "../mcp-errors.js";
import type { AuthStrategy, AuthResult, SessionAuthContext } from "../../auth/auth-strategy.js";
import type { SessionServiceStoreLike } from "./mcp-transport-helpers.js";
import {
  HEADER_MISMATCH_CODE,
  findStandardHeaderMismatch,
  readStandardHeaders,
} from "./standard-headers.js";
import {
  SUPPORTED_SCOPES,
  scopeEnforcementApplies,
  scopeRequiredForToolName,
  scopeSatisfies,
  SCOPE_READ,
} from "../../auth/tool-scopes.js";
import { buildDeploymentIdentity } from "./deployment-identity.js";
import {
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_V1_PATH,
  buildServerCardV1,
  ifNoneMatchHits,
  mcpUrlFromRequest,
  serverCardEtag,
} from "./server-card-v1.js";
import { REGISTRY_DATA } from "./registry-data.generated.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * The SDK's web-standard Streamable HTTP transport, bound to a session id this
 * factory minted (#242: replaces `@hono/mcp`'s transport, which pinned SDK v1).
 */
class McpSessionTransport extends WebStandardStreamableHTTPServerTransport {
  constructor(sessionId: string) {
    super({ sessionIdGenerator: () => sessionId });
    this.sessionId = sessionId;
  }
}

/**
 * Session ownership is decided above the transport: the factory authenticates
 * requests, checks credential fingerprints, and rejects unknown session ids.
 * A held session can need a fresh transport after a request error. That new
 * transport did not see initialize, so its SDK session check must be skipped.
 *
 * `validateSession` is private in the SDK typings, so replace it on the
 * prototype and fail at load if the SDK changes this internal method.
 */
const transportProto = McpSessionTransport.prototype as unknown as {
  validateSession?: unknown;
};
if (typeof transportProto.validateSession !== "function") {
  throw new Error(
    "WebStandardStreamableHTTPServerTransport no longer has validateSession(); " +
      "the held-session validation override in mcp-http-transport-factory.ts needs updating"
  );
}
transportProto.validateSession = function validateSessionSkipped(): undefined {
  return undefined;
};

/** Request body cap, shared by Hono's limit and the SDK handler's own reader. */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

/** A transport-level rejection to send on the modern path. */
interface ModernRejection {
  status: 400 | 401 | 403 | 413 | 503;
  code: number;
  message: string;
  data?: Record<string, unknown>;
}

type HonoBindings = {
  incoming: import("http").IncomingMessage;
  outgoing: import("http").ServerResponse;
};

/**
 * SEP-2243 standard request headers. A browser client sends them on every
 * modern-era POST, so they must pass CORS preflight on every server without
 * each package listing them.
 */
export const STANDARD_MCP_REQUEST_HEADERS = ["Mcp-Method", "Mcp-Name", "MCP-Protocol-Version"];

export function withStandardMcpHeaders(headers: string[]): string[] {
  const seen = new Set(headers.map((h) => h.toLowerCase()));
  return [...headers, ...STANDARD_MCP_REQUEST_HEADERS.filter((h) => !seen.has(h.toLowerCase()))];
}

export interface McpHttpServer {
  server: ServerType;
  shutdown: () => Promise<void>;
}

/**
 * Minimal interface that the session service store must satisfy.
 * Matches SessionServiceStore from session-store.ts.
 */
export interface TransportSessionStore extends SessionServiceStoreLike {
  get(sessionId: string): unknown;
  set(sessionId: string, services: unknown, fingerprint?: string): void;
  setAuthContext(sessionId: string, ctx: SessionAuthContext): void;
  getFingerprint(sessionId: string): string | undefined;
  getValidatedAt?(sessionId: string): number | undefined;
  setValidatedAt?(sessionId: string, timestamp: number): void;
  validateFingerprint(sessionId: string, fingerprint: string): boolean;
  /** With `rebindSession`, lets a session take a token that only adds permissions. */
  getAuthContext?(sessionId: string): SessionAuthContext | undefined;
  rebindSession?(sessionId: string, ctx: SessionAuthContext): void;
  isFull(): boolean;
  /** Present on the real SessionServiceStore; optional so test fakes stay small. */
  onDelete?(hook: (sessionId: string) => void | Promise<void>): () => void;
}

/**
 * Result of the platform-specific session creation callback.
 */
export interface SessionCreationResult {
  /** The session services object to store. */
  services: unknown;
  /** HTTP error to return if session creation fails — omit on success. */
  error?: { message: string; status: 400 | 401 };
}

/**
 * Server-card metadata served at `/.well-known/mcp/server-card.json`.
 * This card predates the final SEP-2127 and does not follow it. SEP-2127
 * (MCP Server Cards, Extensions Track) is Final; its wire format lives in
 * modelcontextprotocol/ext-server-card: a `$schema` of
 * `https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json`,
 * camelCase fields (`remotes[].supportedProtocolVersions`, `websiteUrl`),
 * no capabilities, vendor data under namespaced `_meta`, served at
 * `<streamable-http-url>/server-card` and found through
 * `/.well-known/ai-catalog.json`. The fleet serves that v1 card at
 * `/mcp/server-card` (server-card-v1.ts). This document stays beside it as a
 * Cesteral discovery card, with a dated `schema_version`, because it carries
 * the `deployment`, `operational` and `untrusted_content` blocks that v1 has
 * no field for.
 *
 * Fields without obvious defaults (description, platform, supportedAuthModes)
 * must be supplied by each server. The factory fills in name, version,
 * transports, current auth mode, and protocol versions.
 */
export interface ServerCardExtras {
  /** One-line description of what the server does. */
  description: string;
  /** Ad platform / vendor the server fronts (e.g. "The Trade Desk"). */
  platform: string;
  /** Auth modes the server build supports (e.g. ["ttd-token", "jwt", "none"]). */
  supportedAuthModes: string[];
  /** Optional human title, defaults to "{platformDisplayName} MCP Server". */
  title?: string;
  /** Optional vendor, defaults to "Cesteral". */
  vendor?: string;
  /** Optional documentation URL. */
  documentationUrl?: string;
  /** Capabilities advertised. Defaults: tools=true, prompts=true, resources=true, elicitation=true. */
  capabilities?: {
    tools?: boolean;
    prompts?: boolean;
    resources?: boolean;
    elicitation?: boolean;
  };
  /**
   * Operations on this platform that cannot be undone through this server
   * (#201). Sourced from `registry.json` via `buildServerCardExtras`, because
   * irreversibility is a per-platform fact that no local code states: DV360's
   * delete is a hard delete AND its archive is irreversible, while Amazon DSP
   * has no hard delete at all.
   *
   * This is the only hand-authored value in the operational block, so it is the
   * only one that can drift — `terminal-operations.test.ts` ratchets it against
   * the `cesteral` annotations rather than trusting it.
   */
  terminalOperations?: TerminalOperation[];
  /**
   * Whether this server reports, per result, where platform text sits (#204
   * Tier 2). Sourced from `registry.json` via `buildServerCardExtras` and
   * ratcheted against the live `tools/list` by
   * `scripts/lib/untrusted-declarations.test.mjs`, so it cannot claim
   * `per-response` while a tool is undeclared. Defaults to `unsupported`.
   */
  untrustedPathReporting?: UntrustedPathReporting;
}

/**
 * Configuration for the shared transport factory.
 * Each MCP server provides these platform-specific hooks.
 */
export interface TransportFactoryConfig {
  /** The auth strategy instance for this server. */
  authStrategy: AuthStrategy;
  /** CORS allow headers specific to this platform. */
  corsAllowHeaders: string[];
  /** Auth error hint shown when authentication fails. */
  authErrorHint: string;
  /** The session service store for this server. */
  sessionServiceStore: TransportSessionStore;
  /**
   * Rate limiter instance. Available for session creation, and read by the
   * server card so the published limit is the one actually enforced (#201).
   */
  rateLimiter?: RateLimiter;
  /**
   * This server's HTTP retry posture, for the server card's operational block.
   *
   * Pass the SAME values the platform HTTP client uses — its `RetryConfig.maxRetries`
   * and its `isRetryable` override if it has one — so the card describes the
   * client a caller will actually meet. The factory probes these rather than
   * transcribing them; see `describeRetryPolicy`. Omit only for a server with no
   * shared-retry HTTP client, which falls back to the documented defaults.
   */
  retryDescriptor?: {
    maxRetries?: number;
    isRetryable?: (status: number, errorBody: string) => boolean;
    /** True when the client supplies `isPlatformThrottle` (a POST re-sent after a confirmed 429). */
    confirmsPlatformThrottle?: boolean;
    /** Set false for a server that does not route through `executeWithRetry`. */
    usesSharedRetryLayer?: boolean;
  };
  /**
   * The inputs to `operational.writeDuration`: pass the SAME `RetryConfig` the
   * platform HTTP client uses, so the published worst-case write duration is
   * derived from it (cesteral-governance-layer#3689). Omit it and the card
   * publishes `worstCaseMs: null` rather than a guess; a server with no write
   * tool passes `unboundedReason` instead.
   */
  writeDuration?: Omit<WriteDurationInput, "rateLimiter">;
  /**
   * Create session services from the auth result.
   * Called when a new session is created. Must call sessionServiceStore.set() internally.
   * Return { error } to reject the connection, or { services } on success.
   */
  createSessionForAuth: (
    authResult: AuthResult,
    sessionId: string,
    config: TransportFactoryAppConfig,
    logger: Logger
  ) => Promise<SessionCreationResult>;
  /**
   * Create the MCP server instance for a session.
   */
  createMcpServer: (
    logger: Logger,
    sessionId: string,
    gcsBucket?: string
  ) => Promise<McpServerLike>;
  /** Absolute path to the server's package.json (for version in /health). */
  packageJsonPath: string;
  /**
   * Extra fields merged into the /health payload on every request. Use for
   * operator-facing signals that alerting can scrape — e.g. the age of an
   * env-configured refresh token approaching a platform-imposed lifetime.
   * Must be cheap and must not throw.
   */
  healthExtras?: () => Record<string, unknown>;
  /** Server-card metadata served at `/.well-known/mcp/server-card.json`. */
  serverCard?: ServerCardExtras;
}

/** Minimal MCP server interface required by the factory. */
interface McpServerLike {
  connect(transport: WebStandardStreamableHTTPServerTransport): Promise<void>;
  close(): Promise<void>;
}

/** Minimal app config shape used by the factory. */
export interface TransportFactoryAppConfig {
  serviceName: string;
  nodeEnv: string;
  port: number;
  host: string;
  mcpAuthMode: string;
  mcpAuthSecretKey?: string;
  mcpAllowedOrigins?: string;
  /** Comma-separated Host allow-list (MCP_ALLOWED_HOSTS); enforced on /mcp when set. */
  mcpAllowedHosts?: string;
  mcpStatefulSessionTimeoutMs: number;
  gcsBucketName?: string;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createMcpHttpTransport(
  config: TransportFactoryAppConfig,
  logger: Logger,
  platformConfig: TransportFactoryConfig
): { app: Hono<{ Bindings: HonoBindings }>; shutdown: () => Promise<void> } {
  const app = new Hono<{ Bindings: HonoBindings }>();
  const sessionTransports = new Map<string, McpSessionTransport>();
  const { sessionServiceStore, authStrategy } = platformConfig;

  warnIfProtectedResourceMetadataIncomplete(config.mcpAuthMode, logger);

  // Every 401 from /mcp carries a WWW-Authenticate challenge where the auth
  // mode has one (RFC 6750 §3; RFC 9728 §5.1 `resource_metadata` in jwt mode),
  // so MCP clients can discover how to authenticate instead of parsing a
  // bespoke JSON body (#246).
  const unauthorized = (c: Context, body: Record<string, unknown>): Response => {
    const challenge = wwwAuthenticateChallenge(config.mcpAuthMode, c.req.url);
    if (challenge) c.header("WWW-Authenticate", challenge);
    return c.json(body, 401);
  };

  // A failed `verify` on the 2025 path: 400 for a missing or malformed
  // connection setting (an account id, a developer token: `authSettingError`),
  // 401 with a challenge for a missing or rejected credential (#445).
  const authFailure = (c: Context, error: unknown): Response => {
    const message = error instanceof Error ? error.message : "Authentication failed";
    if (isAuthSettingError(error)) {
      return c.json({ error: message, hint: platformConfig.authErrorHint }, 400);
    }
    return unauthorized(c, { error: message, hint: platformConfig.authErrorHint });
  };

  /** The same split on the 2026-07-28 path, as a JSON-RPC rejection. */
  const modernAuthFailure = (error: unknown): ModernRejection => {
    const message = error instanceof Error ? error.message : "Authentication failed";
    const setting = isAuthSettingError(error);
    return {
      status: setting ? 400 : 401,
      code: setting ? JsonRpcErrorCode.InvalidRequest : JsonRpcErrorCode.Unauthorized,
      message,
      data: { hint: platformConfig.authErrorHint },
    };
  };

  // Scope step-up (#246, SEP-2350): a scoped jwt token calling a tool its
  // scopes do not cover gets HTTP 403 + WWW-Authenticate, not an in-band tool
  // error, so a client can re-authorize for the named scope.
  const forbiddenScope = (c: Context, requiredScope: string): Response => {
    c.header("WWW-Authenticate", insufficientScopeChallenge(requiredScope, c.req.url));
    return c.json({ error: "insufficient_scope", scope: requiredScope }, 403);
  };

  /**
   * The scope a request is missing, or undefined. Looks only at `tools/call`
   * messages (single or batched); everything else needs no scope.
   */
  const missingScopeFor = async (c: Context): Promise<string | undefined> => {
    let messages: unknown;
    try {
      messages = JSON.parse(await c.req.raw.clone().text());
    } catch {
      return undefined; // malformed JSON: the transport answers with a parse error
    }
    const calls = (Array.isArray(messages) ? messages : [messages]).filter(
      (m): m is { method: string; params?: { name?: unknown } } =>
        typeof m === "object" && m !== null && (m as { method?: unknown }).method === "tools/call"
    );
    if (calls.length === 0) return undefined;

    // Re-verify this request's own token: a held session may predate a
    // narrower token, and scopes ride the token, not the session.
    let authInfo: AuthResult["authInfo"];
    try {
      authInfo = (await authStrategy.verify(extractHeadersMap(c.req.raw.headers))).authInfo;
    } catch {
      return undefined; // authentication failures are answered by the 401 paths
    }
    if (!scopeEnforcementApplies(authInfo)) return undefined;

    const granted = authInfo.scopes ?? [];
    let missing: string | undefined;
    for (const call of calls) {
      const name = typeof call.params?.name === "string" ? call.params.name : "";
      const required = scopeRequiredForToolName(name);
      if (scopeSatisfies(granted, required)) continue;
      // Report the strongest missing scope so one step-up covers the batch.
      if (missing === undefined || required !== SCOPE_READ) missing = required;
    }
    return missing;
  };

  // ---------------------------------------------------------------------
  // 2026-07-28 (stateless) serving (#243)
  // ---------------------------------------------------------------------
  // A request carrying the per-request `_meta` envelope is served by the SDK's
  // `createMcpHandler`, one MCP server instance per request, with no
  // `Mcp-Session-Id`. Everything else (initialize, 2025-era POSTs, session
  // GET/DELETE) stays on the sessionful path below. The split is
  // `isLegacyRequest`, the predicate the SDK itself routes on.
  //
  // The handler's factory takes the server this transport pre-built for the
  // request (authentication, services and the scope check all need it first).
  const modernSlot = new AsyncLocalStorage<{ server: McpServerLike }>();
  const modernHandler = createMcpHandler(
    () => {
      const slot = modernSlot.getStore();
      if (!slot) throw new Error("modern request reached the handler without a prepared server");
      return slot.server as unknown as McpServer;
    },
    { legacy: "reject", maxRequestBodySize: MAX_BODY_BYTES }
  );
  // Single-flight creation of a principal's services: two first requests from
  // one caller must not both build (and both authenticate) an upstream client.
  const principalCreations = new Map<string, Promise<ModernRejection | undefined>>();

  /** JSON-RPC id of the request body, for an error that answers it. Best effort. */
  const rpcIdOf = async (c: Context): Promise<string | number | null> => {
    try {
      const body = JSON.parse(await c.req.raw.clone().text());
      const id = (Array.isArray(body) ? body[0] : body)?.id;
      return typeof id === "string" || typeof id === "number" ? id : null;
    } catch {
      return null;
    }
  };

  /** Transport-level rejection on the modern path: a JSON-RPC error body, not ad-hoc JSON. */
  const modernRejection = async (
    c: Context,
    status: 400 | 401 | 403 | 413 | 503,
    code: number,
    message: string,
    data?: Record<string, unknown>
  ): Promise<Response> => {
    if (status === 401) {
      const challenge = wwwAuthenticateChallenge(config.mcpAuthMode, c.req.url);
      if (challenge) c.header("WWW-Authenticate", challenge);
    }
    return c.json(
      { jsonrpc: "2.0", id: await rpcIdOf(c), error: { code, message, ...(data ? { data } : {}) } },
      status
    );
  };

  /**
   * A rejection made before routing (DNS-rebinding 403, body-size 413): a
   * 2026-07-28 POST gets a JSON-RPC error body like every other modern
   * rejection; anything else keeps the plain `{ error }` body.
   */
  const rejectBeforeRouting = async (
    c: Context,
    status: 403 | 413,
    code: number,
    message: string
  ): Promise<Response> => {
    if (c.req.method === "POST") {
      let modern = false;
      if (status === 413) {
        // The body is over the limit and already partly consumed, so it cannot
        // be classified. SEP-2243 headers say it: a modern client sends
        // `Mcp-Method`, and a 2025 client never sends a 2026 protocol version.
        const version = c.req.header("mcp-protocol-version");
        modern =
          c.req.header("mcp-method") !== undefined ||
          (version !== undefined && !validateProtocolVersion(version));
      } else {
        try {
          modern = !(await isLegacyRequest(c.req.raw, undefined, {
            maxRequestBodySize: MAX_BODY_BYTES,
          }));
        } catch {
          // An unreadable body is not a modern claim.
        }
      }
      if (modern) return modernRejection(c, status, code, message);
    }
    return c.json({ error: message }, status);
  };

  /**
   * Resolve the calling principal's services (creating them on first sight) and
   * report a rejection to send, or undefined when the principal is ready.
   * `key` is the principal-derived store key, never a wire value.
   */
  const ensurePrincipal = async (
    headers: Record<string, string>,
    key: string,
    verified: AuthResult | undefined
  ): Promise<ModernRejection | undefined> => {
    if (sessionServiceStore.get(key) !== undefined) {
      // A fresh `verify` already proved this request; otherwise honour the
      // shared non-sliding revalidation age (#374) exactly as session reuse does.
      if (!verified) {
        const reuse = await validateSessionReuse(authStrategy, sessionServiceStore, headers, key);
        if (!reuse.valid) {
          logger
            .child({ component: "audit" })
            .warn(
              { event: "principal_revalidation_failed", principal: key },
              reuse.reason ?? "Principal revalidation failed"
            );
          return {
            status: 401,
            code: JsonRpcErrorCode.Unauthorized,
            message: "Credential validation failed",
          };
        }
      }
      sessions.touchSession(key);
      return undefined;
    }

    const pending = principalCreations.get(key);
    if (pending) return pending;
    const creation = (async (): Promise<ModernRejection | undefined> => {
      if (sessionServiceStore.isFull()) {
        logger.warn({ activeSessions: sessionServiceStore.size }, "Max principal capacity reached");
        return {
          status: 503,
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: "Server at capacity. Please try again later.",
        };
      }
      let authResult = verified;
      if (!authResult) {
        try {
          authResult = await authStrategy.verify(headers);
        } catch (error: unknown) {
          recordAuthValidation(config.mcpAuthMode, "failure");
          return modernAuthFailure(error);
        }
      }
      recordAuthValidation(authResult.authInfo.authType, "success");
      const result = await platformConfig.createSessionForAuth(authResult, key, config, logger);
      if (result.error) {
        return {
          status: result.error.status,
          code:
            result.error.status === 401
              ? JsonRpcErrorCode.Unauthorized
              : JsonRpcErrorCode.InvalidRequest,
          message: result.error.message,
        };
      }
      sessionServiceStore.setAuthContext(key, {
        authInfo: authResult.authInfo,
        credentialFingerprint: authResult.credentialFingerprint,
        allowedAdvertisers: authResult.allowedAdvertisers,
        accountUnbound: authResult.accountUnbound,
      });
      sessions.trackSession(key);
      logger.info(
        { principal: key, outcome: "created", activePrincipals: sessionServiceStore.size },
        "New MCP principal services created"
      );
      return undefined;
    })().finally(() => principalCreations.delete(key));
    principalCreations.set(key, creation);
    return creation;
  };

  const serveModern = async (c: Context, requestId: string): Promise<Response> => {
    const headers = extractHeadersMap(c.req.raw.headers);

    // Authenticate before anything else, as on the 2025 path, so an
    // unauthenticated caller learns nothing (not even a version error).
    let verified: AuthResult | undefined;
    let fingerprint: string | undefined;
    try {
      if (authStrategy.getCredentialFingerprint) {
        fingerprint = await authStrategy.getCredentialFingerprint(headers);
      }
      if (!fingerprint) {
        verified = await authStrategy.verify(headers);
        fingerprint = verified.credentialFingerprint;
      }
    } catch (error: unknown) {
      recordAuthValidation(config.mcpAuthMode, "failure");
      const rejection = modernAuthFailure(error);
      return modernRejection(
        c,
        rejection.status,
        rejection.code,
        rejection.message,
        rejection.data
      );
    }

    const key = principalSessionKey(fingerprint);

    // Standard headers (#248): refuse a header/body contradiction before any
    // upstream client or server is built. The SDK handler validates the rest.
    const declared = readStandardHeaders(c.req.raw.headers);
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(await c.req.raw.clone().text());
    } catch {
      parsedBody = undefined; // malformed JSON: the SDK answers with a parse error
    }
    const mismatch = findStandardHeaderMismatch(c.req.raw.headers, parsedBody);
    if (mismatch) {
      logger.warn(
        { ...declared, principal: key, requestId, event: "header_mismatch" },
        "Modern request rejected: standard header contradicts body"
      );
      return modernRejection(c, 400, HEADER_MISMATCH_CODE, mismatch.message, mismatch.data);
    }
    logger.debug({ ...declared, principal: key, requestId }, "Modern MCP request");

    const rejected = await ensurePrincipal(headers, key, verified);
    if (rejected) {
      return modernRejection(c, rejected.status, rejected.code, rejected.message, rejected.data);
    }

    // One server per request; it closes with the exchange. Built as a modern
    // instance, so it declares no MCP Logging (serving-era.ts, #241).
    const server = await runInServingEra("modern", () =>
      platformConfig.createMcpServer(logger, key, config.gcsBucketName)
    );

    // Scope check runs once the server's tools are registered (see 2025 path).
    const missingScope = await missingScopeFor(c);
    if (missingScope) {
      await server.close().catch(() => {});
      logger.warn(
        { principal: key, requiredScope: missingScope, event: "insufficient_scope" },
        "tools/call rejected: token lacks required scope"
      );
      c.header("WWW-Authenticate", insufficientScopeChallenge(missingScope, c.req.url));
      return c.json(
        {
          jsonrpc: "2.0",
          id: await rpcIdOf(c),
          error: {
            code: JsonRpcErrorCode.Forbidden,
            message: "insufficient_scope",
            data: { scope: missingScope },
          },
        },
        403
      );
    }

    try {
      return await modernSlot.run({ server }, () => modernHandler.fetch(c.req.raw));
    } catch (error) {
      logger.error({ error, principal: key, requestId }, "Error handling modern MCP request");
      await server.close().catch(() => {});
      throw error;
    }
  };

  let pkg: { version: string };
  try {
    pkg = JSON.parse(readFileSync(platformConfig.packageJsonPath, "utf-8"));
  } catch {
    logger.warn(
      { path: platformConfig.packageJsonPath },
      "Failed to read package.json for version info, using fallback"
    );
    pkg = { version: "unknown" };
  }

  const sessions = new SessionManager<McpServerLike>(sessionServiceStore, {
    onBeforeCleanup: async (sessionId: string) => {
      const transport = sessionTransports.get(sessionId);
      if (transport) {
        await transport.close?.().catch((err) => {
          logger.warn(
            { err, sessionId },
            "Transport close failed during session cleanup (continuing)"
          );
        });
        sessionTransports.delete(sessionId);
      }
    },
    logger,
  });

  registerActiveSessionsGauge(() => sessionServiceStore.size);

  // Store-initiated deletion must also forget transport state so the next
  // request receives 404 and the client initializes a new session.
  // Idempotent against cleanupSession(), which drives store.delete itself.
  sessionServiceStore.onDelete?.((sessionId) => {
    const transport = sessionTransports.get(sessionId);
    if (transport) {
      sessionTransports.delete(sessionId);
      void transport.close?.().catch(() => {});
    }
    void sessions.detachSession(sessionId);
  });

  // CORS
  const allowedOrigin = buildAllowedOrigins(config.mcpAllowedOrigins, config.nodeEnv, logger);
  const mcpCors = cors({
    origin: allowedOrigin,
    allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowHeaders: withStandardMcpHeaders(platformConfig.corsAllowHeaders),
    exposeHeaders: ["Mcp-Session-Id", "WWW-Authenticate"],
    credentials: true,
  });
  // The v1 Server Card is public, read-only metadata: ext-server-card
  // `docs/discovery.md` requires wide-open CORS on it, without credentials.
  const serverCardCors = cors({
    origin: "*",
    allowMethods: ["GET"],
    allowHeaders: ["Content-Type", "If-None-Match"],
    exposeHeaders: ["ETag"],
  });
  app.use("*", (c, next) =>
    c.req.path === SERVER_CARD_V1_PATH ? serverCardCors(c, next) : mcpCors(c, next)
  );

  // DNS rebinding protection (#241). See `createDnsRebindingPolicy` for the
  // posture: Host is checked against MCP_ALLOWED_HOSTS when set, else against
  // loopback names when the server binds a loopback address; Origin against
  // MCP_ALLOWED_ORIGINS when set, else against loopback origins on a loopback
  // bind. A non-loopback bind (hosted Cloud Run binds 0.0.0.0) with neither
  // allow-list keeps the previous behaviour: no Host check.
  const dnsRebinding = createDnsRebindingPolicy({
    bindHost: config.host,
    allowedHosts: parseAllowedHosts(config.mcpAllowedHosts),
    allowedOrigin,
  });
  if (dnsRebinding.mode === "off" && config.mcpAuthMode === "none") {
    logger.warn(
      { host: config.host },
      "DNS-rebinding Host check is off: the server binds a non-loopback address with " +
        "MCP_AUTH_MODE=none and no MCP_ALLOWED_HOSTS. Bind 127.0.0.1 or set MCP_ALLOWED_HOSTS."
    );
  } else {
    logger.info({ mode: dnsRebinding.mode }, "DNS-rebinding Host check configured");
  }
  app.use("/mcp", async (c, next) => {
    const origin = c.req.header("origin");
    // `app.request()` (tests) builds a Request with no Host header; the URL's
    // host is what @hono/node-server derives from the real header anyway.
    const host = c.req.header("host") ?? new URL(c.req.url).host;
    const rejected = dnsRebinding.check({ host, origin });
    if (rejected === "origin") {
      logger.warn(
        { origin, allowedOrigins: allowedOrigin, mode: dnsRebinding.mode },
        "Rejected request with invalid Origin header"
      );
      return rejectBeforeRouting(
        c,
        403,
        JsonRpcErrorCode.Forbidden,
        "Invalid origin. DNS rebinding protection."
      );
    }
    if (rejected === "host") {
      logger.warn({ host, mode: dnsRebinding.mode }, "Rejected request with invalid Host header");
      return rejectBeforeRouting(
        c,
        403,
        JsonRpcErrorCode.Forbidden,
        "Invalid host. DNS rebinding protection."
      );
    }
    return await next();
  });

  // Health endpoint
  app.get("/health", (c) => {
    return c.json({
      status: "healthy",
      service: config.serviceName,
      version: pkg.version,
      mode: "streamable-http",
      activeSessions: sessionServiceStore.size,
      ...(platformConfig.healthExtras?.() ?? {}),
    });
  });

  // RFC 9728 Protected Resource Metadata
  app.get("/.well-known/oauth-protected-resource", (c) => {
    const { body, status } = oauthProtectedResourceBody(config.mcpAuthMode, c.req.url);
    return c.json(body, status as 200);
  });

  // Cesteral discovery card (pre-final SEP-2127 shape; see ServerCardExtras)
  app.get("/.well-known/mcp/server-card.json", async (c) => {
    const extras = platformConfig.serverCard;
    const caps = extras?.capabilities ?? {};
    // C2 / #742 (S1): advertise this Cloud Run deployment's Google-signed
    // identity so the governance layer can bind `attested` execution to the
    // running artifact. Null off Cloud Run / when unconfigured — best-effort,
    // never fails the card.
    const deployment = await buildDeploymentIdentity();
    const body: Record<string, unknown> = {
      schema_version: "2026-04-27-draft",
      name: config.serviceName,
      title: extras?.title ?? `${config.serviceName} MCP Server`,
      version: pkg.version,
      vendor: extras?.vendor ?? "Cesteral",
      ...(extras?.description ? { description: extras.description } : {}),
      ...(extras?.platform ? { platform: extras.platform } : {}),
      ...(extras?.documentationUrl ? { documentation_url: extras.documentationUrl } : {}),
      mcp_protocol_versions: SUPPORTED_PROTOCOL_VERSIONS,
      transports: [{ type: "streamable_http", endpoint: "/mcp" }],
      auth: {
        current_mode: config.mcpAuthMode,
        ...(extras?.supportedAuthModes ? { supported_modes: extras.supportedAuthModes } : {}),
        ...(servesProtectedResourceMetadata(config.mcpAuthMode)
          ? {
              oauth_protected_resource: "/.well-known/oauth-protected-resource",
              scopes_supported: [...SUPPORTED_SCOPES],
            }
          : {}),
      },
      capabilities: {
        tools: caps.tools ?? true,
        prompts: caps.prompts ?? true,
        resources: caps.resources ?? true,
        elicitation: caps.elicitation ?? true,
      },
      ...(deployment ? { deployment } : {}),
      // #204 Tier 1. Declared unconditionally: every server in this fleet
      // returns platform-authored free text, so a client must not have to
      // infer the boundary from which tools it happens to call.
      untrusted_content: {
        ...UNTRUSTED_CONTENT_DECLARATION,
        path_reporting: extras?.untrustedPathReporting ?? "unsupported",
      },
      // #505. How this server reads the account allowlist: the header, the
      // `tools/call` `_meta` list, and their intersection. A caller moves the
      // list out of the header only once a connector declares this.
      account_selection: ACCOUNT_SELECTION_DECLARATION,
      // #201. The operational envelope a client needs BEFORE pointing this
      // server at a live ad account: how hard we hit their quota, what we
      // re-send after an ambiguous failure, which duplicate-write rails are
      // and are NOT covered, what is recorded, and what cannot be undone.
      // Derived from the live limiter and the real retry predicate, not
      // declared beside them.
      operational: buildOperationalEnvelope({
        rateLimiter: platformConfig.rateLimiter,
        isRetryable: platformConfig.retryDescriptor?.isRetryable,
        confirmsPlatformThrottle: platformConfig.retryDescriptor?.confirmsPlatformThrottle,
        maxRetries: platformConfig.retryDescriptor?.maxRetries,
        usesSharedRetryLayer: platformConfig.retryDescriptor?.usesSharedRetryLayer,
        interactionLogMode: resolveInteractionLogMode({ gcsBucket: config.gcsBucketName }),
        terminalOperations: extras?.terminalOperations ?? [],
        writeDuration: platformConfig.writeDuration,
      }),
    };
    return c.json(body, 200);
  });

  // MCP Server Card, SEP-2127 Final (ext-server-card v1), at
  // `<streamable-http-url>/server-card`. Served beside the card above, which
  // keeps the blocks v1 has no field for. See server-card-v1.ts.
  app.get(SERVER_CARD_V1_PATH, (c) => {
    const extras = platformConfig.serverCard;
    const card = buildServerCardV1({
      serviceName: config.serviceName,
      version: pkg.version,
      description: extras?.description ?? `${config.serviceName} MCP server`,
      title: extras?.title,
      mcpUrl: mcpUrlFromRequest(c.req.url, c.req.header("x-forwarded-proto")),
      supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
      repositoryUrl: REGISTRY_DATA.repository,
      platform: extras?.platform,
      currentAuthMode: config.mcpAuthMode,
      supportedAuthModes: extras?.supportedAuthModes,
    });
    const serialized = JSON.stringify(card);
    const etag = serverCardEtag(serialized);
    c.header("ETag", etag);
    c.header("Cache-Control", "public, max-age=3600");
    c.header("Vary", "Host, X-Forwarded-Proto");
    if (ifNoneMatchHits(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304);
    }
    c.header("Content-Type", SERVER_CARD_MEDIA_TYPE);
    return c.body(serialized, 200);
  });

  // GET /mcp — 405 Method Not Allowed
  app.get("/mcp", (c) => {
    return c.body(null, 405);
  });

  // DELETE /mcp — session termination
  //
  // Authentication is unconditional (sweep 2026-07-25, 02-F1). The credential
  // check used to sit inside `if (storedFingerprint)`, which is `undefined` for
  // any session THIS instance has not seen — the normal case once scaled out.
  // So an unauthenticated caller who merely knew a session id (they are exposed
  // to browsers by design, via `exposeHeaders: ["Mcp-Session-Id"]`) reached
  // `cleanupSession`, which fired the store's delete hooks and with them a GCS
  // bulk delete of the victim's spilled report CSVs. `isValidSessionId` was
  // never applied here either, so any string was accepted.
  app.delete("/mcp", async (c) => {
    const sessionId = c.req.header("mcp-session-id");
    if (!sessionId) {
      return c.json({ error: "Mcp-Session-Id header required" }, 400);
    }
    if (!isValidSessionId(sessionId)) {
      return c.json({ error: "Invalid session ID format" }, 400);
    }

    const headers = extractHeadersMap(c.req.raw.headers);
    let requestFingerprint: string | undefined;
    try {
      // `verify` first: a caller must present valid credentials to terminate
      // anything, whether or not this instance holds the session. It throws on
      // failure; `NoAuthStrategy` accepts everyone, which is the intended
      // posture for `none`-mode / stdio deployments.
      await authStrategy.verify(headers);
      requestFingerprint = authStrategy.getCredentialFingerprint
        ? await authStrategy.getCredentialFingerprint(headers)
        : undefined;
    } catch {
      return unauthorized(c, { error: "Authentication required for session termination" });
    }

    const storedFingerprint = sessionServiceStore.getFingerprint(sessionId);
    if (storedFingerprint && requestFingerprint && requestFingerprint !== storedFingerprint) {
      logger.warn(
        { sessionId, event: "unauthorized_session_termination" },
        "Session termination rejected - credential mismatch"
      );
      return unauthorized(c, { error: "Session credential mismatch" });
    }

    logger.info({ sessionId }, "Session termination requested");
    // For a session this instance does not hold, `cleanupSession` is now a
    // no-op with respect to the destructive delete hooks — the store only fires
    // them for sessions it actually held (see `SessionServiceStore.delete`).
    // The response stays 200 either way: DELETE is idempotent, and a 404 would
    // turn this endpoint into a cross-instance session-existence oracle.
    await sessions.cleanupSession(sessionId);
    return c.json({ status: "terminated", sessionId }, 200);
  });

  // Request body size limit (10 MB)
  app.post(
    "*",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) =>
        rejectBeforeRouting(c, 413, JsonRpcErrorCode.InvalidRequest, "Request body too large"),
    })
  );

  // POST /mcp — JSON-RPC over Streamable HTTP
  app.post("/mcp", async (c) => {
    const requestId = extractRequestId(extractHeadersMap(c.req.raw.headers));
    const reqCtx = createRequestContext(config.serviceName);
    reqCtx.requestId = requestId;
    // Governance decision token (if present) — the tool-handler factory reads it
    // from the request context to verify governed write calls. Header lookup is
    // case-insensitive via Hono.
    reqCtx.decisionToken = c.req.header("x-cesteral-decision-token");
    // Per-call account allowlist: absent = unrestricted; present but empty or
    // malformed = every call refused (parseAllowedAccountsHeader).
    // `@meta` defers to the call's `params._meta` list (#505); it still parses
    // as `[]` here, so only the tool-handler factory can turn it into a list.
    const allowedAccountsHeader = c.req.header(ALLOWED_ACCOUNTS_HEADER);
    reqCtx.allowedAccounts = parseAllowedAccountsHeader(allowedAccountsHeader);
    reqCtx.allowedAccountsDeferToMeta = headerDefersToMeta(allowedAccountsHeader);

    return runWithRequestContext(reqCtx, async () => {
      // 2026-07-28 requests carry their own envelope and have no session.
      if (!(await isLegacyRequest(c.req.raw, undefined, { maxRequestBodySize: MAX_BODY_BYTES }))) {
        return serveModern(c, requestId);
      }

      // Validate MCP-Protocol-Version header
      const protocolVersion = c.req.header("mcp-protocol-version") ?? "2025-03-26";
      if (!validateProtocolVersion(protocolVersion)) {
        logger.warn(
          { protocolVersion, supportedVersions: SUPPORTED_PROTOCOL_VERSIONS },
          "Unsupported MCP protocol version"
        );
        return c.json(
          {
            error: "Unsupported MCP protocol version",
            protocolVersion,
            supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
          },
          400
        );
      }

      // Get or create session
      const providedSessionId = c.req.header("mcp-session-id");
      if (providedSessionId && !isValidSessionId(providedSessionId)) {
        return c.json({ error: "Invalid session ID format" }, 400);
      }

      // Authenticate before reporting an unknown id. Invalid credentials get
      // 401 regardless of whether this instance holds the supplied session.
      if (
        providedSessionId &&
        sessionServiceStore.get(providedSessionId) === undefined &&
        !sessions.sessionCreatedAt.has(providedSessionId)
      ) {
        try {
          const auth = await authStrategy.verify(extractHeadersMap(c.req.raw.headers));
          recordAuthValidation(auth.authInfo.authType, "success");
        } catch (error: unknown) {
          recordAuthValidation(config.mcpAuthMode, "failure");
          return authFailure(c, error);
        }
        // A JSON-RPC error object: the MCP spec has a client re-initialize on a
        // 404 for a session id it sent, and a governance-layer client only
        // recognises this shape (#448). -32001 is JsonRpcErrorCode.NotFound.
        return c.json(
          {
            jsonrpc: "2.0",
            error: { code: -32001, message: "Session not found or expired" },
            id: null,
          },
          404
        );
      }

      if (providedSessionId) {
        const headers = extractHeadersMap(c.req.raw.headers);
        const reuseResult = await validateSessionReuse(
          authStrategy,
          sessionServiceStore,
          headers,
          providedSessionId
        );
        const auditLogger = logger.child({ component: "audit" });
        // Fingerprints are hashes derived from the caller's credential (for
        // bearer/TTD, a hash of the secret token). They are not reversible,
        // but they are credential-derived material — log only a short prefix,
        // enough to correlate a mismatch across entries without persisting the
        // full value to the audit sink.
        const fpPrefix = (fp?: string) => (fp ? `${fp.slice(0, 12)}…` : undefined);
        if (!reuseResult.valid) {
          auditLogger.warn(
            {
              event: "session_fingerprint_mismatch",
              sessionId: providedSessionId,
              storedFingerprint: fpPrefix(reuseResult.storedFingerprint),
              requestFingerprint: fpPrefix(reuseResult.requestFingerprint),
            },
            reuseResult.reason ?? "Session credential mismatch"
          );
          return unauthorized(c, { error: "Session credential mismatch" });
        }
        if (reuseResult.widened) {
          auditLogger.info(
            {
              event: "session_authorization_widened",
              sessionId: providedSessionId,
              storedFingerprint: fpPrefix(reuseResult.storedFingerprint),
              requestFingerprint: fpPrefix(reuseResult.requestFingerprint),
              scopes: reuseResult.authResult?.authInfo.scopes,
            },
            "Session rebound to a token that adds permissions"
          );
        }
        // Extend idle timeout on every request from an existing session
        sessions.touchSession(providedSessionId);
      }

      // Only requests without a session id allocate a new session.
      if (!providedSessionId && sessionServiceStore.isFull()) {
        logger.warn({ activeSessions: sessionServiceStore.size }, "Max session capacity reached");
        return c.json({ error: "Server at capacity. Please try again later." }, 503);
      }

      // Authenticate new sessions via the configured strategy
      let sessionId = providedSessionId;
      if (!sessionId) {
        const headers = extractHeadersMap(c.req.raw.headers);

        let authResult: AuthResult;
        try {
          authResult = await authStrategy.verify(headers);
          recordAuthValidation(authResult.authInfo.authType, "success");
        } catch (error: unknown) {
          recordAuthValidation(config.mcpAuthMode, "failure");
          logger.warn(
            { error: error instanceof Error ? error.message : "Authentication failed" },
            "Authentication failed"
          );
          return authFailure(c, error);
        }

        sessionId = generateSessionId();

        // Platform-specific session creation
        const result = await platformConfig.createSessionForAuth(
          authResult,
          sessionId,
          config,
          logger
        );

        if (result.error) {
          if (result.error.status === 401) {
            return unauthorized(c, { error: result.error.message });
          }
          return c.json({ error: result.error.message }, result.error.status);
        }

        sessionServiceStore.setAuthContext(sessionId, {
          authInfo: authResult.authInfo,
          credentialFingerprint: authResult.credentialFingerprint,
          allowedAdvertisers: authResult.allowedAdvertisers,
          accountUnbound: authResult.accountUnbound,
        });

        sessions.trackSession(sessionId);

        logger.info(
          {
            sessionId,
            outcome: "created",
            activeSessions: sessionServiceStore.size,
            authType: authResult.authInfo.authType,
            clientId: authResult.authInfo.clientId,
          },
          "New MCP session created"
        );
      }

      // Get or create cached MCP server for this session
      let mcpServer = sessions.getServer(sessionId);
      if (!mcpServer) {
        mcpServer = await platformConfig.createMcpServer(logger, sessionId, config.gcsBucketName);
        sessions.setServer(sessionId, mcpServer);
        logger.debug({ sessionId }, "Created new MCP server instance for session");
      }

      // Scope check runs here, after the session's MCP server (and so its tool
      // registrations) exists, so a write tool is never mistaken for a read.
      const missingScope = await missingScopeFor(c);
      if (missingScope) {
        logger.warn(
          { sessionId, requiredScope: missingScope, event: "insufficient_scope" },
          "tools/call rejected: token lacks required scope"
        );
        return forbiddenScope(c, missingScope);
      }

      // Use one connected transport per session
      let transport = sessionTransports.get(sessionId);
      try {
        if (!transport) {
          transport = new McpSessionTransport(sessionId);
          await mcpServer.connect(transport);
          sessionTransports.set(sessionId, transport);
        }

        const response = await transport.handleRequest(c.req.raw);
        response.headers.set("Mcp-Session-Id", sessionId);
        return response;
      } catch (error) {
        logger.error({ error, sessionId, requestId }, "Error handling MCP request");
        await transport?.close?.().catch(() => {});
        sessionTransports.delete(sessionId);
        throw error;
      }
    }); // end runWithRequestContext
  });

  // Start session timeout sweep
  sessions.startSweep(config.mcpStatefulSessionTimeoutMs, logger);

  return { app, shutdown: () => sessions.shutdown() };
}

// ---------------------------------------------------------------------------
// Start the server
// ---------------------------------------------------------------------------
export async function startMcpHttpServer(
  config: TransportFactoryAppConfig,
  logger: Logger,
  platformConfig: TransportFactoryConfig
): Promise<McpHttpServer> {
  if (config.mcpAuthMode === "none") {
    logger.warn(
      "MCP_AUTH_MODE=none — server has no authentication. " +
        "Sessions without platform credentials will accept protocol messages but tool calls will fail at runtime. " +
        "This mode is intended for local development only."
    );
  }

  const { app, shutdown } = createMcpHttpTransport(config, logger, platformConfig);

  const server = serve(
    {
      fetch: app.fetch,
      port: config.port,
      hostname: config.host,
    },
    (info) => {
      logger.info(
        { host: info.address, port: info.port },
        `${platformConfig.serverCard?.title ?? config.serviceName} listening at http://${info.address}:${info.port}/mcp`
      );
    }
  );

  return { server, shutdown };
}

// ---------------------------------------------------------------------------
// Per-server entrypoint helpers — factor out the identical wrapper pair that
// every server's streamable-http-transport.ts used to define inline.
// ---------------------------------------------------------------------------
export interface TransportEntrypoints<TConfig extends TransportFactoryAppConfig> {
  createMcpHttpServer: (
    config: TConfig,
    logger: Logger
  ) => ReturnType<typeof createMcpHttpTransport>;
  startHttpServer: (config: TConfig, logger: Logger) => Promise<McpHttpServer>;
}

export function createTransportEntrypoints<TConfig extends TransportFactoryAppConfig>(
  buildPlatformConfig: (config: TConfig, logger: Logger) => TransportFactoryConfig
): TransportEntrypoints<TConfig> {
  return {
    createMcpHttpServer: (config, logger) =>
      createMcpHttpTransport(config, logger, buildPlatformConfig(config, logger)),
    startHttpServer: (config, logger) =>
      startMcpHttpServer(config, logger, buildPlatformConfig(config, logger)),
  };
}

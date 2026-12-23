// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Tool Handler Factory
 *
 * Extracts common MCP tool registration boilerplate into a reusable handler.
 * All MCP servers use this to register tools with consistent context creation,
 * telemetry, error handling, and metrics.
 *
 * Compliant with MCP Specification 2025-11-25:
 * - Forwards title, annotations, outputSchema to the SDK
 * - Returns structuredContent alongside content when outputSchema is defined
 * - Uses structural typing to avoid coupling the shared package to the MCP SDK
 */

import { registerToolScopes } from "../../auth/tool-scopes.js";
import type { Logger } from "pino";
import { z } from "zod";
import { withToolSpan, setSpanAttribute, recordSpanError } from "../observability/telemetry.js";
import { remoteParentFromRequest } from "../observability/trace-context.js";
import { ErrorHandler, McpError } from "../mcp-errors.js";
import { recordToolExecution } from "../observability/metrics.js";
import {
  type InteractionLogger,
  type InteractionLogEntry,
  sanitizeParams,
} from "../observability/interaction-logger.js";
import { getRecordedUpstreamRequests } from "../observability/http-request-recorder.js";
import { readTimeBudgetMs, startTimeBudget } from "../http/time-budget.js";
import { getRawToolArgs, installRawToolArgsCapture } from "./raw-tool-args.js";
import {
  APPROVAL_NONCE_PREFIX,
  ConfirmationRequired,
  REQUEST_STATE_TTL_SECONDS,
  buildInputRequired,
  clientCanElicit,
  createElicitInput,
  digestArguments,
  installConfirmationGuard,
  principalTag,
  requestKeyFor,
  resolveRequestStateKey,
  resolveRound,
  type ElicitParams,
} from "./confirmation-rounds.js";
import { toStandardSchema } from "./zod-standard-schema.js";
import {
  TOOL_ERROR_UNTRUSTED_MARKER,
  untrustedResultMeta,
  assertValidUntrustedDeclaration,
  successResultMarker,
  toolListingMeta,
  type ToolUntrustedDeclaration,
  type UntrustedResultMarker,
} from "./untrusted-content.js";
import {
  runWithRequestContext,
  getRequestContext,
  type RequestContext,
} from "../observability/request-context.js";
import type { SessionAuthContext } from "../../auth/auth-strategy.js";
import { JsonRpcErrorCode } from "../mcp-errors.js";
import { canonicalizeExecutableArgs } from "@cesteral/contract-hash";
import { resolveTokenMode } from "../../governance/config.js";
import { verifyDecisionToken } from "../../governance/decision-token.js";
import type { ManifestEntryRef } from "../../governance/manifest-resolver.js";
import {
  ACCOUNT_LISTING_TOOLS,
  assertAccountAllowed,
  parseAllowedAccountsMeta,
  assertAllowlistEnforceable,
  assertNoUndeclaredAccountKeys,
  resolveAllowedAccounts,
  isAccountFreeTool,
} from "./assert-account-scope.js";
import { logDecisionTokenVerdict } from "../../governance/audit.js";
import { InMemoryJtiStore, type JtiStore } from "../../governance/jti-store.js";
import { getGovernanceJtiStore } from "../../governance/runtime.js";
import type { CesteralToolAnnotations } from "../../types/cesteral-annotations.js";
import { assertIdForms, type IdForms } from "./id-form.js";
import {
  fallbackWriteOutcome,
  installWriteOutcomeBackstop,
  writeOutcomeOf,
} from "./write-outcome.js";

/** Default decision-token jti TTL (10 min) — must be ≥ the token's own TTL. */
const DEFAULT_JTI_TTL_MS = 600_000;

/**
 * Lazily-created in-memory jti store — the last resort when neither an explicit
 * `opts.jtiStore` nor a process-level store from `initializeGovernanceRuntime`
 * is available (stdio one-offs, tests, direct callers).
 */
let fallbackJtiStore: JtiStore | undefined;
function getFallbackJtiStore(): JtiStore {
  return (fallbackJtiStore ??= new InMemoryJtiStore());
}

/**
 * Resolution order for the jti store, most explicit first:
 *
 *   1. `opts.jtiStore` — an explicit injection wins, always.
 *   2. The process-level store resolved at boot by `initializeGovernanceRuntime`
 *      (issue #166). This is what makes a distributed store reachable without
 *      threading it through every `createMcpServer` signature: `bootstrapMcpServer`
 *      resolves it once, and every per-session registration picks it up here.
 *   3. A per-process in-memory store.
 */
function resolveJtiStore(explicit: JtiStore | undefined): JtiStore {
  return explicit ?? getGovernanceJtiStore() ?? getFallbackJtiStore();
}

/**
 * Decide what to do when governed writes resolve to `enforce` but the factory
 * fell back to the in-memory jti store (external-write-rail review P3).
 *
 * In-memory replay protection is correct for stdio / self-host / single
 * instance but does NOT hold across Cloud Run instances: a replayed decision
 * token routed to a second instance is accepted as fresh, so an at-most-once
 * guarantee the operator believes `enforce` gives them is silently absent.
 *
 * The signal is the STORE'S OWN `distributed` declaration, not "was a store
 * injected?" (sweep 2026-07-25, 10-F1). The old `storeInjected` short-circuit
 * meant that following half of governance-runtime.md's remediation — wiring
 * `selectJtiStore(...)` without setting `GOVERNANCE_JTI_STORE=firestore` — handed
 * the factory an `InMemoryJtiStore` and returned `ok` before the hosted branch
 * ran: an in-memory enforce posture on multi-instance Cloud Run with no throw
 * and no warn, i.e. QUIETER than doing nothing, which correctly throws. A store
 * that does not declare `distributed` is treated as not distributed.
 *
 * - Not enforcing, or the effective store declares itself distributed → `ok`.
 * - `GOVERNANCE_JTI_STORE=firestore` is set but the effective store is not
 *   distributed → the deployment INTENDED a distributed store and did not get
 *   one (never wired `selectJtiStore` into the factory, or wired a store that
 *   does not provide the guarantee). A misconfiguration on a money-moving path
 *   → `throw` (unless explicitly allowed).
 * - A hosted signal is present (`K_SERVICE` — Cloud Run always sets it) → the
 *   process can scale out, so in-memory enforce is unsafe → `throw` (unless
 *   explicitly allowed).
 * - Otherwise (no hosted signal — stdio / self-host) → `warn`: in-memory is
 *   the correct store there.
 *
 * `GOVERNANCE_ALLOW_INMEMORY_JTI_UNDER_ENFORCE=true` downgrades a `throw` to a
 * `warn` for a deployment that has deliberately pinned itself to a single
 * instance and accepts the per-instance limitation.
 */
export function evaluateJtiStoreEnforcementSafety(params: {
  anyEnforce: boolean;
  /**
   * Whether the store that will actually be used declares a cross-process
   * consume-once guarantee (`JtiStore.distributed === true`). Absent or false
   * means it does not — including for a custom store that never declared one.
   */
  storeDistributed: boolean;
  env: Record<string, string | undefined>;
}): { action: "ok" | "warn" | "throw"; reason?: string } {
  const { anyEnforce, storeDistributed, env } = params;
  if (!anyEnforce || storeDistributed) return { action: "ok" };

  const allowInMemory =
    (env.GOVERNANCE_ALLOW_INMEMORY_JTI_UNDER_ENFORCE ?? "").trim().toLowerCase() === "true";
  const declaredFirestore = env.GOVERNANCE_JTI_STORE === "firestore";
  const hosted = typeof env.K_SERVICE === "string" && env.K_SERVICE.length > 0;

  if (declaredFirestore) {
    const reason =
      "GOVERNANCE_JTI_STORE=firestore is set but the jti store in use is not distributed — " +
      "the distributed store was never wired into registerToolsFromDefinitions (inject " +
      "selectJtiStore's result as `jtiStore`), or the injected store does not declare " +
      "`distributed = true`. Enforce-mode replay protection is not active.";
    return { action: allowInMemory ? "warn" : "throw", reason };
  }

  if (hosted) {
    const reason =
      "Decision-token enforcement is active on a hosted (Cloud Run) deployment with a " +
      "non-distributed jti store — replay protection does not hold across instances. Set " +
      "GOVERNANCE_JTI_STORE=firestore and inject selectJtiStore's result as `jtiStore`.";
    return { action: allowInMemory ? "warn" : "throw", reason };
  }

  return {
    action: "warn",
    reason:
      "Decision-token enforcement is enabled with a non-distributed jti store — replay " +
      "protection does not hold across multiple instances. Inject a distributed JtiStore " +
      "(selectJtiStore + GOVERNANCE_JTI_STORE=firestore) before scaling out.",
  };
}

/**
 * Default maximum character length for text content blocks in tool responses.
 * Prevents context window overflow for AI agents processing large responses.
 * Can be overridden per-server via RegisterToolsOptions.responseCharacterLimit.
 */
export const RESPONSE_CHARACTER_LIMIT = 25_000;

/**
 * Input keys that carry an identifier in the SAME id-space as the JWT
 * `allowed_advertisers` claim, and are therefore checked against it.
 *
 * Membership is a statement about id-space, not about naming. Two rules:
 *
 * 1. A key belongs here only if its value is an advertiser-equivalent account
 *    id. `accountId` qualifies — in Microsoft Advertising the *account* is the
 *    advertiser-equivalent, and msads tools name it plainly (`get-entity`,
 *    `duplicate-entity`, `get-pacing-status`, `create-report-schedule`).
 *
 * 2. `profileId` deliberately does NOT belong here, even though Amazon DSP
 *    tools take it and it looks scope-shaped. An Amazon `profileId` becomes the
 *    `Amazon-Advertising-API-Scope` header — it is a session-bound CREDENTIAL
 *    scope, a different id-space from the JWT advertiser scope, and Amazon
 *    tools carry `advertiserId` separately for the latter. Adding it here would
 *    test a profile id against a list of advertiser ids and deny every Amazon
 *    call in jwt mode — converting a fail-open into a fail-closed outage.
 *    Profile scoping is enforced instead by `assertAccountScope`, which
 *    compares the caller-supplied profile against the session-bound one.
 *
 * Anything not listed here contributes no scoped identifiers, so it is NOT
 * denied — absence of a match is indistinguishable from authorisation, which
 * is why the set must be kept complete rather than convenient (C-2).
 */
const SCOPED_ID_KEYS = new Set<string>([
  "advertiserId",
  "customerId",
  "partnerId",
  "adAccountId",
  "adAccountUrn",
  "accountId",
] as const);
const SCOPED_ID_ARRAY_KEYS = new Set<string>([
  "advertiserIds",
  "customerIds",
  "adAccountIds",
  "accountIds",
] as const);

/**
 * Normalize scoped account IDs across platform-specific formats so JWT scope
 * claims can be compared consistently.
 */
function normalizeScopedId(id: string): string {
  if (id.startsWith("act_")) {
    return id.slice(4);
  }

  const linkedInMatch = /^urn:li:sponsoredAccount:(.+)$/.exec(id);
  if (linkedInMatch) {
    return linkedInMatch[1];
  }

  return id;
}

interface ScopedIdentifier {
  path: string;
  value: string;
}

function collectScopedIdentifiers(value: unknown, path = ""): ScopedIdentifier[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => collectScopedIdentifiers(item, `${path}[${index}]`));
  }

  if (!value || typeof value !== "object") {
    return [];
  }

  return Object.entries(value as Record<string, unknown>).flatMap(([key, nestedValue]) => {
    const currentPath = path ? `${path}.${key}` : key;

    if (SCOPED_ID_KEYS.has(key)) {
      return typeof nestedValue === "string" ? [{ path: currentPath, value: nestedValue }] : [];
    }

    if (SCOPED_ID_ARRAY_KEYS.has(key)) {
      return Array.isArray(nestedValue)
        ? nestedValue
            .filter((item): item is string => typeof item === "string")
            .map((item) => ({ path: currentPath, value: item }))
        : [];
    }

    if (nestedValue && typeof nestedValue === "object") {
      return collectScopedIdentifiers(nestedValue, currentPath);
    }

    return [];
  });
}

/**
 * MCP text content block — the standard return type for tool response formatters.
 * All responseFormatter functions should return `McpTextContent[]`.
 */
export interface McpTextContent {
  type: "text";
  text: string;
  [key: string]: unknown;
}

/**
 * Request context created per tool invocation
 */
export interface ToolRequestContext {
  requestId: string;
  timestamp: string;
  operation?: string;
  [key: string]: unknown;
}

/**
 * SDK context passed to tool logic
 */
export interface ToolSdkContext {
  requestId?: string;
  sessionId?: string;
  elicitInput?: (params: Record<string, unknown>) => Promise<unknown>;
  sendLoggingMessage?: (params: {
    level: string;
    logger?: string;
    data?: unknown;
  }) => Promise<void>;
  /**
   * Idempotency key for governed writes — the verified decision token's `jti`.
   * Present only on verified governed write calls; populated and covered by
   * `tool-handler-factory-governance.test.ts`.
   *
   * NO TOOL CURRENTLY READS IT. This docstring used to claim "tool logic
   * forwards it to the platform API where an idempotency key is supported",
   * which described behaviour that does not exist anywhere in the fleet (sweep
   * 2026-07-25, 05-F4; documented-claim #9). It is corrected rather than
   * implemented, because the missing piece is not wiring:
   *
   * No platform client in this repo has a client-supplied idempotency mechanism
   * to forward it TO. The `request_id` fields on the Snapchat and TikTok clients
   * are response correlation ids, not request keys. Adding a reader would mean
   * inventing a header the platform ignores, which is worse than the honest gap
   * — it would read as protection that isn't there, which is the exact failure
   * mode this comment had.
   *
   * What actually protects a money-moving write from duplication today is the
   * METHOD-level retry exclusion in `retryable-fetch.ts`: a POST is not retried
   * on an ambiguous 5xx, so no ambiguous re-send happens for a key to
   * deduplicate. That is a narrower guarantee than an idempotency key — it does
   * nothing about a duplicate initiated ABOVE the HTTP client (an Inngest step
   * retry, a re-delivered execute trigger) — and the governance layer's own
   * consume-once `jti` store is what covers that rail.
   *
   * Residual, unfixed and worth naming: `bulk-executor.ts` has no per-item key
   * and no checkpoint, so a partially-completed bulk write cannot be resumed
   * without re-issuing the items that already succeeded. Keep this field when a
   * platform does gain an idempotency header — the value is the right one.
   */
  idempotencyKey?: string;
  [key: string]: unknown;
}

/**
 * A concrete input example for a tool. Not forwarded to MCP clients via
 * the SDK (which has no inputExamples field). Instead, consumed by:
 *  - `createToolExamplesResource()` to generate on-demand MCP Resources
 *  - The downstream governance frontend for Anthropic API `input_examples`
 */
export interface ToolInputExample {
  /** Short label describing the scenario, e.g. "Create a TTD campaign" */
  label: string;
  /** Complete input payload — must validate against the tool's inputSchema */
  input: Record<string, unknown>;
}

/**
 * Format ToolInputExample[] into a markdown section appended to tool descriptions.
 * Returns empty string when examples is undefined or empty.
 */
export function formatExamplesForDescription(examples?: ToolInputExample[]): string {
  if (!examples || examples.length === 0) return "";

  const blocks = examples.map(
    (ex) => `**${ex.label}:**\n\`\`\`json\n${JSON.stringify(ex.input, null, 2)}\n\`\`\``
  );

  return `\n\n### Examples\n\n${blocks.join("\n\n")}`;
}

/**
 * Tool annotations per MCP Spec 2025-11-25
 */
export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolInteractionContext {
  toolName: string;
  operation: string;
  workflowId?: string;
  platform?: string;
  packageName?: string;
  requestId: string;
}

/**
 * Minimal tool definition interface — matches all server packages.
 * Includes all fields from MCP Spec 2025-11-25 (title, annotations, outputSchema).
 */
export interface ToolDefinitionForFactory {
  name: string;
  title?: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  outputSchema?: z.ZodTypeAny;
  annotations?: ToolAnnotations;
  /**
   * Input examples for this tool. Not forwarded to the MCP SDK during registration.
   * Consumed by `createToolExamplesResource()` for on-demand MCP Resources and
   * by the downstream governance frontend for Anthropic API `input_examples`.
   */
  inputExamples?: ToolInputExample[];
  /**
   * Where platform-supplied free text may sit in this tool's SUCCESSFUL
   * results (#204). Published in `tools/list` under `_meta` and attached to
   * each successful result. Omitted means "not reported", which is not the
   * same as `NO_UNTRUSTED_CONTENT`. Outside `annotations` on purpose, so it
   * does not move `definitionHash`.
   */
  untrustedContent?: ToolUntrustedDeclaration;
  logic: (input: any, context: any, sdkContext?: any) => Promise<any>;
  responseFormatter?: (result: any, input: any) => McpTextContent[];
}

/**
 * Tool registration config passed to McpServer.registerTool().
 * Matches the MCP SDK's expected config shape including 2025-11-25 fields.
 */
interface ToolRegistrationConfig {
  title?: string;
  description: string;
  inputSchema: any;
  outputSchema?: any;
  annotations?: ToolAnnotations;
  _meta?: Record<string, unknown>;
}

/**
 * The part of the SDK v2 handler context (`ServerContext`) the tool wrapper
 * reads. Structural, so `@cesteral/shared` keeps no import of the SDK.
 */
interface ToolCallContext {
  /** Transport session id (undefined on stdio). */
  sessionId?: string;
  /** HTTP request info; absent on stdio. Read for the `traceparent` header (#247). */
  http?: { req?: { headers?: { get(name: string): string | null } } };
  mcpReq?: {
    /** JSON-RPC id of the `tools/call` being handled. */
    id?: string | number;
    /** The request's `params._meta` (trace context lives here, #247). */
    _meta?: unknown;
    /**
     * A 2026-07-28 request's reserved `_meta` envelope, lifted out of `_meta`:
     * where the client's per-request capabilities are (#244). Absent on a
     * 2025-era request, whose capabilities were declared at `initialize`.
     */
    envelope?: Record<string, unknown>;
    /**
     * The retry's answers (`inputResponses`) and sealed `requestState`
     * (#244). Both arrive from the client: the state is verified before use.
     */
    inputResponses?: Record<string, unknown>;
    requestState?: () => unknown;
    /**
     * Sends a `notifications/message` tied to this request, honouring the
     * client's `logging/setLevel` filter. Being request-scoped, the
     * streamable-HTTP transport writes it on this request's POST response
     * stream (#241).
     */
    log?: (level: string, data: unknown, logger?: string) => Promise<void>;
    /**
     * `elicitation/create`. NOT request-scoped on its own: SDK v2 forwards it
     * to `Server.elicitInput` with only the options it is given, so the
     * caller must pass `relatedRequestId` (#241).
     */
    elicitInput?: (params: any, options?: { relatedRequestId?: string | number }) => Promise<any>;
  };
}

const UNTICKED_REASON = "confirm_box_not_ticked";
const UNTICKED_NOTE =
  "Not applied: the confirmation was accepted, but the confirm box was not ticked. " +
  "Nothing was written. Run the call again, tick the box, then accept.";

type LoggingMessageParams = { level: string; logger?: string; data?: unknown };

/**
 * Send a `notifications/message` tied to the `tools/call` being handled (#241).
 *
 * `McpServer.sendLoggingMessage` is not request-scoped, so the SDK routes it to
 * the standalone GET SSE stream, which this fleet answers with 405: a client
 * that never opens that optional stream receives nothing. The handler
 * context's `mcpReq.log` is request-scoped (the transport writes it on the POST
 * response stream the client is already reading) and applies the client's
 * `logging/setLevel` filter itself.
 *
 * Without a context (unit-test fakes that invoke the handler directly) it falls
 * back to `server.sendLoggingMessage`.
 *
 * A 2026-07-28 request (one with the `_meta` envelope) gets nothing: MCP
 * Logging is deprecated there (SEP-2577), and the fleet's modern instances do
 * not declare it (`platform-server-factory.ts`). The same events go to Pino,
 * the OTel tool span and the InteractionLogger on both eras (#241).
 */
async function sendRelatedLoggingMessage(
  server: McpServerLike,
  ctx: ToolCallContext | undefined,
  params: LoggingMessageParams
): Promise<void> {
  if (ctx?.mcpReq?.envelope) return;
  const log = ctx?.mcpReq?.log;
  if (typeof log !== "function") return server.sendLoggingMessage(params);
  return log(params.level, params.data, params.logger);
}

/**
 * Structural type for McpServer — avoids direct dependency on @modelcontextprotocol/server.
 * Uses `any` for the elicitInput param to accommodate SDK's specific union type.
 */
interface McpServerLike {
  server: {
    elicitInput: (params: any, options?: { relatedRequestId?: string | number }) => Promise<any>;
    getClientCapabilities?: () => { elicitation?: unknown } | undefined;
    // NOTE: the SDK's `_requestHandlers` is deliberately NOT declared here.
    // It is `private` on the real `Server`, so naming it in this structural type
    // makes every concrete `McpServer` fail assignability.
    // `installRawToolArgsCapture` takes `unknown` and feature-detects instead.
  };
  sendLoggingMessage(params: { level: string; logger?: string; data?: unknown }): Promise<void>;
  registerTool(
    name: string,
    config: ToolRegistrationConfig,
    handler: (args: any, ctx?: ToolCallContext) => Promise<any>
  ): void;
}

/**
 * Options for registerToolsFromDefinitions
 */
export interface RegisterToolsOptions {
  server: McpServerLike;
  tools: ToolDefinitionForFactory[];
  logger: Logger;
  sessionId?: string;
  /**
   * Transform a tool's Zod schema before registration: every server extracts
   * the raw shape (`extractZodShape`). The factory then wraps the result for
   * SDK v2 with `toStandardSchema`, so it must return a Zod 3 schema or shape.
   */
  transformSchema: (schema: z.ZodTypeAny) => unknown;
  /**
   * Create a request context per tool invocation.
   * Injected so each server can use its own internal request-context module.
   */
  createRequestContext: (params: {
    operation: string;
    additionalContext: Record<string, unknown>;
  }) => ToolRequestContext;
  /**
   * Controls JSON formatting for default text responses when no custom responseFormatter is provided.
   * `compact` reduces token usage and is recommended when outputSchema is present.
   */
  defaultTextFormat?: "compact" | "pretty";
  platform?: string;
  packageName?: string;
  /**
   * The form of this platform's ids. An id argument in another form is refused
   * before the tool's logic runs (`id-form.ts`). Defaults to `PLAIN_ID`.
   */
  idForms?: IdForms;
  /**
   * Optional workflow id map to annotate executions by tool name.
   */
  workflowIdByToolName?: Record<string, string>;
  /**
   * Optional interaction logger for persisting tool execution data to JSONL.
   * Writes are fire-and-forget.
   */
  interactionLogger?: InteractionLogger;
  /**
   * Optional resolver to access session auth context for authorization + audit logging.
   */
  authContextResolver?: () => SessionAuthContext | undefined;
  /**
   * Maximum character length for text content blocks in tool responses.
   * Text blocks exceeding this limit are truncated with a diagnostic message.
   * Defaults to RESPONSE_CHARACTER_LIMIT (25,000).
   */
  responseCharacterLimit?: number;
  /**
   * Decision-token replay store. Defaults to a shared in-memory store (correct
   * for stdio / single-instance). On multi-instance Cloud Run with enforcement,
   * inject a distributed store via `selectJtiStore`.
   */
  jtiStore?: JtiStore;
  /** jti TTL in ms (≥ token TTL). Defaults to 600_000. */
  jtiTtlMs?: number;
  /**
   * Resolves a governed tool's manifest entry (from the attested
   * `cesteral-manifest.json`) by tool name: its published `definitionHash` — the
   * same value governance puts in the token — and the `hashAlg` that hash was
   * computed under. The verifier requires the token's signed `hashAlg` to equal
   * the entry's before comparing, so a release, not the minter, decides which
   * canonicalization a server is on. Without a resolver the definition-hash
   * binding cannot be verified: `warn` logs the gap and proceeds; `enforce` fails
   * closed.
   */
  resolveManifestEntry?: (toolName: string) => ManifestEntryRef | undefined;
  /**
   * Called when a tool invocation fails with `JsonRpcErrorCode.Unauthorized`
   * (e.g. a mid-session refresh-token rejection). HTTP servers wire this to
   * drop the session from their SessionServiceStore so the client's next
   * request re-authenticates and gets a clean HTTP 401 + authErrorHint,
   * instead of retrying forever against a session whose credentials are dead.
   * Only invoked when the registration is session-scoped (sessionId present).
   */
  onAuthError?: (sessionId: string, error: McpError) => void;
  /**
   * Env source for decision-token mode + secrets. Defaults to `process.env`;
   * injectable for tests.
   */
  governanceEnv?: Record<string, string | undefined>;
  /**
   * Env source for the confirmation `requestState` key (`MCP_REQUEST_STATE_SECRET`,
   * else derived from `MCP_AUTH_SECRET_KEY`). Defaults to `process.env`;
   * injectable for tests.
   */
  requestStateEnv?: Record<string, string | undefined>;
}

function estimatePayloadBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf-8");
  } catch {
    return 0;
  }
}

/**
 * Truncate text content blocks that exceed the character limit.
 * Non-text content blocks (e.g. image, resource) are passed through unchanged.
 *
 * @returns A new content array with oversized text blocks truncated and a
 *          diagnostic message appended indicating how much was omitted.
 */
export function truncateTextContent(
  content: Array<{ type: string; text?: string; [key: string]: unknown }>,
  limit: number
): Array<{ type: string; text?: string; [key: string]: unknown }> {
  return content.map((block) => {
    if (block.type !== "text" || typeof block.text !== "string") {
      return block;
    }
    if (block.text.length <= limit) {
      return block;
    }

    const originalLength = block.text.length;
    const truncatedText =
      block.text.slice(0, limit) +
      `\n\n--- Response truncated (${limit.toLocaleString("en-US")} of ${originalLength.toLocaleString("en-US")} characters shown). Use pagination parameters or filters to narrow results. ---`;

    return { ...block, text: truncatedText };
  });
}

/**
 * Parse a tool's arguments with its full input schema, answering a failure as
 * InvalidParams.
 *
 * The SDK validates `tools/call` arguments against the schema it was given,
 * which is the TRANSFORMED one (`transformSchema` / `extractZodShape` drop
 * `.superRefine()` / `.refine()`). A refinement failure therefore first
 * surfaces here, as a ZodError; left to the generic catch it became an
 * InternalError (-32603), telling the caller the server broke when the
 * arguments were wrong. The ZodError is recognised structurally, not with
 * `instanceof`, because a server package can resolve its own copy of zod.
 */
function parseToolInput(toolName: string, schema: z.ZodTypeAny, args: unknown): unknown {
  try {
    return schema.parse(args);
  } catch (error) {
    if (isZodErrorLike(error)) {
      const issues = error.issues.map((issue) => ({
        path: issue.path.map((part) => (typeof part === "symbol" ? String(part) : part)),
        message: issue.message,
        code: issue.code,
      }));
      const summary = issues
        .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ` : "") + issue.message)
        .join("; ");
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Invalid arguments for tool ${toolName}: ${summary}`,
        { issues }
      );
    }
    throw error;
  }
}

function isZodErrorLike(error: unknown): error is {
  issues: Array<{ path: PropertyKey[]; message: string; code: string }>;
} {
  return (
    error instanceof Error &&
    error.name === "ZodError" &&
    Array.isArray((error as { issues?: unknown }).issues)
  );
}

/**
 * The validator the MCP SDK builds from a registered `outputSchema`, rebuilt
 * here so the factory can run the same check inside its own try/catch (#204).
 *
 * Mirrors `normalizeObjectSchema` in the SDK's `server/zod-compat.js`: a raw
 * shape (every value a zod schema) becomes `z.object(shape)`, a zod object is
 * used as-is, and anything else gets no object validation. It must be built
 * from the TRANSFORMED schema the SDK receives, not `tool.outputSchema`:
 * `extractZodShape` drops `.refine()` / `.transform()` wrappers, so validating
 * the original could reject results the SDK has always accepted.
 */
function sdkEquivalentOutputValidator(transformed: unknown): z.ZodTypeAny | undefined {
  if (transformed instanceof z.ZodObject) return transformed;
  if (transformed instanceof z.ZodType || !transformed || typeof transformed !== "object") {
    return undefined;
  }
  const values = Object.values(transformed);
  if (values.length > 0 && values.every((v) => v instanceof z.ZodType)) {
    return z.object(transformed as z.ZodRawShape);
  }
  return undefined;
}

/**
 * Register all tools on an McpServer with standardized handling.
 *
 * This eliminates ~90 lines of duplicated boilerplate per server by
 * centralising: OTEL spans, input validation, context creation,
 * elicitation wiring, response formatting, error handling, and metrics.
 *
 * MCP Spec 2025-11-25 compliance:
 * - Forwards title, annotations, outputSchema to the SDK
 * - Returns structuredContent alongside content when outputSchema is defined
 */
export function registerToolsFromDefinitions(opts: RegisterToolsOptions): void {
  const {
    server,
    tools,
    logger,
    sessionId,
    transformSchema,
    createRequestContext,
    defaultTextFormat = "compact",
    platform,
    packageName,
    workflowIdByToolName = {},
    idForms,
    interactionLogger,
    authContextResolver,
    responseCharacterLimit = RESPONSE_CHARACTER_LIMIT,
    resolveManifestEntry,
    onAuthError,
  } = opts;

  if (!Number.isFinite(responseCharacterLimit) || responseCharacterLimit < 1) {
    throw new Error(
      `responseCharacterLimit must be a positive finite number, got ${responseCharacterLimit}`
    );
  }

  // The transport enforces `mcp:read` / `mcp:write` per tool name (#246).
  registerToolScopes(tools);

  const auditLogger = logger.child({ component: "audit" });
  const governanceEnv = opts.governanceEnv ?? process.env;
  const jtiStore = resolveJtiStore(opts.jtiStore);
  const jtiTtlMs = opts.jtiTtlMs ?? DEFAULT_JTI_TTL_MS;
  const requestStateKey = resolveRequestStateKey(opts.requestStateEnv ?? process.env);
  /**
   * Who a sealed `requestState` belongs to. Read per request: on a session the
   * credentials are fixed, on the stateless era `sessionId` is the principal key.
   */
  const principalOf = (): string => {
    const auth = authContextResolver?.();
    return [
      auth?.authInfo?.clientId ?? "",
      auth?.credentialFingerprint ?? "",
      sessionId ?? "",
    ].join("|");
  };
  // Set once the guard is in place (after the registration loop). Until then, and
  // if it cannot be installed, no confirmation channel is offered: irreversible
  // operations are refused rather than confirmed by nobody.
  let confirmationGuardInstalled = false;
  // The tools an account-unbound session may run (#447), named in its refusal.
  const accountFreeToolNames = tools.filter((t) => isAccountFreeTool(t.name)).map((t) => t.name);

  // Deployment footgun guard (review P3): if any governed write resolves to
  // `enforce` while the jti store in use gives no CROSS-PROCESS consume-once
  // guarantee, replay protection silently fails to hold across Cloud Run
  // instances. On a hosted deployment (or when the env declares firestore but it
  // was never wired) this is a fail-closed BOOT error — an enforce posture that
  // could double-execute a money-moving write must not start. Stdio / self-host
  // keeps the warn (in-memory is correct there).
  //
  // The signal is the store's own `distributed` declaration, not whether one was
  // injected. `Boolean(opts.jtiStore)` treated ANY injected store as safe, so
  // wiring `selectJtiStore(...)` without `GOVERNANCE_JTI_STORE=firestore` — half
  // of the documented remediation — produced silence instead of the throw the
  // unwired case correctly gets (sweep 2026-07-25, 10-F1).
  {
    const anyEnforce = tools.some((t) => {
      const c = (t.annotations as { cesteral?: CesteralToolAnnotations } | undefined)?.cesteral;
      return (
        c?.kind === "write" &&
        resolveTokenMode({ contractId: c.contractId, env: governanceEnv }) === "enforce"
      );
    });
    const safety = evaluateJtiStoreEnforcementSafety({
      anyEnforce,
      storeDistributed: jtiStore.distributed === true,
      env: governanceEnv,
    });
    if (safety.action === "throw") {
      throw new Error(`Governance jti-store misconfiguration: ${safety.reason}`);
    }
    if (safety.action === "warn") {
      logger.warn({ component: "governance", jtiStore: "non-distributed" }, safety.reason);
    }
  }

  // Fail-open visibility guard (issue #102): governance defaults to `off` off-hosted
  // (hosted deployments default to `enforce`), so a self-host deploy that never sets a
  // GOVERNANCE_TOKEN_MODE* tier ships every governed write ungoverned while the
  // manifest still advertises the tools as governed.
  // The default is intentional for staged rollout, but it must not be silent —
  // surface a single registration-time summary so an operator can see at boot
  // exactly how many governed writes are actually gated vs. running fail-open.
  {
    const governedWrites = tools.filter((t) => {
      const c = (t.annotations as { cesteral?: CesteralToolAnnotations } | undefined)?.cesteral;
      return c?.kind === "write";
    });
    if (governedWrites.length > 0) {
      const offCount = governedWrites.filter((t) => {
        const c = (t.annotations as { cesteral?: CesteralToolAnnotations } | undefined)?.cesteral;
        return c && resolveTokenMode({ contractId: c.contractId, env: governanceEnv }) === "off";
      }).length;
      const summary = {
        component: "governance",
        event: "token_mode_summary",
        governedWrites: governedWrites.length,
        ungoverned: offCount,
        gated: governedWrites.length - offCount,
      };
      if (offCount === governedWrites.length) {
        logger.warn(
          summary,
          `Governance fail-open: all ${governedWrites.length} governed write tool(s) resolve to ` +
            `token mode 'off' — no decision-token verification will run. Set a ` +
            `GOVERNANCE_TOKEN_MODE* tier (global, per-server, or per-contract) before go-live.`
        );
      } else {
        logger.info(
          summary,
          `Governance token modes resolved: ${summary.gated}/${governedWrites.length} ` +
            `governed write tool(s) gated, ${offCount} running 'off'.`
        );
      }
    }
  }

  for (const tool of tools) {
    // Build registration config with all MCP 2025-11-25 fields
    const transformedInputSchema = transformSchema(tool.inputSchema);

    // SDK v2 takes Standard Schema; the adapter publishes the JSON Schema SDK
    // v1 published for the same Zod 3 schema, so no definitionHash moves (#242).
    const toolConfig: ToolRegistrationConfig = {
      description: tool.description,
      inputSchema: toStandardSchema(
        transformedInputSchema as z.ZodTypeAny | z.ZodRawShape,
        "input"
      ),
    };

    // Forward optional title (human-readable display name)
    if (tool.title) {
      toolConfig.title = tool.title;
    }

    // Forward optional annotations (readOnlyHint, destructiveHint, etc.)
    if (tool.annotations) {
      toolConfig.annotations = tool.annotations;
    }

    // Forward optional outputSchema for structured content validation
    let transformedOutputSchema: unknown;
    if (tool.outputSchema) {
      transformedOutputSchema = transformSchema(tool.outputSchema);
      const publishedOutput = toStandardSchema(
        transformedOutputSchema as z.ZodTypeAny | z.ZodRawShape,
        "output"
      );
      if (publishedOutput) toolConfig.outputSchema = publishedOutput;
    }
    const outputValidator = sdkEquivalentOutputValidator(transformedOutputSchema);

    // #204: a tool's own declaration of where platform text sits in its
    // successful results. Validated here so a bad path fails at boot.
    let successMarker: UntrustedResultMarker | undefined;
    if (tool.untrustedContent) {
      assertValidUntrustedDeclaration(tool.name, tool.untrustedContent, !!tool.outputSchema);
      toolConfig._meta = toolListingMeta(tool.untrustedContent);
      successMarker = successResultMarker(tool.untrustedContent);
    }
    const successMeta = () => (successMarker ? { _meta: untrustedResultMeta(successMarker) } : {});

    const schemaSizeLog: Record<string, unknown> = {
      toolName: tool.name,
      inputSchemaBytes: estimatePayloadBytes(transformedInputSchema),
    };
    if (transformedOutputSchema !== undefined) {
      schemaSizeLog.outputSchemaBytes = estimatePayloadBytes(transformedOutputSchema);
    }
    logger.debug(schemaSizeLog, "Tool schema sizes");

    server.registerTool(tool.name, toolConfig, async (args: unknown, ctx?: ToolCallContext) => {
      logger.info({ toolName: tool.name, arguments: sanitizeParams(args) }, "Handling tool call");

      // Send MCP logging notification for tool invocation
      sendRelatedLoggingMessage(server, ctx, {
        level: "info",
        logger: tool.name,
        data: `Invoking tool: ${tool.name}`,
      }).catch(() => {
        /* ignore if no client connected */
      });

      const startTime = Date.now();
      // The caller's time budget (`cesteral/timeBudgetMs`) runs from here, on the
      // monotonic clock, so the two sides never need to agree on the time.
      const receivedAtMs = performance.now();
      const timeBudgetMs = readTimeBudgetMs(ctx?.mcpReq?._meta);
      const timeBudget =
        timeBudgetMs !== undefined ? startTimeBudget(timeBudgetMs, receivedAtMs) : undefined;
      const reportTimeBudget = (): void => {
        if (!timeBudget) return;
        setSpanAttribute("mcp.time_budget.ms", timeBudget.budgetMs);
        if (timeBudget.skippedReads.length > 0) {
          setSpanAttribute("mcp.time_budget.reads_skipped", timeBudget.skippedReads.length);
          logger.warn(
            {
              event: "time_budget_reads_skipped",
              toolName: tool.name,
              budgetMs: timeBudget.budgetMs,
              skippedReads: timeBudget.skippedReads,
            },
            "Reads skipped because the call's time budget could not cover them"
          );
        }
      };

      // A client-supplied `traceparent` in the request's `_meta` parents the
      // tool span, so the agent host's trace continues into ours; the HTTP
      // `traceparent` header is the fallback, then a new root (#247).
      const spanOptions = {
        parent: remoteParentFromRequest(ctx?.mcpReq?._meta, ctx?.http?.req?.headers),
      };
      const inToolSpan = <T>(fn: () => Promise<T>): Promise<T> =>
        withToolSpan(tool.name, (args as Record<string, unknown>) || {}, fn, spanOptions);

      return inToolSpan(async () => {
        let requestId: string | undefined;
        let resolvedAuthContext: SessionAuthContext | undefined;
        const auditedIdentifiers: Record<string, string | string[]> = {};

        // ALS ownership boundary:
        //   - Transport layer MAY install a request-scoped context
        //     (HTTP transport does; stdio transport does not).
        //   - Tool handler OWNS the per-invocation context used by the
        //     upstream recorder. We always install one here so:
        //       1. stdio tool calls have a store (otherwise
        //          `recordUpstreamRequest()` no-ops and the failure trail
        //          is always empty).
        //       2. Successive tool invocations within the same HTTP
        //          request don't share recorder state across calls.
        //   Do not "simplify" this to rely solely on transport ALS —
        //   stdio has no transport ALS at all.
        const parent = getRequestContext();
        const toolAlsContext: RequestContext = {
          requestId:
            parent?.requestId ?? `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
          timestamp: new Date().toISOString(),
          sessionId: sessionId ?? parent?.sessionId,
          operation: `tool:${tool.name}`,
          ...(parent ?? {}),
          // Always start with an empty recorder array so this tool call
          // sees only its own upstream attempts.
          upstreamRequests: [],
          // Set below, once the call's token verdict and round are known.
          confirmationAudit: undefined,
          timeBudget,
          // The call's effective allowlist (#505): the request's header
          // intersected with this call's `params._meta` list, so either can
          // only narrow. Held in this call's context only, never on the
          // session or its services, so one call's selection never reaches
          // another call.
          allowedAccounts: resolveAllowedAccounts({
            header: parent?.allowedAccounts,
            headerDefersToMeta: parent?.allowedAccountsDeferToMeta === true,
            meta: parseAllowedAccountsMeta(ctx?.mcpReq?._meta),
          }),
        };

        return runWithRequestContext(toolAlsContext, async () => {
          // Set just before the tool's logic runs. A declared write-outcome
          // tool that fails earlier (argument parsing, governance admission)
          // dispatched nothing, which the error answer says.
          let logicStarted = false;
          try {
            const context = createRequestContext({
              operation: `HandleToolRequest:${tool.name}`,
              additionalContext: {
                toolName: tool.name,
                input: args,
              },
            });
            requestId = context.requestId;

            // ── Account-unbound session gate ─────────────────────────────
            // An account-unbound session (#447) runs only the tools that need
            // no ad account. Its services were built for no account, so any
            // other tool is refused here, before admission or logic.
            if (authContextResolver?.()?.accountUnbound && !isAccountFreeTool(tool.name)) {
              throw new McpError(
                JsonRpcErrorCode.InvalidRequest,
                `${tool.name} needs an ad account, and this session was opened without one. ` +
                  `Without an account only ${accountFreeToolNames.join(", ") || "no tool"} can run: ` +
                  "list the accounts, then connect again naming one.",
                { reason: "account_not_selected", accountFreeTools: accountFreeToolNames }
              );
            }

            const validatedInput = parseToolInput(tool.name, tool.inputSchema, args);
            assertIdForms(tool.name, tool.inputSchema, validatedInput, idForms);
            setSpanAttribute("tool.input.validated", true);

            // ── Authorization check ──────────────────────────────────────
            if (authContextResolver) {
              resolvedAuthContext = authContextResolver();
              if (resolvedAuthContext && resolvedAuthContext.allowedAdvertisers !== undefined) {
                const input = validatedInput as Record<string, unknown>;
                const allowedAdvertisers =
                  resolvedAuthContext.allowedAdvertisers.map(normalizeScopedId);
                const scopedIdentifiers = collectScopedIdentifiers(input);

                for (const identifier of scopedIdentifiers) {
                  const path = identifier.path;
                  const value = identifier.value;

                  if (auditedIdentifiers[path]) {
                    const existing = auditedIdentifiers[path];
                    auditedIdentifiers[path] = Array.isArray(existing)
                      ? [...existing, value]
                      : [existing, value];
                  } else {
                    auditedIdentifiers[path] = value;
                  }

                  if (!allowedAdvertisers.includes(normalizeScopedId(value))) {
                    auditLogger.warn(
                      {
                        event: "tool_access_denied",
                        sessionId,
                        clientId: resolvedAuthContext.authInfo.clientId,
                        authType: resolvedAuthContext.authInfo.authType,
                        tool: tool.name,
                        scopedField: path,
                        scopedValue: value,
                        authorized: false,
                        reason: "advertiser not in allowed scope",
                      },
                      "Authorization denied"
                    );

                    recordToolExecution(tool.name, "error", Date.now() - startTime);

                    return {
                      content: [
                        {
                          type: "text" as const,
                          text: `Access denied: ${path} "${value}" is not in your authorized scope.`,
                        },
                      ],
                      isError: true,
                    };
                  }
                }
              }
            }

            // ── Per-call account allowlist (X-Cesteral-Allowed-Accounts, and
            // `cesteral/allowedAccounts` in `_meta`, intersected above) ──
            // Absent header: no restriction. Present but empty or malformed:
            // refuse every call. Otherwise every account the input names must be
            // on the list. Raised before the logic starts, so a declared write
            // tool answers a refusal. Tools that name no account in the input
            // are checked against their bound account by `assertAccountScope`.
            // `partnerId` is not an account the connection selects, so it is
            // not tested here.
            // Account-listing tools are exempt: they run before an account is chosen.
            if (!ACCOUNT_LISTING_TOOLS.has(tool.name)) {
              assertAccountAllowed(undefined, "account");
              const rawForScope = getRawToolArgs() ?? args;
              assertAllowlistEnforceable(tool.name, rawForScope);
              assertNoUndeclaredAccountKeys(
                tool.name,
                collectScopedIdentifiers(rawForScope)
                  .map((i) => i.path)
                  .filter((p) => !p.endsWith("partnerId")),
                collectScopedIdentifiers(validatedInput).map((i) => i.path)
              );
              for (const identifier of collectScopedIdentifiers(validatedInput)) {
                if (identifier.path.endsWith("partnerId")) continue;
                assertAccountAllowed(identifier.value, identifier.path);
              }
            }

            // ── Governance decision-token verification (governed writes) ──
            // Runs AFTER advertiser-scope authz (above) so an unauthorized call
            // never reaches jti consumption, and BEFORE tool.logic so an
            // enforced rejection prevents the mutation. Gated to cesteral write
            // annotations; mode `off` (the off-hosted default) is a no-op.
            let idempotencyKey: string | undefined;
            let verifiedApprovalId: string | undefined;
            const cesteralAnnotation = (
              tool.annotations as { cesteral?: CesteralToolAnnotations } | undefined
            )?.cesteral;
            if (cesteralAnnotation?.kind === "write") {
              const configuredMode = resolveTokenMode({
                contractId: cesteralAnnotation.contractId,
                env: governanceEnv,
              });
              // Effect-class writes are now token-governed identically to
              // entity-class writes. The governance control plane mints a live
              // decision token for admitted effect writes (Phase 2), so they
              // flow through the exact same verify path below — there is no
              // effect-specific fork. The only effect-specific note is that
              // effect writes have no read-partner/snapshot, which is
              // irrelevant to token verification (verify is writeClass-agnostic).
              //
              // Behaviour by configured mode (the operator's explicit intent):
              //  - `off`     → no-op (read-only behaviour preserved; off-hosted default).
              //  - `warn`    → verify + log the verdict; never block.
              //  - `enforce` → block on a bad verdict or an unresolved
              //                definition hash; on ok, expose jti as
              //                idempotencyKey.
              const mode = configuredMode;
              if (mode !== "off") {
                const manifestEntry = resolveManifestEntry?.(tool.name);
                // Under enforce, an unresolved definition hash means the binding
                // cannot be fully verified — fail closed rather than admit a
                // partially-bound token.
                if (mode === "enforce" && manifestEntry === undefined) {
                  logger.warn(
                    {
                      component: "governance-audit",
                      event: "decision_token_verification",
                      status: "rejected",
                      reasonCode: "DEFINITION_HASH_UNRESOLVED",
                      mode,
                      contractId: cesteralAnnotation.contractId,
                      toolName: tool.name,
                    },
                    "decision token: definition hash unresolved under enforce (no manifest resolver)"
                  );
                  recordToolExecution(tool.name, "error", Date.now() - startTime);
                  throw new McpError(
                    JsonRpcErrorCode.Unauthorized,
                    `Governance: cannot verify decision token for ${tool.name} ` +
                      `(definition hash unavailable)`
                  );
                }

                // Warn (or enforce with a resolver): verify every binding. When
                // the definition hash is unresolved (warn only), it is passed as
                // undefined so the OTHER bindings — signature, claims, expiry,
                // issuer/audience, actionHash, replay — all still run, and the
                // verdict reports definitionHashVerified:false.
                // The executable args are the RAW wire arguments, which is what
                // `canonicalizeExecutableArgs` is contracted to receive and what the
                // minter hashes when it dispatches the call. They are handed to the
                // verifier UNHASHED: which canonicalization applies is named by the
                // token's signed `hashAlg`, which is only known once the verifier has
                // checked the signature, so the hash cannot be computed here.
                //
                // `args` here are POST-validation: the MCP SDK parses
                // `params.arguments` against the tool's `inputSchema` before
                // invoking this handler, so every `.default()` in the schema — at
                // any depth — is already materialized. Hashing that object made
                // the two sides disagree for any governed write carrying a
                // non-excluded default, and the call was rejected as
                // `action_hash_mismatch` under `enforce` (sweep 2026-07-25,
                // 10-F2). `installRawToolArgsCapture` preserves the unparsed
                // shape so the verifier hashes the same bytes the minter did.
                //
                // The fallback to `args` is the pre-fix behaviour, used only when
                // capture could not be installed (logged once at registration).
                // It cannot admit a forged call — materializing a default can only
                // ADD a key the client did not send, never change one it did — so
                // the fallback risks a false rejection, not a bypass.
                const rawToolArgs = getRawToolArgs();
                const executableArgs = canonicalizeExecutableArgs({
                  rawArgs: rawToolArgs !== undefined ? rawToolArgs : args,
                  // `executableArgsExclude` is required by the authoring type but
                  // OPTIONAL in the (deliberately loose) release Zod schema, so a
                  // tool minted before the field existed can reach here undefined.
                  // `canonicalizeExecutableArgs` calls `exclude.includes(...)` and
                  // would throw on undefined — defaulting to `[]` keeps a verify
                  // (even under warn) from crashing the write instead of verifying.
                  exclude: cesteralAnnotation.executableArgsExclude ?? [],
                });
                const verdict = await verifyDecisionToken({
                  token: getRequestContext()?.decisionToken,
                  secrets: {
                    current: governanceEnv.GOVERNANCE_DECISION_TOKEN_SECRET ?? "",
                    previous: governanceEnv.GOVERNANCE_DECISION_TOKEN_SECRET_PREVIOUS,
                  },
                  expected: {
                    contractId: cesteralAnnotation.contractId,
                    definitionHash: manifestEntry?.definitionHash,
                    definitionHashAlg: manifestEntry?.hashAlg,
                    executableArgs,
                  },
                  jtiStore,
                  jtiTtlMs,
                });
                logDecisionTokenVerdict(logger, {
                  verdict,
                  mode,
                  contractId: cesteralAnnotation.contractId,
                  toolName: tool.name,
                });
                if (mode === "enforce" && !verdict.ok) {
                  recordToolExecution(tool.name, "error", Date.now() - startTime);
                  throw new McpError(
                    JsonRpcErrorCode.Unauthorized,
                    `Governance decision token rejected: ${verdict.reasonCode}`
                  );
                }
                if (verdict.ok && verdict.claims?.jti) {
                  idempotencyKey = verdict.claims.jti;
                }
                if (verdict.ok) verifiedApprovalId = verdict.claims?.approvalId;
              }
            }

            // Confirmation is a Multi Round-Trip Request (#244): `elicitInput`
            // answers from this retry's `inputResponses`, or throws
            // `ConfirmationRequired`, which becomes an `input_required` result
            // below. The client's capability is read per request (the `_meta`
            // envelope on 2026-07-28, `initialize` on 2025). With no capability,
            // `elicitInput` stays undefined, so the helpers refuse irreversible
            // operations (unless `MCP_ELICIT_DESTRUCTIVE=skip`).
            // The round is resolved here, not only in the guard: the legacy shim
            // re-enters this callback in-process, past the guard.
            const rawToolArgs = getRawToolArgs();
            const canElicit =
              confirmationGuardInstalled &&
              rawToolArgs !== undefined &&
              clientCanElicit(ctx?.mcpReq?.envelope, server.server.getClientCapabilities?.());
            const round = canElicit
              ? resolveRound({
                  key: requestStateKey,
                  tool: tool.name,
                  rawArgs: rawToolArgs,
                  requestState: ctx?.mcpReq?.requestState?.(),
                  inputResponses: ctx?.mcpReq?.inputResponses,
                  principal: principalOf(),
                })
              : undefined;

            // What a confirmation's audit record needs about this call. On the
            // call's own request context, so `confirmDestructive` reads it and
            // none of its call sites change. Digests and tags only.
            const dryRun = (validatedInput as { dry_run?: unknown } | null)?.dry_run === true;
            toolAlsContext.confirmationAudit = {
              logger,
              toolName: tool.name,
              argsDigest: digestArguments(rawToolArgs !== undefined ? rawToolArgs : args),
              principalTag: principalTag(requestStateKey, principalOf()),
              jti: idempotencyKey,
              // Set only on a verified verdict (above): with `jti`, it is what
              // lets `confirmDestructive` take a governance approval as the
              // confirmation (B6). Never on a dry run.
              approvalId: verifiedApprovalId,
              dryRun,
              isCarriedAnswer: (params) =>
                round?.carried.has(requestKeyFor(params as ElicitParams)) ?? false,
            };

            const sdkContext: ToolSdkContext = {
              requestId: context.requestId,
              sessionId,
              elicitInput: round
                ? createElicitInput({
                    round,
                    dryRun,
                    // The approval's nonce shares the governance store, under its own prefix.
                    consumeNonce: (nonce) =>
                      jtiStore.consumeOnce(
                        `${APPROVAL_NONCE_PREFIX}${nonce}`,
                        REQUEST_STATE_TTL_SECONDS * 1000
                      ),
                  })
                : undefined,
              sendLoggingMessage: async (params) => {
                return sendRelatedLoggingMessage(server, ctx, params);
              },
              idempotencyKey,
            };
            const interactionContext: ToolInteractionContext = {
              toolName: tool.name,
              operation: `tool:${tool.name}`,
              workflowId: workflowIdByToolName[tool.name],
              platform,
              packageName,
              requestId: context.requestId,
            };
            if (platform) setSpanAttribute("mcp.platform", platform);
            if (packageName) setSpanAttribute("mcp.server.package", packageName);
            if (interactionContext.workflowId) {
              setSpanAttribute("mcp.workflow.id", interactionContext.workflowId);
            }

            let result: unknown;
            try {
              logicStarted = true;
              result = await tool.logic(validatedInput, context, sdkContext);
            } catch (thrown) {
              if (!(thrown instanceof ConfirmationRequired)) throw thrown;
              // The handler asked a question instead of acting. Nothing was
              // written (confirmation precedes every platform write; an upstream
              // PUT/PATCH/DELETE before it is a bug and fails loudly below).
              const wrote = getRecordedUpstreamRequests().find((r) =>
                /^(PUT|PATCH|DELETE)$/i.test(r.method)
              );
              if (wrote) {
                logger.error(
                  { toolName: tool.name, method: wrote.method },
                  "confirmation requested after an upstream write"
                );
                throw new McpError(
                  JsonRpcErrorCode.InternalError,
                  `Tool ${tool.name} asked for confirmation after writing upstream`
                );
              }
              // This round consumed the decision token's jti, but it does not
              // execute the write. Give it back so the retry, which carries the
              // same token, is not rejected as a replay.
              if (idempotencyKey) {
                if (jtiStore.release) {
                  await jtiStore.release(idempotencyKey).catch((releaseError: unknown) => {
                    logger.warn(
                      { err: releaseError, toolName: tool.name },
                      "decision-token jti release failed; the confirmed retry will be refused as a replay"
                    );
                  });
                } else {
                  logger.warn(
                    { toolName: tool.name },
                    "jti store cannot release a jti; the confirmed retry will be refused as a replay"
                  );
                }
              }
              logger.info(
                { toolName: tool.name, requestId: context.requestId },
                "Tool answered input_required (confirmation)"
              );
              return buildInputRequired(requestStateKey, principalOf(), round!, thrown);
            }

            // #204: validate output HERE, not only in the SDK. The SDK's own
            // output-validation error quotes zod's message, which can quote the
            // rejected value, and that value came from the platform. Built by
            // the SDK, that error bypassed this factory's catch and went out
            // without the untrusted marker. Thrown here, it is caught below,
            // logged as a failure, and marked. Same schema, message and code
            // as the SDK's check, so a result that passes here passes there.
            if (outputValidator) {
              const parsed = await outputValidator.safeParseAsync(result);
              if (!parsed.success) {
                throw new McpError(
                  JsonRpcErrorCode.InvalidParams,
                  `Output validation error: Invalid structured content for tool ${tool.name}: ${parsed.error.message}`
                );
              }
            }
            setSpanAttribute("mcp.tool.execution.success", true);
            reportTimeBudget();

            const durationMs = Date.now() - startTime;
            setSpanAttribute("mcp.tool.execution.latency_ms", durationMs);

            // ── Interaction logging (fire-and-forget) ────────────────────
            if (interactionLogger) {
              const logEntry: InteractionLogEntry = {
                type: "tool_call",
                ts: new Date().toISOString(),
                sessionId: sessionId ?? "unknown",
                tool: tool.name,
                params: sanitizeParams(args) as Record<string, unknown>,
                success: true,
                durationMs,
                workflowId: interactionContext.workflowId,
                platform,
                packageName,
                requestId: context.requestId,
              };
              interactionLogger.append(logEntry);
            }

            // A tool reports any unconfirmed call as `user_declined`. Where the
            // user accepted but left the box unticked, say that instead (#428).
            const unticked =
              toolAlsContext.confirmationAudit?.uncheckedAccept === true &&
              (result as { declineReason?: unknown } | null)?.declineReason === "user_declined";
            if (unticked) {
              result = { ...(result as object), declineReason: UNTICKED_REASON };
            }

            // The tool's own text says the user cancelled, so it is replaced.
            const rawContent = unticked
              ? [{ type: "text" as const, text: UNTICKED_NOTE }]
              : tool.responseFormatter
                ? tool.responseFormatter(result, validatedInput)
                : [
                    {
                      type: "text" as const,
                      text:
                        defaultTextFormat === "pretty"
                          ? JSON.stringify(result, null, 2)
                          : JSON.stringify(result),
                    },
                  ];

            // Truncate oversized text content blocks to prevent context window overflow
            const content = truncateTextContent(rawContent, responseCharacterLimit);

            if (content.some((block, i) => block !== rawContent[i])) {
              logger.warn(
                {
                  toolName: tool.name,
                  requestId: context.requestId,
                  limit: responseCharacterLimit,
                },
                "Tool response text truncated"
              );
            }

            if (tool.outputSchema && tool.responseFormatter) {
              const hasVerbosePayloadText = content.some(
                (item) =>
                  item?.type === "text" &&
                  typeof item.text === "string" &&
                  (item.text.includes("Full Data:") || item.text.length > 6_000)
              );
              if (hasVerbosePayloadText) {
                logger.warn(
                  { toolName: tool.name },
                  "Structured tool response text appears verbose; prefer concise summaries with structuredContent"
                );
              }
            }

            logger.info(
              { toolName: tool.name, requestId: context.requestId },
              "Tool executed successfully"
            );

            // Send MCP logging notification for successful completion
            sendRelatedLoggingMessage(server, ctx, {
              level: "info",
              logger: tool.name,
              data: `Tool ${tool.name} completed successfully`,
            }).catch(() => {
              /* ignore if no client connected */
            });

            if (resolvedAuthContext) {
              auditLogger.info(
                {
                  event: "tool_access",
                  sessionId,
                  clientId: resolvedAuthContext.authInfo.clientId,
                  authType: resolvedAuthContext.authInfo.authType,
                  tool: tool.name,
                  authorized: true,
                  durationMs,
                  success: true,
                  ...auditedIdentifiers,
                },
                "Tool access"
              );
            }

            recordToolExecution(tool.name, "success", Date.now() - startTime);

            // MCP Spec 2025-11-25: return structuredContent alongside content
            // when outputSchema is defined. This enables typed result parsing.
            if (tool.outputSchema) {
              return {
                content,
                structuredContent: result,
                ...successMeta(),
              };
            }

            return { content, ...successMeta() };
          } catch (error) {
            recordSpanError(error as Error);
            setSpanAttribute("mcp.tool.execution.success", false);
            reportTimeBudget();
            if (error instanceof McpError) {
              setSpanAttribute("mcp.tool.error_class", error.code);
            }

            recordToolExecution(tool.name, "error", Date.now() - startTime);

            if (resolvedAuthContext) {
              auditLogger.info(
                {
                  event: "tool_access",
                  sessionId,
                  clientId: resolvedAuthContext.authInfo.clientId,
                  authType: resolvedAuthContext.authInfo.authType,
                  tool: tool.name,
                  authorized: true,
                  durationMs: Date.now() - startTime,
                  success: false,
                  ...auditedIdentifiers,
                },
                "Tool access (error)"
              );
            }

            const mcpError = ErrorHandler.handleError(
              error,
              { operation: `tool:${tool.name}`, input: args },
              logger
            );

            // A dead credential (expired/revoked refresh token, invalidated
            // access token) makes every later call on this session fail the
            // same way. Let the server drop the session so the next request
            // re-authenticates at the transport and surfaces HTTP 401.
            if (onAuthError && sessionId && mcpError.code === JsonRpcErrorCode.Unauthorized) {
              try {
                onAuthError(sessionId, mcpError);
              } catch (hookError) {
                logger.warn(
                  { err: hookError, sessionId, tool: tool.name },
                  "onAuthError hook failed (continuing with error response)"
                );
              }
            }

            // Log structured failure: params + error + captured upstream
            // HTTP trail so analysts can diagnose why the platform rejected
            // the call without replaying it.
            if (interactionLogger) {
              const upstream = getRecordedUpstreamRequests();
              interactionLogger.logFailure({
                ts: new Date().toISOString(),
                sessionId: sessionId ?? "unknown",
                tool: tool.name,
                params: sanitizeParams(args) as Record<string, unknown>,
                durationMs: Date.now() - startTime,
                workflowId: workflowIdByToolName[tool.name],
                platform,
                packageName,
                requestId,
                errorCode: mcpError.code,
                errorMessage: mcpError.message,
                errorData: ErrorHandler.sanitizeErrorData(mcpError.data),
                upstream: upstream.length > 0 ? upstream : undefined,
              });
            }

            // Send MCP logging notification for tool failure
            sendRelatedLoggingMessage(server, ctx, {
              level: "error",
              logger: tool.name,
              // `mcpError.message`, not `(error as Error).message` (#741 H-2).
              // The raw error is whatever was thrown — for an upstream failure
              // its message embeds the platform's response body — and this
              // notification goes to the connected client. `mcpError` has been
              // through the McpError constructor's redaction; the original has
              // not. The error payload below already used `mcpError`; this was
              // the one sink still reading around it.
              data: `Tool ${tool.name} failed: ${mcpError.message}`,
            }).catch(() => {
              /* ignore if no client connected */
            });

            const sanitizedData = ErrorHandler.sanitizeErrorData(mcpError.data);

            // Stack traces are written to server-side logs only (see ErrorHandler.handleError).
            // Never send them to the client — they leak local filesystem paths and internals.
            const errorPayload: Record<string, unknown> = {
              error: mcpError.message,
              code: mcpError.code,
              data: sanitizedData ?? null,
            };

            // A tool that declares `writeOutcomeVersion` states what its write
            // did on its error answers too. The logic attaches the outcome to
            // what it throws; a failure that carries none is a refusal when the
            // logic never started and unknown when it did. A dry run writes
            // nothing and states no outcome.
            const declared = (
              tool.annotations as { cesteral?: CesteralToolAnnotations } | undefined
            )?.cesteral;
            const declaresWriteOutcome =
              declared?.kind === "write" && declared.writeOutcomeVersion !== undefined;
            const isDryRun =
              typeof args === "object" &&
              args !== null &&
              (args as Record<string, unknown>).dry_run === true;
            const writeOutcome =
              declaresWriteOutcome && !isDryRun
                ? (writeOutcomeOf(error) ?? fallbackWriteOutcome(error, logicStarted))
                : undefined;
            if (writeOutcome) errorPayload.writeOutcome = writeOutcome;

            return {
              ...(writeOutcome ? { structuredContent: { writeOutcome } } : {}),
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify(errorPayload),
                },
              ],
              isError: true,
              // #204: `error` and `data` can embed the platform's own response
              // text. Marked on every error result — see
              // TOOL_ERROR_UNTRUSTED_MARKER for why not only upstream ones.
              // A stated outcome can carry the platform's own error message and
              // body as refusal evidence; mark those fields too.
              _meta: untrustedResultMeta(
                writeOutcome
                  ? { ...TOOL_ERROR_UNTRUSTED_MARKER, structuredPaths: ["$.writeOutcome.evidence"] }
                  : TOOL_ERROR_UNTRUSTED_MARKER
              ),
            };
          }
        }); // end runWithRequestContext(toolAlsContext)
      });
    });
  }

  // Preserve the unparsed `tools/call` arguments for governance actionHash
  // verification. Installed after the loop because `McpServer` only creates its
  // `tools/call` handler on the first `registerTool`.
  const rawArgsCaptureInstalled = installRawToolArgsCapture(server.server);
  confirmationGuardInstalled = installConfirmationGuard(server.server, {
    key: requestStateKey,
    principalOf,
  });
  // Input validation runs in the SDK before the callback above, so its error
  // answers carry no write outcome unless added here.
  const writeOutcomeTools = new Set(
    tools
      .filter((t) => {
        const c = (t.annotations as { cesteral?: CesteralToolAnnotations } | undefined)?.cesteral;
        return c?.kind === "write" && c.writeOutcomeVersion !== undefined;
      })
      .map((t) => t.name)
  );
  if (writeOutcomeTools.size > 0) installWriteOutcomeBackstop(server.server, writeOutcomeTools);
  if (!confirmationGuardInstalled) {
    logger.error(
      { component: "confirmation", event: "guard_unavailable" },
      "confirmation: could not guard tools/call; no confirmation channel is offered and " +
        "irreversible operations will be refused (unless MCP_ELICIT_DESTRUCTIVE=skip)"
    );
  }
  const hasGovernedWrite = tools.some(
    (t) =>
      (t.annotations as { cesteral?: CesteralToolAnnotations } | undefined)?.cesteral?.kind ===
      "write"
  );
  if (!rawArgsCaptureInstalled && hasGovernedWrite) {
    // Not fatal, and deliberately not fail-closed: without capture the verifier
    // hashes the parsed args, which is exactly the pre-fix behaviour. That
    // cannot admit a forged call (the bypass direction was always closed) but it
    // can reject a legitimate one whose schema carries a default, so it is worth
    // alerting on rather than swallowing.
    logger.warn(
      { component: "governance-audit", event: "raw_tool_args_capture_unavailable" },
      "governance: raw tools/call arguments unavailable — actionHash falls back to " +
        "post-validation args and may spuriously mismatch for tools with schema defaults"
    );
  }

  logger.info({ toolCount: tools.length }, "Registered MCP tools");
}

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { randomUUID } from "crypto";
import { AsyncLocalStorage } from "async_hooks";
import type { ConfirmationAuditScope } from "../../governance/audit.js";
import type { TimeBudget } from "../http/time-budget.js";

/**
 * Request context for tracking requests across async boundaries.
 *
 * Unified interface used by both:
 * - Transport layer (AsyncLocalStorage propagation via `runWithRequestContext`)
 * - Tool/operation layer (per-invocation context via `createOperationContext`)
 *
 * The index signature allows parent/additional context to be merged in.
 */
export interface RequestContext {
  requestId: string;
  sessionId?: string;
  userId?: string;
  timestamp: string;
  service?: string;
  operation?: string;
  /**
   * Raw `X-Cesteral-Decision-Token` header value, when present on the incoming
   * request. The HTTP transport sets this; the tool-handler factory reads it to
   * verify governed write calls. Typed explicitly (not left to the index
   * signature) so consumers get `string | undefined`, not `unknown`.
   */
  decisionToken?: string;
  /**
   * Set by the tool-handler factory for the tool call it runs: what a
   * destructive-operation confirmation's audit record needs to know about the
   * call (tool, args digest, principal tag, verified token ids). Read by
   * `confirmDestructive`, so none of the confirmation call sites pass it.
   */
  confirmationAudit?: ConfirmationAuditScope;
  /**
   * Parsed `X-Cesteral-Allowed-Accounts` header of the incoming request. The HTTP
   * transport sets it; `undefined` means the header was absent (no restriction),
   * `[]` means it was present but empty or malformed (refuse every call).
   * Inside a tool call the tool-handler factory replaces it with the call's
   * effective allowlist: this header intersected with the call's
   * `params._meta["cesteral/allowedAccounts"]` (`resolveAllowedAccounts`).
   */
  allowedAccounts?: string[];
  /**
   * True when the header's value is `@meta` (`ALLOWED_ACCOUNTS_IN_META`): the
   * list travels in each call's `params._meta` instead. `allowedAccounts` is
   * then `[]`, so anything that runs outside a tool call refuses.
   */
  allowedAccountsDeferToMeta?: boolean;
  /**
   * The caller's per-call time budget (`cesteral/timeBudgetMs`), started when the
   * request arrived. Set by the tool-handler factory only when the request sent a
   * valid one; every upstream step reads it (`utils/http/time-budget.ts`).
   */
  timeBudget?: TimeBudget;
  [key: string]: unknown;
}

/**
 * AsyncLocalStorage instance for propagating RequestContext
 * across the full request lifecycle: transport → server → tool → service → API call.
 */
export const requestContextStorage = new AsyncLocalStorage<RequestContext>();

/**
 * Create a new request context
 */
export function createRequestContext(service: string, userId?: string): RequestContext {
  return {
    requestId: randomUUID(),
    userId,
    timestamp: new Date().toISOString(),
    service,
  };
}

/**
 * Run a function within a request context.
 * All async code within `fn` can access the context via `getRequestContext()`.
 */
export function runWithRequestContext<T>(ctx: RequestContext, fn: () => T): T {
  return requestContextStorage.run(ctx, fn);
}

/**
 * Get the current request context (if any).
 * Returns undefined if called outside of a `runWithRequestContext` scope.
 */
export function getRequestContext(): RequestContext | undefined {
  return requestContextStorage.getStore();
}

/**
 * Get the current request ID, falling back to "unknown" if not in a request context.
 */
export function getRequestId(): string {
  return requestContextStorage.getStore()?.requestId ?? "unknown";
}

/**
 * Extract request ID from headers, falling back to a new UUID.
 */
export function extractRequestId(headers: Record<string, string | string[] | undefined>): string {
  const requestId = headers["x-request-id"];
  if (typeof requestId === "string") {
    return requestId;
  }
  return randomUUID();
}

// ─── Operation-level context (formerly internal/request-context.ts) ───────

/**
 * Generate a unique request ID with `req-` prefix.
 */
export function generateRequestContextId(): string {
  return `req-${randomUUID()}`;
}

/**
 * Create a request context for tool/operation tracking.
 * Supports merging parent context and additional context fields.
 */
export function createOperationContext(params?: {
  parentContext?: Record<string, unknown>;
  additionalContext?: Record<string, unknown>;
  operation?: string;
}): RequestContext {
  const requestId = (params?.parentContext?.requestId as string) ?? generateRequestContextId();

  return {
    requestId,
    timestamp: new Date().toISOString(),
    ...params?.parentContext,
    ...params?.additionalContext,
    operation: params?.operation,
  };
}

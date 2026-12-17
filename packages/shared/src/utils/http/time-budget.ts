// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The per-call time budget of a governed write (cesteral-governance-layer#3689).
 *
 * WHY: the platform's MCP client gives a governed write a fixed time (120 s) and
 * records it `unknown` when that runs out, while the connector keeps going: it
 * does not cancel when the client disconnects. Most of a long write is waiting
 * (limiter queue, backoff sleeps, retries after the client has already given
 * up), so the connector can avoid it if it knows how long the client will wait.
 *
 * THE CHANNEL: the caller sends its remaining time, in whole milliseconds, in the
 * `tools/call` request's `params._meta` under {@link TIME_BUDGET_META_KEY}. It is
 * RELATIVE, so the two clocks never have to agree; the connector starts its own
 * monotonic clock (`performance.now()`, never `Date.now()`) when the request
 * arrives. A request without it, or with an invalid value, behaves exactly as
 * before, so older clients keep working.
 *
 * THE RULES (enforced in the shared layer, so no tool passes the deadline by
 * hand; the budget travels in the request's AsyncLocalStorage context):
 *
 * - `RateLimiter.consume` refuses a wait that would cross the deadline, before
 *   it reserves a slot.
 * - `executeWithRetry` checks before every attempt, clamps each attempt's fetch
 *   timeout to the time left, and never sleeps a backoff past the deadline.
 * - `fetchWithTimeout` (every upstream request, token fetches included) clamps
 *   its timeout and refuses to start with too little time left.
 * - `pollUntilComplete` stops polling at the deadline.
 * - `fetchWithTimeout` keeps the deadline armed after the headers arrive, until
 *   the body is read to its end (`body` stage): a body still arriving at the
 *   deadline is cancelled and its read fails with the stop.
 *
 * HOW A STOP IS REPORTED: an `McpError` with code `DeadlineExceeded` (-32008) and
 * `data.reason`:
 *
 * - `deadline_before_dispatch`: no request that could change anything upstream
 *   had been sent by this tool call. The write outcome is `refused` with
 *   `pre_dispatch` evidence (`classifyUpstreamWriteError`).
 * - `deadline_after_dispatch`: a write request had left (a stop before a
 *   re-send, a poll after the write). The first attempt may have applied: the
 *   outcome is `unknown`.
 *
 * A deadline stop is never `applied`, and is `refused` only when nothing was
 * sent. "Nothing was sent" is tracked, not assumed: the first non-read request
 * to begin (in `fetchWithTimeout`, or `executeWithRetry` for a write attempt)
 * sets {@link TimeBudget.writeMayHaveLeft}, and it stays set.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { McpError, JsonRpcErrorCode } from "../mcp-errors.js";
import type { McpErrorData } from "../mcp-errors.js";
import { getRequestContext } from "../observability/request-context.js";
import { redactUrl } from "../observability/secret-redaction.js";
import { TIME_BUDGET_META_KEY } from "../mcp/untrusted-content.js";

export { TIME_BUDGET_META_KEY };

/** `data.reason` of a stop when no request that could change anything had left. */
export const DEADLINE_BEFORE_DISPATCH = "deadline_before_dispatch" as const;
/** `data.reason` of a stop after a write request may have left: its outcome is unknown. */
export const DEADLINE_AFTER_DISPATCH = "deadline_after_dispatch" as const;

/** The longest budget the connector accepts: 15 minutes. A larger value is ignored. */
export const TIME_BUDGET_MAX_MS = 900_000;

/**
 * The least time an upstream attempt is worth starting with. Below it the
 * connector stops instead: an attempt that cannot finish only holds the caller's
 * later writes for nothing.
 */
export const TIME_BUDGET_MIN_ATTEMPT_MS = 2_000;

/** Where in the request a stop happened. */
export type TimeBudgetStage =
  | "rate_limiter"
  | "token"
  | "attempt"
  | "retry"
  | "backoff"
  | "fetch"
  | "poll"
  | "body";

/** A read the call skipped because the budget could not cover it. */
export interface SkippedRead {
  stage: TimeBudgetStage;
  method: string;
  /** Redacted. */
  url: string;
  remainingMs: number;
}

const MAX_RECORDED_SKIPS = 20;

/** The time budget of one tool call. */
export interface TimeBudget {
  /** The validated budget the caller sent, in ms. */
  readonly budgetMs: number;
  /** The monotonic reading when the request arrived. */
  readonly startedAtMs: number;
  /** The monotonic clock; `performance.now()` unless a test injects one. */
  readonly now: () => number;
  /**
   * Set once a request that could change something upstream has begun. It
   * decides whether a later stop is `deadline_before_dispatch` (refused) or
   * `deadline_after_dispatch` (unknown), so it only ever goes from false to true.
   */
  writeMayHaveLeft: boolean;
  /** Reads the call skipped for want of time, for the log. Bounded. */
  readonly skippedReads: SkippedRead[];
}

/**
 * Read the budget a request sent: a whole number of milliseconds from 1 to
 * {@link TIME_BUDGET_MAX_MS}. Anything else (a string, a float, zero, a negative
 * number, `NaN`, a value over the cap) is ignored, which means no budget.
 */
export function parseTimeBudgetMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  if (value < 1 || value > TIME_BUDGET_MAX_MS) return undefined;
  return value;
}

/** The budget in a request's `params._meta`, if it carries a valid one. */
export function readTimeBudgetMs(meta: unknown): number | undefined {
  if (typeof meta !== "object" || meta === null) return undefined;
  return parseTimeBudgetMs((meta as Record<string, unknown>)[TIME_BUDGET_META_KEY]);
}

/**
 * Start a budget's clock. `startedAtMs` is when the request arrived (the factory
 * takes it as its first act); `now` is injectable for tests.
 */
export function startTimeBudget(
  budgetMs: number,
  startedAtMs?: number,
  now: () => number = () => performance.now()
): TimeBudget {
  return {
    budgetMs,
    startedAtMs: startedAtMs ?? now(),
    now,
    writeMayHaveLeft: false,
    skippedReads: [],
  };
}

/** The current tool call's budget; `undefined` when the caller sent none. */
export function getTimeBudget(): TimeBudget | undefined {
  return getRequestContext()?.timeBudget;
}

export function elapsedBudgetMs(budget: TimeBudget): number {
  return budget.now() - budget.startedAtMs;
}

export function remainingBudgetMs(budget: TimeBudget): number {
  return budget.budgetMs - elapsedBudgetMs(budget);
}

/**
 * Milliseconds left in the current call's budget, or `undefined` when it has
 * none. Never negative.
 */
export function currentRemainingBudgetMs(): number | undefined {
  const budget = getTimeBudget();
  return budget ? Math.max(0, Math.floor(remainingBudgetMs(budget))) : undefined;
}

// ---------------------------------------------------------------------------
// Who counts a request as a write dispatch
// ---------------------------------------------------------------------------

/**
 * `attempt`: `executeWithRetry` is sending a request. It has already checked the
 * time, clamped the timeout and recorded the dispatch itself (it knows whether
 * the request is a write, which a POST read is not), so `fetchWithTimeout` only
 * applies the clamp. `headers`: `executeWithRetry` is building auth headers; a
 * token fetch is not a write, so it is bounded but never counted as a dispatch.
 * Neither (a direct call): `fetchWithTimeout` decides from the method.
 */
type DispatchScope = "attempt" | "headers";
const dispatchScope = new AsyncLocalStorage<DispatchScope>();

export function currentDispatchScope(): DispatchScope | undefined {
  return dispatchScope.getStore();
}

export function runInHeadersScope<T>(fn: () => T): T {
  return dispatchScope.run("headers", fn);
}

/**
 * What `executeWithRetry`'s attempt is: a POST can be a read (`readOnly`), which
 * the method alone does not show. `fetchWithTimeout` reads it to give a read's
 * body the same post-write reserve as the read's request.
 */
const attemptKind = new AsyncLocalStorage<BudgetRequestKind>();

export function currentAttemptKind(): BudgetRequestKind | undefined {
  return dispatchScope.getStore() === "attempt" ? attemptKind.getStore() : undefined;
}

export function runInAttemptScope<T>(fn: () => T, kind?: BudgetRequestKind): T {
  return dispatchScope.run("attempt", () =>
    kind === undefined ? fn() : attemptKind.run(kind, fn)
  );
}

/**
 * The time a read made after a write may have left must leave free for the
 * write's own answer to travel back ({@link claimAttemptMs}); zero otherwise.
 */
export function postWriteReserveMs(budget: TimeBudget, kind: BudgetRequestKind): number {
  return kind === "read" && budget.writeMayHaveLeft ? TIME_BUDGET_MIN_ATTEMPT_MS : 0;
}

const READ_ONLY_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export function isReadOnlyMethod(method: string | undefined): boolean {
  return READ_ONLY_METHODS.has((method ?? "GET").toUpperCase());
}

/** A request that could change something upstream is about to be sent. */
export function noteWriteDispatch(): void {
  const budget = getTimeBudget();
  if (budget) budget.writeMayHaveLeft = true;
}

// ---------------------------------------------------------------------------
// Stops
// ---------------------------------------------------------------------------

/** What kind of request wants the time. */
export type BudgetRequestKind = "write" | "read" | "auth";

export interface BudgetStopDetail {
  stage: TimeBudgetStage;
  /** The time the step needed, including the floor. */
  requiredMs: number;
  kind?: BudgetRequestKind;
  method?: string;
  url?: string;
  /** Force `deadline_after_dispatch` (a poll always follows a dispatch). */
  afterDispatch?: boolean;
  /** The answer that made the caller retry, for the message. */
  lastError?: { message: string; httpStatus?: number; retryAfterMs?: number };
}

const STAGE_TEXT: Record<TimeBudgetStage, string> = {
  rate_limiter: "wait in the rate limiter's queue",
  token: "fetch an access token",
  attempt: "send the upstream request",
  retry: "re-send the upstream request",
  backoff: "wait out the backoff and re-send",
  fetch: "send the upstream request",
  poll: "keep polling",
  body: "finish reading the upstream answer",
};

/** The error and its data for a stop, without throwing; see {@link budgetStop}. */
export function describeBudgetStop(
  budget: TimeBudget,
  detail: BudgetStopDetail
): { message: string; data: McpErrorData } {
  const remainingMs = Math.max(0, Math.floor(remainingBudgetMs(budget)));
  const afterDispatch = detail.afterDispatch ?? budget.writeMayHaveLeft;
  const reason = afterDispatch ? DEADLINE_AFTER_DISPATCH : DEADLINE_BEFORE_DISPATCH;
  const consequence = afterDispatch
    ? "A write request may already have been applied, so its outcome is unknown."
    : "No write request was sent.";
  const last = detail.lastError
    ? ` The last answer was: ${detail.lastError.message.slice(0, 300)}`
    : "";
  if (detail.kind === "read") {
    const skipped: SkippedRead = {
      stage: detail.stage,
      method: (detail.method ?? "GET").toUpperCase(),
      url: detail.url ? redactUrl(detail.url) : "",
      remainingMs,
    };
    if (budget.skippedReads.length < MAX_RECORDED_SKIPS) budget.skippedReads.push(skipped);
  }
  return {
    message:
      `${reason}: the call's time budget is ${budget.budgetMs} ms and ${remainingMs} ms are left, ` +
      `not enough to ${STAGE_TEXT[detail.stage]}${detail.requiredMs > 0 ? ` (needs ${Math.ceil(detail.requiredMs)} ms)` : ""}. ${consequence}${last}`,
    data: {
      reason,
      stage: detail.stage,
      budgetMs: budget.budgetMs,
      elapsedMs: Math.round(elapsedBudgetMs(budget)),
      remainingMs,
      requiredMs: Math.ceil(detail.requiredMs),
      ...(detail.lastError?.httpStatus !== undefined
        ? { lastHttpStatus: detail.lastError.httpStatus }
        : {}),
      ...(detail.lastError?.retryAfterMs !== undefined
        ? { retryAfterMs: detail.lastError.retryAfterMs }
        : {}),
      nextAction: afterDispatch
        ? "Check the entity's current state before sending the write again: the first attempt may have been applied."
        : "Nothing was sent. Send the write again with a larger time budget.",
    },
  };
}

/** The `DeadlineExceeded` error for a stop. */
export function budgetStop(budget: TimeBudget, detail: BudgetStopDetail): McpError {
  const { message, data } = describeBudgetStop(budget, detail);
  return new McpError(JsonRpcErrorCode.DeadlineExceeded, message, data);
}

/** Whether `error` is a stop made because the call's time budget ran out. */
export function isTimeBudgetStop(error: unknown): error is McpError {
  return error instanceof McpError && error.code === JsonRpcErrorCode.DeadlineExceeded;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

export interface AttemptRequest {
  stage: TimeBudgetStage;
  kind: BudgetRequestKind;
  method?: string;
  url?: string;
  lastError?: BudgetStopDetail["lastError"];
}

/**
 * Claim time for one upstream attempt. Returns the timeout to use: the caller's
 * `timeoutMs` clamped to what is left. Throws the stop when too little is left.
 *
 * A read made after a write may have left is the best-effort snapshot read
 * (or a poll): it must leave the floor free for the answer to travel, because a
 * read that eats the whole budget loses the write's own answer. It is skipped
 * instead, and recorded in {@link TimeBudget.skippedReads}.
 *
 * With no budget it returns `timeoutMs` unchanged.
 */
export function claimAttemptMs(timeoutMs: number, request: AttemptRequest): number {
  const budget = getTimeBudget();
  if (!budget) return timeoutMs;
  const reserveMs = postWriteReserveMs(budget, request.kind);
  const usableMs = remainingBudgetMs(budget) - reserveMs;
  if (usableMs < TIME_BUDGET_MIN_ATTEMPT_MS) {
    throw budgetStop(budget, {
      stage: request.stage,
      requiredMs: TIME_BUDGET_MIN_ATTEMPT_MS + reserveMs,
      kind: request.kind,
      method: request.method,
      url: request.url,
      lastError: request.lastError,
    });
  }
  return Math.min(timeoutMs, Math.floor(usableMs));
}

/**
 * Throws the stop unless `waitMs` (a sleep or a queue wait) fits with the floor
 * left over for the attempt that follows it. No-op without a budget.
 */
export function assertWaitFits(
  waitMs: number,
  request: {
    stage: TimeBudgetStage;
    kind?: BudgetRequestKind;
    method?: string;
    url?: string;
    afterDispatch?: boolean;
    lastError?: BudgetStopDetail["lastError"];
  }
): void {
  const budget = getTimeBudget();
  if (!budget) return;
  const requiredMs = waitMs + TIME_BUDGET_MIN_ATTEMPT_MS;
  if (remainingBudgetMs(budget) < requiredMs) {
    throw budgetStop(budget, { ...request, requiredMs });
  }
}

/**
 * Wait for `work` (building auth headers, which may await a token refresh shared
 * with other callers) for no longer than this call's budget allows, leaving the
 * floor for the request itself. The work is never cancelled: a refresh other
 * callers are waiting on carries on with its own timeout, and a late failure of
 * it is swallowed here. Throws the stop (`token` stage) when the wait runs out.
 * With no budget it returns `work` unchanged.
 */
export function awaitWithinBudget<T>(work: Promise<T>): Promise<T> {
  const budget = getTimeBudget();
  if (!budget) return work;
  const waitMs = remainingBudgetMs(budget) - TIME_BUDGET_MIN_ATTEMPT_MS;
  const stop = (): McpError =>
    budgetStop(budget, { stage: "token", kind: "auth", requiredMs: TIME_BUDGET_MIN_ATTEMPT_MS });
  if (waitMs <= 0) {
    work.catch(() => undefined);
    return Promise.reject(stop());
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      work.catch(() => undefined);
      reject(stop());
    }, waitMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

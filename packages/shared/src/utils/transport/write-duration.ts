// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The longest a governed write can take on this server, published on the
 * server card as `operational.writeDuration` (cesteral-governance-layer#3689).
 *
 * WHY: the platform's MCP client aborts a governed write after a fixed budget
 * (120 s). A write that outlives it is recorded as outcome-unknown while the
 * connector keeps going (it does not cancel on disconnect), and every unknown
 * holds the later writes. A client that knows the connector's worst case can
 * tell a write that may still be running from one that is lost.
 *
 * WHAT THE NUMBER COVERS: one governed write tool that touches ONE entity:
 * the before snapshot read, the write, and the after snapshot read, each a
 * full pass through the shared retry layer, each behind its own limiter queue
 * wait. It is an UPPER BOUND built from the server's own config, not a
 * typical duration:
 *
 *   perCall(t) = maxQueueWaitMs + attempts * t + retries * backoffCap
 *   worst      = authRefresh + (calls - 1) * perCall(timeoutMs)
 *                + perCall(slowest write timeout) + extra reads
 *
 * WHAT IT DOES NOT COVER (`notCovered`): bulk tools, media uploads, and tools
 * that poll an asynchronous platform job. Their duration scales with a caller
 * supplied item count or file, so no fixed bound exists; they are named so a
 * client does not apply this number to them.
 *
 * ANTI-DRIFT: every number is computed from the live `RetryConfig` and the live
 * limiter. Two inputs are NOT derivable from code and are stated as such in the
 * note: the call count (a pattern every write tool follows) and the OAuth
 * refresh allowance (the token fetch's own timeout lives in the auth adapters).
 */

import type { RateLimiter } from "../http/rate-limiter.js";
import { applyRequiredWaitJitter, type RetryConfig } from "../http/retryable-fetch.js";
import { TIME_BUDGET_META_KEY } from "../http/time-budget.js";

/**
 * Sequential upstream calls one single-entity write tool makes: the before
 * snapshot read, the write, the after snapshot read. `duplicate_*` is read
 * source, create, after read. Not derivable from code; ratcheted by the fleet
 * test only against the config, so a tool that adds a fourth call must raise
 * this.
 */
export const WRITE_UPSTREAM_CALLS = 3;

/**
 * Allowance for one OAuth access-token refresh before the first call (cached
 * and single-flight afterwards). The auth adapters time that fetch out at 10 s.
 */
export const AUTH_REFRESH_ALLOWANCE_MS = 10_000;

/** Tool kinds whose duration depends on a caller-supplied size, so no bound is published. */
export const WRITE_DURATION_NOT_COVERED: readonly string[] = [
  "bulk tools (*_bulk_*): items run 5 at a time and a batch may queue for the whole limiter budget",
  "media uploads (*_upload_image, *_upload_video): download of the caller's mediaUrl plus the platform upload and any processing poll",
  "tools that start and poll an asynchronous platform job (report and bulk-job submission)",
];

/** One retry-layer pass that is not the main write path (e.g. a best-effort lookup). */
export interface ExtraReadBudget {
  timeoutMs: number;
  maxRetries: number;
  maxBackoffMs: number;
}

export interface WriteDurationInput {
  /**
   * The server's shared-layer `RetryConfig`. `timeoutMs`, `maxRetries` and
   * `maxBackoffMs` must all be set: the retry layer's own defaults are private,
   * so a missing field cannot be derived and the block publishes `null`.
   */
  retryConfig?: Pick<RetryConfig, "timeoutMs" | "maxRetries" | "maxBackoffMs">;
  /**
   * The longest per-attempt timeout any single-entity WRITE uses, when the
   * server raises it above `retryConfig.timeoutMs` for slow methods (DV360's
   * high-latency methods). Reads keep `retryConfig.timeoutMs`.
   */
  slowestWriteTimeoutMs?: number;
  /** Retry-layer passes a write makes besides its three calls (DV360's currency lookup). */
  extraReads?: readonly ExtraReadBudget[];
  /** The server's live limiter; its largest `maxWaitMs` is the queue wait. */
  rateLimiter?: RateLimiter;
  /** Set when the server has no write tool (or cannot state a bound); published as `null`. */
  unboundedReason?: string;
  /**
   * True when every upstream request of this server's writes goes through the
   * shared layer that enforces the caller's time budget (`time-budget.ts`). The
   * envelope derives it; a server never sets it by hand.
   */
  honoursTimeBudget?: boolean;
}

export interface OperationalWriteDuration {
  /**
   * Upper bound, in ms, of one single-entity governed write on this server,
   * including limiter queueing. `null` when the server cannot state one (see
   * `reason`). A write still running after this has hung, not been slow.
   */
  worstCaseMs: number | null;
  /** The same bound with every limiter queue wait at 0 (an unsaturated limiter). */
  worstCaseExcludingQueueMs: number | null;
  /** The slowest per-attempt upstream timeout a write uses. */
  perAttemptTimeoutMs: number | null;
  /** `maxRetries + 1`: the most times the retry layer sends one upstream call. */
  maxAttempts: number | null;
  /** Longest total sleep between the attempts of ONE upstream call. */
  maxBackoffWaitMs: number | null;
  /** The limiter's queue budget for ONE upstream call; `0` when there is no limiter. */
  maxQueueWaitMs: number | null;
  /** Sequential upstream calls the bound assumes (before read, write, after read). */
  upstreamCallsPerWrite: number;
  /** Why `worstCaseMs` is `null`; `null` when it is a number. */
  reason: string | null;
  /** Tool kinds the number does NOT cover. */
  notCovered: string[];
  /**
   * True when this server stops queueing, retrying and polling once the budget a
   * caller sends in `params._meta[timeBudgetMetaKey]` cannot cover another step,
   * so the caller can send its remaining time instead of waiting out the worst
   * case above. False when it ignores the key (no write tool, or a request path
   * outside the shared layer).
   */
  honoursTimeBudget: boolean;
  /** The `tools/call` `params._meta` key the budget is read from (whole ms, 1 to 900000). */
  timeBudgetMetaKey: string;
  note: string;
}

const NOTE =
  "An upper bound, not a typical duration: it assumes every upstream call of a single-entity " +
  "write (before snapshot read, write, after snapshot read) waits out the full limiter queue, " +
  "times out on every attempt, and sleeps the longest backoff between attempts. " +
  "`worstCaseExcludingQueueMs` is the same bound with an unsaturated limiter. " +
  "Derived from the server's retry config and live limiter; NOT derived: `upstreamCallsPerWrite` " +
  `(${WRITE_UPSTREAM_CALLS}, the pattern every single-entity write tool follows) and one OAuth ` +
  `token-refresh allowance of ${AUTH_REFRESH_ALLOWANCE_MS} ms added once. The connector does not ` +
  "cancel on client disconnect, so a write that outlives the client's budget may still apply. " +
  "A platform-named throttle wait longer than the retry config's maxBackoffMs ends retrying " +
  "instead of sleeping, so it adds no time beyond this bound. Does not cover `notCovered` tools. " +
  "A server with `honoursTimeBudget` true stops earlier when the caller sends its remaining time " +
  "in `params._meta[timeBudgetMetaKey]`: it queues, sleeps and retries only while the next step " +
  "can still finish, refuses a write it has not sent (`deadline_before_dispatch`), and answers " +
  "`unknown` for one that may have left (`deadline_after_dispatch`).";

function nullBlock(reason: string, honoursTimeBudget: boolean): OperationalWriteDuration {
  return {
    worstCaseMs: null,
    worstCaseExcludingQueueMs: null,
    perAttemptTimeoutMs: null,
    maxAttempts: null,
    maxBackoffWaitMs: null,
    maxQueueWaitMs: null,
    upstreamCallsPerWrite: WRITE_UPSTREAM_CALLS,
    reason,
    notCovered: [...WRITE_DURATION_NOT_COVERED],
    honoursTimeBudget,
    timeBudgetMetaKey: TIME_BUDGET_META_KEY,
    note: NOTE,
  };
}

/** Longest single sleep the retry loop can take: a platform-named wait is jittered up to +20% and a longer one ends retrying. */
function longestSleepMs(maxBackoffMs: number): number {
  return applyRequiredWaitJitter(maxBackoffMs, () => 1);
}

function isCount(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0;
}

export function describeWriteDuration(input: WriteDurationInput): OperationalWriteDuration {
  const honours = input.honoursTimeBudget === true;
  if (input.unboundedReason !== undefined) return nullBlock(input.unboundedReason, honours);

  const { timeoutMs, maxRetries, maxBackoffMs } = input.retryConfig ?? {};
  if (!isCount(timeoutMs) || !isCount(maxRetries) || !isCount(maxBackoffMs)) {
    return nullBlock(
      "This server did not state its retry timeout, retry budget and backoff cap, so no bound can be derived.",
      honours
    );
  }

  const queueWaitMs = input.rateLimiter
    ? Math.max(0, ...input.rateLimiter.describeLimits().map((entry) => entry.maxWaitMs))
    : 0;
  const attempts = maxRetries + 1;
  const backoffWaitMs = maxRetries * longestSleepMs(maxBackoffMs);
  const slowestWriteTimeoutMs = Math.max(timeoutMs, input.slowestWriteTimeoutMs ?? 0);

  const callMs = (timeoutMs: number, queueMs: number): number =>
    queueMs + attempts * timeoutMs + backoffWaitMs;
  const extraMs = (queueMs: number): number =>
    (input.extraReads ?? []).reduce(
      (sum, e) =>
        sum +
        queueMs +
        (e.maxRetries + 1) * e.timeoutMs +
        e.maxRetries * longestSleepMs(e.maxBackoffMs),
      0
    );
  const total = (queueMs: number): number =>
    AUTH_REFRESH_ALLOWANCE_MS +
    (WRITE_UPSTREAM_CALLS - 1) * callMs(timeoutMs, queueMs) +
    callMs(slowestWriteTimeoutMs, queueMs) +
    extraMs(queueMs);

  return {
    worstCaseMs: total(queueWaitMs),
    worstCaseExcludingQueueMs: total(0),
    perAttemptTimeoutMs: slowestWriteTimeoutMs,
    maxAttempts: attempts,
    maxBackoffWaitMs: backoffWaitMs,
    maxQueueWaitMs: queueWaitMs,
    upstreamCallsPerWrite: WRITE_UPSTREAM_CALLS,
    reason: null,
    notCovered: [...WRITE_DURATION_NOT_COVERED],
    honoursTimeBudget: honours,
    timeBudgetMetaKey: TIME_BUDGET_META_KEY,
    note: NOTE,
  };
}

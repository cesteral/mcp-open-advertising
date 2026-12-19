// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Retryable Fetch — shared retry/backoff logic for platform HTTP clients
 *
 * Extracts the common retry loop used by all platform HTTP clients.
 * Platform-specific concerns (auth headers, error parsing, status mapping,
 * response envelope validation) are injected via callbacks.
 */

import type { Logger } from "pino";
import { McpError, ErrorHandler, JsonRpcErrorCode } from "../mcp-errors.js";
import { fetchWithTimeout, readErrorBody } from "./fetch-with-timeout.js";
import {
  assertWaitFits,
  awaitWithinBudget,
  claimAttemptMs,
  getTimeBudget,
  isTimeBudgetStop,
  noteWriteDispatch,
  runInAttemptScope,
  runInHeadersScope,
} from "./time-budget.js";
import type { RequestContext } from "../observability/request-context.js";
import { setSpanAttribute } from "../observability/telemetry.js";
import {
  recordUpstreamRequest,
  redactHeaders,
  truncateBody,
} from "../observability/http-request-recorder.js";
import { redactSecretsInText, redactUrl } from "../observability/secret-redaction.js";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface RetryConfig {
  /** Maximum number of retry attempts (default: 3). */
  maxRetries?: number;
  /** Initial backoff in ms before first retry (default: 1000). */
  initialBackoffMs?: number;
  /** Maximum backoff cap in ms (default: 10000). */
  maxBackoffMs?: number;
  /** Request timeout in ms (default: 10000). */
  timeoutMs?: number;
  /** Platform name for log messages (e.g. "TTD", "Google Ads"). */
  platformName: string;
  /** Actionable hint appended to 401 errors for bearer-token platforms. */
  tokenExpiryHint?: string;
}

/** Signature matching fetchWithTimeout for dependency injection in tests. */
export type FetchWithTimeoutFn = typeof fetchWithTimeout;

export interface RetryableRequestOptions {
  /** Full URL to fetch. */
  url: string;
  /** Additional fetch options (method, body, etc.). */
  fetchOptions?: RequestInit;
  /** Request context for correlation. */
  context?: RequestContext;
  /** Logger instance. */
  logger: Logger;
  /**
   * Called before each attempt to build the auth + platform headers.
   * Must return all headers needed for this request (auth, content-type, etc.).
   */
  getHeaders: () => Promise<Record<string, string>>;
  /**
   * Called before each attempt, first retry included, before the headers are
   * built and before the request leaves: a client-side quota check that every
   * request (re-sends too) must pass (TikTok's app-wide limiter, #503). It may
   * wait; it may throw to stop the call, and the error propagates as thrown,
   * so a refusal on the first attempt means nothing was sent.
   */
  beforeAttempt?: (attempt: number) => Promise<void>;
  /**
   * Map an HTTP error status + body to a JsonRpcErrorCode.
   * If not provided, uses a sensible default mapping.
   */
  mapStatusCode?: (status: number, body: string) => JsonRpcErrorCode;
  /**
   * Parse the error body into a human-readable summary.
   * If not provided, truncates raw body to 500 chars.
   */
  parseErrorBody?: (body: string) => string;
  /**
   * Override the fetch function (for testing). Defaults to fetchWithTimeout.
   */
  fetchFn?: FetchWithTimeoutFn;
  /**
   * Validate the parsed response body after a successful HTTP response (2xx).
   * Use this for platforms that wrap responses in an envelope (e.g., TikTok's
   * `{ code, message, data }` or Snapchat's `{ request_status, ... }`).
   *
   * - Return the unwrapped/validated data on success.
   * - Throw McpError on failure. Set `data.retryable = true` on the error
   *   if the envelope error is transient and should be retried.
   */
  validateResponseBody?: (body: unknown) => unknown;
  /**
   * Override the default STATUS/BODY retryability check (429 + 5xx).
   * Return true if this status/body combo represents a transient failure.
   * Useful for platforms with body-level error codes (e.g. Meta rate-limit codes).
   *
   * This decides the ERROR CLASS only. It does NOT decide whether the request
   * is safe to re-send — that stays with the shared method-idempotency guard,
   * which is applied on top of whatever this returns. Before the 2026-07-25
   * sweep (05-F3) an override REPLACED the whole decision, so three clients
   * that returned `status >= 500` method-agnostically silently defeated the
   * shared default's deliberate POST exclusion and could fire up to four
   * identical money-moving creates (a 502/504 seen by the client can arrive
   * after the platform committed the write).
   *
   * To retry a non-idempotent method anyway, set {@link retryNonIdempotent}.
   */
  isRetryable?: (status: number, errorBody: string) => boolean;
  /**
   * Show that a 429 is the PLATFORM's own throttle, answered without running
   * the request. Consulted only for a 429 on a method that is not idempotent
   * by HTTP semantics (POST).
   *
   * Without it (the default) a POST is never re-sent after a 429: a 429 can
   * come from a proxy or load balancer in front of the platform, and one of
   * those does not show that the first attempt never ran, so a re-send could
   * duplicate a create. Supply it only where the platform documents a throttle
   * code in its error body that it answers instead of processing the call
   * (e.g. Microsoft Advertising 117/4204, Meta Graph 4/17/32/613). Return true
   * only for a body that carries such a code; a plain-text or unrecognised 429
   * must return false. Idempotent methods (GET, PUT, PATCH, DELETE) are
   * re-sent after a 429 regardless.
   *
   * It does not make a 429 retryable; the status/body decision ({@link isRetryable})
   * still applies first. {@link retryNonIdempotent} overrides it.
   */
  isPlatformThrottle?: (status: number, errorBody: string) => boolean;
  /**
   * Whether a 429 answer carries the platform's documented evidence that it was
   * rejected without being processed (#493). Asked for every 429 to a write,
   * whatever its method, together with {@link isPlatformThrottle}. A write re-sent
   * after a 429 that neither hook confirms is marked
   * `earlierAttemptMayHaveApplied`, because an unconfirmed 429 (a proxy's, a
   * redirect target's) does not show the first attempt never ran. The `Response`
   * is passed so a hook can check `redirected` and the final `url`. It does not
   * make a 429 retryable or a POST re-sendable; it only decides that marking.
   */
  isRejectedWithoutProcessing?: (status: number, errorBody: string, response: Response) => boolean;
  /**
   * The request cannot change anything upstream although its method is POST
   * (a GraphQL query, a search or report-read endpoint, a batch GET). It is
   * treated like a GET for retry: a 429 and a 5xx are both re-sent, and a
   * re-send is not marked `earlierAttemptMayHaveApplied`.
   *
   * Set it ONLY where the caller can prove the request carries no write. When
   * in doubt it is a write: a wrongly marked write is re-sent and can be
   * duplicated.
   */
  readOnly?: boolean;
  /**
   * Allow retrying methods that are not idempotent by HTTP semantics (POST).
   *
   * Off by default. Set this ONLY for endpoints whose re-send cannot duplicate
   * a resource — a POST used for a read (GraphQL query, report polling) or one
   * carrying a server-honoured idempotency key. Setting it for a create is how
   * you get duplicate live campaigns.
   */
  retryNonIdempotent?: boolean;
  /**
   * Called after every fetch response (success or error) for observability.
   * Use for logging rate-limit headers, usage metrics, etc.
   */
  onResponse?: (response: Response, context?: RequestContext) => void;
  /**
   * Return extra keys to merge into McpError.data on error responses.
   * Useful for platform-specific error metadata (e.g., Meta error codes).
   */
  buildErrorData?: (status: number, errorBody: string) => Record<string, unknown>;
  /**
   * Override the `nextAction` hint on McpError.data. Receives the HTTP status,
   * the (untruncated) error body, and the default generic hint computed from
   * status code. Return a richer domain-specific hint, or `undefined` to clear,
   * or simply return the default to keep generic behavior.
   *
   * Use this when a platform exposes structured error codes that imply a
   * specific user action (e.g., Meta error code 100 → "field permission" hint,
   * Google Ads `POLICY_FINDING` → "request exemption", LinkedIn `SERVICE_ERROR
   * subcode INVALID_ACCESS_TOKEN` → "regenerate token at...").
   */
  buildNextAction?: (
    status: number,
    errorBody: string,
    defaultNextAction: string | undefined
  ) => string | undefined;
  /**
   * The platform's DOCUMENTED wait, in ms, for a throttled response that
   * carries no usable `Retry-After` header — e.g. Microsoft Advertising error
   * 117 CallRateExceeded ("resubmit ... after waiting 60 seconds") or a TTD 429
   * ("wait 1 minute after a failed call"). Return `undefined` when the response
   * is not a throttle. A `Retry-After` header, when present, always wins.
   *
   * The required wait is published as `data.retryAfterMs` on the error, and a
   * wait longer than this call's `maxBackoffMs` ends retrying instead of being
   * silently shortened: re-sending before the platform said to only extends the
   * throttle.
   */
  throttleDelayMs?: (status: number, errorBody: string) => number | undefined;
  /**
   * Return a successful (2xx) `Response` unread instead of parsing it as JSON.
   *
   * For bodies that are not JSON, such as a report CSV download, which still
   * need the shared retry policy and the upstream trail `tool_failure` logs
   * read. Failures behave exactly as without it: recorded, retried per the
   * policy, then thrown as `McpError`. `validateResponseBody` is not applied,
   * since the body is never read here.
   */
  rawResponse?: boolean;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

/**
 * Default retry budget. This is a count of RETRIES, not attempts: the loop is
 * `for (attempt = 0; attempt <= maxRetries; attempt++)`, so the budget below
 * permits up to `maxRetries + 1` total requests. Exported because the server
 * card publishes the attempt count a client should expect us to place on their
 * account's quota, and that number has to be derived from this one rather than
 * transcribed beside it (#201).
 */
export const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 10_000;

/** Methods that cannot change anything upstream. Every other method is a write. */
const READ_ONLY_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * `McpError.data` marker: an EARLIER attempt of this write method was answered
 * with something other than a clean rejection (a 5xx, a retried body-level
 * error, a retryable 2xx envelope error), so it may have been applied, and the
 * answer that ended the call (a 404 on a re-sent DELETE, a 409 on a re-sent
 * create-like PUT) describes the state AFTER it, not a refusal. Carries the
 * earlier attempt's status. A write tool's outcome classifier reads it and
 * reports `unknown` (see `classifyUpstreamWriteError`).
 */
export const EARLIER_ATTEMPT_MAY_HAVE_APPLIED = "earlierAttemptMayHaveApplied";

/**
 * `McpError.data` marker an envelope validator sets on a retryable 2xx envelope
 * error whose code the platform documents as a throttle that rejects the call
 * without running it (TikTok's throttle codes, such as 40100 and 40132). Re-sending a write after such
 * an answer does not make the earlier attempt ambiguous, just as re-sending
 * after a 429 its client's hook confirms does not, so the re-send is not marked
 * {@link EARLIER_ATTEMPT_MAY_HAVE_APPLIED}. A package sets it only with a cited
 * vendor basis; without it every retried envelope error marks the re-send.
 */
export const REJECTED_WITHOUT_PROCESSING = "rejectedWithoutProcessing";

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * Methods whose re-send after an ambiguous failure cannot duplicate a
 * resource. GET/HEAD/OPTIONS are read-only; PUT and DELETE are idempotent by
 * HTTP semantics; PATCH is included because this fleet's PATCH bodies are
 * absolute field sets under an updateMask (re-applying yields the same
 * state). POST is deliberately absent: a 5xx observed by the client (e.g. a
 * gateway 502/504) can arrive AFTER the platform committed the create, and a
 * blind re-send then duplicates the entity — real budget/spend on an ad
 * platform (external-write-rail review C3).
 */
export const IDEMPOTENT_RETRY_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "OPTIONS",
  "PUT",
  "DELETE",
  "PATCH",
]);

/**
 * Is this request safe to re-send after an ambiguous failure?
 *
 * Idempotent methods always are. A non-idempotent method (POST) is re-sent
 * only after a 429 that the client's `isPlatformThrottle` hook confirms is the
 * platform's own throttle, which answers without processing the call. An
 * unconfirmed 429 may come from a proxy or load balancer, which does not show
 * that the first attempt never ran, and every 5xx is ambiguous (the platform
 * may have committed the write before the response was lost).
 *
 * Applied on top of the status/body decision, whether that came from the
 * default or from a caller's `isRetryable`. Callers with POST endpoints that are
 * genuinely safe to re-send opt in with `retryNonIdempotent`.
 */
function isMethodSafeToResend(
  status: number,
  method: string,
  platformThrottleConfirmed: boolean
): boolean {
  if (IDEMPOTENT_RETRY_METHODS.has(method.toUpperCase())) return true;
  return status === 429 && platformThrottleConfirmed;
}

/**
 * Representative statuses probed by {@link describeRetryPolicy}. One per class
 * a platform predicate is known to discriminate on, not an exhaustive sweep:
 * the point is to report the policy's SHAPE, not to enumerate every code.
 */
const PROBE_STATUSES = [400, 401, 403, 404, 408, 409, 429, 500, 502, 503, 504] as const;

/** The retry policy actually in force, as observed by probing the real predicate. */
export interface ObservedRetryPolicy {
  /** Statuses this client treats as transient, in ascending order. */
  retryOnStatus: number[];
  /**
   * Methods whose re-send after an ambiguous (5xx) failure cannot duplicate a
   * resource. Read from the live {@link IDEMPOTENT_RETRY_METHODS} set.
   */
  resendSafeMethodsOn5xx: string[];
  /**
   * Statuses a non-idempotent write (POST) is re-sent on, but ONLY when the
   * client's `isPlatformThrottle` hook shows the 429 is the platform's own
   * throttle. Empty when the client has no such hook, which is the default: a
   * POST is then never re-sent after any status.
   */
  resendNonIdempotentOnConfirmedThrottle: number[];
  /** Total requests a client should expect, including the first. */
  maxTotalAttempts: number;
}

/**
 * Describe the retry policy a client will actually experience, by EXECUTING the
 * same predicate and method set the retry loop branches on.
 *
 * This exists because the server card publishes these values (#201) and a
 * transcribed copy would be wrong the day a platform tunes its predicate. Two
 * fleet facts made that concrete: `amazon-dsp` deliberately omits 429 from its
 * `isRetryable`, and its budget is `maxRetries: 2` where the rest of the fleet
 * is 3 — so neither `[429, "5xx"]` nor `maxTotalAttempts: 4` is a fleet-wide
 * truth, and publishing them as one would understate the load on one account's
 * quota while overstating it on another.
 *
 * @param isRetryable The client's error-class override, if it has one. Omit to
 *   describe the shared default.
 * @param maxRetries The client's retry budget. Omit for {@link DEFAULT_MAX_RETRIES}.
 * @param hasPlatformThrottleHook True when the client supplies `isPlatformThrottle`.
 *   The hook reads an error body, which a probe has none of, so its presence is
 *   passed rather than executed.
 */
export function describeRetryPolicy(
  isRetryable?: (status: number, errorBody: string) => boolean,
  maxRetries: number = DEFAULT_MAX_RETRIES,
  hasPlatformThrottleHook: boolean = false
): ObservedRetryPolicy {
  const decide = isRetryable ?? ((status: number) => isRetryableStatus(status));
  const retryOnStatus = PROBE_STATUSES.filter((status) => decide(status, ""));
  return {
    retryOnStatus: [...retryOnStatus],
    resendSafeMethodsOn5xx: [...IDEMPOTENT_RETRY_METHODS].sort(),
    // Derived from the live guard, not restated: the statuses a POST may be
    // re-sent on once the client's hook confirms them.
    resendNonIdempotentOnConfirmedThrottle: retryOnStatus.filter((status) =>
      isMethodSafeToResend(status, "POST", hasPlatformThrottleHook)
    ),
    maxTotalAttempts: maxRetries + 1,
  };
}

/**
 * Default HTTP status -> JsonRpcErrorCode mapper.
 *
 * Platform HTTP clients should use this as a fallback after handling any
 * platform-specific cases (custom error codes, envelope errors, etc.) so that
 * standard HTTP semantics (404 -> NotFound, 429 -> RateLimited, etc.) stay
 * consistent across servers.
 */
export function mapHttpStatusToJsonRpc(status: number): JsonRpcErrorCode {
  if (status >= 500) return JsonRpcErrorCode.ServiceUnavailable;
  if (status === 429) return JsonRpcErrorCode.RateLimited;
  if (status === 403) return JsonRpcErrorCode.Forbidden;
  if (status === 401) return JsonRpcErrorCode.Unauthorized;
  if (status === 404) return JsonRpcErrorCode.NotFound;
  return JsonRpcErrorCode.InvalidRequest;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parse a `Retry-After` header into milliseconds.
 *
 * RFC 9110 §10.2.3 allows two forms: a non-negative integer number of seconds,
 * or an HTTP-date. Only the first was honoured before, so a date-form header
 * was ignored and the client fell back to its own (shorter) backoff and
 * re-sent before the platform allowed it. A date in the past yields 0.
 *
 * Returns `undefined` when the header is absent or not parseable in either form.
 *
 * @param now Injectable clock (ms since epoch) for tests.
 */
export function parseRetryAfterMs(
  header: string | null | undefined,
  now: number = Date.now()
): number | undefined {
  if (!header) return undefined;
  const value = header.trim();
  if (value === "") return undefined;
  if (/^\d+$/.test(value)) return parseInt(value, 10) * 1000;
  // Date.parse is lenient ("-5" and "1 2" both parse as years), so require the
  // day/month names every HTTP-date form carries before trusting it.
  if (!/[A-Za-z]{3}/.test(value)) return undefined;
  const date = Date.parse(value);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

/**
 * Jitter for a computed exponential backoff ("equal jitter"): a uniform draw
 * from [delay/2, delay]. Without it every instance that saw the same 429
 * retries at exactly the same instant, and the burst re-trips the limit.
 * Keeping half the delay as a floor preserves the backoff's growth; the draw
 * never exceeds the delay, so `maxBackoffMs` stays a true cap.
 */
export function applyBackoffJitter(delayMs: number, random: () => number = Math.random): number {
  return Math.round(delayMs / 2 + random() * (delayMs / 2));
}

/** Fraction of a platform-named wait that may be added as jitter. */
const REQUIRED_WAIT_JITTER_FRACTION = 0.2;

/**
 * Jitter for a wait the platform named (`Retry-After`, documented throttle).
 * Upward only: a draw from [wait, wait * 1.2]. Re-sending before the platform
 * said to only extends the throttle, so this can never shorten the wait, but
 * instances that were told the same wait no longer return in lockstep.
 */
export function applyRequiredWaitJitter(
  waitMs: number,
  random: () => number = Math.random
): number {
  return Math.round(waitMs + random() * waitMs * REQUIRED_WAIT_JITTER_FRACTION);
}

function calculateBackoff(
  attempt: number,
  initialBackoffMs: number,
  maxBackoffMs: number,
  response: Response
): number {
  // Respect Retry-After on any retryable response (429, 5xx, or custom),
  // in either integer-seconds or HTTP-date form.
  const retryAfterMs = parseRetryAfterMs(response.headers.get("Retry-After"));
  if (retryAfterMs !== undefined) {
    return applyRequiredWaitJitter(Math.min(retryAfterMs, maxBackoffMs));
  }

  return applyBackoffJitter(Math.min(initialBackoffMs * Math.pow(2, attempt), maxBackoffMs));
}

/**
 * The origin of a response's final URL, as error data (#493). Never the path or
 * query, where a signed redirect target can carry a credential.
 */
function responseOriginOf(url: string): { responseOrigin?: string } {
  if (!url) return {};
  try {
    const origin = new URL(url).origin;
    return origin && origin !== "null" ? { responseOrigin: origin } : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Core retry loop
// ---------------------------------------------------------------------------

/**
 * Execute a fetch request with exponential backoff retry on transient errors.
 *
 * Retries on HTTP 429 and 5xx; a non-idempotent method (POST) is re-sent after
 * a 429 only when `isPlatformThrottle` confirms it, and never after a 5xx.
 * Respects `Retry-After` (integer seconds or
 * HTTP-date). Backoff is jittered so instances don't retry in lockstep.
 * Returns parsed JSON on success, or `{}` for 204 No Content. With
 * `rawResponse: true` it returns the successful `Response` unread instead.
 *
 * If `validateResponseBody` is provided, calls it after parsing a successful
 * response. If the validator throws with `data.retryable = true`, the request
 * is retried up to `maxRetries` times.
 *
 * TIME BUDGET (`time-budget.ts`): when the tool call carries one, every attempt
 * first claims time (too little left stops with `DeadlineExceeded`), the attempt's
 * fetch timeout is clamped to what is left, and a backoff that would leave less
 * than the minimum attempt time is not slept: the call stops instead. A stop
 * before the first request of a write left is `deadline_before_dispatch`; a stop
 * before a re-send is `deadline_after_dispatch`, because the first attempt may
 * have applied. Without a budget nothing changes.
 */
export async function executeWithRetry(
  config: RetryConfig,
  options: RetryableRequestOptions & { rawResponse: true }
): Promise<Response>;
export async function executeWithRetry(
  config: RetryConfig,
  options: RetryableRequestOptions
): Promise<unknown>;
export async function executeWithRetry(
  config: RetryConfig,
  options: RetryableRequestOptions
): Promise<unknown> {
  const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
  const initialBackoffMs = config.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const maxBackoffMs = config.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const {
    url,
    fetchOptions,
    context,
    logger,
    getHeaders,
    mapStatusCode,
    parseErrorBody,
    validateResponseBody,
    isRetryable,
    onResponse,
    buildErrorData,
    buildNextAction,
    throttleDelayMs,
    isPlatformThrottle,
    isRejectedWithoutProcessing,
  } = options;
  const doFetch = options.fetchFn ?? fetchWithTimeout;

  let lastError: McpError | undefined;
  // The answer that made this call retry, for the message of a deadline stop.
  const lastAnswer = () =>
    lastError
      ? {
          message: lastError.message,
          httpStatus: (lastError.data as Record<string, unknown> | undefined)?.httpStatus as
            | number
            | undefined,
          retryAfterMs: (lastError.data as Record<string, unknown> | undefined)?.retryAfterMs as
            | number
            | undefined,
        }
      : undefined;

  const method = fetchOptions?.method ?? "GET";
  const requestBodyRedacted = truncateBody(fetchOptions?.body as unknown);
  const isWrite = !READ_ONLY_METHODS.has(method.toUpperCase()) && options.readOnly !== true;
  // Status of the first attempt of a write that was re-sent although the
  // platform did not clearly reject it: anything but a 429 that a hook confirms
  // the platform answered without processing (#493). Absent until such a
  // re-send is decided.
  let earlierAmbiguousStatus: number | undefined;
  const markEarlier = (error: McpError): void => {
    if (earlierAmbiguousStatus === undefined || !error.data) return;
    Object.assign(error.data as Record<string, unknown>, {
      [EARLIER_ATTEMPT_MAY_HAVE_APPLIED]: true,
      earlierAttemptStatus: earlierAmbiguousStatus,
    });
  };

  const timeBudget = getTimeBudget();

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options.beforeAttempt) await options.beforeAttempt(attempt);
    // Auth headers may fetch a token: this call's wait for it is bounded by the
    // budget (the refresh itself is not), and it is never a dispatch.
    const headers = await awaitWithinBudget(runInHeadersScope(() => getHeaders()));
    const requestHeadersRedacted = redactHeaders({
      ...headers,
      ...(fetchOptions?.headers as Record<string, string> | undefined),
    });

    // Too little time left: stop here, before the request. The attempt's
    // timeout is what is left, never more. A write that gets this far counts as
    // dispatched from here on.
    let attemptTimeoutMs = timeoutMs;
    if (timeBudget) {
      attemptTimeoutMs = claimAttemptMs(timeoutMs, {
        stage: attempt === 0 ? "attempt" : "retry",
        kind: isWrite ? "write" : "read",
        method,
        url,
        lastError: lastAnswer(),
      });
      if (isWrite) noteWriteDispatch();
    }

    const attemptStart = Date.now();
    let response: Response;
    try {
      response = await runInAttemptScope(
        () =>
          doFetch(url, attemptTimeoutMs, context, {
            ...fetchOptions,
            headers: {
              ...headers,
              ...fetchOptions?.headers,
            },
          }),
        isWrite ? "write" : "read"
      );
    } catch (networkError) {
      // Network error / timeout — record and rethrow; callers already handle this.
      recordUpstreamRequest({
        method,
        url,
        durationMs: Date.now() - attemptStart,
        attempt,
        requestBodyRedacted,
        requestHeadersRedacted,
        networkError: (networkError as Error)?.message ?? String(networkError),
      });
      throw networkError;
    }

    onResponse?.(response, context);

    if (response.ok) {
      setSpanAttribute("http.response.status_code", response.status);
      if (options.rawResponse) {
        recordUpstreamRequest({
          method,
          url,
          status: response.status,
          durationMs: Date.now() - attemptStart,
          attempt,
          requestBodyRedacted,
          requestHeadersRedacted,
          responseHeadersRedacted: redactHeaders(response.headers),
        });
        return response;
      }
      if (response.status === 204) {
        recordUpstreamRequest({
          method,
          url,
          status: 204,
          durationMs: Date.now() - attemptStart,
          attempt,
          requestBodyRedacted,
          requestHeadersRedacted,
          responseHeadersRedacted: redactHeaders(response.headers),
        });
        return {};
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch (decodeError) {
        // The platform answered 2xx and the body is unreadable. Record the
        // answer first: its status and headers (the platform's request id) are
        // the only trace of what happened to a write whose reply this was.
        recordUpstreamRequest({
          method,
          url,
          status: response.status,
          durationMs: Date.now() - attemptStart,
          attempt,
          requestBodyRedacted,
          requestHeadersRedacted,
          responseHeadersRedacted: redactHeaders(response.headers),
          // A fixed string, never the exception's message: a JSON parser quotes
          // the malformed text, which is platform-controlled response content.
          responseBodyError: isTimeBudgetStop(decodeError)
            ? "response body was still arriving when the call's time budget ran out"
            : "response body is not valid JSON",
        });
        throw decodeError;
      }

      if (validateResponseBody) {
        try {
          const validated = validateResponseBody(body);
          // Success: compact record with no response body to bound log size.
          recordUpstreamRequest({
            method,
            url,
            status: response.status,
            durationMs: Date.now() - attemptStart,
            attempt,
            requestBodyRedacted,
            requestHeadersRedacted,
            responseHeadersRedacted: redactHeaders(response.headers),
          });
          return validated;
        } catch (envelopeError: unknown) {
          // Envelope failure (e.g. TikTok `code !== 0`, Snapchat
          // `request_status=FAILED`): HTTP is 2xx but the platform signaled
          // an error in the payload. Capture the parsed body so the failure
          // trail contains the actual platform error message.
          recordUpstreamRequest({
            method,
            url,
            status: response.status,
            durationMs: Date.now() - attemptStart,
            attempt,
            requestBodyRedacted,
            requestHeadersRedacted,
            responseHeadersRedacted: redactHeaders(response.headers),
            responseBodyRedacted: truncateBody(body),
          });

          if (
            envelopeError instanceof McpError &&
            (envelopeError.data as Record<string, unknown>)?.retryable === true &&
            attempt < maxRetries
          ) {
            lastError = envelopeError;
            const rejectedWithoutProcessing =
              (envelopeError.data as Record<string, unknown>)[REJECTED_WITHOUT_PROCESSING] === true;
            if (isWrite && !rejectedWithoutProcessing) earlierAmbiguousStatus ??= response.status;
            const delayMs = calculateBackoff(attempt, initialBackoffMs, maxBackoffMs, response);
            logger.warn(
              {
                url: redactUrl(url),
                method: fetchOptions?.method ?? "GET",
                attempt: attempt + 1,
                maxRetries,
                delayMs,
                requestId: context?.requestId,
              },
              `Retrying ${config.platformName} API request after envelope validation error`
            );
            assertWaitFits(delayMs, {
              stage: "backoff",
              kind: isWrite ? "write" : "read",
              method,
              url,
              lastError: lastAnswer(),
            });
            await sleep(delayMs);
            continue;
          }
          if (envelopeError instanceof McpError) markEarlier(envelopeError);
          throw envelopeError;
        }
      }

      // No envelope validator — record compact success and return.
      recordUpstreamRequest({
        method,
        url,
        status: response.status,
        durationMs: Date.now() - attemptStart,
        attempt,
        requestBodyRedacted,
        requestHeadersRedacted,
        responseHeadersRedacted: redactHeaders(response.headers),
      });
      return body;
    }

    // An unreadable error body is "" as before, except a stop at the call's time
    // budget: that is the call's answer (`deadline_after_dispatch` for a write
    // that left), never a plain HTTP error a classifier would read by its status.
    let errorBody: string;
    try {
      errorBody = await readErrorBody(response);
    } catch (bodyStop) {
      recordUpstreamRequest({
        method,
        url,
        status: response.status,
        durationMs: Date.now() - attemptStart,
        attempt,
        requestBodyRedacted,
        requestHeadersRedacted,
        responseHeadersRedacted: redactHeaders(response.headers),
        responseBodyError: "response body was still arriving when the call's time budget ran out",
      });
      // The status that answered, for the message reader; never `httpStatus`,
      // which would make the stop read as that upstream answer.
      if (bodyStop instanceof McpError && bodyStop.data && typeof bodyStop.data === "object") {
        (bodyStop.data as Record<string, unknown>).lastHttpStatus ??= response.status;
      }
      throw bodyStop;
    }

    // Capture the upstream failure so downstream analysis has the platform's
    // response body — the main gap we're closing.
    recordUpstreamRequest({
      method,
      url,
      status: response.status,
      durationMs: Date.now() - attemptStart,
      attempt,
      requestBodyRedacted,
      requestHeadersRedacted,
      responseHeadersRedacted: redactHeaders(response.headers),
      responseBodyRedacted: truncateBody(errorBody),
    });

    const errorCode = mapStatusCode
      ? mapStatusCode(response.status, errorBody)
      : mapHttpStatusToJsonRpc(response.status);
    const errorSummary = parseErrorBody ? parseErrorBody(errorBody) : errorBody.substring(0, 500);

    let errorMessage = `${config.platformName} API request failed: ${response.status}${response.statusText ? ` ${response.statusText}` : ""}${errorSummary ? ` — ${errorSummary}` : ""}`;
    if (response.status === 401 && config.tokenExpiryHint) {
      errorMessage += `\n\nAction required: ${config.tokenExpiryHint}`;
    }

    const retryAfterMs = parseRetryAfterMs(response.headers.get("Retry-After"));
    const retryAfterSeconds =
      retryAfterMs !== undefined ? Math.ceil(retryAfterMs / 1000) : undefined;
    const defaultNextAction = ErrorHandler.defaultNextActionForStatus(response.status, {
      retryAfterSeconds,
      tokenExpiryHint: config.tokenExpiryHint,
    });
    const nextAction = buildNextAction
      ? buildNextAction(response.status, errorBody, defaultNextAction)
      : defaultNextAction;
    const platformExtras = buildErrorData?.(response.status, errorBody);

    // The wait the platform asked for, if it named one: the Retry-After header,
    // else the platform's documented throttle wait.
    const requiredDelayMs =
      retryAfterMs !== undefined ? retryAfterMs : throttleDelayMs?.(response.status, errorBody);

    const mcpError = new McpError(errorCode, errorMessage, {
      requestId: context?.requestId,
      httpStatus: response.status,
      // Redacted at the source rather than relying on every reader of `data` to
      // call `sanitizeErrorData` (#741 H-2). `errorBody` is a slice of the raw
      // upstream response — the field most likely to hold a `refresh_token` on
      // a 401 — and `url` can carry a credential in a query param.
      url: redactUrl(url),
      // Where the answer actually came from (#493): a fetch that followed a
      // redirect answers from another URL than `url`, so a classifier that
      // trusts a host must read these, not `url`. Only the origin is kept: the
      // final URL's path and query can carry a signature (`sig`) that
      // `redactUrl` leaves intact, and this data reaches tool responses and
      // failure logs.
      ...(response.redirected ? { responseRedirected: true } : {}),
      ...responseOriginOf(response.url),
      method: fetchOptions?.method ?? "GET",
      errorBody: redactSecretsInText(errorBody.substring(0, 500)),
      attempt,
      ...(response.status === 401 && config.tokenExpiryHint
        ? { tokenExpiryHint: config.tokenExpiryHint }
        : {}),
      ...(nextAction !== undefined ? { nextAction } : {}),
      ...(requiredDelayMs !== undefined ? { retryAfterMs: requiredDelayMs } : {}),
      ...platformExtras,
    });

    // Two independent questions, deliberately not collapsible into one hook:
    //   1. is this failure transient?  (platform-specific — the override)
    //   2. is this request safe to re-send?  (HTTP semantics — always ours)
    // An override answering only (1) must never be able to answer (2) by
    // omission; that is what let a 5xx on a create be retried four times.
    const statusRetryable = isRetryable
      ? isRetryable(response.status, errorBody)
      : isRetryableStatus(response.status);
    // Asked only for a 429 on a method that is not idempotent, the one case it decides.
    // The throttle hook is asked once per 429 to a write (#493: also for an
    // idempotent method, where it decides only the marking below).
    const throttleHookConfirmed =
      response.status === 429 &&
      isWrite &&
      isPlatformThrottle?.(response.status, errorBody) === true;
    const platformThrottleConfirmed =
      throttleHookConfirmed && !IDEMPOTENT_RETRY_METHODS.has(method.toUpperCase());
    // A 429 shown to be the platform's own refusal-without-processing (#493).
    // Only that 429 leaves a re-sent write unmarked; any other 429 is as
    // ambiguous as a 5xx.
    const rejectedWithoutProcessing =
      response.status === 429 &&
      isWrite &&
      (throttleHookConfirmed ||
        isRejectedWithoutProcessing?.(response.status, errorBody, response) === true);
    const retryable =
      statusRetryable &&
      (options.retryNonIdempotent === true ||
        options.readOnly === true ||
        isMethodSafeToResend(response.status, method, platformThrottleConfirmed));

    markEarlier(mcpError);
    if (!retryable || attempt >= maxRetries) {
      throw mcpError;
    }

    // The platform named a wait longer than this call may sleep. Retrying at
    // `maxBackoffMs` instead (the old behaviour: Retry-After was silently
    // capped) re-sends before the platform allows it, which only extends the
    // throttle. Surface the error with `retryAfterMs` and let the caller wait.
    if (requiredDelayMs !== undefined && requiredDelayMs > maxBackoffMs) {
      throw mcpError;
    }

    lastError = mcpError;
    if (isWrite && !rejectedWithoutProcessing) earlierAmbiguousStatus ??= response.status;

    const delayMs =
      requiredDelayMs !== undefined
        ? applyRequiredWaitJitter(requiredDelayMs)
        : calculateBackoff(attempt, initialBackoffMs, maxBackoffMs, response);

    logger.warn(
      {
        // A query param can carry a credential (TikTok's `oauth2/advertiser/get/` takes the app
        // secret there); the log gets the same redacted URL the upstream trail does.
        url: redactUrl(url),
        method: fetchOptions?.method ?? "GET",
        status: response.status,
        attempt: attempt + 1,
        maxRetries,
        delayMs,
        requestId: context?.requestId,
      },
      `Retrying ${config.platformName} API request after transient error`
    );

    assertWaitFits(delayMs, {
      stage: "backoff",
      kind: isWrite ? "write" : "read",
      method,
      url,
      lastError: lastAnswer(),
    });
    await sleep(delayMs);
  }

  throw (
    lastError ??
    new McpError(JsonRpcErrorCode.InternalError, "Unexpected retry loop exit", {
      requestId: context?.requestId,
    })
  );
}

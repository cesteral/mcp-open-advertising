// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { EndpointQuota } from "./endpoint-quotas.js";

/**
 * The counting rule of TikTok's app-wide limiter (#503), as a pure function of
 * a bucket's stored state, so the in-process store and the Firestore store make
 * exactly the same decision.
 *
 * One bucket is one (app, endpoint). It counts:
 *
 * - **QPS and QPM** with a sliding-window counter: the current window's count
 *   plus the previous window's, weighted by how much of it the sliding window
 *   still covers. The estimate is never below the current calendar window's own
 *   count, so it is never looser than a fixed calendar window, whichever of the
 *   two TikTok counts.
 * - **QPD** in the UTC day, which TikTok says resets at 00:00:00 UTC.
 * - **Each token's share** of the minute: one access token (a tenant) may take
 *   at most `tokenShare` of the endpoint's QPM in one calendar minute, so one
 *   tenant's bulk job cannot use up the app's minute for everyone else
 *   (cross-tenant fairness, the reason #237 moved to per-token buckets).
 * - **A hold**: after TikTok throttles the endpoint (40100 / 40016) nothing is
 *   admitted until `holdUntil`.
 *
 * A decision either admits one request (and returns the state with it counted)
 * or refuses with the reason and how long until it could be admitted.
 */

export interface WindowCount {
  /** Index of the window: `floor(epochMs / windowMs)`. */
  idx: number;
  count: number;
  /** Count of window `idx - 1`. */
  prev: number;
}

export interface QuotaBucketState {
  sec: WindowCount;
  min: WindowCount;
  day: { idx: number; count: number };
  /** Requests per token key in calendar minute `idx`. */
  tokens: { idx: number; counts: Record<string, number> };
  /** Epoch ms before which nothing is admitted (TikTok throttled the endpoint). */
  holdUntil: number;
}

export type QuotaRefusalReason = "hold" | "qps" | "qpm" | "qpd" | "token_share";

export type QuotaDecision =
  | { admitted: true; state: QuotaBucketState }
  | { admitted: false; reason: QuotaRefusalReason; retryAfterMs: number };

export interface QuotaRequest {
  now: number;
  quota: EndpointQuota;
  /** One-way hash of the caller's access token. */
  tokenKey: string;
  /** Fraction of the endpoint's QPM one token may take in a minute, in (0, 1]. */
  tokenShare: number;
}

const SECOND_MS = 1_000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export function emptyQuotaBucketState(): QuotaBucketState {
  return {
    sec: { idx: 0, count: 0, prev: 0 },
    min: { idx: 0, count: 0, prev: 0 },
    day: { idx: 0, count: 0 },
    tokens: { idx: 0, counts: {} },
    holdUntil: 0,
  };
}

/** `window` rolled forward to the window that holds `now`. */
function roll(window: WindowCount, now: number, windowMs: number): WindowCount {
  const idx = Math.floor(now / windowMs);
  if (idx === window.idx) return window;
  if (idx === window.idx + 1) return { idx, count: 0, prev: window.count };
  return { idx, count: 0, prev: 0 };
}

/**
 * How long until one more request fits a sliding-window counter of `limit`
 * per `windowMs`: 0 when it fits now.
 */
function slidingWait(window: WindowCount, now: number, windowMs: number, limit: number): number {
  const start = window.idx * windowMs;
  const elapsed = (now - start) / windowMs;
  if (window.prev * (1 - elapsed) + window.count + 1 <= limit) return 0;
  if (window.count + 1 <= limit) {
    // Fits in this window once enough of the previous one has slid out:
    // prev * (1 - f) + count + 1 <= limit.
    const f = 1 - (limit - window.count - 1) / window.prev;
    return Math.max(1, Math.ceil(start + f * windowMs - now));
  }
  // This window is full: in the next one the current count is the "previous".
  const f = window.count === 0 ? 0 : Math.max(0, 1 - (limit - 1) / window.count);
  return Math.max(1, Math.ceil(start + windowMs + f * windowMs - now));
}

/** Decide one request against a bucket. `state` undefined is an empty bucket. */
export function decideQuota(
  stored: QuotaBucketState | undefined,
  request: QuotaRequest
): QuotaDecision {
  const { now, quota, tokenKey, tokenShare } = request;
  const state = stored ?? emptyQuotaBucketState();

  if (state.holdUntil > now) {
    return { admitted: false, reason: "hold", retryAfterMs: state.holdUntil - now };
  }

  const dayIdx = Math.floor(now / DAY_MS);
  const day = state.day.idx === dayIdx ? state.day : { idx: dayIdx, count: 0 };
  if (day.count + 1 > quota.qpd) {
    return { admitted: false, reason: "qpd", retryAfterMs: (dayIdx + 1) * DAY_MS - now };
  }

  const min = roll(state.min, now, MINUTE_MS);
  const minWait = slidingWait(min, now, MINUTE_MS, quota.qpm);
  if (minWait > 0) return { admitted: false, reason: "qpm", retryAfterMs: minWait };

  const minuteIdx = Math.floor(now / MINUTE_MS);
  const tokens = state.tokens.idx === minuteIdx ? state.tokens : { idx: minuteIdx, counts: {} };
  const tokenCap = Math.max(1, Math.floor(quota.qpm * tokenShare));
  const tokenCount = tokens.counts[tokenKey] ?? 0;
  if (tokenCount + 1 > tokenCap) {
    return {
      admitted: false,
      reason: "token_share",
      retryAfterMs: (minuteIdx + 1) * MINUTE_MS - now,
    };
  }

  const sec = roll(state.sec, now, SECOND_MS);
  const secWait = slidingWait(sec, now, SECOND_MS, quota.qps);
  if (secWait > 0) return { admitted: false, reason: "qps", retryAfterMs: secWait };

  return {
    admitted: true,
    state: {
      sec: { ...sec, count: sec.count + 1 },
      min: { ...min, count: min.count + 1 },
      day: { idx: day.idx, count: day.count + 1 },
      tokens: { idx: tokens.idx, counts: { ...tokens.counts, [tokenKey]: tokenCount + 1 } },
      holdUntil: state.holdUntil,
    },
  };
}

/** `state` with a hold until `until` (never shortens a longer hold). */
export function withHold(stored: QuotaBucketState | undefined, until: number): QuotaBucketState {
  const state = stored ?? emptyQuotaBucketState();
  return { ...state, holdUntil: Math.max(state.holdUntil, until) };
}

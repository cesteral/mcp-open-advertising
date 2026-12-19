// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import {
  McpError,
  JsonRpcErrorCode,
  NOT_DISPATCHED,
  assertWaitFits,
  recordRateLimitHit,
} from "@cesteral/shared";
import {
  resolveEndpointQuota,
  tiktokEndpointKey,
  type EndpointQuotaOverrides,
  type TikTokAppRateLimitLevel,
} from "./endpoint-quotas.js";
import type { QuotaRefusalReason } from "./quota-state.js";
import type { TikTokAppQuotaStore } from "./quota-store.js";

/**
 * TikTok's quota is per developer app and per endpoint (`endpoint-quotas.ts`),
 * so every tenant this deployment serves draws on one set of counters. This
 * limiter checks each request against them before it leaves (#503):
 *
 * - **Admitted**: sent at once.
 * - **Short wait**: when the endpoint has room again within `maxWaitMs` (a full
 *   second, by default), the request waits for it and asks again. A waiting
 *   request holds no reservation, so it delays nobody else.
 * - **Refused**: anything longer, a TikTok throttle hold, the day's quota, or
 *   the token's share of the minute used up. The call fails with `RateLimited`,
 *   `retryAfterMs`, and the `notDispatched` marker, so a governed write refused
 *   here is `refused` (`pre_dispatch`), not `unknown`: nothing was sent.
 *
 * It does not queue: a tenant's long job never makes another tenant wait
 * (#237). It sits beside the per-token limiter (`rate-limit-keys.ts`), which
 * still paces each tenant.
 *
 * When TikTok answers an endpoint with a throttle code that its rate-limit page
 * says suspends the app's calls (40100, and 40016, documented with the same
 * text), {@link holdAfterThrottle} holds that endpoint for `throttleHoldMs`
 * (5 minutes, the documented QPM suspension), instead of re-sending after a
 * short backoff that only extends the throttle.
 */
export interface TikTokAppRateLimiterOptions {
  store: TikTokAppQuotaStore | (() => Promise<TikTokAppQuotaStore>);
  /** The developer app the counters belong to. Not a secret; part of the bucket key. */
  appKey: string;
  level: TikTokAppRateLimitLevel;
  overrides?: EndpointQuotaOverrides;
  /** Fraction of an endpoint's QPM one token may take in a minute, in (0, 1]. */
  tokenShare: number;
  /** Longest wait for room before a request is refused, in ms. */
  maxWaitMs: number;
  /** How long an endpoint is held after TikTok throttles it, in ms. */
  throttleHoldMs: number;
  logger: Logger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** A request's place in the app's counters. */
export interface TikTokAppQuotaRequest {
  /** The request URL's pathname, e.g. `/open_api/v1.3/ad/create/`. */
  pathname: string;
  /** One-way hash of the session's access token (`quotaClient`). */
  tokenKey: string;
}

/** Sanity bound on short-wait rounds for one request. */
const MAX_WAIT_ROUNDS = 10;

export class TikTokAppRateLimiter {
  private storePromise: Promise<TikTokAppQuotaStore> | undefined;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: TikTokAppRateLimiterOptions) {
    if (!(options.tokenShare > 0 && options.tokenShare <= 1)) {
      throw new RangeError("TikTok app quota tokenShare must be in (0, 1]");
    }
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private store(): Promise<TikTokAppQuotaStore> {
    const { store } = this.options;
    this.storePromise ??= typeof store === "function" ? store() : Promise.resolve(store);
    return this.storePromise;
  }

  private bucket(endpoint: string): string {
    return `tiktok:app:${this.options.appKey}:${endpoint}`;
  }

  /**
   * Wait for room on the request's endpoint, or throw `RateLimited` (marked
   * `notDispatched`). Throws `ServiceUnavailable` (also marked) when the store
   * cannot be read: an uncounted request is never sent.
   */
  async acquire(request: TikTokAppQuotaRequest): Promise<void> {
    const endpoint = tiktokEndpointKey(request.pathname);
    const bucket = this.bucket(endpoint);
    const quota = resolveEndpointQuota(endpoint, this.options.level, this.options.overrides);
    let waitedMs = 0;

    for (let round = 0; ; round++) {
      let decision;
      try {
        const store = await this.store();
        decision = await store.acquire(bucket, {
          now: this.now(),
          quota,
          tokenKey: request.tokenKey,
          tokenShare: this.options.tokenShare,
        });
      } catch (error) {
        this.options.logger.error(
          { event: "tiktok_app_quota_store_error", bucket, err: error },
          "TikTok app quota store failed; the request was not sent"
        );
        throw new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          "The TikTok app quota could not be checked, so the request was not sent. Retry shortly.",
          { [NOT_DISPATCHED]: true, endpoint, retryable: true }
        );
      }
      if (decision.admitted) {
        if (waitedMs > 0) {
          this.options.logger.info(
            { event: "tiktok_app_quota_delayed", bucket, endpoint, waitedMs },
            "TikTok request waited for app quota"
          );
        }
        return;
      }

      const { reason, retryAfterMs } = decision;
      const canWait =
        (reason === "qps" || reason === "qpm") &&
        waitedMs + retryAfterMs <= this.options.maxWaitMs &&
        round < MAX_WAIT_ROUNDS;
      if (!canWait) throw this.refusal(bucket, endpoint, reason, retryAfterMs, quota);

      // Never wait past the call's own deadline; that stop is before dispatch too.
      assertWaitFits(retryAfterMs, { stage: "rate_limiter" });
      await this.sleep(retryAfterMs);
      waitedMs += retryAfterMs;
    }
  }

  /**
   * TikTok throttled `pathname` (40100 or 40016): hold the endpoint for every
   * tenant for `throttleHoldMs`. Returns the hold, in ms. A store failure is
   * logged, not thrown: the caller is already failing with TikTok's own answer.
   */
  async holdAfterThrottle(pathname: string, tiktokCode: number): Promise<number> {
    const endpoint = tiktokEndpointKey(pathname);
    const bucket = this.bucket(endpoint);
    const holdMs = this.options.throttleHoldMs;
    const now = this.now();
    try {
      await (await this.store()).hold(bucket, now + holdMs, now);
      this.options.logger.warn(
        { event: "tiktok_app_quota_hold", bucket, endpoint, tiktokCode, holdMs },
        "TikTok throttled the endpoint; holding it for the app"
      );
    } catch (error) {
      this.options.logger.error(
        { event: "tiktok_app_quota_store_error", bucket, err: error },
        "Could not record the TikTok throttle hold"
      );
    }
    return holdMs;
  }

  private refusal(
    bucket: string,
    endpoint: string,
    reason: QuotaRefusalReason,
    retryAfterMs: number,
    quota: { qps: number; qpm: number; qpd: number }
  ): McpError {
    recordRateLimitHit("tiktok:app:*");
    const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
    this.options.logger.warn(
      { event: "tiktok_app_quota_refused", bucket, endpoint, reason, retryAfterMs },
      "TikTok request refused locally: app quota"
    );
    return new McpError(
      JsonRpcErrorCode.RateLimited,
      `${REASON_TEXT[reason](endpoint, quota)} The request was not sent. Retry after ${retryAfterSeconds} seconds.`,
      {
        [NOT_DISPATCHED]: true,
        reason: `tiktok_app_quota_${reason}`,
        endpoint,
        retryAfterMs,
        retryAfterSeconds,
        nextAction: `Wait ${retryAfterSeconds} seconds before calling this TikTok endpoint again.`,
      }
    );
  }
}

const REASON_TEXT: Record<
  QuotaRefusalReason,
  (endpoint: string, quota: { qps: number; qpm: number; qpd: number }) => string
> = {
  hold: (endpoint) =>
    `TikTok throttled ${endpoint} for this app, and calls to it are held until the suspension TikTok documents has passed.`,
  qps: (endpoint, q) => `The app's ${q.qps} requests per second to ${endpoint} are in use.`,
  qpm: (endpoint, q) => `The app's ${q.qpm} requests per minute to ${endpoint} are in use.`,
  qpd: (endpoint, q) =>
    `The app's ${q.qpd} requests per day to ${endpoint} are used up until 00:00 UTC.`,
  token_share: (endpoint) =>
    `This connection has used its share of the app's requests per minute to ${endpoint}.`,
};

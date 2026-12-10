// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { TtdAuthAdapter } from "../../auth/ttd-auth-adapter.js";
import { executeWithRetry, fetchWithTimeout } from "@cesteral/shared";
import type { RequestContext, RetryConfig } from "@cesteral/shared";
import { withTtdApiSpan } from "../../utils/platform.js";
import { isTtdRejectedWithoutProcessing } from "./write-outcome.js";

export const TTD_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  initialBackoffMs: 1_000,
  maxBackoffMs: 10_000,
  timeoutMs: 30_000,
  platformName: "TTD",
};

/**
 * TTD's documented wait after a throttle that carries no `Retry-After`:
 * "wait 1 minute after a failed call" (TTD Foundations §12
 * "Rate Limits", FAQs). It exceeds `TTD_RETRY_CONFIG.maxBackoffMs`, so
 * a bare 429 is surfaced with `retryAfterMs` instead of being re-sent early.
 */
export const TTD_THROTTLE_WAIT_MS = 60_000;

export function ttdThrottleDelayMs(status: number): number | undefined {
  return status === 429 ? TTD_THROTTLE_WAIT_MS : undefined;
}

/**
 * Shared HTTP client for TTD API requests.
 *
 * Delegates authentication to the injected TtdAuthAdapter (which handles
 * token caching, refresh, and mutex internally). Provides retry logic with
 * exponential backoff and consistent error handling.
 */
/** Per-request retry options. `readOnly` marks a POST that provably carries no write. */
export interface TtdRetryOptions {
  readOnly?: boolean;
}

export class TtdHttpClient {
  constructor(
    private authAdapter: TtdAuthAdapter,
    private baseUrl: string,
    private logger: Logger
  ) {}

  /**
   * Rate-limit identity of this session's TTD credential (a one-way hash of
   * the token). Read by `consumeTtdQuota` / `ttdQuotaBucket`.
   */
  get quotaClient(): string {
    return this.authAdapter.quotaClient;
  }

  /**
   * Make an authenticated request to the TTD API.
   *
   * - Prepends `baseUrl` to `path`.
   * - Retries on 429 and 5xx with exponential backoff (respects Retry-After).
   * - Parses JSON or returns `{}` for 204 No Content.
   */
  async fetch(
    path: string,
    context?: RequestContext,
    options?: RequestInit,
    retry?: TtdRetryOptions
  ): Promise<unknown> {
    const url = `${this.baseUrl}${path}`;
    const method = options?.method || "GET";

    this.logger.debug({ url, method, requestId: context?.requestId }, "Making TTD API request");

    return withTtdApiSpan(`api.${method}`, path, async (span) => {
      span.setAttribute("http.request.method", method);
      span.setAttribute("http.url", url);
      const result = await executeWithRetry(TTD_RETRY_CONFIG, {
        url,
        fetchOptions: options,
        context,
        logger: this.logger,
        fetchFn: fetchWithTimeout,
        throttleDelayMs: ttdThrottleDelayMs,
        isRejectedWithoutProcessing: isTtdRejectedWithoutProcessing,
        ...(retry?.readOnly ? { readOnly: true } : {}),
        getHeaders: async () => {
          const accessToken = await this.authAdapter.getAccessToken();
          return {
            "Content-Type": "application/json",
            "TTD-Auth": accessToken,
          };
        },
      });
      return result;
    });
  }

  /**
   * Make an authenticated request to a full URL (not prepending baseUrl).
   *
   * Used for endpoints on a different host (e.g., GraphQL at desk.thetradedesk.com).
   * Same retry/auth logic as `fetch`.
   */
  async fetchDirect(
    fullUrl: string,
    context?: RequestContext,
    options?: RequestInit,
    retry?: TtdRetryOptions
  ): Promise<unknown> {
    const method = options?.method || "GET";

    this.logger.debug(
      { url: fullUrl, method, requestId: context?.requestId },
      "Making TTD API request (direct URL)"
    );

    return withTtdApiSpan(`api.direct.${method}`, fullUrl, async (span) => {
      span.setAttribute("http.request.method", method);
      span.setAttribute("http.url", fullUrl);
      const result = await executeWithRetry(TTD_RETRY_CONFIG, {
        url: fullUrl,
        fetchOptions: options,
        context,
        logger: this.logger,
        fetchFn: fetchWithTimeout,
        throttleDelayMs: ttdThrottleDelayMs,
        isRejectedWithoutProcessing: isTtdRejectedWithoutProcessing,
        ...(retry?.readOnly ? { readOnly: true } : {}),
        getHeaders: async () => {
          const accessToken = await this.authAdapter.getAccessToken();
          return {
            "Content-Type": "application/json",
            "TTD-Auth": accessToken,
          };
        },
      });
      return result;
    });
  }
}

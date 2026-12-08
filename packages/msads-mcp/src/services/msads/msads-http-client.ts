// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { MsAdsAuthAdapter } from "../../auth/msads-auth-adapter.js";
import {
  fetchWithTimeout,
  executeWithRetry,
  JsonRpcErrorCode,
  mapHttpStatusToJsonRpc,
} from "@cesteral/shared";
import type { RequestContext, RetryConfig } from "@cesteral/shared";
import { withMsAdsApiSpan } from "../../utils/platform.js";

export const MSADS_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  initialBackoffMs: 2_000,
  maxBackoffMs: 30_000,
  timeoutMs: 30_000,
  platformName: "Microsoft Ads",
  tokenExpiryHint: "Microsoft Ads token expired. Regenerate via Microsoft identity platform.",
};

/**
 * HTTP client for Microsoft Advertising API v13 JSON endpoints.
 *
 * All requests include 4 auth headers:
 * - Authorization: OAuth2 access token with Bearer prefix
 * - DeveloperToken: per-app developer token
 * - CustomerId: manager account ID
 * - CustomerAccountId: ad account ID
 *
 * Microsoft Ads JSON API patterns:
 * - Mutations and deletes post to the collection path, e.g. /Campaigns
 * - Reads post to query paths, e.g. /Campaigns/QueryByAccountId
 * - Response is plain JSON (no wrapper envelope)
 * - Errors: { TrackingId, Type, Message, ErrorCode }
 */
/**
 * Microsoft Advertising throttle codes and their DOCUMENTED waits
 * (MicrosoftDocs/Advertising guides/services-protocol.md "Handle Throttling"
 * and handle-service-errors-exceptions.md):
 *   - 117 CallRateExceeded (Campaign Management, Ad Insight): "resubmit the
 *     request under the limit after waiting 60 seconds".
 *   - 4204 BulkServiceNoMoreCallsPermittedForTheTimePeriod (Bulk): "resubmit
 *     your request after waiting up to 15 minutes".
 * Both arrive in the JSON error body (ApplicationFault OperationErrors / Errors),
 * not as an HTTP 429, so they must be read from the body.
 */
export const MSADS_THROTTLE_WAITS: ReadonlyArray<{ code: number; symbol: string; waitMs: number }> =
  [
    { code: 117, symbol: "CallRateExceeded", waitMs: 60_000 },
    { code: 4204, symbol: "BulkServiceNoMoreCallsPermittedForTheTimePeriod", waitMs: 15 * 60_000 },
  ];

function collectErrorCodes(node: unknown, out: Array<string | number>): void {
  if (Array.isArray(node)) {
    for (const child of node) collectErrorCodes(child, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    if (
      (key === "Code" || key === "ErrorCode") &&
      (typeof value === "number" || typeof value === "string")
    ) {
      out.push(value);
    } else if (typeof value === "object") {
      collectErrorCodes(value, out);
    }
  }
}

/**
 * What a Microsoft Advertising error body says, read once from the whole body
 * (`McpError.data.errorBody` is cut to 500 characters, so a long body would not
 * parse from it). Carried on `McpError.data` for the write-outcome classifier
 * (`./write-outcome.ts`).
 *
 * - `msadsPlatformFormat`: the body is a JSON object in the platform's own error
 *   format, `{ TrackingId, Type, Message, ErrorCode }` or an ApplicationFault
 *   with `OperationErrors` / `Errors` (see the class comment): it has a string
 *   `TrackingId` and at least one `Code` / `ErrorCode`. A proxy's plain text, an
 *   HTML page or a body with neither does not qualify.
 * - `msadsCodes`: every `Code` / `ErrorCode` anywhere in the body.
 * - `msadsTrackingId`: the body's `TrackingId`, the platform's request id.
 */
export interface MsAdsErrorFacts extends Record<string, unknown> {
  msadsPlatformFormat: boolean;
  msadsCodes: Array<string | number>;
  msadsTrackingId?: string;
}

/** The body's `TrackingId`: at the top level, or inside its ApplicationFault wrapper. */
function findTrackingId(node: unknown, depth = 0): string | undefined {
  if (!node || typeof node !== "object" || Array.isArray(node) || depth > 2) return undefined;
  const record = node as Record<string, unknown>;
  if (typeof record.TrackingId === "string" && record.TrackingId.length > 0) {
    return record.TrackingId;
  }
  for (const value of Object.values(record)) {
    const found = findTrackingId(value, depth + 1);
    if (found) return found;
  }
  return undefined;
}

export function msadsErrorFacts(errorBody: string): MsAdsErrorFacts {
  let parsed: unknown;
  try {
    parsed = JSON.parse(errorBody);
  } catch {
    return { msadsPlatformFormat: false, msadsCodes: [] };
  }
  const codes: Array<string | number> = [];
  collectErrorCodes(parsed, codes);
  const trackingId = findTrackingId(parsed);
  return {
    msadsPlatformFormat: trackingId !== undefined && codes.length > 0,
    msadsCodes: codes,
    ...(trackingId !== undefined ? { msadsTrackingId: trackingId } : {}),
  };
}

/** The documented wait for a Microsoft Advertising throttle error body, else undefined. */
export function msadsThrottleDelayMs(_status: number, errorBody: string): number | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(errorBody);
  } catch {
    return undefined;
  }
  const codes: Array<string | number> = [];
  collectErrorCodes(parsed, codes);
  let wait: number | undefined;
  for (const { code, symbol, waitMs } of MSADS_THROTTLE_WAITS) {
    if (codes.some((c) => c === code || c === String(code) || c === symbol)) {
      wait = Math.max(wait ?? 0, waitMs);
    }
  }
  return wait;
}

/** Throttle bodies map to RateLimited whatever their HTTP status; the rest use the fleet default. */
export function mapMsAdsStatusCode(status: number, errorBody: string): JsonRpcErrorCode {
  return msadsThrottleDelayMs(status, errorBody) !== undefined
    ? JsonRpcErrorCode.RateLimited
    : mapHttpStatusToJsonRpc(status);
}

/**
 * Microsoft Advertising v13 reads are POSTs to a `.../Query...`, `.../Search` or
 * `.../Poll` path (every `getBy*Operation` in entity-mapping.ts, Accounts/Search,
 * GenerateReport/Poll). A POST anywhere else, and every PUT and DELETE, is a write.
 */
const MSADS_READ_PATH = /\/(Query[A-Za-z]*|Search|Poll)$/;

function isMsAdsWriteRequest(method: string, url: string): boolean {
  if (method === "GET") return false;
  if (method !== "POST") return true;
  return !MSADS_READ_PATH.test(new URL(url).pathname);
}

/**
 * Whether a throttle answer is the platform's own: its error body carries a code
 * from the throttle table (117, 4204). Only such a 429 is known not to have been
 * processed.
 */
export function isMsAdsPlatformThrottle(errorBody: string): boolean {
  const facts = msadsErrorFacts(errorBody);
  return (
    facts.msadsPlatformFormat &&
    facts.msadsCodes.some((c) =>
      MSADS_THROTTLE_WAITS.some((t) => c === t.code || c === String(t.code) || c === t.symbol)
    )
  );
}

/**
 * A write is re-sent only after an answer that shows the platform did not
 * process it, or after a 5xx on a PUT or DELETE (which the shared guard marks
 * `earlierAttemptMayHaveApplied`, so the write reads `unknown`). A 429 that is not
 * the platform's own throttle (a proxy's plain text, another code) is not shown
 * to be unprocessed, so a write is not re-sent after it. A POST is never re-sent
 * after a 5xx (shared guard). Reads keep the default (429 and 5xx).
 */
function writeIsRetryable(status: number, errorBody: string): boolean {
  if (status === 429) return isMsAdsPlatformThrottle(errorBody);
  return status >= 500;
}

export class MsAdsHttpClient {
  constructor(
    private readonly authAdapter: MsAdsAuthAdapter,
    private readonly baseUrl: string,
    private readonly logger: import("pino").Logger
  ) {}

  async get(
    path: string,
    params?: Record<string, string>,
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path, params);
    return this.executeRequest(url, "GET", context);
  }

  async post(
    path: string,
    data?: Record<string, unknown> | unknown[],
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path);
    return this.executeRequest(url, "POST", context, {
      body: JSON.stringify(data),
    });
  }

  async put(
    path: string,
    data?: Record<string, unknown> | unknown[],
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path);
    return this.executeRequest(url, "PUT", context, {
      body: JSON.stringify(data),
    });
  }

  async delete(
    path: string,
    data?: Record<string, unknown> | unknown[],
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path);
    return this.executeRequest(url, "DELETE", context, {
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
  }

  async request(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    data?: Record<string, unknown> | unknown[],
    context?: RequestContext
  ): Promise<unknown> {
    switch (method) {
      case "GET":
        return this.get(path, undefined, context);
      case "POST":
        return this.post(path, data, context);
      case "PUT":
        return this.put(path, data, context);
      case "DELETE":
        return this.delete(path, data, context);
    }
  }

  private buildUrl(path: string, params?: Record<string, string>): string {
    const url = new URL(`${this.baseUrl}${path}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) {
          url.searchParams.set(key, value);
        }
      }
    }
    return url.toString();
  }

  private async executeRequest(
    url: string,
    method: string,
    context?: RequestContext,
    options?: RequestInit
  ): Promise<unknown> {
    return withMsAdsApiSpan(`api.${method}`, undefined, async (span) => {
      span.setAttribute("http.request.method", method);
      span.setAttribute("http.url", url);
      return executeWithRetry(MSADS_RETRY_CONFIG, {
        url,
        fetchOptions: { ...options, method },
        context,
        logger: this.logger,
        fetchFn: fetchWithTimeout,
        mapStatusCode: mapMsAdsStatusCode,
        throttleDelayMs: msadsThrottleDelayMs,
        // A write POST is re-sent after a 429 only on this proof (the shared default is
        // never).
        isPlatformThrottle: (_status, errorBody) => isMsAdsPlatformThrottle(errorBody),
        // A POST to a Query/Search/Poll path is a read: re-sent like a GET.
        ...(isMsAdsWriteRequest(method, url) ? {} : { readOnly: true }),
        ...(isMsAdsWriteRequest(method, url) ? { isRetryable: writeIsRetryable } : {}),
        buildErrorData: (_status, errorBody) => msadsErrorFacts(errorBody),
        getHeaders: async () => {
          const accessToken = await this.authAdapter.getAccessToken();
          return {
            Authorization: `Bearer ${accessToken}`,
            DeveloperToken: this.authAdapter.developerToken,
            CustomerId: this.authAdapter.customerId,
            // Absent in an account-unbound session (#447), where only customer-level
            // listing runs.
            ...(this.authAdapter.accountId
              ? { CustomerAccountId: this.authAdapter.accountId }
              : {}),
            "Content-Type": "application/json",
          };
        },
      });
    });
  }
}

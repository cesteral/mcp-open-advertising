// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { MetaAuthAdapter } from "../../auth/meta-auth-adapter.js";
import { JsonRpcErrorCode } from "@cesteral/shared";
import { executeWithRetry, fetchWithTimeout, buildMultipartFormData } from "@cesteral/shared";
import type { RequestContext, RetryConfig } from "@cesteral/shared";
import { withMetaApiSpan } from "../../utils/platform.js";

/** Meta error response shape */
interface MetaApiError {
  error: {
    message: string;
    type: string;
    code: number;
    error_subcode?: number;
    error_user_title?: string;
    error_user_msg?: string;
    fbtrace_id?: string;
  };
}

/**
 * Graph API error codes that mean "throttled". Meta returns these with HTTP
 * 400 (not 429), so they must be recognised from the body.
 *
 * Sources, both Meta-authored:
 *   - 4, 17, 341: facebook-php-business-sdk maps these to `ThrottleException`
 *     (`src/FacebookAds/Http/Exception/RequestException.php`,
 *     `RequestException::create`).
 *   - 4, 17, 32, 613, 80001, 80004: facebook/facebook-for-woocommerce treats
 *     these as throttling (`includes/API.php:147-161` at 1d874f8 — 613
 *     "Custom-level throttling", 80004 "too many calls to this ad-account").
 * Other Business Use Case codes (80000–80014) remain unconfirmed and are not
 * added. Caveat: 613 is also returned for the ad-set budget-change cap, which a
 * retry will not clear — the bounded retry budget keeps that to a few attempts.
 */
const RATE_LIMIT_CODES = new Set([4, 17, 32, 341, 613, 80001, 80004]);

/** Warn when any rate-limit usage header reaches this percentage. */
const RATE_LIMIT_WARNING_PERCENT = 80;

export const META_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  initialBackoffMs: 2_000,
  maxBackoffMs: 30_000,
  timeoutMs: 30_000,
  platformName: "Meta",
  tokenExpiryHint:
    "Meta access token expired. Generate a new token in Meta Business Suite or use a System User token.",
};

/**
 * The code of a Graph error object in `body`, or undefined when the body is
 * anything else (a proxy's plain text, an HTML page, JSON without an `error`).
 */
function graphErrorCode(body: string): number | undefined {
  try {
    const code = (JSON.parse(body) as MetaApiError).error?.code;
    return typeof code === "number" ? code : undefined;
  } catch {
    return undefined;
  }
}

function parseMetaCode(body: string): number {
  try {
    return (JSON.parse(body) as MetaApiError).error?.code ?? 0;
  } catch {
    return 0;
  }
}

/**
 * The Graph error codes that show Graph processed a request and rejected it, or
 * threw it away before running it. The only answers on which a WRITE may be
 * re-sent, and the only 4xx answers that are evidence of a refusal (write
 * outcome, #422). Every other code, a generic one (1, 2) or one Meta documents
 * as possibly downtime (341, "temporary downtime or throttling"), leaves open
 * whether the write applied, and is unknown.
 *
 * - validation: 100 (invalid parameter)
 * - session and token: 102, 190
 * - permission: 10, 200-299
 * - call-limit throttles, which Graph answers instead of running the call:
 *   4, 17, 32, 613, and the business-use-case limits 80000-80014
 *
 * https://developers.facebook.com/docs/graph-api/guides/error-handling
 */
const META_DEFINITIVE_REJECTION_CODES: ReadonlySet<number> = new Set([
  100,
  102,
  190,
  10,
  4,
  17,
  32,
  613,
  ...Array.from({ length: 100 }, (_, i) => 200 + i),
  ...Array.from({ length: 15 }, (_, i) => 80000 + i),
]);

export function isMetaDefinitiveRejectionCode(code: number): boolean {
  return META_DEFINITIVE_REJECTION_CODES.has(code);
}

/**
 * Meta error-class check, including Graph API body-level rate-limit codes.
 * Decides ONLY whether the failure is transient — the shared layer independently
 * decides whether the request is safe to re-send, so the `httpStatus >= 500` arm
 * no longer opts a POST create back into retry (sweep 2026-07-25, 05-F3).
 */
function isRetryableMetaError(code: number, httpStatus: number): boolean {
  return httpStatus === 429 || httpStatus >= 500 || RATE_LIMIT_CODES.has(code);
}

/**
 * Return Meta-specific actionable guidance for known Graph API error codes.
 * Falls back to the generic HTTP-status hint when no domain rule applies.
 *
 * Code reference: https://developers.facebook.com/docs/graph-api/guides/error-handling/
 */
function buildMetaNextAction(
  _status: number,
  errorBody: string,
  defaultHint: string | undefined
): string | undefined {
  let parsed: MetaApiError["error"] | undefined;
  try {
    parsed = (JSON.parse(errorBody) as MetaApiError).error;
  } catch {
    return defaultHint;
  }
  if (!parsed) return defaultHint;

  const { code, error_subcode: subcode, message, error_user_msg: userMessage } = parsed;

  if (code === 190) {
    if (subcode === 463) {
      return "Access token expired. Generate a new System User token in Meta Business Suite (Business Settings → Users → System Users) and update META_ACCESS_TOKEN.";
    }
    if (subcode === 467) {
      return "Access token was revoked. Re-authenticate the System User and update META_ACCESS_TOKEN.";
    }
    return defaultHint;
  }
  if (code === 100) {
    // Subcode 33 is about the object ID. Meta's usual message for it mentions
    // "missing permissions", so it must be matched before the permission rule.
    if (subcode === 33) {
      return "Meta could not load this object: the ID does not exist, the token cannot access it, or it does not support this operation. Check the ID and the token's access to its ad account. Report run IDs come from meta_submit_report; entity IDs from meta_list_entities.";
    }
    if (typeof message === "string" && /unknown field|nonexisting field/i.test(message)) {
      return "Unknown or non-existent field in this request. Use meta_validate_entity to confirm field names for the entity type before retrying.";
    }
    if (typeof message === "string" && /permission/i.test(message)) {
      return "The token does not have permission to read or write this field. Verify required permission with meta_validate_entity, then add the missing scope (e.g., ads_management) to the token.";
    }
    // Meta explained the refusal itself (e.g. "No payment method"): checking
    // field names would send the caller the wrong way.
    if (userMessage) {
      return "Meta gave the reason in the error message. Resolve it, then retry.";
    }
    return "Invalid parameter. Check field names, IDs, and value formats with meta_validate_entity, then retry.";
  }
  if (code === 200) {
    // Also covers refusals that are not about scopes, such as unaccepted
    // custom audience terms, which Meta explains itself.
    if (userMessage) {
      return "Meta gave the reason in the error message. Resolve it, then retry.";
    }
    return "Missing permission. Add the required scope (typically ads_management or ads_read) to the access token, or grant the System User access to this ad account.";
  }
  if (code === 368) {
    return "Account temporarily blocked for policy violations. Wait — Meta restores access automatically — and review the offending content in Meta Business Suite.";
  }
  if (code === 1487390 || code === 1487079 || code === 1487194) {
    return "Creative or campaign rejected for policy violation. Review the policy reason in Ads Manager and revise the creative before resubmitting.";
  }
  return defaultHint;
}

function mapMetaErrorToJsonRpc(metaCode: number, httpStatus: number): JsonRpcErrorCode {
  if (RATE_LIMIT_CODES.has(metaCode) || httpStatus === 429) {
    return JsonRpcErrorCode.RateLimited;
  }
  if (metaCode === 190 || httpStatus === 401) {
    return JsonRpcErrorCode.Unauthorized;
  }
  if (metaCode === 10 || httpStatus === 403) {
    return JsonRpcErrorCode.Forbidden;
  }
  if (httpStatus >= 500) {
    return JsonRpcErrorCode.ServiceUnavailable;
  }
  return JsonRpcErrorCode.InvalidRequest;
}

/**
 * HTTP client for Meta Graph API requests.
 *
 * Handles authentication via Bearer token, retry with exponential backoff,
 * and Meta-specific error parsing and rate limit header logging.
 */
export class MetaGraphApiClient {
  constructor(
    private authAdapter: MetaAuthAdapter,
    private baseUrl: string,
    private logger: Logger
  ) {}

  /**
   * Rate-limit identity of this session's Graph user (the `/me` id, never the
   * token). Read by `consumeMeta*Quota` / `meta*QuotaBucket` in
   * `rate-limit-keys.ts`.
   */
  get quotaUser(): string {
    return this.authAdapter.quotaUser;
  }

  /**
   * Make an authenticated GET request to the Meta Graph API.
   */
  async get(
    path: string,
    params?: Record<string, string>,
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path, params);
    return this.request(url, context, { method: "GET" });
  }

  /**
   * Make an authenticated POST request to the Meta Graph API.
   * Meta expects form-encoded data for write operations.
   */
  async post(
    path: string,
    data?: Record<string, unknown>,
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path);
    const formBody = this.buildFormBody(data);

    return this.request(url, context, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody,
    });
  }

  /**
   * Make an authenticated DELETE request.
   */
  async delete(path: string, context?: RequestContext): Promise<unknown> {
    const url = this.buildUrl(path);
    return this.request(url, context, { method: "DELETE" });
  }

  /**
   * Make an authenticated POST request with multipart/form-data body.
   * Used for media uploads (images, videos) to Meta Graph API.
   */
  async postMultipart(
    path: string,
    fields: Record<string, string>,
    fileField: string,
    fileBuffer: Buffer,
    filename: string,
    fileContentType: string,
    context?: RequestContext
  ): Promise<unknown> {
    const { body, contentType } = buildMultipartFormData(
      fields,
      fileField,
      fileBuffer,
      filename,
      fileContentType
    );
    const url = this.buildUrl(path);
    return this.request(url, context, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body,
    });
  }

  private buildUrl(path: string, params?: Record<string, string>): string {
    const url = new URL(`${this.baseUrl}${path}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        url.searchParams.set(key, value);
      }
    }
    return url.toString();
  }

  private buildFormBody(data?: Record<string, unknown>): string {
    if (!data) return "";
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined || value === null) continue;
      if (typeof value === "object") {
        params.set(key, JSON.stringify(value));
      } else {
        params.set(key, String(value));
      }
    }
    return params.toString();
  }

  private async request(
    url: string,
    context?: RequestContext,
    options?: RequestInit
  ): Promise<unknown> {
    const method = options?.method || "GET";

    return withMetaApiSpan(`api.${method}`, url, async (span) => {
      span.setAttribute("http.request.method", method);
      span.setAttribute("http.url", url);
      return executeWithRetry(META_RETRY_CONFIG, {
        url,
        fetchOptions: options,
        context,
        logger: this.logger,
        fetchFn: (u, timeout, ctx, opts) =>
          fetchWithTimeout(u, timeout, ctx, opts, (s) =>
            s.replace(/access_token=[^&]+/, "access_token=***")
          ),
        getHeaders: async () => {
          const accessToken = await this.authAdapter.getAccessToken();
          return { Authorization: `Bearer ${accessToken}` };
        },
        mapStatusCode: (status: number, body: string) =>
          mapMetaErrorToJsonRpc(parseMetaCode(body), status),
        parseErrorBody: (body: string) => {
          try {
            const error = (JSON.parse(body) as MetaApiError).error;
            if (error?.message === undefined) return body.substring(0, 500);
            // Graph's `message` is often just "Invalid parameter"; the reason
            // a person can act on is in the error_user_* pair.
            const reason = [error.error_user_title, error.error_user_msg].filter(Boolean);
            return [error.message, ...reason].join(": ");
          } catch {
            return body.substring(0, 500);
          }
        },
        // A POST is re-sent after a 429 only when Graph's own throttle code is in
        // the body (the shared default never re-sends a POST after a 429).
        isPlatformThrottle: (_status: number, body: string) => {
          const graphCode = graphErrorCode(body);
          return graphCode !== undefined && isMetaDefinitiveRejectionCode(graphCode);
        },
        isRetryable: (status: number, body: string) => {
          const code = parseMetaCode(body);
          if (method !== "GET") {
            // A write is re-sent only after Graph itself definitively rejected
            // the attempt (see META_DEFINITIVE_REJECTION_CODES). A proxy's
            // plain-text 429, a generic code, or one that may be downtime (341)
            // says nothing about whether the write applied, and a later answer
            // must never stand in for it.
            const graphCode = graphErrorCode(body);
            if (graphCode === undefined || !isMetaDefinitiveRejectionCode(graphCode)) return false;
          }
          return isRetryableMetaError(code, status);
        },
        onResponse: (response: Response, ctx?: RequestContext) => {
          this.logRateLimitHeaders(response, ctx);
        },
        buildNextAction: buildMetaNextAction,
        buildErrorData: (_status: number, body: string) => {
          try {
            const parsed = JSON.parse(body) as MetaApiError;
            return {
              metaCode: parsed.error?.code,
              metaSubcode: parsed.error?.error_subcode,
              metaType: parsed.error?.type,
              fbtraceId: parsed.error?.fbtrace_id,
            };
          } catch {
            return {};
          }
        },
      });
    });
  }

  private logRateLimitHeaders(response: Response, context?: RequestContext): void {
    const businessUsage = response.headers.get("x-business-use-case-usage");
    const appUsage = response.headers.get("x-app-usage");
    const adAccountUsage = response.headers.get("x-ad-account-usage");

    if (businessUsage || appUsage || adAccountUsage) {
      this.logger.debug(
        {
          requestId: context?.requestId,
          businessUsage: businessUsage ? this.parseUsagePercent(businessUsage) : undefined,
          appUsage: appUsage ? this.parseUsagePercent(appUsage) : undefined,
          adAccountUsage: adAccountUsage ? this.parseUsagePercent(adAccountUsage) : undefined,
        },
        "Meta API rate limit headers"
      );

      const maxUsage = Math.max(
        businessUsage ? this.parseUsagePercent(businessUsage) : 0,
        appUsage ? this.parseUsagePercent(appUsage) : 0,
        adAccountUsage ? this.parseUsagePercent(adAccountUsage) : 0
      );

      if (maxUsage >= RATE_LIMIT_WARNING_PERCENT) {
        this.logger.warn(
          { maxUsage, requestId: context?.requestId },
          "Meta API rate limit usage approaching threshold"
        );
      }
    }
  }

  private parseUsagePercent(headerValue: string): number {
    try {
      const parsed = JSON.parse(headerValue);
      // x-ad-account-usage format: { "percent_used": 83 }
      if (parsed.percent_used !== undefined) {
        return parsed.percent_used as number;
      }
      // x-app-usage format: { call_count, total_cputime, total_time }
      if (parsed.call_count !== undefined) {
        return Math.max(parsed.call_count ?? 0, parsed.total_cputime ?? 0, parsed.total_time ?? 0);
      }
      // x-business-use-case-usage format: { "<id>": [{ call_count, ... }] }
      for (const values of Object.values(parsed)) {
        if (Array.isArray(values) && values.length > 0) {
          const entry = values[0] as Record<string, number>;
          return Math.max(entry.call_count ?? 0, entry.total_cputime ?? 0, entry.total_time ?? 0);
        }
      }
    } catch {
      // Not parseable
    }
    return 0;
  }
}

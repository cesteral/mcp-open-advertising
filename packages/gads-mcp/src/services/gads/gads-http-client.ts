// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { GAdsAuthAdapter } from "../../auth/gads-auth-adapter.js";
import {
  executeWithRetry,
  fetchWithTimeout,
  mapHttpStatusToJsonRpc,
  type JsonRpcErrorCode,
} from "@cesteral/shared";
import type { RequestContext, RetryConfig } from "@cesteral/shared";
import { withGAdsApiSpan } from "../../utils/platform.js";
import { googleAdsErrorFields } from "./write-outcome.js";

export const GADS_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  initialBackoffMs: 1_000,
  maxBackoffMs: 10_000,
  timeoutMs: 30_000,
  platformName: "Google Ads",
};

/**
 * Google Ads API error response structure.
 * The API returns structured error objects with detailed error codes.
 */
interface GoogleAdsFailure {
  errors?: Array<{
    errorCode?: Record<string, string>;
    message?: string;
    trigger?: { stringValue?: string };
    location?: {
      fieldPathElements?: Array<{ fieldName?: string; index?: number }>;
    };
  }>;
}

/** One `GoogleAdsError` of a failure, flattened. */
export interface GAdsErrorDetail {
  /** `<category>=<value>` pairs of `errorCode`, e.g. `fieldError=REQUIRED`. */
  code: string;
  message: string;
  /**
   * The failing field, from `location.fieldPathElements`: the request path,
   * e.g. `operations[0].create.ad.display_url`. Absent when Google names none.
   */
  fieldPath?: string;
}

/**
 * `location.fieldPathElements` as a path: `fieldName`s joined with `.`, an
 * `index` as `[n]`.
 *
 * basis: Google Ads API reference, `ErrorLocation`
 * (https://developers.google.com/google-ads/api/reference/rpc/latest/ErrorLocation):
 * "field_path_elements — A field path that indicates which field was invalid in
 * the request", each a `FieldPathElement` { field_name, index } ("The index of
 * the field in a repeated field").
 */
function fieldPathOf(
  location: { fieldPathElements?: Array<{ fieldName?: string; index?: number }> } | undefined
): string | undefined {
  const elements = location?.fieldPathElements;
  if (!Array.isArray(elements) || elements.length === 0) return undefined;
  const path = elements
    .map((e) =>
      typeof e?.fieldName === "string"
        ? `${e.fieldName}${typeof e.index === "number" ? `[${e.index}]` : ""}`
        : ""
    )
    .filter(Boolean)
    .join(".");
  return path || undefined;
}

/**
 * The errors of every `GoogleAdsFailure` in a Google Ads error body, or `[]`
 * when the body is not that envelope.
 */
export function parseGAdsErrorDetails(body: string): GAdsErrorDetail[] {
  try {
    const parsed = JSON.parse(body) as { error?: { details?: GoogleAdsFailure[] } } | null;
    const details = parsed?.error?.details;
    if (!Array.isArray(details)) return [];
    const out: GAdsErrorDetail[] = [];
    for (const failure of details) {
      for (const err of Array.isArray(failure?.errors) ? failure.errors : []) {
        const code =
          err.errorCode && typeof err.errorCode === "object"
            ? Object.entries(err.errorCode)
                .map(([k, v]) => `${k}=${v}`)
                .join(", ")
            : "unknown";
        const fieldPath = fieldPathOf(err.location);
        out.push({
          code: code || "unknown",
          message: err.message || "No message",
          ...(fieldPath ? { fieldPath } : {}),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Parse Google Ads error response body into a human-readable summary: each
 * error as `[code] message (at field.path)`.
 */
function parseGAdsErrors(body: string): string {
  const details = parseGAdsErrorDetails(body);
  if (details.length > 0) {
    return details
      .map((d) => `[${d.code}] ${d.message}${d.fieldPath ? ` (at ${d.fieldPath})` : ""}`)
      .join("; ");
  }
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    // Fallback to top-level message
    if (parsed.error && typeof parsed.error === "object" && "message" in parsed.error) {
      return (parsed.error as { message: string }).message;
    }
    return body.substring(0, 500);
  } catch {
    return body.substring(0, 500);
  }
}

/**
 * Google Ads uses standard HTTP semantics, so the fleet-wide mapping applies
 * unchanged: 401 → Unauthorized (so the tool factory's `onAuthError` hook can
 * drop the dead session), 404 → NotFound. A former local mapper sent both to
 * InvalidRequest, which hid dead credentials behind a generic request error.
 */
function mapGAdsStatusCode(status: number): JsonRpcErrorCode {
  return mapHttpStatusToJsonRpc(status);
}

function buildGAdsNextAction(
  status: number,
  errorBody: string,
  defaultHint: string | undefined
): string | undefined {
  // basis: Google Ads API reference, AuthorizationErrorEnum
  // (https://developers.google.com/google-ads/api/reference/rpc/latest/AuthorizationErrorEnum.AuthorizationError):
  // CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION — "The Google Cloud project is
  // approved only for test accounts"; it supersedes the deprecated
  // DEVELOPER_TOKEN_NOT_APPROVED now that developer tokens are sunset. Access
  // levels: https://developers.google.com/google-ads/api/docs/api-policy/access-levels.
  // Matched on the error code in the body, whatever the HTTP status.
  if (/CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION/.test(errorBody)) {
    return "The Google Cloud project that owns the OAuth client has Test access only (CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION), which reaches test accounts only. Apply for Explorer, Basic or Standard access to the Google Ads API on that project in the Cloud Console (Google Ads API overview: https://console.cloud.google.com/google/ads-apis/overview), or target a test account.";
  }
  if (status === 401) {
    return "Renew the OAuth access token. Refresh tokens for Google Ads typically expire after extended inactivity — re-run the OAuth consent flow to obtain a new refresh token.";
  }
  if (status === 403) {
    return "Verify the authenticated user has permission for this customer ID. Use gads_list_accounts to confirm accessible customer IDs and that the login-customer-id header reflects the manager account hierarchy.";
  }
  if (status === 404) {
    return "Verify the customer/entity ID with gads_list_accounts or gads_list_entities before retrying.";
  }
  return defaultHint;
}

/**
 * Shared HTTP client for Google Ads API requests.
 *
 * Delegates authentication to the injected GAdsAuthAdapter (which handles
 * token caching, refresh, and mutex internally). Provides retry logic with
 * exponential backoff and consistent error handling.
 *
 * Includes the optional `login-customer-id` header on every request. No
 * `developer-token` header is sent: Google sunset developer tokens on
 * 2026-09-09 and ignores the header (basis:
 * https://developers.google.com/google-ads/api/docs/api-policy/developer-token).
 */
export class GAdsHttpClient {
  constructor(
    private authAdapter: GAdsAuthAdapter,
    private baseUrl: string,
    private logger: Logger
  ) {}

  get loginCustomerId(): string | undefined {
    return this.authAdapter.loginCustomerId;
  }

  /**
   * Make an authenticated request to the Google Ads API.
   *
   * - Prepends `baseUrl` to `path`.
   * - Includes the optional `login-customer-id` header (never a `developer-token`).
   * - Retries on 429 and 5xx with exponential backoff (respects Retry-After).
   * - `retry.readOnly` marks a POST that carries no write (a GAQL search), re-sent like a GET.
   * - Parses JSON or returns `{}` for 204 No Content.
   */
  async fetch(
    path: string,
    context?: RequestContext,
    options?: RequestInit,
    retry?: { readOnly?: boolean }
  ): Promise<unknown> {
    const url = `${this.baseUrl}${path}`;
    const method = options?.method || "GET";

    this.logger.debug(
      { url, method, requestId: context?.requestId },
      "Making Google Ads API request"
    );

    return withGAdsApiSpan(`api.${method}`, path, async (span) => {
      span.setAttribute("http.request.method", method);
      span.setAttribute("http.url", url);
      const result = await executeWithRetry(GADS_RETRY_CONFIG, {
        url,
        fetchOptions: options,
        context,
        logger: this.logger,
        fetchFn: fetchWithTimeout,
        getHeaders: async () => {
          const accessToken = await this.authAdapter.getAccessToken();
          const headers: Record<string, string> = {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          };
          if (this.authAdapter.loginCustomerId) {
            headers["login-customer-id"] = this.authAdapter.loginCustomerId;
          }
          return headers;
        },
        mapStatusCode: (status) => mapGAdsStatusCode(status),
        parseErrorBody: parseGAdsErrors,
        buildErrorData: (status, errorBody) => {
          // `errorBody` in the error data is cut at 500 characters, before the
          // field paths; the parsed errors are carried whole.
          const googleAdsErrors = parseGAdsErrorDetails(errorBody);
          return {
            ...googleAdsErrorFields(status, errorBody),
            ...(googleAdsErrors.length > 0 ? { googleAdsErrors } : {}),
          };
        },
        buildNextAction: buildGAdsNextAction,
        ...(retry?.readOnly ? { readOnly: true } : {}),
      });
      return result;
    });
  }
}

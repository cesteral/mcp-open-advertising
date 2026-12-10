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

/**
 * Parse Google Ads error response body into a human-readable summary.
 */
function parseGAdsErrors(body: string): string {
  try {
    const parsed = JSON.parse(body) as {
      error?: { details?: GoogleAdsFailure[] };
      message?: string;
    };

    // Standard Google API error format
    if (parsed.error?.details) {
      const failures = parsed.error.details;
      const messages: string[] = [];
      for (const failure of failures) {
        if (failure.errors) {
          for (const err of failure.errors) {
            const code = err.errorCode
              ? Object.entries(err.errorCode)
                  .map(([k, v]) => `${k}=${v}`)
                  .join(", ")
              : "unknown";
            messages.push(`[${code}] ${err.message || "No message"}`);
          }
        }
      }
      if (messages.length > 0) {
        return messages.join("; ");
      }
    }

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
  if (status === 401) {
    return "Renew the OAuth access token. Refresh tokens for Google Ads typically expire after extended inactivity — re-run the OAuth consent flow to obtain a new refresh token.";
  }
  if (status === 403) {
    if (/developer.?token/i.test(errorBody)) {
      return "The developer token is missing or not approved for production. Verify the token in the Google Ads UI (Tools & Settings → API Center) and ensure it has standard or basic access for the customer being targeted.";
    }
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
 * Automatically includes the required `developer-token` and optional
 * `login-customer-id` headers on every request.
 */
export class GAdsHttpClient {
  constructor(
    private authAdapter: GAdsAuthAdapter,
    private baseUrl: string,
    private logger: Logger
  ) {}

  get developerToken(): string {
    return this.authAdapter.developerToken;
  }

  get loginCustomerId(): string | undefined {
    return this.authAdapter.loginCustomerId;
  }

  /**
   * Make an authenticated request to the Google Ads API.
   *
   * - Prepends `baseUrl` to `path`.
   * - Includes `developer-token` and optional `login-customer-id` headers.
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
            "developer-token": this.authAdapter.developerToken,
          };
          if (this.authAdapter.loginCustomerId) {
            headers["login-customer-id"] = this.authAdapter.loginCustomerId;
          }
          return headers;
        },
        mapStatusCode: (status) => mapGAdsStatusCode(status),
        parseErrorBody: parseGAdsErrors,
        buildErrorData: (status, errorBody) => googleAdsErrorFields(status, errorBody),
        buildNextAction: buildGAdsNextAction,
        ...(retry?.readOnly ? { readOnly: true } : {}),
      });
      return result;
    });
  }
}

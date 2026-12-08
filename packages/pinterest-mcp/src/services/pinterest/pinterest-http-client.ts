// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { PinterestAuthAdapter } from "../../auth/pinterest-auth-adapter.js";
import {
  fetchWithTimeout,
  buildMultipartFormData,
  executeWithRetry,
  McpError,
  mapHttpStatusToJsonRpc,
} from "@cesteral/shared";
import type { RequestContext, RetryConfig } from "@cesteral/shared";
import { withPinterestApiSpan } from "../../utils/platform.js";

export const PINTEREST_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  initialBackoffMs: 2_000,
  maxBackoffMs: 30_000,
  timeoutMs: 30_000,
  platformName: "Pinterest",
  tokenExpiryHint: "Pinterest token expired. Regenerate at developers.pinterest.com.",
};

function buildPinterestNextAction(
  status: number,
  _errorBody: string,
  defaultHint: string | undefined
): string | undefined {
  if (status === 401) {
    return "Renew the Pinterest access token. Regenerate it at https://developers.pinterest.com and update PINTEREST_ACCESS_TOKEN.";
  }
  if (status === 403) {
    return "Verify the token's scopes cover the call (ads:read / ads:write for ad accounts, campaigns, reports and targeting; pins:read / pins:write for video upload; boards:read / boards:write plus pins:read / pins:write for Pins; user_accounts:read for the account check) and that the user has access to the ad account.";
  }
  if (status === 404) {
    return "Verify the ad_account_id and entity IDs with pinterest_list_ad_accounts / pinterest_list_entities.";
  }
  return defaultHint;
}

/**
 * Query parameters for a GET/DELETE. An array value is sent as one
 * `key=value` pair per element (`entity_statuses=ACTIVE&entity_statuses=ARCHIVED`).
 *
 * basis: Pinterest's OpenAPI description
 * (raw.githubusercontent.com/pinterest/api-description/main/v5/openapi.json,
 * openapi 3.0.3, info.version 5.28.0, sha256 b698c180…a3e5 — the copy
 * `src/generated/types.ts` is generated from) declares
 * `components.parameters.query_entity_statuses`, `query_campaign_ids`,
 * `query_ad_group_ids` and `query_ad_ids` as arrays with no `style` /
 * `explode`, so OpenAPI 3's query default applies: `style: form`,
 * `explode: true` — one pair per element. The spec marks the arrays it wants
 * comma-joined (`query_columns`, `query_keywords`, …) `explode: false`
 * explicitly; for one of those, pass the comma-joined string, not an array.
 */
export type PinterestQueryParams = Record<string, string | readonly string[]>;

/**
 * HTTP client for Pinterest Marketing API v5 requests.
 *
 * Handles authentication via Bearer token, retry with exponential backoff,
 * and Pinterest-specific error parsing.
 *
 * Pinterest v5 uses standard HTTP status codes — NO { code, data } response envelope.
 * Successful responses return data at the top level (e.g. { items: [...], bookmark: "..." }).
 *
 * Key Pinterest v5 patterns:
 * - ad_account_id is in the URL path (interpolated before calling these methods)
 * - GET requests: additional filters go in query params
 * - POST/PATCH to the campaign/ad group/ad batch endpoints: body is an array of
 *   entity objects; other endpoints (pins, media, reports, …) take an object
 * - DELETE exists only on single-entity paths (e.g. `/v5/pins/{pin_id}`);
 *   campaigns/ad groups/ads are archived via PATCH, never deleted
 * - Every POST goes through `executeRequest` with the shared default retry
 *   policy (429 retried for all methods; 5xx only for idempotent methods).
 *   Nothing here opts a POST into 5xx retry.
 */
export class PinterestHttpClient {
  constructor(
    private readonly authAdapter: PinterestAuthAdapter,
    private readonly adAccountId: string,
    private readonly baseUrl: string,
    private readonly logger: Logger,
    private readonly apiVersion: string = "v5"
  ) {}

  /**
   * Expose the stored ad account ID (useful for callers that need it for path interpolation).
   */
  get accountId(): string {
    return this.adAccountId;
  }

  /**
   * Rate-limit identity of this session's Pinterest user (the
   * `/v5/user_account` id, never the token). Read by `consumePinterest*Quota`
   * / `pinterest*QuotaBucket` in `rate-limit-keys.ts`.
   */
  get quotaUser(): string {
    return this.authAdapter.quotaUser;
  }

  /**
   * Expose the API version (for reference and future use in path construction).
   */
  get version(): string {
    return this.apiVersion;
  }

  /**
   * Make an authenticated GET request. An array value is sent as one
   * `key=value` pair per element (see {@link PinterestQueryParams}).
   */
  async get(
    path: string,
    params?: PinterestQueryParams,
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path, params);
    return this.executeRequest(url, context, { method: "GET" });
  }

  /**
   * Make an authenticated POST request with JSON body.
   * Body can be an object or an array (Pinterest v5 create/update use array bodies).
   * `retry.readOnly` marks a POST that carries no write (audience sizing, ad preview).
   */
  async post(
    path: string,
    data?: unknown,
    context?: RequestContext,
    retry?: { readOnly?: boolean }
  ): Promise<unknown> {
    const url = this.buildUrl(path);
    const body = JSON.stringify(data ?? {});

    return this.executeRequest(
      url,
      context,
      {
        method: "POST",
        body,
      },
      retry
    );
  }

  /**
   * Make an authenticated PATCH request with JSON body.
   * Pinterest v5 uses PATCH for bulk updates (body is an array of partial entity objects).
   */
  async patch(path: string, data?: unknown, context?: RequestContext): Promise<unknown> {
    const url = this.buildUrl(path);
    const body = JSON.stringify(data ?? {});

    return this.executeRequest(url, context, {
      method: "PATCH",
      body,
    });
  }

  /**
   * Make an authenticated DELETE request (single-entity paths, e.g. `/v5/pins/{pin_id}`).
   */
  async delete(
    path: string,
    params?: PinterestQueryParams,
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path, params);

    return this.executeRequest(url, context, {
      method: "DELETE",
    });
  }

  /**
   * Upload a file to an S3 pre-signed URL using the form parameters returned by POST /v5/media.
   * This is step 2 of Pinterest's two-step media upload — no Bearer token is used.
   */
  async uploadToS3(
    uploadUrl: string,
    uploadParameters: Record<string, string>,
    fileBuffer: Buffer,
    filename: string,
    fileContentType: string,
    context?: RequestContext
  ): Promise<void> {
    return withPinterestApiSpan("api.s3.upload", uploadUrl, async (span) => {
      span.setAttribute("http.request.method", "POST");
      span.setAttribute("http.url", uploadUrl);

      const { body, contentType } = buildMultipartFormData(
        uploadParameters,
        "file",
        fileBuffer,
        filename,
        fileContentType
      );

      const response = await fetchWithTimeout(uploadUrl, 120_000, context, {
        method: "POST",
        headers: { "Content-Type": contentType },
        body,
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => "");
        throw new McpError(
          mapHttpStatusToJsonRpc(response.status),
          `Pinterest S3 upload failed: ${response.status} ${response.statusText}. ${errorBody.substring(0, 200)}`
        );
      }
    });
  }

  private buildUrl(path: string, params?: PinterestQueryParams): string {
    const url = new URL(`${this.baseUrl}${path}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null) continue;
        if (typeof value === "string") {
          url.searchParams.set(key, value);
        } else {
          for (const item of value) url.searchParams.append(key, item);
        }
      }
    }
    return url.toString();
  }

  private async executeRequest(
    url: string,
    context?: RequestContext,
    options?: RequestInit,
    retry?: { readOnly?: boolean }
  ): Promise<unknown> {
    const method = options?.method || "GET";

    return withPinterestApiSpan(`api.${method}`, url, async (span) => {
      span.setAttribute("http.request.method", method);
      span.setAttribute("http.url", url);
      return executeWithRetry(PINTEREST_RETRY_CONFIG, {
        url,
        ...(retry?.readOnly ? { readOnly: true } : {}),
        fetchOptions: options,
        context,
        logger: this.logger,
        fetchFn: fetchWithTimeout,
        getHeaders: async () => {
          const accessToken = await this.authAdapter.getAccessToken();
          const headers: Record<string, string> = {
            Authorization: `Bearer ${accessToken}`,
          };
          // Only include Content-Type for requests with a body (POST/PATCH)
          if (options?.body) {
            headers["Content-Type"] = "application/json";
          }
          return headers;
        },
        buildNextAction: buildPinterestNextAction,
      });
    });
  }
}

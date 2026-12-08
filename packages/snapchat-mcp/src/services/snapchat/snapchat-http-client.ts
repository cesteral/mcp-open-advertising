// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { SnapchatAuthAdapter } from "../../auth/snapchat-auth-adapter.js";
import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
import {
  fetchWithTimeout,
  buildMultipartFields,
  buildMultipartFormData,
  executeWithRetry,
} from "@cesteral/shared";
import type { RequestContext, RetryConfig } from "@cesteral/shared";
import { withSnapchatApiSpan } from "../../utils/platform.js";
import { UNCONFIRMED_ANSWER, SNAPCHAT_REQUEST_ID, envelopeRequestId } from "./write-outcome.js";

export const SNAPCHAT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  initialBackoffMs: 2_000,
  maxBackoffMs: 30_000,
  timeoutMs: 30_000,
  platformName: "Snapchat",
  tokenExpiryHint: "Snapchat token expired. Regenerate in Snap Business Manager.",
};

/** One upload request carries up to a 32MB file or chunk. */
const SNAPCHAT_UPLOAD_TIMEOUT_MS = 300_000;

/** Snapchat response envelope shape */
interface SnapchatEnvelope {
  request_status: string;
  status?: string;
  request_id?: string;
  display_message?: string;
  debug_message?: string;
  error_code?: number | string;
  [key: string]: unknown;
}

/**
 * Envelope `request_status` values that mean the whole request failed. The
 * package historically checked only "FAILED"; Snapchat's documented error
 * envelope uses "ERROR" (with a string `error_code` such as "E3003"). Both are
 * treated as failures — accepting an extra failure token cannot mask a success.
 */
const FAILED_REQUEST_STATUSES = new Set(["FAILED", "ERROR"]);

function buildSnapchatEnvelopeNextAction(message: string | undefined): string | undefined {
  if (!message) return undefined;
  if (/access.?token|unauthor/i.test(message)) {
    return "Renew the Snapchat access token in Snap Business Manager and update SNAPCHAT_ACCESS_TOKEN.";
  }
  if (/permission|forbidden|access denied/i.test(message)) {
    return "Verify the user has Ad Account access in Snap Business Manager and the token includes snapchat-marketing-api scope.";
  }
  if (/ad.?account|advertiser/i.test(message)) {
    return "Verify the ad_account_id with snapchat_list_ad_accounts; the authenticated user may not have access.";
  }
  return undefined;
}

function buildSnapchatHttpNextAction(
  status: number,
  _errorBody: string,
  defaultHint: string | undefined
): string | undefined {
  if (status === 401) {
    return "Renew the Snapchat access token in Snap Business Manager and update SNAPCHAT_ACCESS_TOKEN.";
  }
  if (status === 403) {
    return "Verify the user has Ad Account access in Snap Business Manager. The token must include snapchat-marketing-api scope.";
  }
  if (status === 404) {
    return "Verify entity IDs with snapchat_list_entities or snapchat_list_ad_accounts.";
  }
  return defaultHint;
}

/**
 * Validate the Snapchat response envelope.
 * Returns the full envelope on success, throws McpError on a FAILED/ERROR status.
 */
function validateSnapchatEnvelope(body: unknown): unknown {
  const json = body as SnapchatEnvelope;
  const requestStatus =
    typeof json.request_status === "string"
      ? json.request_status.toUpperCase()
      : typeof json.status === "string"
        ? json.status.toUpperCase()
        : undefined;

  if (requestStatus === undefined || !FAILED_REQUEST_STATUSES.has(requestStatus)) {
    return json;
  }

  const message = json.display_message ?? json.debug_message;
  const nextAction = buildSnapchatEnvelopeNextAction(message);

  const requestId = envelopeRequestId(json);
  throw new McpError(
    JsonRpcErrorCode.InvalidRequest,
    message ?? `Snapchat API error: request_status=${requestStatus}`,
    {
      // A 2xx answer that states the request failed: it does not show whether a
      // write took effect, so a write outcome reads it as unknown.
      [UNCONFIRMED_ANSWER]: true,
      ...(requestId ? { [SNAPCHAT_REQUEST_ID]: requestId } : {}),
      errorCode: json.error_code,
      ...(json.debug_message && json.debug_message !== message
        ? { debugMessage: json.debug_message }
        : {}),
      ...(nextAction ? { nextAction } : {}),
    }
  );
}

/**
 * HTTP client for Snapchat Ads API requests.
 *
 * Handles authentication via Bearer token, retry with exponential backoff,
 * and Snapchat-specific response envelope parsing.
 *
 * Key Snapchat patterns:
 * - ad_account_id is in URL paths (not injected into query params or body)
 * - Response: { request_status: "SUCCESS"|"ERROR"|"FAILED", <entityKey>s: [...] }
 * - Updates use PUT, deletes use DELETE on entity-specific paths
 */
export class SnapchatHttpClient {
  constructor(
    private readonly authAdapter: SnapchatAuthAdapter,
    private readonly baseUrl: string,
    private readonly logger: import("pino").Logger
  ) {}

  /**
   * Rate-limit identity of this session (the Snap user, see
   * `snapchatQuotaPrincipal`). Read by `consumeSnapchatQuota` at call time.
   */
  get quotaPrincipal(): string {
    return this.authAdapter.quotaPrincipal;
  }

  /** Make an authenticated GET request. Returns raw Snapchat envelope. */
  async get(
    path: string,
    params?: Record<string, string>,
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path, params);
    return this.executeRequest(url, context, { method: "GET" });
  }

  /** Make an authenticated POST request with JSON body. Returns raw Snapchat envelope. */
  async post(
    path: string,
    data?: Record<string, unknown> | unknown[],
    context?: RequestContext,
    retry?: { readOnly?: boolean }
  ): Promise<unknown> {
    const url = this.buildUrl(path);
    return this.executeRequest(
      url,
      context,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      },
      retry
    );
  }

  /** Make an authenticated PUT request with JSON body. Returns raw Snapchat envelope. */
  async put(
    path: string,
    data?: Record<string, unknown>,
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path);
    return this.executeRequest(url, context, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
  }

  /** Make an authenticated DELETE request. Returns raw Snapchat envelope. */
  async delete(
    path: string,
    _params?: Record<string, unknown>,
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path);
    return this.executeRequest(url, context, { method: "DELETE" });
  }

  /**
   * Make an authenticated POST request with multipart/form-data body.
   * Used for media uploads (images, videos) to Snapchat Marketing API.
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
    return this.sendMultipart(
      path,
      buildMultipartFormData(fields, fileField, fileBuffer, filename, fileContentType),
      context
    );
  }

  /** multipart/form-data with fields only (chunked upload INIT and FINALIZE). */
  async postForm(
    path: string,
    fields: Record<string, string>,
    context?: RequestContext
  ): Promise<unknown> {
    return this.sendMultipart(path, buildMultipartFields(fields), context);
  }

  private async sendMultipart(
    path: string,
    { body, contentType }: { body: Buffer; contentType: string },
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path);

    return withSnapchatApiSpan("api.multipart.POST", path, async (span) => {
      span.setAttribute("http.request.method", "POST");
      span.setAttribute("http.url", url);

      const uploadConfig = { ...SNAPCHAT_RETRY_CONFIG, timeoutMs: SNAPCHAT_UPLOAD_TIMEOUT_MS };
      const result = await executeWithRetry(uploadConfig, {
        url,
        fetchOptions: { method: "POST", body, redirect: "error" },
        context,
        logger: this.logger,
        fetchFn: fetchWithTimeout,
        getHeaders: async () => {
          const accessToken = await this.authAdapter.getAccessToken();
          return {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": contentType,
          };
        },
        validateResponseBody: validateSnapchatEnvelope,
        buildNextAction: buildSnapchatHttpNextAction,
      });
      span.setAttribute("http.response.status_code", 200);
      return result;
    });
  }

  private buildUrl(path: string, params?: Record<string, string>): string {
    const absolute = path.startsWith("http://") || path.startsWith("https://");
    if (absolute && !URL.canParse(path)) {
      throw new McpError(JsonRpcErrorCode.InvalidParams, "cursor is not a valid URL.");
    }
    const url = absolute ? new URL(path) : new URL(`${this.baseUrl}${path}`);
    // An absolute URL is a pagination cursor (`next_link`) the caller handed
    // back. The bearer token is attached to whatever this returns, so it may
    // only name the configured Snapchat API origin.
    if (absolute && url.origin !== new URL(this.baseUrl).origin) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        "cursor is not a Snapchat Ads API page link: pass back the nextCursor a previous response returned."
      );
    }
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
    context?: RequestContext,
    options?: RequestInit,
    retry?: { readOnly?: boolean }
  ): Promise<unknown> {
    const method = options?.method || "GET";

    return withSnapchatApiSpan(`api.${method}`, url, async (span) => {
      span.setAttribute("http.request.method", method);
      span.setAttribute("http.url", url);
      return executeWithRetry(SNAPCHAT_RETRY_CONFIG, {
        url,
        ...(retry?.readOnly ? { readOnly: true } : {}),
        // The bearer token rides on every request: never follow a redirect.
        fetchOptions: { ...options, redirect: "error" },
        context,
        logger: this.logger,
        fetchFn: fetchWithTimeout,
        getHeaders: async () => {
          const accessToken = await this.authAdapter.getAccessToken();
          const headers: Record<string, string> = {
            Authorization: `Bearer ${accessToken}`,
          };
          // Only include Content-Type for requests with a body (POST/PUT)
          if (options?.body) {
            headers["Content-Type"] = "application/json";
          }
          return headers;
        },
        validateResponseBody: validateSnapchatEnvelope,
        buildNextAction: buildSnapchatHttpNextAction,
      });
    });
  }
}

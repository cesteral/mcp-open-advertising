// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { TikTokAppCredentials, TikTokAuthAdapter } from "../../auth/tiktok-auth-adapter.js";
import { McpError, JsonRpcErrorCode, mapHttpStatusToJsonRpc, redactUrl } from "@cesteral/shared";
import { fetchWithTimeout, buildMultipartFormData, executeWithRetry } from "@cesteral/shared";
import type { RequestContext, RetryConfig } from "@cesteral/shared";
import { withTikTokApiSpan } from "../../utils/platform.js";

export const TIKTOK_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  initialBackoffMs: 2_000,
  maxBackoffMs: 30_000,
  timeoutMs: 30_000,
  platformName: "TikTok",
  tokenExpiryHint: "TikTok token expired. Regenerate in TikTok Business Center.",
};

/** A multipart upload sends the whole file inside this window (videos reach 500MB). */
const TIKTOK_UPLOAD_TIMEOUT_MS = 600_000;

/**
 * Upstream auth header. TikTok's Business API takes the token in an
 * `Access-Token` header, not `Authorization: Bearer` — every one of the 202
 * OpenAPI specs in the official SDK (github.com/tiktok/tiktok-business-api-sdk)
 * declares `name: Access-Token, required: true`, and the Python/JS/Java clients
 * all send `header_params['Access-Token']` with no other auth scheme configured.
 * (Inbound MCP clients still authenticate to *this* server with
 * `Authorization: Bearer`; that is unrelated.)
 */
export const TIKTOK_ACCESS_TOKEN_HEADER = "Access-Token";

/** TikTok standard API response shape */
interface TikTokApiResponse {
  code: number;
  message: string;
  data: unknown;
  request_id?: string;
}

/*
 * TikTok return codes, from the vendor's own table in the official SDK
 * (python_sdk/business_api_client/tiktok_business/tiktok_code.py,
 * `NumericErrorCodes`). The previous sets were guessed and wrong in ways that
 * mattered: 40002 is PARAM_ERROR (every validation failure surfaced as
 * Unauthorized with a "renew the token" hint), 40013 is
 * SANDBOX_ADV_NOT_EXIST, 40101 is INVALID_PARTNER (was retried as a rate
 * limit), and 40105 is INVALID_ACCESS_TOKEN (was given an advertiser hint).
 */

/** Access-token failures: 40102 ACCESS_TOKEN_EXPIRE, 40104 EMPTY_ACCESS_TOKEN, 40105 INVALID_ACCESS_TOKEN. */
const AUTH_ERROR_CODES = new Set([40102, 40104, 40105]);

/** Authenticated but not allowed: 40001 PERMISSION_ERROR, 40003 FORBIDDEN, 40130 SCOPE_NOT_AUTHORIZED. */
const PERMISSION_ERROR_CODES = new Set([40001, 40003, 40130]);

/** Request rejected as invalid: 40000 INVALID_PARAMS, 40002 PARAM_ERROR. */
const INVALID_PARAM_CODES = new Set([40000, 40002]);

/** Throttling: 40100 REQUEST_TOO_FREQUENT, 40132 REQUEST_FREQUENCY_LIMITED. */
const RATE_LIMIT_CODES = new Set([40100, 40132]);

/** Advertiser problems: 40300 ADVERTISER_NOT_EXIST, 40301 ADVERTISER_ROLE_ERROR, 40013 SANDBOX_ADV_NOT_EXIST. */
const ADVERTISER_ERROR_CODES = new Set([40013, 40300, 40301]);

function mapTikTokErrorToJsonRpc(tiktokCode: number, httpStatus: number): JsonRpcErrorCode {
  if (AUTH_ERROR_CODES.has(tiktokCode)) {
    return JsonRpcErrorCode.Unauthorized;
  }
  if (PERMISSION_ERROR_CODES.has(tiktokCode)) {
    return JsonRpcErrorCode.Forbidden;
  }
  if (RATE_LIMIT_CODES.has(tiktokCode)) {
    return JsonRpcErrorCode.RateLimited;
  }
  if (INVALID_PARAM_CODES.has(tiktokCode)) {
    return JsonRpcErrorCode.InvalidParams;
  }
  if (tiktokCode >= 50000) {
    return JsonRpcErrorCode.ServiceUnavailable;
  }
  return mapHttpStatusToJsonRpc(httpStatus);
}

/**
 * The stable machine-readable reasons a 40001 PERMISSION_ERROR carries in
 * `error.data.reason` (#502). TikTok reuses one code for different problems
 * with different fixes; the message tells them apart (the Marketing API
 * authorization FAQ, v1.3).
 */
export const TIKTOK_PERMISSION_REASON = {
  /** The authorizing user's role on this advertiser is too low. */
  advertiserRoleInsufficient: "advertiser_role_insufficient",
  /** The advertiser did not grant the app this scope. */
  appScopeNotGranted: "app_scope_not_granted",
  /** 40001 whose message matches neither known cause. */
  permissionDenied: "permission_denied",
} as const;

export type TikTokPermissionReason =
  (typeof TIKTOK_PERMISSION_REASON)[keyof typeof TIKTOK_PERMISSION_REASON];

const PERMISSION_FIX_HINT: Record<TikTokPermissionReason, string> = {
  advertiser_role_insufficient:
    "The user who authorized this connection has a role on this advertiser that is too low for this call (for example Analyst). Ask a Business Center admin to grant that user access with a higher role, or have a different user authorize. Retrying does not help.",
  app_scope_not_granted:
    "The advertiser did not grant this app the permission (scope) this call needs. Re-authorize (Reconnect) and grant that scope. Retrying does not help.",
  permission_denied:
    "TikTok refused the call as not permitted (code 40001). Check the authorizing user's role on this advertiser in Business Center and that the app's scopes were granted; re-authorize if needed. Retrying does not help.",
};

/**
 * Tell the causes of 40001 apart by message. The scope message is checked
 * first: it also contains the word "permission".
 */
export function classifyTikTokPermissionError(message: string | undefined): TikTokPermissionReason {
  const text = message ?? "";
  if (/does not grant you the permission/i.test(text)) {
    return TIKTOK_PERMISSION_REASON.appScopeNotGranted;
  }
  if (/permission to operate advertiser|insufficient advertiser permission/i.test(text)) {
    return TIKTOK_PERMISSION_REASON.advertiserRoleInsufficient;
  }
  return TIKTOK_PERMISSION_REASON.permissionDenied;
}

function buildTikTokEnvelopeNextAction(tiktokCode: number): string | undefined {
  if (AUTH_ERROR_CODES.has(tiktokCode)) {
    return "Renew the TikTok access token. Regenerate it in TikTok Business Center and update TIKTOK_ACCESS_TOKEN.";
  }
  if (RATE_LIMIT_CODES.has(tiktokCode)) {
    return "Back off and retry with exponential delay. TikTok rate limits are per-app and per-advertiser; reduce concurrent requests.";
  }
  // By code only. TikTok's message text names the advertiser in unrelated errors too
  // (a bad `fields` value answers 40002 with a message that mentions advertiser_id).
  if (ADVERTISER_ERROR_CODES.has(tiktokCode)) {
    return "Verify the advertiser_id with tiktok_list_advertisers; the authenticated user may not have access to this advertiser.";
  }
  if (PERMISSION_ERROR_CODES.has(tiktokCode)) {
    return "Verify the token has Ads Management scopes, the user has manager-level access in TikTok Business Center, and the advertiser_id (tiktok_list_advertisers) is one the user may operate.";
  }
  if (INVALID_PARAM_CODES.has(tiktokCode)) {
    return "TikTok rejected a request parameter: read the error message for the field it names, and fix that value (for example an entity field name or enum) before retrying.";
  }
  return undefined;
}

function buildTikTokHttpNextAction(
  status: number,
  _errorBody: string,
  defaultHint: string | undefined
): string | undefined {
  if (status === 401) {
    return "Renew the TikTok access token. Regenerate it in TikTok Business Center and update TIKTOK_ACCESS_TOKEN.";
  }
  if (status === 403) {
    return "Verify the user has Ads Management permission for this advertiser in TikTok Business Center.";
  }
  if (status === 404) {
    return "Verify entity IDs with tiktok_list_entities; check the advertiser_id with tiktok_list_advertisers.";
  }
  return defaultHint;
}

/**
 * The platform's own error fields of a non-2xx answer, when its body is TikTok's
 * envelope: a non-zero numeric `code`. A proxy's plain text or an HTML page
 * yields none, so the write outcome never reads it as a platform rejection.
 * `tiktokCode` and `tiktokRequestId` are the names the 200-envelope errors use.
 */
function tiktokEnvelopeErrorData(_status: number, errorBody: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(errorBody);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const { code, request_id: requestId } = parsed as { code?: unknown; request_id?: unknown };
  if (typeof code !== "number" || !Number.isInteger(code) || code === 0) return {};
  return {
    tiktokCode: code,
    ...(typeof requestId === "string" ? { tiktokRequestId: requestId } : {}),
  };
}

/**
 * Validate the TikTok response envelope.
 * Returns `json.data` on success (code === 0).
 * Throws McpError on failure, with `retryable = true` for rate-limit codes.
 */
function validateTikTokEnvelope(body: unknown): unknown {
  const json = body as TikTokApiResponse;
  if (json.code === 0) {
    return json.data;
  }

  const jsonRpcCode = mapTikTokErrorToJsonRpc(json.code, 200);
  const retryable = RATE_LIMIT_CODES.has(json.code);
  // 40001 is a typed refusal, never retried: the fix is a role or a scope.
  const permissionReason =
    json.code === 40001 ? classifyTikTokPermissionError(json.message) : undefined;
  const nextAction = permissionReason
    ? PERMISSION_FIX_HINT[permissionReason]
    : buildTikTokEnvelopeNextAction(json.code);

  throw new McpError(jsonRpcCode, json.message || `TikTok API error: code=${json.code}`, {
    // The HTTP response was 200: the refusal is only in the envelope. Say so,
    // so a consumer does not read the mapped JSON-RPC code as a clean 4xx.
    httpStatus: 200,
    tiktokCode: json.code,
    tiktokRequestId: json.request_id,
    retryable,
    ...(permissionReason ? { reason: permissionReason } : {}),
    ...(nextAction ? { nextAction } : {}),
  });
}

/**
 * HTTP client for TikTok Marketing API requests.
 *
 * Handles authentication via the `Access-Token` header, automatic advertiser_id injection,
 * retry with exponential backoff, and TikTok-specific error parsing.
 *
 * Key TikTok patterns:
 * - GET requests: advertiser_id goes in query params
 * - POST requests: advertiser_id goes in JSON body
 * - DELETE requests: advertiser_id goes in JSON body
 * - Response shape: { code: 0, message: "OK", data: {...} }
 */
export class TikTokHttpClient {
  constructor(
    private readonly authAdapter: TikTokAuthAdapter,
    readonly advertiserId: string,
    private readonly baseUrl: string,
    private readonly logger: Logger,
    private readonly apiVersion: string = "v1.3"
  ) {}

  /**
   * Rate-limit identity of this session's TikTok token (a one-way hash of the
   * token). Read by `consumeTikTokQuota` / `tiktokQuotaBucket`.
   */
  get quotaClient(): string {
    return this.authAdapter.quotaClient;
  }

  /** The app's id and secret, when the session was opened with them. */
  get appCredentials(): TikTokAppCredentials | undefined {
    return this.authAdapter.appCredentials;
  }

  /**
   * Build a versioned API path: `/open_api/{version}/{suffix}`.
   * Use this instead of hardcoding the version in tool handlers.
   */
  versionedPath(suffix: string): string {
    return `/open_api/${this.apiVersion}/${suffix}`;
  }

  /**
   * Make an authenticated GET request.
   * advertiser_id is automatically injected into query params.
   */
  async get(
    path: string,
    params?: Record<string, string>,
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path, {
      advertiser_id: this.advertiserId,
      ...params,
    });
    return this.executeRequest(url, context, { method: "GET" });
  }

  /**
   * Make an authenticated GET request that names no advertiser: for the
   * endpoints scoped by the token or the app rather than an account
   * (`oauth2/advertiser/get/`). Nothing is injected.
   */
  async getUnscoped(
    path: string,
    params: Record<string, string>,
    context?: RequestContext
  ): Promise<unknown> {
    return this.executeRequest(this.buildUrl(path, params), context, { method: "GET" });
  }

  /**
   * Make an authenticated POST request with JSON body.
   * advertiser_id is automatically injected into the body.
   */
  async post(
    path: string,
    data?: Record<string, unknown>,
    context?: RequestContext,
    retry?: { readOnly?: boolean }
  ): Promise<unknown> {
    const url = this.buildUrl(path);
    const body = JSON.stringify({
      advertiser_id: this.advertiserId,
      ...data,
    });

    return this.executeRequest(
      url,
      context,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body,
      },
      retry
    );
  }

  /**
   * Make an authenticated DELETE request with JSON body.
   * advertiser_id is automatically injected into the body.
   */
  async delete(
    path: string,
    data?: Record<string, unknown>,
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path);
    const body = JSON.stringify({
      advertiser_id: this.advertiserId,
      ...data,
    });

    return this.executeRequest(url, context, {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
      },
      body,
    });
  }

  /**
   * Make an authenticated POST request with multipart/form-data body.
   * Used for media uploads (images, videos) to TikTok Marketing API.
   * advertiser_id is automatically included as a form field.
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
    const url = this.buildUrl(path);

    return withTikTokApiSpan("api.multipart.POST", path, async (span) => {
      span.setAttribute("http.request.method", "POST");
      span.setAttribute("http.url", redactUrl(url));
      const allFields = { advertiser_id: this.advertiserId, ...fields };
      const { body, contentType } = buildMultipartFormData(
        allFields,
        fileField,
        fileBuffer,
        filename,
        fileContentType
      );

      const uploadConfig = { ...TIKTOK_RETRY_CONFIG, timeoutMs: TIKTOK_UPLOAD_TIMEOUT_MS };
      const result = await executeWithRetry(uploadConfig, {
        url,
        fetchOptions: { method: "POST", body },
        context,
        logger: this.logger,
        fetchFn: fetchWithTimeout,
        getHeaders: async () => {
          const accessToken = await this.authAdapter.getAccessToken();
          return {
            [TIKTOK_ACCESS_TOKEN_HEADER]: accessToken,
            "Content-Type": contentType,
          };
        },
        validateResponseBody: validateTikTokEnvelope,
        buildNextAction: buildTikTokHttpNextAction,
        buildErrorData: tiktokEnvelopeErrorData,
      });
      span.setAttribute("http.response.status_code", 200);
      return result;
    });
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
    context?: RequestContext,
    options?: RequestInit,
    retry?: { readOnly?: boolean }
  ): Promise<unknown> {
    const method = options?.method || "GET";
    // A query param can carry the app secret (`oauth2/advertiser/get/`): spans
    // get the redacted URL. `executeWithRetry` redacts its own logs and trail.
    const tracedUrl = redactUrl(url);

    return withTikTokApiSpan(`api.${method}`, tracedUrl, async (span) => {
      span.setAttribute("http.request.method", method);
      span.setAttribute("http.url", tracedUrl);
      return executeWithRetry(TIKTOK_RETRY_CONFIG, {
        url,
        ...(retry?.readOnly ? { readOnly: true } : {}),
        fetchOptions: options,
        context,
        logger: this.logger,
        fetchFn: fetchWithTimeout,
        getHeaders: async () => {
          const accessToken = await this.authAdapter.getAccessToken();
          const headers: Record<string, string> = {
            [TIKTOK_ACCESS_TOKEN_HEADER]: accessToken,
          };
          // Only include Content-Type for requests with a body (POST/DELETE)
          if (options?.body) {
            headers["Content-Type"] = "application/json";
          }
          return headers;
        },
        validateResponseBody: validateTikTokEnvelope,
        buildNextAction: buildTikTokHttpNextAction,
        buildErrorData: tiktokEnvelopeErrorData,
      });
    });
  }
}

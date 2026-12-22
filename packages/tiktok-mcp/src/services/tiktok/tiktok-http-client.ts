// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { TikTokAppCredentials, TikTokAuthAdapter } from "../../auth/tiktok-auth-adapter.js";
import { McpError, JsonRpcErrorCode, mapHttpStatusToJsonRpc, redactUrl } from "@cesteral/shared";
import {
  fetchWithTimeout,
  buildMultipartFormData,
  executeWithRetry,
  REJECTED_WITHOUT_PROCESSING,
} from "@cesteral/shared";
import type { RequestContext, RetryConfig } from "@cesteral/shared";
import { withTikTokApiSpan } from "../../utils/platform.js";
import type { TikTokAppRateLimiter } from "./app-quota/index.js";
import {
  classifyTikTokAccessError,
  tiktokAccessErrorData,
  tiktokAccessErrorFromEnvelope,
} from "./access-errors.js";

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

/**
 * Authenticated but not allowed: 40001 PERMISSION_ERROR, 40003 FORBIDDEN, 40130 SCOPE_NOT_AUTHORIZED.
 * A 40001 with the authorization FAQ's advertiser-role message, a 40001 with its
 * app-scope message, and every 40130 are typed instead (`access-errors.ts`, #502).
 */
const PERMISSION_ERROR_CODES = new Set([40001, 40003, 40130]);

/** Request rejected as invalid: 40000 INVALID_PARAMS, 40002 PARAM_ERROR. */
const INVALID_PARAM_CODES = new Set([40000, 40002]);

/**
 * Throttling: 40016 BIZ_FC_ERROR, 40100 REQUEST_TOO_FREQUENT, 40132
 * REQUEST_FREQUENCY_LIMITED, 40133 (advertiser-level QPS limit).
 *
 * basis: TikTok's "Rate limits" page (https://business-api.tiktok.com/portal/docs?id=1740029171730433):
 * once a limit is met "the server returns "code": 40100, which means your request
 * was throttled"; the "Return codes" appendix
 * (https://business-api.tiktok.com/portal/docs?id=1737172488964097, "Rate limit or
 * quota related", re-read 2026-12-17) describes 40016 and 40100 as "Requests made
 * too frequently" whose cause is the app-level endpoint limit, "thus your request
 * is throttled", 40133 the same for the advertiser-level limit ("request is
 * temporarily restricted"), and 40132 as a request that "has been denied" under a
 * per-field-value QPS limit. 40016 is BIZ_FC_ERROR in the SDK's table; 40133 is
 * not in the SDK's table, only in the appendix. A throttled call is not run, so a
 * write re-sent after one is not marked as possibly applied
 * (REJECTED_WITHOUT_PROCESSING).
 */
export const TIKTOK_RATE_LIMIT_CODES: ReadonlySet<number> = new Set([40016, 40100, 40132, 40133]);

/**
 * The throttle codes that suspend the developer app's calls to the endpoint
 * (#503): 40100 and 40016, which the "Return codes" appendix describes with the
 * same text (the app-level limit for the endpoint was reached).
 *
 * basis: TikTok's "Rate limits" page (https://business-api.tiktok.com/portal/docs/rate-limits/v1.3,
 * read 2026-12-19): on code 40100 "You will need to suspend calls to that
 * interface for a period of time"; after a QPM limit wait 5 minutes, after a QPD
 * limit until 00:00 UTC. So the client never re-sends after one: a re-send
 * seconds later lands inside the suspension. The endpoint is held for the app
 * instead (`app-quota/`). 40132 (a per-field-value QPS limit) and 40133 (the
 * advertiser-level limit) are not app-wide and keep the short retry.
 */
export const TIKTOK_APP_THROTTLE_CODES: ReadonlySet<number> = new Set([40016, 40100]);

/** Advertiser problems: 40300 ADVERTISER_NOT_EXIST, 40301 ADVERTISER_ROLE_ERROR, 40013 SANDBOX_ADV_NOT_EXIST. */
const ADVERTISER_ERROR_CODES = new Set([40013, 40300, 40301]);

function mapTikTokErrorToJsonRpc(tiktokCode: number, httpStatus: number): JsonRpcErrorCode {
  if (AUTH_ERROR_CODES.has(tiktokCode)) {
    return JsonRpcErrorCode.Unauthorized;
  }
  if (PERMISSION_ERROR_CODES.has(tiktokCode)) {
    return JsonRpcErrorCode.Forbidden;
  }
  if (TIKTOK_RATE_LIMIT_CODES.has(tiktokCode)) {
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

function buildTikTokEnvelopeNextAction(tiktokCode: number): string | undefined {
  if (AUTH_ERROR_CODES.has(tiktokCode)) {
    return "Renew the TikTok access token. Regenerate it in TikTok Business Center and update TIKTOK_ACCESS_TOKEN.";
  }
  if (TIKTOK_APP_THROTTLE_CODES.has(tiktokCode)) {
    return "TikTok throttled this endpoint for the whole developer app. Do not retry for 5 minutes (after a daily limit, not before 00:00 UTC); calls to this endpoint are held meanwhile.";
  }
  if (TIKTOK_RATE_LIMIT_CODES.has(tiktokCode)) {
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

/** TikTok's `code` and `message` from an error body in its envelope, if it is one. */
function parseTikTokEnvelope(
  errorBody: string
): { code: number; message?: string; requestId?: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(errorBody);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const {
    code,
    message,
    request_id: requestId,
  } = parsed as {
    code?: unknown;
    message?: unknown;
    request_id?: unknown;
  };
  if (typeof code !== "number" || !Number.isInteger(code) || code === 0) return undefined;
  return {
    code,
    ...(typeof message === "string" ? { message } : {}),
    ...(typeof requestId === "string" ? { requestId } : {}),
  };
}

/**
 * Whether a non-2xx answer is worth re-sending (#502). The shared default
 * decides from the HTTP status alone (429 and 5xx), which would re-send a
 * typed access error carried on one of those statuses: a 429 with 40130 made
 * four calls. An access error is fixed by a person, never by a retry, so a
 * body TikTok's envelope classifies as one is never retried, whatever the
 * status. Anything else keeps the shared default; the shared retry layer still
 * applies its own method-safety rules on top (a POST is not re-sent on a 5xx).
 */
export function isTikTokRetryable(status: number, errorBody: string): boolean {
  const envelope = parseTikTokEnvelope(errorBody);
  if (envelope && classifyTikTokAccessError(envelope.code, envelope.message)) return false;
  // An app-level throttle suspends the endpoint for minutes: never re-sent (#503).
  if (envelope && TIKTOK_APP_THROTTLE_CODES.has(envelope.code)) return false;
  return status === 429 || status >= 500;
}

function buildTikTokHttpNextAction(
  status: number,
  errorBody: string,
  defaultHint: string | undefined
): string | undefined {
  const envelope = parseTikTokEnvelope(errorBody);
  const accessError = envelope && classifyTikTokAccessError(envelope.code, envelope.message);
  if (accessError) return tiktokAccessErrorData(accessError).nextAction;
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
  const envelope = parseTikTokEnvelope(errorBody);
  if (!envelope) return {};
  // An access error on a real 4xx carries the same type and hint as on HTTP 200
  // (#502). The shared client throws it, so the type is in `data`, not the class.
  const accessError = classifyTikTokAccessError(envelope.code, envelope.message);
  return {
    tiktokCode: envelope.code,
    ...(envelope.requestId !== undefined ? { tiktokRequestId: envelope.requestId } : {}),
    ...(accessError ? tiktokAccessErrorData(accessError) : {}),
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

  // The HTTP response was 200: the refusal is only in the envelope. Say so,
  // so a consumer does not read the mapped JSON-RPC code as a clean 4xx.
  const envelopeData = {
    httpStatus: 200,
    tiktokCode: json.code,
    tiktokRequestId: json.request_id,
  };

  // The authorizing user's role is too low, or the app lacks the scope (#502):
  // a typed Forbidden that is never retried.
  const accessError = tiktokAccessErrorFromEnvelope(json.code, json.message, envelopeData);
  if (accessError) throw accessError;

  const jsonRpcCode = mapTikTokErrorToJsonRpc(json.code, 200);
  const throttled = TIKTOK_RATE_LIMIT_CODES.has(json.code);
  // An app-level throttle is not re-sent within the call (#503): the endpoint is
  // suspended for minutes, so a short backoff only extends the throttle.
  const retryable = throttled && !TIKTOK_APP_THROTTLE_CODES.has(json.code);
  const nextAction = buildTikTokEnvelopeNextAction(json.code);

  throw new McpError(jsonRpcCode, json.message || `TikTok API error: code=${json.code}`, {
    ...envelopeData,
    retryable,
    ...(throttled ? { [REJECTED_WITHOUT_PROCESSING]: true } : {}),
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
    private readonly apiVersion: string = "v1.3",
    /** The app-wide, per-endpoint limiter (#503); none in tests and when switched off. */
    private readonly appLimiter?: TikTokAppRateLimiter
  ) {}

  /**
   * Run `send` (one `executeWithRetry`) under the app-wide limiter: every
   * attempt first takes a place in the app's counters for this endpoint
   * (`beforeAttempt`), and an answer with an app-level throttle code holds the
   * endpoint for every tenant and carries the hold as `retryAfterMs`.
   */
  private async withAppQuota<T>(
    url: string,
    send: (beforeAttempt?: (attempt: number) => Promise<void>) => Promise<T>
  ): Promise<T> {
    const limiter = this.appLimiter;
    if (!limiter) return send();
    const { pathname } = new URL(url);
    try {
      return await send(() =>
        limiter.acquire({ pathname, tokenKey: this.authAdapter.quotaClient })
      );
    } catch (error) {
      const data =
        error instanceof McpError && error.data && typeof error.data === "object"
          ? (error.data as Record<string, unknown>)
          : undefined;
      const code = data?.tiktokCode;
      if (data && typeof code === "number" && TIKTOK_APP_THROTTLE_CODES.has(code)) {
        const holdMs = await limiter.holdAfterThrottle(pathname, code);
        data.retryAfterMs = holdMs;
        data.retryAfterSeconds = Math.ceil(holdMs / 1000);
      }
      throw error;
    }
  }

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
   * advertiser_id is always the session's: `params` cannot name another one.
   */
  async get(
    path: string,
    params?: Record<string, string>,
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path, {
      ...params,
      advertiser_id: this.advertiserId,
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
   * advertiser_id is always the session's: `data` cannot name another one.
   */
  async post(
    path: string,
    data?: Record<string, unknown>,
    context?: RequestContext,
    retry?: { readOnly?: boolean }
  ): Promise<unknown> {
    const url = this.buildUrl(path);
    const body = JSON.stringify({
      ...data,
      advertiser_id: this.advertiserId,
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
   * advertiser_id is always the session's: `data` cannot name another one.
   */
  async delete(
    path: string,
    data?: Record<string, unknown>,
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path);
    const body = JSON.stringify({
      ...data,
      advertiser_id: this.advertiserId,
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
      const result = await this.withAppQuota(url, (beforeAttempt) =>
        executeWithRetry(uploadConfig, {
          url,
          ...(beforeAttempt ? { beforeAttempt } : {}),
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
          isRetryable: isTikTokRetryable,
        })
      );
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
      return this.withAppQuota(url, (beforeAttempt) =>
        executeWithRetry(TIKTOK_RETRY_CONFIG, {
          url,
          ...(beforeAttempt ? { beforeAttempt } : {}),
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
          isRetryable: isTikTokRetryable,
        })
      );
    });
  }
}

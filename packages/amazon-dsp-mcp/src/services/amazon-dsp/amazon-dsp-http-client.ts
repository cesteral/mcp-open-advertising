// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { AmazonDspAuthAdapter } from "../../auth/amazon-dsp-auth-adapter.js";
import { fetchWithTimeout, executeWithRetry, McpError, JsonRpcErrorCode } from "@cesteral/shared";
import type { RequestContext, RetryConfig } from "@cesteral/shared";
import { withAmazonDspApiSpan } from "../../utils/platform.js";
import {
  AMAZON_ADS_V1_HEADERS,
  AMAZON_LEGACY_CLIENT_ID_HEADER,
  isAmazonAdsV1Path,
  needsProfileScopeHeader,
} from "./amazon-dsp-v1-api-contract.js";

// Amazon DSP returns bare `{"message":"Too Many Requests"}` on 429 with NO
// Retry-After header, so blind exponential retries just deepen the per-LwA-app
// quota burn (observed: a single 429 → 3 retries at 2s/4s/8s pushed the
// /dsp/orders endpoint into a multi-hour penalty window). Retry only on 5xx;
// surface 429 to the caller so the LLM agent can space requests out.
export const AMAZON_DSP_RETRY_CONFIG: RetryConfig = {
  maxRetries: 2,
  initialBackoffMs: 2_000,
  maxBackoffMs: 30_000,
  timeoutMs: 30_000,
  platformName: "AmazonDsp",
  tokenExpiryHint:
    "Amazon rejected the credential. The access token renews itself from the refresh token, so a 401 that persists means the refresh token was revoked or has expired: the advertiser must re-consent through Login with Amazon.",
};

/**
 * Amazon DSP error-class check. Decides ONLY whether the failure is transient —
 * the shared layer independently decides whether the request is safe to
 * re-send, so this returning true for a 5xx no longer opts a POST create back
 * into retry (sweep 2026-07-25, 05-F3; previously up to four identical live
 * orders). To retry a POST here, set `retryNonIdempotent` explicitly.
 *
 * Note this deliberately omits 429, which predates the sweep and is unchanged.
 */
export function isAmazonDspRetryable(status: number, _errorBody: string): boolean {
  return status >= 500;
}

function buildAmazonDspNextAction(
  status: number,
  _errorBody: string,
  defaultHint: string | undefined
): string | undefined {
  if (status === 401) {
    return "Re-authorize the Amazon DSP connection through Login with Amazon (LwA): the refresh token was revoked or has expired. A static AMAZON_DSP_ACCESS_TOKEN lasts 60 minutes and must be replaced.";
  }
  if (status === 403) {
    return "Verify the Amazon-Advertising-API-Scope (profileId) and ClientId headers correspond to a profile the user has access to. Profile IDs come from Amazon's GET /v2/profiles (this server has no profile-listing tool); use amazon_dsp_list_advertisers to confirm the profile can see the expected DSP advertisers.";
  }
  if (status === 404) {
    return "Verify the entity ID with amazon_dsp_list_entities and the accountId (the Amazon-Ads-AccountId / DSP advertiser ID) with amazon_dsp_list_advertisers.";
  }
  if (status === 429) {
    return "Amazon DSP per-LwA-app quota tripped. Amazon does not send Retry-After; wait at least 5 minutes before retrying, and reduce request rate.";
  }
  return defaultHint;
}

/**
 * HTTP client for Amazon DSP Advertising API requests.
 *
 * Handles authentication via Bearer token, required Amazon API headers,
 * retry with exponential backoff, and error parsing.
 *
 * Key Amazon DSP patterns:
 * - Headers depend on the API family. Legacy `/dsp/*`, `/assets/*` and DSP
 *   reporting carry `Amazon-Advertising-API-Scope: {profileId}` and
 *   `Amazon-Advertising-API-ClientId`. The Unified API (`/adsApi/v1/*` —
 *   entity management since #234, commitments, forecasts) carries
 *   `Amazon-Ads-ClientId`, and the scope header only on the commitment paths,
 *   which Amazon refuses without it although the spec declares none (see
 *   amazon-dsp-v1-api-contract.ts)
 * - Per-call headers (e.g. `Amazon-Ads-AccountId`) are passed via `extraHeaders`
 * - Response is raw JSON (no TikTok-style { code: 0, data: ... } envelope)
 */
export class AmazonDspHttpClient {
  constructor(
    private readonly authAdapter: AmazonDspAuthAdapter,
    private readonly profileId: string,
    private readonly baseUrl: string,
    private readonly logger: import("pino").Logger
  ) {}

  /**
   * Make an authenticated GET request. Auth, client-id and (legacy paths
   * only) scope headers are injected per request.
   */
  async get(
    path: string,
    params?: Record<string, string>,
    context?: RequestContext,
    accept?: string,
    extraHeaders?: Record<string, string>
  ): Promise<unknown> {
    const url = this.buildUrl(path, params);
    const headers: Record<string, string> = { ...extraHeaders };
    if (accept) {
      headers.Accept = accept;
    }
    return this.executeRequest(path, url, context, { method: "GET", headers });
  }

  /**
   * Make an authenticated POST request with JSON body. The Unified API
   * (`/adsApi/v1/*`) is plain `application/json` throughout
   * (unified-api-dsp.json request bodies).
   *
   * @param contentType - Override Content-Type. Defaults to application/json.
   * @param accept      - Override Accept header. Defaults to contentType
   *                       (Amazon expects matching Accept on entity writes).
   * @param extraHeaders - Per-call headers (e.g. `Amazon-Ads-AccountId`).
   * @param retry        - `readOnly` marks a POST that carries no write (a query or retrieve).
   */
  async post(
    path: string,
    data?: Record<string, unknown>,
    context?: RequestContext,
    accept?: string,
    contentType?: string,
    extraHeaders?: Record<string, string>,
    retry?: { readOnly?: boolean }
  ): Promise<unknown> {
    const url = this.buildUrl(path);
    const body = JSON.stringify(data ?? {});
    const headers: Record<string, string> = {
      ...extraHeaders,
      "Content-Type": contentType ?? "application/json",
    };
    if (accept) {
      headers.Accept = accept;
    } else if (contentType) {
      headers.Accept = contentType;
    }

    return this.executeRequest(
      path,
      url,
      context,
      {
        method: "POST",
        headers,
        body,
      },
      retry
    );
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
    path: string,
    url: string,
    context?: RequestContext,
    options?: RequestInit,
    retry?: { readOnly?: boolean }
  ): Promise<unknown> {
    try {
      return await this.send(path, url, context, options, retry);
    } catch (error) {
      throw await this.reclassifyPermissionDenial(error);
    }
  }

  /**
   * Amazon answers some calls the credential is not entitled to with 401, not
   * 403: live 2026-12-11 the commitment paths returned 401 for an app without
   * commitments access while every other call on the same token succeeded. An
   * Unauthorized error drops the session (`dropSessionOnAuthError`), which in
   * stdio mode leaves the server unusable until restart, so a 401 is checked
   * against the credential's own validation call first: when that still
   * succeeds the credential is alive and the 401 is a permission denial,
   * answered Forbidden. When validation fails too, the original Unauthorized
   * stands.
   *
   * The Forbidden error's `data` drops `httpStatus` and keeps the status as
   * `amazonHttpStatus`: a client that reads `data.httpStatus` before the code
   * (governance's upstream-unauthorized check) would otherwise take the 401 as
   * a dead credential, spend a renewal and mark a working connection
   * Reconnect required. A write that ends here is `unknown`, as before.
   */
  private async reclassifyPermissionDenial(error: unknown): Promise<unknown> {
    if (!(error instanceof McpError) || error.code !== JsonRpcErrorCode.Unauthorized) {
      return error;
    }
    try {
      await this.authAdapter.validate();
    } catch {
      return error;
    }
    return new McpError(
      JsonRpcErrorCode.Forbidden,
      `Amazon answered 401 for this call, but the credential is valid (its advertiser-account query still succeeds): the Login with Amazon app or user is not entitled to this API or advertiser. Re-authorizing will not help; ask Amazon to grant the app access.\n\nAmazon's answer: ${error.message.split("\n\nAction required:")[0]}`,
      permissionDenialData(error.data),
      { cause: error }
    );
  }

  private async send(
    path: string,
    url: string,
    context?: RequestContext,
    options?: RequestInit,
    retry?: { readOnly?: boolean }
  ): Promise<unknown> {
    const method = options?.method || "GET";

    return withAmazonDspApiSpan(`api.${method}`, url, async (span) => {
      span.setAttribute("http.request.method", method);
      span.setAttribute("http.url", url);
      return executeWithRetry(AMAZON_DSP_RETRY_CONFIG, {
        url,
        fetchOptions: options,
        context,
        logger: this.logger,
        fetchFn: fetchWithTimeout,
        ...(retry?.readOnly ? { readOnly: true } : {}),
        getHeaders: async () => {
          const accessToken = await this.authAdapter.getAccessToken();
          const v1 = isAmazonAdsV1Path(path);
          const headers: Record<string, string> = {
            ...normalizeHeaders(options?.headers),
            Authorization: `Bearer ${accessToken}`,
          };
          // The Unified API (`/adsApi/v1/*`) declares only Amazon-Ads-ClientId
          // and Amazon-Ads-AccountId (unified-api-dsp.json), and the DSP
          // migration guide §2 lists Amazon-Advertising-API-Scope as "Not used"
          // (amzn/ads-advanced-tools-docs @ e25aace0). Legacy `/dsp/*` and DSP
          // reporting keep the profile scope header, and so do the Unified
          // commitment paths, which Amazon refuses without it.
          if (needsProfileScopeHeader(path)) {
            headers["Amazon-Advertising-API-Scope"] = this.profileId;
          }
          if (options?.body && !headers["Content-Type"]) {
            headers["Content-Type"] = "application/json";
          }
          const clientId = this.authAdapter.clientId;
          if (clientId) {
            headers[v1 ? AMAZON_ADS_V1_HEADERS.clientId : AMAZON_LEGACY_CLIENT_ID_HEADER] =
              clientId;
          }
          return headers;
        },
        buildNextAction: buildAmazonDspNextAction,
        isRetryable: isAmazonDspRetryable,
      });
    });
  }
}

function normalizeHeaders(headers?: RequestInit["headers"]): Record<string, string> {
  if (!headers) {
    return {};
  }

  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }

  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }

  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    normalized[key] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return normalized;
}

/** `data` of a reclassified 401: everything but `httpStatus`, which moves to `amazonHttpStatus`. */
function permissionDenialData(data: unknown): Record<string, unknown> | undefined {
  if (!data || typeof data !== "object") return undefined;
  const { httpStatus, ...rest } = data as Record<string, unknown>;
  return httpStatus === undefined ? rest : { ...rest, amazonHttpStatus: httpStatus };
}

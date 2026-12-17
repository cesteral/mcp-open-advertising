// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * TikTok Auth Adapters
 *
 * Two adapter implementations:
 * 1. TikTokAccessTokenAdapter — holds a pre-generated access token.
 * 2. TikTokRefreshTokenAdapter — rejects refresh-token credentials with a
 *    clear Unauthorized error: TikTok documents no refresh endpoint (see
 *    TIKTOK_REFRESH_UNSUPPORTED_MESSAGE).
 *
 * Validates tokens by calling GET /open_api/{version}/user/info/.
 * The token is sent upstream in TikTok's `Access-Token` header (see
 * TIKTOK_ACCESS_TOKEN_HEADER). Inbound, MCP clients still present it to this
 * server as `Authorization: Bearer <token>` — only the outbound header differs.
 */

import {
  authSettingError,
  extractHeader,
  fetchWithTimeout,
  fingerprintAppCredentials,
  fingerprintCredentials,
  JsonRpcErrorCode,
  McpError,
  readErrorBody,
} from "@cesteral/shared";
import { TIKTOK_ACCESS_TOKEN_HEADER } from "../services/tiktok/tiktok-http-client.js";

/**
 * TikTok API response shape (success)
 */
interface TikTokUserInfoResponse {
  code: number;
  message: string;
  data?: {
    display_name?: string;
    email?: string;
  };
}

/**
 * Contract for TikTok authentication adapters.
 */
export interface TikTokAuthAdapter {
  getAccessToken(): Promise<string>;
  validate(): Promise<void>;
  readonly userId: string;
  readonly advertiserId: string;
  /**
   * The rate-limit identity of this credential — see {@link tiktokQuotaClient}.
   * A one-way hash, never the token.
   */
  readonly quotaClient: string;
  /**
   * The TikTok app's id and secret, when the caller supplied them. Only
   * `oauth2/advertiser/get/` (the advertisers the grant reaches) needs them;
   * they travel upstream as query params, so every URL that may hold them is
   * redacted before it is logged or traced.
   */
  readonly appCredentials?: TikTokAppCredentials;
}

/** A TikTok app's credentials (Business API developer portal: App ID and Secret). */
export interface TikTokAppCredentials {
  appId: string;
  appSecret: string;
}

/**
 * The rate-limit identity of a TikTok access token. Keys
 * `tiktok:token:{quotaClient}` — see `services/tiktok/rate-limit-keys.ts`.
 *
 * The token is the only stable principal this server learns: `validate()`
 * reads `user/info/`, which is not among the official SDK's specs
 * (tiktok/tiktok-business-api-sdk @ f809c39) and whose fields here are
 * `display_name` / `email` — neither a stable id nor safe to put in a key.
 * The advertiser id is a caller-supplied header, so keying on it would let a
 * caller pick its own bucket.
 *
 * Rate-limit errors echo the key, so it must not carry the secret. This is a
 * domain-separated SHA-256 of the token, truncated to 64 bits: one-way, stable
 * for the token's lifetime, and distinct from the session-binding fingerprint
 * (`getTikTokCredentialFingerprint`), so neither value can be read off the
 * other. It is derived from the token actually sent upstream, not from the MCP
 * caller's credential, so JWT users sharing the server's env token share one
 * bucket — as they share one TikTok authorization.
 */
export function tiktokQuotaClient(token: string): string {
  return fingerprintCredentials("tiktok-quota-client", token).slice(0, 16);
}

/**
 * Validate a TikTok access token against GET /open_api/{version}/user/info/
 * and return the authenticated user's display name (falling back to email or
 * "unknown"). Throws Unauthorized on HTTP failure or non-zero TikTok code.
 */
async function fetchTikTokUserId(
  token: string,
  baseUrl: string,
  apiVersion: string
): Promise<string> {
  const response = await fetchWithTimeout(
    `${baseUrl}/open_api/${apiVersion}/user/info/`,
    10_000,
    undefined,
    {
      method: "GET",
      headers: { [TIKTOK_ACCESS_TOKEN_HEADER]: token },
    }
  );

  if (!response.ok) {
    const errorBody = await readErrorBody(response);
    throw new McpError(
      JsonRpcErrorCode.Unauthorized,
      `TikTok token validation HTTP error: ${response.status} ${response.statusText}. ${errorBody.substring(0, 200)}`
    );
  }

  const data = (await response.json()) as TikTokUserInfoResponse;

  if (data.code !== 0) {
    throw new McpError(
      JsonRpcErrorCode.Unauthorized,
      `TikTok token validation failed: code=${data.code} message=${data.message}`
    );
  }

  return data.data?.display_name ?? data.data?.email ?? "unknown";
}

/**
 * Simple access token adapter — holds a pre-generated TikTok access token.
 * Validates the token when requested by calling GET /open_api/{version}/user/info/.
 */
export class TikTokAccessTokenAdapter implements TikTokAuthAdapter {
  private _userId = "";
  readonly quotaClient: string;

  constructor(
    private readonly accessToken: string,
    private readonly _advertiserId: string,
    private readonly baseUrl: string = "https://business-api.tiktok.com",
    private readonly apiVersion: string = "v1.3",
    readonly appCredentials?: TikTokAppCredentials
  ) {
    this.quotaClient = tiktokQuotaClient(accessToken);
  }

  get userId(): string {
    return this._userId;
  }

  get advertiserId(): string {
    return this._advertiserId;
  }

  async getAccessToken(): Promise<string> {
    return this.accessToken;
  }

  async validate(): Promise<void> {
    this._userId = await fetchTikTokUserId(this.accessToken, this.baseUrl, this.apiVersion);
  }
}

/**
 * TikTok OAuth2 refresh token credentials.
 */
export interface TikTokRefreshCredentials {
  appId: string;
  appSecret: string;
  refreshToken: string;
}

/**
 * Why there is no working refresh flow.
 *
 * The only token endpoint in TikTok's official SDK
 * (github.com/tiktok/tiktok-business-api-sdk) is `POST oauth2/access_token/`,
 * whose body is `{ app_id, secret, auth_code }` with all three required
 * (python_sdk/docs/Oauth2AccessTokenBody.md). It exchanges a one-time
 * authorization code; it has no `grant_type`/`refresh_token` fields, and no
 * refresh endpoint appears anywhere in the SDK's 202 specs. This adapter used
 * to POST `grant_type=refresh_token` there, which that body schema cannot
 * accept (`auth_code` missing).
 *
 * Rather than keep calling an endpoint with a body it does not take, the
 * refresh branch now fails at session establishment with an explicit
 * Unauthorized error that says what to do instead.
 */
export const TIKTOK_REFRESH_UNSUPPORTED_MESSAGE =
  "TikTok refresh-token authentication is not supported: TikTok's documented token endpoint " +
  "(POST /open_api/v1.3/oauth2/access_token/) only exchanges an authorization code " +
  "(app_id, secret, auth_code) and no refresh-token endpoint is documented in TikTok's " +
  "official Business API SDK. Supply a TikTok access token instead (Authorization: Bearer " +
  "<token> with X-TikTok-Advertiser-Id, or TIKTOK_ACCESS_TOKEN + TIKTOK_ADVERTISER_ID).";

/**
 * Refresh-token adapter — retained so the X-TikTok-App-Id/-App-Secret/
 * -Refresh-Token headers and TIKTOK_APP_ID/_APP_SECRET/_REFRESH_TOKEN env vars
 * produce a clear error instead of an opaque upstream failure. Makes no
 * network calls; see TIKTOK_REFRESH_UNSUPPORTED_MESSAGE.
 */
export class TikTokRefreshTokenAdapter implements TikTokAuthAdapter {
  /**
   * Never keys a call: `validate()` and `getAccessToken()` always throw, so no
   * session is built on this adapter. Derived from the refresh credential only
   * so the interface holds.
   */
  readonly quotaClient: string;

  constructor(
    credentials: TikTokRefreshCredentials,
    private readonly _advertiserId: string,
    _baseUrl: string = "https://business-api.tiktok.com",
    _apiVersion: string = "v1.3"
  ) {
    this.quotaClient = tiktokQuotaClient(`${credentials.appId}:${credentials.refreshToken}`);
  }

  get userId(): string {
    return "";
  }

  get advertiserId(): string {
    return this._advertiserId;
  }

  async getAccessToken(): Promise<string> {
    throw new McpError(JsonRpcErrorCode.Unauthorized, TIKTOK_REFRESH_UNSUPPORTED_MESSAGE);
  }

  async validate(): Promise<void> {
    throw new McpError(JsonRpcErrorCode.Unauthorized, TIKTOK_REFRESH_UNSUPPORTED_MESSAGE);
  }
}

/**
 * Parse TikTok refresh token credentials from HTTP headers.
 * Expects X-TikTok-App-Id, X-TikTok-App-Secret, X-TikTok-Refresh-Token headers.
 */
export function parseTikTokRefreshCredentialsFromHeaders(
  headers: Record<string, string | string[] | undefined>
): TikTokRefreshCredentials | undefined {
  const appId = extractHeader(headers, "x-tiktok-app-id");
  const appSecret = extractHeader(headers, "x-tiktok-app-secret");
  const refreshToken = extractHeader(headers, "x-tiktok-refresh-token");

  if (!appId || !appSecret || !refreshToken) {
    return undefined;
  }

  return { appId, appSecret, refreshToken };
}

/**
 * Parse the optional app credentials sent beside a Bearer token
 * (`X-TikTok-App-Id` + `X-TikTok-App-Secret`, without `X-TikTok-Refresh-Token`).
 * Neither header: undefined. Half a pair is refused rather than ignored, so a
 * misconfigured connection is told at session establishment, not when it first
 * lists advertisers: a secret without its app id is a missing setting (400),
 * an app id without its secret a missing credential (401, the usual rule that
 * secrets are checked first).
 */
export function parseTikTokAppCredentialsFromHeaders(
  headers: Record<string, string | string[] | undefined>
): TikTokAppCredentials | undefined {
  const appId = extractHeader(headers, "x-tiktok-app-id");
  const appSecret = extractHeader(headers, "x-tiktok-app-secret");
  if (!appId && !appSecret) return undefined;
  if (!appSecret) {
    throw new Error("X-TikTok-App-Secret is required with X-TikTok-App-Id");
  }
  if (!appId) {
    throw authSettingError("X-TikTok-App-Id is required with X-TikTok-App-Secret");
  }
  return { appId, appSecret };
}

/**
 * Parse TikTok access token from HTTP headers.
 * Expects `Authorization: Bearer <token>` header.
 */
export function parseTikTokTokenFromHeaders(
  headers: Record<string, string | string[] | undefined>
): string {
  const authHeader = extractHeader(headers, "authorization");

  if (!authHeader) {
    throw new Error("Missing required Authorization header");
  }

  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1]) {
    throw new Error("Authorization header must use Bearer scheme");
  }

  return match[1];
}

/**
 * Extract TikTok advertiser ID from HTTP headers.
 * Expects `X-TikTok-Advertiser-Id: <id>` header.
 * Absent means the session is opened without an account (#447): the caller
 * can list the accounts its grant reaches, and only account-free tools run.
 */
export function getTikTokAdvertiserIdFromHeaders(
  headers: Record<string, string | string[] | undefined>
): string | undefined {
  const advertiserId = extractHeader(headers, "x-tiktok-advertiser-id");

  return advertiserId || undefined;
}

/**
 * Fingerprint a TikTok access token + advertiser ID (for session and principal
 * binding). With app credentials it covers the app id AND secret as well
 * (`fingerprintAppCredentials`): a session that can list the grant's
 * advertisers must never be reused by a caller presenting the same token with
 * a different app, or with none.
 */
export function getTikTokCredentialFingerprint(
  accessToken: string,
  advertiserId: string,
  appCredentials?: TikTokAppCredentials
): string {
  if (!appCredentials) return fingerprintCredentials(accessToken, advertiserId);
  return fingerprintAppCredentials(
    { appId: appCredentials.appId, appSecret: appCredentials.appSecret, userGrant: accessToken },
    "access-token",
    advertiserId
  );
}

/**
 * Fingerprint the refresh-token flow (for session and principal binding). It
 * covers the app secret and the refresh token, not just the public app id:
 * see `fingerprintAppCredentials`.
 */
export function getTikTokRefreshCredentialFingerprint(
  credentials: TikTokRefreshCredentials,
  advertiserId: string
): string {
  return fingerprintAppCredentials(
    {
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      userGrant: credentials.refreshToken,
    },
    advertiserId
  );
}

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Snapchat Auth Adapters
 *
 * Two adapter implementations:
 * 1. SnapchatAccessTokenAdapter — holds a pre-generated static access token.
 * 2. SnapchatRefreshTokenAdapter — uses app credentials + refresh token to
 *    auto-refresh access tokens. Caching + single-flight refresh come from
 *    OAuth2RefreshAdapterBase in @cesteral/shared.
 *
 * Validates tokens by calling GET /v1/me on the Snapchat Ads API.
 * Token refresh uses POST https://accounts.snapchat.com/login/oauth2/access_token
 * with a form-encoded body (standard OAuth2 flat response, no data wrapper).
 * Token is passed via Authorization: Bearer <token> header.
 */

import {
  extractHeader,
  fetchWithTimeout,
  fingerprintAppCredentials,
  fingerprintCredentials,
  JsonRpcErrorCode,
  McpError,
  OAuth2RefreshAdapterBase,
  readErrorBody,
} from "@cesteral/shared";

/**
 * Snapchat /v1/me response shape
 */
interface SnapchatMeResponse {
  request_status: string;
  me?: {
    id: string;
    display_name: string;
    email?: string;
  };
}

/**
 * Contract for Snapchat authentication adapters.
 */
export interface SnapchatAuthAdapter {
  getAccessToken(): Promise<string>;
  validate(): Promise<void>;
  readonly userId: string;
  readonly adAccountId: string;
  /** Snapchat organization ID — required for /v1/organizations/{orgId}/adaccounts */
  readonly orgId: string;
  /**
   * The rate-limit identity of this credential — see {@link snapchatQuotaPrincipal}.
   * Read at call time: it is the Snap user once `validate()` has resolved it.
   */
  readonly quotaPrincipal: string;
}

/** A Snap user id as `/v1/me` returns it (a UUID); anything else is not keyed on. */
const SNAPCHAT_USER_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * The rate-limit identity of a Snapchat session: the Snap user the token
 * authenticates, as `GET /v1/me` reports it after `validate()` —
 * `user:{me.id}`. Keys `snapchat:{principal}` — see
 * `services/snapchat/rate-limit-keys.ts`.
 *
 * The user id is stable across the refresh flow's access-token rotation (a
 * token hash would hand the tenant a fresh bucket every ~30 minutes), is not a
 * secret, and comes from Snap rather than from the MCP caller. The ad-account
 * header is caller-supplied, so it is never part of the key.
 *
 * Before `validate()`, or when `/v1/me` returned no usable id, the identity is
 * a domain-separated one-way hash of the credential (`cred:{16 hex}`), so a key
 * never carries a token and two credentials never collapse into one
 * "unknown" bucket.
 */
export function snapchatQuotaPrincipal(userId: string, credential: string): string {
  if (userId !== "unknown" && SNAPCHAT_USER_ID.test(userId)) return `user:${userId}`;
  return `cred:${fingerprintCredentials("snapchat-quota-client", credential).slice(0, 16)}`;
}

/**
 * Validate a Snapchat access token against GET /v1/me and return the
 * authenticated user's id. Throws Unauthorized on any non-2xx response.
 */
async function fetchSnapchatUserId(token: string, baseUrl: string): Promise<string> {
  const response = await fetchWithTimeout(`${baseUrl}/v1/me`, 10_000, undefined, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  });

  if (!response.ok) {
    const errorBody = await readErrorBody(response);
    throw new McpError(
      JsonRpcErrorCode.Unauthorized,
      `Snapchat token validation HTTP error: ${response.status} ${response.statusText}. ${errorBody.substring(0, 200)}`
    );
  }

  const data = (await response.json()) as SnapchatMeResponse;
  return data.me?.id ?? "unknown";
}

/**
 * Simple access token adapter — holds a pre-generated Snapchat access token.
 * Validates the token when requested by calling GET /v1/me.
 */
export class SnapchatAccessTokenAdapter implements SnapchatAuthAdapter {
  private _userId = "";

  constructor(
    private readonly accessToken: string,
    private readonly _adAccountId: string,
    private readonly baseUrl: string = "https://adsapi.snapchat.com",
    private readonly _orgId: string = ""
  ) {}

  get userId(): string {
    return this._userId;
  }

  get adAccountId(): string {
    return this._adAccountId;
  }

  get orgId(): string {
    return this._orgId;
  }

  get quotaPrincipal(): string {
    return snapchatQuotaPrincipal(this._userId, this.accessToken);
  }

  async getAccessToken(): Promise<string> {
    return this.accessToken;
  }

  async validate(): Promise<void> {
    this._userId = await fetchSnapchatUserId(this.accessToken, this.baseUrl);
  }
}

/**
 * Snapchat OAuth2 refresh token credentials.
 */
export interface SnapchatRefreshCredentials {
  appId: string;
  appSecret: string;
  refreshToken: string;
}

/**
 * Refresh token adapter — uses app credentials + refresh token to obtain
 * and auto-refresh access tokens via Snapchat's OAuth2 endpoint.
 */
export class SnapchatRefreshTokenAdapter
  extends OAuth2RefreshAdapterBase<SnapchatRefreshCredentials>
  implements SnapchatAuthAdapter
{
  private _userId = "";
  /** The refresh credential, as the pre-`validate()` quota fallback (hashed, never keyed raw). */
  private readonly quotaCredential: string;

  constructor(
    credentials: SnapchatRefreshCredentials,
    private readonly _adAccountId: string,
    private readonly baseUrl: string = "https://adsapi.snapchat.com",
    private readonly _orgId: string = ""
  ) {
    super({
      platformName: "Snapchat",
      credentials,
      requestToken: async (refreshToken) => {
        const response = await fetchWithTimeout(
          "https://accounts.snapchat.com/login/oauth2/access_token",
          10_000,
          undefined,
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              client_id: credentials.appId,
              client_secret: credentials.appSecret,
              refresh_token: refreshToken,
            }).toString(),
          }
        );
        if (!response.ok) {
          const errorBody = await readErrorBody(response);
          throw new McpError(
            JsonRpcErrorCode.InternalError,
            `Snapchat token refresh failed: ${response.status} ${response.statusText}. ${errorBody.substring(0, 200)}`
          );
        }
        return (await response.json()) as {
          access_token?: string;
          expires_in?: number;
          refresh_token?: string;
        };
      },
    });
    this.quotaCredential = `${credentials.appId}:${credentials.refreshToken}`;
  }

  get userId(): string {
    return this._userId;
  }

  get adAccountId(): string {
    return this._adAccountId;
  }

  get orgId(): string {
    return this._orgId;
  }

  get quotaPrincipal(): string {
    return snapchatQuotaPrincipal(this._userId, this.quotaCredential);
  }

  async validate(): Promise<void> {
    // Force a token exchange to validate credentials
    const token = await this.getAccessToken();
    this._userId = await fetchSnapchatUserId(token, this.baseUrl);
  }
}

/** Credentials a process can be configured with through env vars (stdio mode). */
export interface SnapchatEnvCredentials {
  baseUrl: string;
  adAccountId?: string;
  orgId?: string;
  accessToken?: string;
  appId?: string;
  appSecret?: string;
  refreshToken?: string;
}

/**
 * Build the auth adapter for env-var credentials. Prefers the refresh-token
 * flow (`SNAPCHAT_APP_ID` + `_APP_SECRET` + `_REFRESH_TOKEN`) because it renews
 * the short-lived access token; a static `SNAPCHAT_ACCESS_TOKEN` stops working
 * when it expires, which ends a long-running stdio session. Returns undefined
 * when there is no ad account or no usable credential set.
 */
export function createSnapchatEnvAuthAdapter(
  env: SnapchatEnvCredentials
): SnapchatAuthAdapter | undefined {
  if (!env.adAccountId) return undefined;
  if (env.appId && env.appSecret && env.refreshToken) {
    return new SnapchatRefreshTokenAdapter(
      { appId: env.appId, appSecret: env.appSecret, refreshToken: env.refreshToken },
      env.adAccountId,
      env.baseUrl,
      env.orgId ?? ""
    );
  }
  if (env.accessToken) {
    return new SnapchatAccessTokenAdapter(
      env.accessToken,
      env.adAccountId,
      env.baseUrl,
      env.orgId ?? ""
    );
  }
  return undefined;
}

/**
 * Parse Snapchat refresh token credentials from HTTP headers.
 * Expects X-Snapchat-App-Id, X-Snapchat-App-Secret, X-Snapchat-Refresh-Token headers.
 */
export function parseSnapchatRefreshCredentialsFromHeaders(
  headers: Record<string, string | string[] | undefined>
): SnapchatRefreshCredentials | undefined {
  const appId = extractHeader(headers, "x-snapchat-app-id");
  const appSecret = extractHeader(headers, "x-snapchat-app-secret");
  const refreshToken = extractHeader(headers, "x-snapchat-refresh-token");

  if (!appId || !appSecret || !refreshToken) {
    return undefined;
  }

  return { appId, appSecret, refreshToken };
}

/**
 * Parse Snapchat access token from HTTP headers.
 * Expects `Authorization: Bearer <token>` header.
 */
export function parseSnapchatTokenFromHeaders(
  headers: Record<string, string | string[] | undefined>
): string {
  const authHeader = extractHeader(headers, "authorization");

  if (!authHeader) {
    throw new McpError(JsonRpcErrorCode.Unauthorized, "Missing required Authorization header");
  }

  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1]) {
    throw new McpError(
      JsonRpcErrorCode.Unauthorized,
      "Authorization header must use Bearer scheme"
    );
  }

  return match[1];
}

/**
 * Extract Snapchat advertiser ID from HTTP headers.
 * Expects `X-Snapchat-Advertiser-Id: <id>` header.
 * Absent means the session is opened without an account (#447): the caller
 * can list the accounts its grant reaches, and only account-free tools run.
 */
export function getSnapchatAdvertiserIdFromHeaders(
  headers: Record<string, string | string[] | undefined>
): string | undefined {
  const adAccountId = extractHeader(headers, "x-snapchat-advertiser-id");

  return adAccountId || undefined;
}

/**
 * Extract Snapchat organization ID from HTTP headers.
 * Expects `X-Snapchat-Org-Id: <id>` header (optional — only required for listAdAccounts).
 */
export function getSnapchatOrgIdFromHeaders(
  headers: Record<string, string | string[] | undefined>
): string {
  return extractHeader(headers, "x-snapchat-org-id") ?? "";
}

/**
 * Generate a fingerprint for a Snapchat access token + advertiser ID pair (for session binding).
 */
/**
 * The organization is part of the principal: ad-account listing reads it from
 * the session, so a session built without it, or for another org, must not be
 * reused once a request names one (#447).
 */
export function getSnapchatCredentialFingerprint(
  accessToken: string,
  adAccountId: string,
  orgId: string
): string {
  return fingerprintCredentials(accessToken, adAccountId, `org:${orgId}`);
}

/**
 * Fingerprint the refresh-token flow (for session and principal binding). It
 * covers the app secret and the refresh token, not just the public app id:
 * see `fingerprintAppCredentials`.
 */
export function getSnapchatRefreshCredentialFingerprint(
  credentials: SnapchatRefreshCredentials,
  adAccountId: string,
  orgId: string
): string {
  return fingerprintAppCredentials(
    {
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      userGrant: credentials.refreshToken,
    },
    adAccountId,
    `org:${orgId}`
  );
}

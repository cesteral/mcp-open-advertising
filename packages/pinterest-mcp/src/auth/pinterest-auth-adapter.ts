// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Pinterest Auth Adapters
 *
 * Two adapter implementations:
 * 1. PinterestAccessTokenAdapter — holds a pre-generated static access token.
 * 2. PinterestRefreshTokenAdapter — uses app credentials + refresh token to
 *    auto-refresh access tokens (24h expiry). Caching + single-flight refresh
 *    come from OAuth2RefreshAdapterBase in @cesteral/shared.
 *
 * Validates tokens by calling GET /v5/user_account.
 * Token is passed via Authorization: Bearer <token> header.
 */

import {
  extractHeader,
  fetchWithTimeout,
  fingerprintAppCredentials,
  fingerprintCredentials,
  JsonRpcErrorCode,
  mapHttpStatusToJsonRpc,
  McpError,
  OAuth2RefreshAdapterBase,
  readErrorBody,
} from "@cesteral/shared";

/**
 * Pinterest v5 user account response shape
 */
interface PinterestUserAccountResponse {
  username: string;
  account_type: string;
  /** `Account.id` — "User account ID" (openapi.json 5.28.0, `user_account/get`). */
  id?: string;
}

/** What `GET /v5/user_account` tells an adapter about its user. */
interface PinterestUserIdentity {
  username: string;
  /** Stable, non-secret user id; "" when the response carried none. */
  id: string;
}

/**
 * Contract for Pinterest authentication adapters.
 */
export interface PinterestAuthAdapter {
  getAccessToken(): Promise<string>;
  validate(): Promise<void>;
  readonly userId: string;
  readonly adAccountId: string;
  /**
   * The rate-limit identity of this credential — see {@link pinterestQuotaUser}.
   * Never the token.
   */
  readonly quotaUser: string;
}

/**
 * The rate-limit identity of a Pinterest session: the user `id` that
 * `GET /v5/user_account` returned in `validate()`. Unlike `userId` (the
 * username, which a user can change) it is stable, and it is not a secret.
 * Keys `pinterest:user:{quotaUser}…` — see `services/pinterest/rate-limit-keys.ts`.
 *
 * Every session is validated before its services are built (the bearer
 * strategy, the env-token JWT paths and stdio all call `validate()` first), so
 * the fallback is defensive: before validation, or if the response carried no
 * id, it is a domain-separated one-way hash of the adapter's credential (the
 * access token, or the initial refresh token), prefixed so it can never
 * collide with a Pinterest id. Rate-limit errors echo the key, so the
 * credential itself must never appear in it.
 */
export function pinterestQuotaUser(userIdentityId: string | undefined, credential: string): string {
  if (userIdentityId) return userIdentityId;
  return `token-${fingerprintCredentials("pinterest-quota-user", credential).slice(0, 16)}`;
}

/**
 * Validate a Pinterest access token against GET /v5/user_account and return
 * the authenticated user's username and id. Throws Unauthorized on any non-2xx
 * response.
 */
async function fetchPinterestUser(token: string, baseUrl: string): Promise<PinterestUserIdentity> {
  const response = await fetchWithTimeout(`${baseUrl}/v5/user_account`, 10_000, undefined, {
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
      `Pinterest token validation HTTP error: ${response.status} ${response.statusText}. ${errorBody.substring(0, 200)}`
    );
  }

  const data = (await response.json()) as PinterestUserAccountResponse;
  return {
    username: data.username ?? "unknown",
    id: data.id ? String(data.id) : "",
  };
}

/**
 * Simple access token adapter — holds a pre-generated Pinterest access token.
 * Validates the token when requested by calling GET /v5/user_account.
 */
export class PinterestAccessTokenAdapter implements PinterestAuthAdapter {
  private _userId = "";
  private _userAccountId = "";

  constructor(
    private readonly accessToken: string,
    private readonly _adAccountId: string,
    private readonly baseUrl: string = "https://api.pinterest.com"
  ) {}

  get userId(): string {
    return this._userId;
  }

  get adAccountId(): string {
    return this._adAccountId;
  }

  get quotaUser(): string {
    return pinterestQuotaUser(this._userAccountId, this.accessToken);
  }

  async getAccessToken(): Promise<string> {
    return this.accessToken;
  }

  async validate(): Promise<void> {
    const user = await fetchPinterestUser(this.accessToken, this.baseUrl);
    this._userId = user.username;
    this._userAccountId = user.id;
  }
}

/**
 * Pinterest OAuth2 refresh token credentials.
 */
export interface PinterestRefreshCredentials {
  appId: string;
  appSecret: string;
  refreshToken: string;
}

/**
 * Refresh token adapter — uses app credentials + refresh token to obtain
 * and auto-refresh access tokens via Pinterest's OAuth2 endpoint.
 */
export class PinterestRefreshTokenAdapter
  extends OAuth2RefreshAdapterBase<PinterestRefreshCredentials>
  implements PinterestAuthAdapter
{
  private _userId = "";
  private _userAccountId = "";
  private readonly initialRefreshToken: string;

  constructor(
    credentials: PinterestRefreshCredentials,
    private readonly _adAccountId: string,
    private readonly baseUrl: string = "https://api.pinterest.com"
  ) {
    super({
      platformName: "Pinterest",
      credentials,
      requestToken: async (refreshToken) => {
        const response = await fetchWithTimeout(
          "https://api.pinterest.com/v5/oauth/token",
          10_000,
          undefined,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Authorization: `Basic ${Buffer.from(`${credentials.appId}:${credentials.appSecret}`).toString("base64")}`,
            },
            // No `scope`: a refresh may only narrow the grant (RFC 6749 §6),
            // and omitting it keeps the scopes the user originally granted.
            // This used to send "ads:read,ads:write", which drops scopes the
            // server needs: `user_accounts:read` (GET /v5/user_account, used
            // by validate()), `pins:read`/`pins:write` (/v5/media, video
            // upload) and `boards:*`/`pins:*` (/v5/pins, creatives).
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: refreshToken,
            }).toString(),
          }
        );
        if (!response.ok) {
          const errorBody = await readErrorBody(response);
          // basis: Pinterest OpenAPI v5.28.0 (vendored as src/generated/types.ts),
          // operation `oauth/token`: 401 "Authentication is required and has
          // either failed or not been provided", 403 "the server is refusing
          // action", 400/404, each with a `Pinterest.Lib.Error { code, message }`
          // body — not RFC 6749's `{ error }`, so the shared OAuth2 classifier
          // (which reads `error`) cannot apply. The status itself says what
          // failed: a rejected credential is Unauthorized (HTTP 401 with the
          // auth hint), not an InternalError that reads as a server fault.
          throw new McpError(
            mapHttpStatusToJsonRpc(response.status),
            `Pinterest token refresh failed: ${response.status} ${response.statusText}. ${errorBody.substring(0, 200)}`
          );
        }
        return (await response.json()) as {
          access_token?: string;
          expires_in?: number;
          refresh_token?: string;
        };
      },
    });
    this.initialRefreshToken = credentials.refreshToken;
  }

  get userId(): string {
    return this._userId;
  }

  get adAccountId(): string {
    return this._adAccountId;
  }

  get quotaUser(): string {
    return pinterestQuotaUser(this._userAccountId, this.initialRefreshToken);
  }

  async validate(): Promise<void> {
    // Force a token exchange to validate credentials
    const token = await this.getAccessToken();
    const user = await fetchPinterestUser(token, this.baseUrl);
    this._userId = user.username;
    this._userAccountId = user.id;
  }
}

/**
 * Parse Pinterest refresh token credentials from HTTP headers.
 * Expects X-Pinterest-App-Id, X-Pinterest-App-Secret, X-Pinterest-Refresh-Token headers.
 */
export function parsePinterestRefreshCredentialsFromHeaders(
  headers: Record<string, string | string[] | undefined>
): PinterestRefreshCredentials | undefined {
  const appId = extractHeader(headers, "x-pinterest-app-id");
  const appSecret = extractHeader(headers, "x-pinterest-app-secret");
  const refreshToken = extractHeader(headers, "x-pinterest-refresh-token");

  if (!appId || !appSecret || !refreshToken) {
    return undefined;
  }

  return { appId, appSecret, refreshToken };
}

/**
 * Parse Pinterest access token from HTTP headers.
 * Expects `Authorization: Bearer <token>` header.
 */
export function parsePinterestTokenFromHeaders(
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
 * The HTTP header that names the ad account in `pinterest-bearer` mode. The
 * transport's CORS allow-list and auth-error hint are built from this same
 * constant, so a browser preflight admits the header and a client following the
 * hint sends the header this adapter reads.
 */
export const PINTEREST_ADVERTISER_ID_HEADER = "X-Pinterest-Advertiser-Id";

/**
 * Extract Pinterest advertiser ID from HTTP headers.
 * Expects `X-Pinterest-Advertiser-Id: <id>` header.
 * Absent means the session is opened without an account (#447): the caller
 * can list the accounts its grant reaches, and only account-free tools run.
 */
export function getPinterestAdvertiserIdFromHeaders(
  headers: Record<string, string | string[] | undefined>
): string | undefined {
  const adAccountId =
    extractHeader(headers, PINTEREST_ADVERTISER_ID_HEADER.toLowerCase()) ??
    extractHeader(headers, PINTEREST_ADVERTISER_ID_HEADER);

  return adAccountId || undefined;
}

/**
 * Generate a fingerprint for a Pinterest access token + advertiser ID pair (for session binding).
 */
export function getPinterestCredentialFingerprint(
  accessToken: string,
  adAccountId: string
): string {
  return fingerprintCredentials(accessToken, adAccountId);
}

/**
 * Fingerprint the refresh-token flow (for session and principal binding). It
 * covers the app secret and the refresh token, not just the public app id:
 * see `fingerprintAppCredentials`.
 */
export function getPinterestRefreshCredentialFingerprint(
  credentials: PinterestRefreshCredentials,
  adAccountId: string
): string {
  return fingerprintAppCredentials(
    {
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      userGrant: credentials.refreshToken,
    },
    adAccountId
  );
}

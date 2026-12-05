// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * AmazonDsp Auth Adapters
 *
 * Two adapter implementations:
 * 1. AmazonDspAccessTokenAdapter — holds a pre-generated static access token.
 * 2. AmazonDspRefreshTokenAdapter — uses app credentials + refresh token to
 *    auto-refresh access tokens via Amazon LwA endpoint. Caching + single-flight
 *    refresh come from OAuth2RefreshAdapterBase in @cesteral/shared.
 *
 * Validates tokens by calling POST /adsApi/v1/query/advertiserAccounts
 * (the legacy GET /dsp/advertisers is deprecated, HTTP 404 from July 2027).
 * Token refresh uses POST https://api.amazon.com/auth/o2/token (form-encoded).
 * Token is passed via Authorization: Bearer <token> header.
 */

import {
  classifyOAuth2RefreshFailure,
  extractHeader,
  fetchWithTimeout,
  fingerprintAppCredentials,
  fingerprintCredentials,
  JsonRpcErrorCode,
  McpError,
  OAuth2RefreshAdapterBase,
} from "@cesteral/shared";
import {
  AMAZON_ADS_V1_ADVERTISER_ACCOUNTS_QUERY_PATH,
  AMAZON_ADS_V1_HEADERS,
} from "../services/amazon-dsp/amazon-dsp-v1-api-contract.js";

/**
 * `QueryAdvertiserAccount` 200 response, trimmed to what validation reads.
 */
interface AmazonDspAdvertiserAccountsResponse {
  advertiserAccounts?: Array<{ advertiserAccountId?: string; displayName?: string }>;
  nextToken?: string;
}

/**
 * Contract for AmazonDsp authentication adapters.
 */
export interface AmazonDspAuthAdapter {
  getAccessToken(): Promise<string>;
  validate(): Promise<void>;
  readonly userId: string;
  readonly profileId: string;
  readonly clientId: string;
}

/**
 * Validate an Amazon DSP access token against
 * POST /adsApi/v1/query/advertiserAccounts and return the first account's
 * display name (used as the user-id surrogate). Throws Unauthorized on any
 * non-2xx response. An empty list is a valid answer: the call defaults to
 * global accounts only, and a token that can see only non-global accounts
 * still authenticates.
 *
 * basis: QueryAdvertiserAccount (AdvertiserAccounts API 3.0, read 2026-11-13):
 * body `{ maxResults }` with maxResults 10..100, header `Amazon-Ads-ClientId`
 * required, no scope header, security scope `advertising::campaign_management`.
 */
async function fetchAmazonDspUserId(
  token: string,
  baseUrl: string,
  clientId: string
): Promise<string> {
  const response = await fetchWithTimeout(
    `${baseUrl}${AMAZON_ADS_V1_ADVERTISER_ACCOUNTS_QUERY_PATH}`,
    10_000,
    undefined,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(clientId && { [AMAZON_ADS_V1_HEADERS.clientId]: clientId }),
      },
      body: JSON.stringify({ maxResults: 10 }),
    }
  );

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    throw new McpError(
      JsonRpcErrorCode.Unauthorized,
      `AmazonDsp token validation HTTP error: ${response.status} ${response.statusText}. ${errorBody.substring(0, 200)}`
    );
  }

  const data = (await response.json()) as AmazonDspAdvertiserAccountsResponse;
  const first = data.advertiserAccounts?.[0];
  return first?.displayName ?? first?.advertiserAccountId ?? "unknown";
}

/**
 * Simple access token adapter — holds a pre-generated AmazonDsp access token.
 * Validates the token when requested by calling POST /adsApi/v1/query/advertiserAccounts.
 */
export class AmazonDspAccessTokenAdapter implements AmazonDspAuthAdapter {
  private _userId = "";

  constructor(
    private readonly accessToken: string,
    private readonly _profileId: string,
    private readonly baseUrl: string = "https://advertising-api.amazon.com",
    private readonly _clientId: string = ""
  ) {}

  get userId(): string {
    return this._userId;
  }

  get profileId(): string {
    return this._profileId;
  }

  get clientId(): string {
    return this._clientId;
  }

  async getAccessToken(): Promise<string> {
    return this.accessToken;
  }

  async validate(): Promise<void> {
    this._userId = await fetchAmazonDspUserId(this.accessToken, this.baseUrl, this._clientId);
  }
}

/**
 * AmazonDsp OAuth2 refresh token credentials.
 */
export interface AmazonDspRefreshCredentials {
  appId: string;
  appSecret: string;
  refreshToken: string;
}

/**
 * Refresh token adapter — uses app credentials + refresh token to obtain
 * and auto-refresh access tokens via Amazon LwA OAuth2 endpoint.
 */
export class AmazonDspRefreshTokenAdapter
  extends OAuth2RefreshAdapterBase<AmazonDspRefreshCredentials>
  implements AmazonDspAuthAdapter
{
  private _userId = "";

  constructor(
    credentials: AmazonDspRefreshCredentials,
    private readonly _profileId: string,
    private readonly baseUrl: string = "https://advertising-api.amazon.com"
  ) {
    super({
      platformName: "AmazonDsp",
      credentials,
      requestToken: async (refreshToken) => {
        const response = await fetchWithTimeout(
          "https://api.amazon.com/auth/o2/token",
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
          const errorBody = await response.text().catch(() => "");
          // LwA returns 400 {"error":"invalid_grant"} for an expired or revoked
          // refresh token — notably once a token passes Amazon's 365-day
          // lifetime (consent granted after 2026-07-30). That is Unauthorized
          // (the advertiser must re-consent), not InternalError.
          throw classifyOAuth2RefreshFailure(
            "AmazonDsp",
            response.status,
            response.statusText,
            errorBody
          );
        }
        return (await response.json()) as {
          access_token?: string;
          expires_in?: number;
          refresh_token?: string;
        };
      },
    });
  }

  get userId(): string {
    return this._userId;
  }

  get profileId(): string {
    return this._profileId;
  }

  get clientId(): string {
    return this.credentials.appId;
  }

  async validate(): Promise<void> {
    // Force a token exchange to validate credentials
    const token = await this.getAccessToken();
    this._userId = await fetchAmazonDspUserId(token, this.baseUrl, this.credentials.appId);
  }
}

/**
 * Parse AmazonDsp refresh token credentials from HTTP headers.
 * Expects X-AmazonDsp-App-Id, X-AmazonDsp-App-Secret, X-AmazonDsp-Refresh-Token headers.
 */
export function parseAmazonDspRefreshCredentialsFromHeaders(
  headers: Record<string, string | string[] | undefined>
): AmazonDspRefreshCredentials | undefined {
  const appId = extractHeader(headers, "x-amazondsp-app-id");
  const appSecret = extractHeader(headers, "x-amazondsp-app-secret");
  const refreshToken = extractHeader(headers, "x-amazondsp-refresh-token");

  if (!appId || !appSecret || !refreshToken) {
    return undefined;
  }

  return { appId, appSecret, refreshToken };
}

/**
 * Parse AmazonDsp access token from HTTP headers.
 * Expects `Authorization: Bearer <token>` header.
 */
export function parseAmazonDspTokenFromHeaders(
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
 * Extract Amazon DSP profile ID from HTTP headers.
 * Expects `Amazon-Advertising-API-Scope: <profileId>` header (real Amazon DSP header).
 */
export function getAmazonDspProfileIdFromHeaders(
  headers: Record<string, string | string[] | undefined>
): string {
  const profileId =
    extractHeader(headers, "amazon-advertising-api-scope") ??
    extractHeader(headers, "Amazon-Advertising-API-Scope");

  if (!profileId) {
    throw new McpError(
      JsonRpcErrorCode.InvalidRequest,
      "Missing required Amazon-Advertising-API-Scope header (DSP entity ID / profile ID). " +
        "Also ensure Amazon-Advertising-API-ClientId header is set."
    );
  }

  return profileId;
}

/**
 * Generate a fingerprint for a AmazonDsp access token + advertiser ID pair (for session binding).
 */
export function getAmazonDspCredentialFingerprint(accessToken: string, profileId: string): string {
  return fingerprintCredentials(accessToken, profileId);
}

/**
 * Fingerprint the refresh-token flow (for session and principal binding). It
 * covers the app secret and the refresh token, not just the public app id:
 * see `fingerprintAppCredentials`.
 */
export function getAmazonDspRefreshCredentialFingerprint(
  credentials: AmazonDspRefreshCredentials,
  profileId: string
): string {
  return fingerprintAppCredentials(
    {
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      userGrant: credentials.refreshToken,
    },
    profileId
  );
}

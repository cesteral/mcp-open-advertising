// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * LinkedIn Auth Adapters
 *
 * Two adapter implementations:
 * 1. LinkedInAccessTokenAdapter — holds a pre-generated static access token.
 * 2. LinkedInRefreshTokenAdapter — uses client credentials + refresh token to
 *    auto-refresh access tokens (60-day expiry). Caching + single-flight refresh
 *    come from OAuth2RefreshAdapterBase in @cesteral/shared.
 *
 * Validates tokens with GET /rest/adAccountUsers?q=authenticatedUser, a
 * Marketing API finder that needs only the r_ads scope every tool here needs.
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
  readErrorBody,
} from "@cesteral/shared";

/**
 * Contract for LinkedIn authentication adapters.
 */
export interface LinkedInAuthAdapter {
  getAccessToken(): Promise<string>;
  validate(): Promise<void>;
  /** The member's person URN (`urn:li:person:…`), set by validate(); empty when it has no ad account role. */
  readonly personId: string;
}

/**
 * Validate a LinkedIn access token and return the authenticated member's
 * person URN. Throws Unauthorized on any non-2xx response.
 *
 * The call is LinkedIn's "Find Ad Accounts by Authenticated User" finder
 * (Ad Account Users page): `GET /rest/adAccountUsers?q=authenticatedUser`
 * returns one `{ account, user, role }` row per ad account the token's member
 * holds a role on, `user` being that member's person URN. It replaces
 * `GET /v2/me`, the profile API, which no Marketing page documents and which
 * needs a profile scope a Marketing-only token may not carry (#210).
 *
 * A member with no ad account role gets 200 with no rows: the token is valid,
 * but there is no person URN to read, so `personId` stays empty.
 */
async function fetchLinkedInPersonId(
  token: string,
  baseUrl: string,
  apiVersion: string
): Promise<string> {
  const response = await fetchWithTimeout(
    `${baseUrl}/rest/adAccountUsers?q=authenticatedUser`,
    10_000,
    undefined,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "LinkedIn-Version": apiVersion,
        "X-Restli-Protocol-Version": "2.0.0",
      },
    }
  );

  if (!response.ok) {
    const errorBody = await readErrorBody(response);
    throw new McpError(
      JsonRpcErrorCode.Unauthorized,
      `LinkedIn token validation failed: ${response.status} ${response.statusText}. ${errorBody.substring(0, 200)}`
    );
  }

  const data = (await response.json()) as { elements?: Array<{ user?: string }> };
  return data.elements?.find((row) => typeof row.user === "string")?.user ?? "";
}

/**
 * Simple access token adapter — holds a pre-generated LinkedIn access token.
 * Validates the token when requested (see fetchLinkedInPersonId).
 */
export class LinkedInAccessTokenAdapter implements LinkedInAuthAdapter {
  private _personId = "";

  constructor(
    private readonly accessToken: string,
    private readonly baseUrl: string = "https://api.linkedin.com",
    // Deliberately NOT defaulted. A default here silently outlived
    // LINKEDIN_API_VERSION for a year (#206): the env var was honoured by
    // config, while any construction that omitted the argument kept sending a
    // sunset version. A missing version is now a type error.
    private readonly apiVersion: string
  ) {}

  get personId(): string {
    return this._personId;
  }

  async getAccessToken(): Promise<string> {
    return this.accessToken;
  }

  async validate(): Promise<void> {
    this._personId = await fetchLinkedInPersonId(this.accessToken, this.baseUrl, this.apiVersion);
  }
}

/**
 * LinkedIn OAuth2 refresh token credentials.
 */
export interface LinkedInRefreshCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

/**
 * Refresh token adapter — uses client credentials + refresh token to obtain
 * and auto-refresh access tokens via LinkedIn's OAuth2 endpoint.
 *
 * LinkedIn access tokens expire after 60 days. Caching + single-flight refresh
 * live in OAuth2RefreshAdapterBase; this subclass owns the LinkedIn-specific
 * token-exchange request and the validation call.
 */
export class LinkedInRefreshTokenAdapter
  extends OAuth2RefreshAdapterBase<{ appId: string; appSecret: string; refreshToken: string }>
  implements LinkedInAuthAdapter
{
  private _personId = "";

  constructor(
    credentials: LinkedInRefreshCredentials,
    private readonly baseUrl: string = "https://api.linkedin.com",
    /** Required — see the note on LinkedInAccessTokenAdapter's constructor. */
    private readonly apiVersion: string
  ) {
    super({
      platformName: "LinkedIn",
      credentials: {
        appId: credentials.clientId,
        appSecret: credentials.clientSecret,
        refreshToken: credentials.refreshToken,
      },
      requestToken: async (refreshToken) => {
        const params = new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: credentials.clientId,
          client_secret: credentials.clientSecret,
        });

        const response = await fetchWithTimeout(
          "https://www.linkedin.com/oauth/v2/accessToken",
          10_000,
          undefined,
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: params.toString(),
          }
        );

        if (!response.ok) {
          const errorBody = await readErrorBody(response);
          // An expired/revoked refresh token or bad client credentials come back
          // as an RFC 6749 §5.2 error (`invalid_grant`, `invalid_client`, …).
          // That is an auth failure the account owner must fix — Unauthorized
          // (HTTP 401 + authErrorHint), as on amazon-dsp and gads — not an
          // InternalError that reads as a server fault.
          throw classifyOAuth2RefreshFailure(
            "LinkedIn",
            response.status,
            response.statusText,
            errorBody
          );
        }

        const data = (await response.json()) as {
          access_token?: string;
          expires_in?: number;
          refresh_token?: string;
        };

        if (!data.access_token) {
          throw new McpError(
            JsonRpcErrorCode.InternalError,
            "LinkedIn token refresh returned no access_token"
          );
        }

        return data;
      },
    });
  }

  get personId(): string {
    return this._personId;
  }

  async validate(): Promise<void> {
    const token = await this.getAccessToken();
    this._personId = await fetchLinkedInPersonId(token, this.baseUrl, this.apiVersion);
  }
}

/**
 * Parse LinkedIn access token from HTTP headers.
 * Expects `Authorization: Bearer <token>` header.
 */
export function parseLinkedInTokenFromHeaders(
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
 * Parse LinkedIn refresh token credentials from HTTP headers.
 * Expects X-LinkedIn-Client-Id, X-LinkedIn-Client-Secret, X-LinkedIn-Refresh-Token headers.
 */
export function parseLinkedInRefreshCredentialsFromHeaders(
  headers: Record<string, string | string[] | undefined>
): LinkedInRefreshCredentials | undefined {
  const clientId = extractHeader(headers, "x-linkedin-client-id");
  const clientSecret = extractHeader(headers, "x-linkedin-client-secret");
  const refreshToken = extractHeader(headers, "x-linkedin-refresh-token");

  if (!clientId || !clientSecret || !refreshToken) {
    return undefined;
  }

  return { clientId, clientSecret, refreshToken };
}

/**
 * Generate a fingerprint for a LinkedIn access token (for session binding).
 */
export function getLinkedInCredentialFingerprint(accessToken: string): string {
  return fingerprintCredentials(accessToken);
}

/**
 * Fingerprint the refresh-token flow (for session and principal binding). It
 * covers the client secret and the refresh token, not just the public client
 * id: see `fingerprintAppCredentials`.
 */
export function getLinkedInRefreshCredentialFingerprint(
  credentials: LinkedInRefreshCredentials
): string {
  return fingerprintAppCredentials({
    appId: credentials.clientId,
    appSecret: credentials.clientSecret,
    userGrant: credentials.refreshToken,
  });
}

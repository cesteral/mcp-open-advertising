// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Google Ads Auth Adapter
 *
 * Handles authentication with the Google Ads API v26.
 * Uses OAuth2 refresh token flow to obtain access tokens.
 * Token endpoint: https://oauth2.googleapis.com/token
 *
 * Google Ads API requires three credentials per request:
 *  1. OAuth2 access token (via refresh token exchange)
 *  2. Developer token (static 22-char string, per company)
 *  3. Login customer ID (optional, for manager account access)
 *
 * Caching + single-flight refresh live in OAuth2RefreshAdapterBase; this
 * subclass owns the Google-specific exchange request and exposes the
 * developer-token / login-customer-id carrier fields.
 */

import {
  classifyOAuth2RefreshFailure,
  authSettingError,
  extractHeader,
  fetchWithTimeout,
  fingerprintCredentials,
  OAuth2RefreshAdapterBase,
  readErrorBody,
} from "@cesteral/shared";

/**
 * Google Ads credentials parsed from HTTP headers or environment variables.
 */
export interface GAdsCredentials {
  /** OAuth2 client ID */
  clientId: string;
  /** OAuth2 client secret */
  clientSecret: string;
  /** OAuth2 refresh token */
  refreshToken: string;
  /** Google Ads developer token (required for all API calls) */
  developerToken: string;
  /** Login customer ID for manager account access (optional, no dashes) */
  loginCustomerId?: string;
}

/**
 * Contract for Google Ads authentication adapters.
 */
export interface GAdsAuthAdapter {
  getAccessToken(): Promise<string>;
  validate(): Promise<void>;
  readonly developerToken: string;
  readonly loginCustomerId: string | undefined;
}

/**
 * Token exchange adapter that authenticates via Google's OAuth2 endpoint.
 * Caches tokens until they're within 60s of expiry.
 */
export class GAdsRefreshTokenAuthAdapter
  extends OAuth2RefreshAdapterBase<{ appId: string; appSecret: string; refreshToken: string }>
  implements GAdsAuthAdapter
{
  private static readonly TOKEN_URL = "https://oauth2.googleapis.com/token";
  private static readonly TOKEN_TIMEOUT_MS = 10_000;

  private readonly _developerToken: string;
  private readonly _loginCustomerId: string | undefined;

  constructor(credentials: GAdsCredentials) {
    super({
      platformName: "Google Ads",
      credentials: {
        appId: credentials.clientId,
        appSecret: credentials.clientSecret,
        refreshToken: credentials.refreshToken,
      },
      requestToken: async (refreshToken) => {
        const body = new URLSearchParams({
          client_id: credentials.clientId,
          client_secret: credentials.clientSecret,
          refresh_token: refreshToken,
          grant_type: "refresh_token",
        });

        const response = await fetchWithTimeout(
          GAdsRefreshTokenAuthAdapter.TOKEN_URL,
          GAdsRefreshTokenAuthAdapter.TOKEN_TIMEOUT_MS,
          undefined,
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: body.toString(),
          }
        );

        if (!response.ok) {
          const errorBody = await readErrorBody(response);
          // A dead grant (`invalid_grant` — refresh token expired/revoked —
          // `invalid_client`, `unauthorized_client`) becomes Unauthorized so
          // the transport answers 401 and the session is dropped; transient
          // endpoint failures stay InternalError. Same classifier as the
          // rest of the fleet's refresh-token adapters.
          throw classifyOAuth2RefreshFailure(
            "Google Ads",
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
    this._developerToken = credentials.developerToken;
    this._loginCustomerId = credentials.loginCustomerId;
  }

  get developerToken(): string {
    return this._developerToken;
  }

  get loginCustomerId(): string | undefined {
    return this._loginCustomerId;
  }

  async validate(): Promise<void> {
    await this.getAccessToken();
  }
}

/**
 * Parse Google Ads credentials from HTTP headers.
 * Expects:
 *   X-GAds-Developer-Token
 *   X-GAds-Client-Id
 *   X-GAds-Client-Secret
 *   X-GAds-Refresh-Token
 *   X-GAds-Login-Customer-Id (optional)
 */
export function parseGAdsCredentialsFromHeaders(
  headers: Record<string, string | string[] | undefined>
): GAdsCredentials {
  const developerToken = extractHeader(headers, "x-gads-developer-token");
  const clientId = extractHeader(headers, "x-gads-client-id");
  const clientSecret = extractHeader(headers, "x-gads-client-secret");
  const refreshToken = extractHeader(headers, "x-gads-refresh-token");
  const loginCustomerId = extractHeader(headers, "x-gads-login-customer-id");

  // Secrets first: a request without a credential is a 401. A missing
  // setting beside a present credential is a 400 (`authSettingError`, #445).
  if (!clientSecret) {
    throw new Error("Missing required header: X-GAds-Client-Secret");
  }

  if (!refreshToken) {
    throw new Error("Missing required header: X-GAds-Refresh-Token");
  }

  if (!developerToken) {
    throw authSettingError("Missing required header: X-GAds-Developer-Token");
  }

  if (!clientId) {
    throw authSettingError("Missing required header: X-GAds-Client-Id");
  }

  return { developerToken, clientId, clientSecret, refreshToken, loginCustomerId };
}

/**
 * Generate a fingerprint for Google Ads credentials (for session binding).
 *
 * The fingerprint MUST require proof-of-possession of the credential secret,
 * not merely knowledge of the public identifier — the same rule
 * `getCredentialFingerprint` in `@cesteral/shared` documents for Google
 * credentials generally.
 *
 * `clientId` arrives from the caller-supplied `X-GAds-Client-Id` header and is
 * a public OAuth client id by design. Hashing it alone made the fingerprint
 * reproducible by anyone who knows that id, so every tenant of one OAuth
 * application — an agency's single app fronting many advertiser accounts, for
 * instance — collided. That matters because `validateSessionReuse` prefers the
 * fingerprint precisely to skip the upstream auth call: on the session-reuse
 * path it is the ONLY credential proof, and the secret is never re-verified.
 * A caller who learned a victim's session id and shared the app therefore
 * passed the check and rode the victim's authenticated upstream client.
 *
 * Binding to `clientSecret` + `refreshToken` closes it: a caller without the
 * secret produces a different fingerprint and is rejected as a mismatch. The
 * public `clientId` is retained so the same secret under a different identity
 * still differs. All three are required by `parseGAdsCredentialsFromHeaders`,
 * so none of these can be undefined here.
 */
export function getGAdsCredentialFingerprint(credentials: GAdsCredentials): string {
  return fingerprintCredentials(
    credentials.clientId,
    credentials.clientSecret,
    credentials.refreshToken
  );
}

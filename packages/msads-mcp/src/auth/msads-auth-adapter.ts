// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  authSettingError,
  extractHeader,
  fetchWithTimeout,
  fingerprintCredentials,
  JsonRpcErrorCode,
  McpError,
  readErrorBody,
} from "@cesteral/shared";

/**
 * Contract for Microsoft Advertising authentication adapters.
 * Microsoft Ads requires 4 credentials per request:
 * - Authorization: Bearer <OAuth2 access token>
 * - DeveloperToken (per-app, not per-user)
 * - CustomerId (manager account ID)
 * - CustomerAccountId (ad account ID)
 */
export interface MsAdsAuthAdapter {
  getAccessToken(): Promise<string>;
  validate(): Promise<void>;
  readonly developerToken: string;
  readonly customerId: string;
  readonly accountId: string;
  readonly userId: string;
}

/**
 * GetUser response (Customer Management v13 `getuser.md`, Response JSON): the
 * user is nested as `User` (a `User` object whose `Id` is the user id) beside
 * `CustomerRoles`. There is no top-level `UserId` element.
 */
interface GetUserResponse {
  User?: { Id?: number | string | null; UserName?: string };
}

/**
 * Simple access token adapter — holds a pre-generated Microsoft Ads OAuth2 token
 * plus developer token and account identifiers.
 * Validates via the Customer Management user query JSON endpoint.
 */
export class MsAdsAccessTokenAdapter implements MsAdsAuthAdapter {
  private _userId = "";

  constructor(
    private readonly accessToken: string,
    public readonly developerToken: string,
    public readonly customerId: string,
    public readonly accountId: string,
    private readonly customerApiBaseUrl: string = "https://clientcenter.api.bingads.microsoft.com/CustomerManagement/v13"
  ) {}

  get userId(): string {
    return this._userId;
  }

  async getAccessToken(): Promise<string> {
    return this.accessToken;
  }

  async validate(): Promise<void> {
    const response = await fetchWithTimeout(
      `${this.customerApiBaseUrl}/User/Query`,
      10_000,
      undefined,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          DeveloperToken: this.developerToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ UserId: null }),
      }
    );

    if (!response.ok) {
      const errorBody = await readErrorBody(response);
      throw new McpError(
        JsonRpcErrorCode.Unauthorized,
        `Microsoft Ads token validation failed: ${response.status} ${response.statusText}`,
        { body: errorBody.substring(0, 200) }
      );
    }

    const data = (await response.json()) as GetUserResponse;
    this._userId = String(data.User?.Id ?? "unknown");
  }
}

/**
 * Parse Microsoft Ads access token from HTTP headers.
 * Expects `Authorization: Bearer <token>` header.
 */
export function parseMsAdsTokenFromHeaders(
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
 * Extract Microsoft Ads developer token from HTTP headers.
 */
export function getMsAdsDeveloperTokenFromHeaders(
  headers: Record<string, string | string[] | undefined>
): string {
  const token = extractHeader(headers, "x-msads-developer-token");
  if (!token) {
    throw authSettingError("Missing required X-MSAds-Developer-Token header");
  }
  return token;
}

/**
 * Extract Microsoft Ads customer ID from HTTP headers.
 */
export function getMsAdsCustomerIdFromHeaders(
  headers: Record<string, string | string[] | undefined>
): string {
  const id = extractHeader(headers, "x-msads-customer-id");
  if (!id) {
    throw authSettingError("Missing required X-MSAds-Customer-Id header");
  }
  return id;
}

/**
 * Extract Microsoft Ads account ID from HTTP headers.
 */
export function getMsAdsAccountIdFromHeaders(
  headers: Record<string, string | string[] | undefined>
): string | undefined {
  return extractHeader(headers, "x-msads-account-id") || undefined;
}

/**
 * Generate a fingerprint for session binding. The customer id is part of it:
 * a session opened without an account (#447) lists that customer's accounts,
 * so two customers on one token are two principals.
 */
export function getMsAdsCredentialFingerprint(
  accessToken: string,
  developerToken: string,
  customerId: string,
  accountId: string
): string {
  return fingerprintCredentials(accessToken, developerToken, customerId, accountId);
}

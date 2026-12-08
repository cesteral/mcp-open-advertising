// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { AuthStrategy, AuthResult } from "@cesteral/shared";
import {
  MsAdsAccessTokenAdapter,
  parseMsAdsTokenFromHeaders,
  getMsAdsDeveloperTokenFromHeaders,
  getMsAdsCustomerIdFromHeaders,
  getMsAdsAccountIdFromHeaders,
  getMsAdsCredentialFingerprint,
} from "./msads-auth-adapter.js";

/**
 * Microsoft Ads Bearer auth strategy.
 *
 * Extracts OAuth2 access token, developer token, customer ID, and account ID
 * from HTTP headers. Validates by calling the Customer Management user query via the adapter.
 *
 * Headers:
 * - Authorization: Bearer <access_token>
 * - X-MSAds-Developer-Token: <developer_token>
 * - X-MSAds-Customer-Id: <customer_id>
 * - X-MSAds-Account-Id: <account_id>
 *
 * Note: Intentionally implements AuthStrategy directly rather than extending BearerAuthStrategyBase.
 * MS Ads uses static access tokens (no OAuth2 refresh flow), so the token lifecycle management
 * in BearerAuthStrategyBase does not apply here. The adapter holds the token for the session lifetime.
 */
export class MsAdsBearerAuthStrategy implements AuthStrategy {
  constructor(private readonly customerApiBaseUrl?: string) {}

  async verify(headers: Record<string, string | string[] | undefined>): Promise<AuthResult> {
    const accessToken = parseMsAdsTokenFromHeaders(headers);
    const developerToken = getMsAdsDeveloperTokenFromHeaders(headers);
    const customerId = getMsAdsCustomerIdFromHeaders(headers);
    // Absent: a session for account-free tools only (#447). The customer id stays required.
    const accountId = getMsAdsAccountIdFromHeaders(headers) ?? "";

    const adapter = new MsAdsAccessTokenAdapter(
      accessToken,
      developerToken,
      customerId,
      accountId,
      this.customerApiBaseUrl
    );

    await adapter.validate();

    const fingerprint = getMsAdsCredentialFingerprint(
      accessToken,
      developerToken,
      customerId,
      accountId
    );

    return {
      authInfo: {
        clientId: adapter.userId,
        authType: "msads-bearer",
      },
      platformAuthAdapter: adapter,
      credentialFingerprint: fingerprint,
      ...(accountId === "" ? { accountUnbound: true } : {}),
    };
  }

  async getCredentialFingerprint(
    headers: Record<string, string | string[] | undefined>
  ): Promise<string | undefined> {
    try {
      const accessToken = parseMsAdsTokenFromHeaders(headers);
      const developerToken = getMsAdsDeveloperTokenFromHeaders(headers);
      const customerId = getMsAdsCustomerIdFromHeaders(headers);
      const accountId = getMsAdsAccountIdFromHeaders(headers) ?? "";
      return getMsAdsCredentialFingerprint(accessToken, developerToken, customerId, accountId);
    } catch {
      return undefined;
    }
  }
}

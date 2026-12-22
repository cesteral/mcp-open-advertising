// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * TikTok Bearer Auth Strategy
 *
 * Implements the shared AuthStrategy interface for TikTok Ads.
 * Supports two credential flows:
 * 1. Static Bearer token (Authorization header) — for pre-generated tokens,
 *    optionally with the app's X-TikTok-App-Id + X-TikTok-App-Secret, which
 *    `tiktok_list_advertisers` needs to list the advertisers the grant reaches
 *    (#447); both join the fingerprint
 * 2. Refresh token headers (X-TikTok-App-Id/Secret/Refresh-Token) — rejected
 *    with a clear Unauthorized error, because TikTok documents no refresh
 *    endpoint (see TIKTOK_REFRESH_UNSUPPORTED_MESSAGE in tiktok-auth-adapter).
 *
 * Uses the static token when refresh headers are not provided.
 *
 * TikTok-specific: also extracts X-TikTok-Advertiser-Id from headers, which is
 * required for every account-scoped call and included in the credential
 * fingerprint. Without it the session opens account-unbound (#447) and only the
 * account-listing tools run.
 */

import type { Logger } from "pino";
import { BearerAuthStrategyBase, type BearerAdapterResult } from "@cesteral/shared";
import {
  TikTokAccessTokenAdapter,
  TikTokRefreshTokenAdapter,
  parseTikTokTokenFromHeaders,
  parseTikTokAppCredentialsFromHeaders,
  parseTikTokRefreshCredentialsFromHeaders,
  getTikTokAdvertiserIdFromHeaders,
  getTikTokCredentialFingerprint,
  getTikTokRefreshCredentialFingerprint,
} from "./tiktok-auth-adapter.js";

export class TikTokBearerAuthStrategy extends BearerAuthStrategyBase {
  protected readonly authType = "tiktok-bearer";
  protected readonly platformName = "TikTok";

  constructor(
    private readonly baseUrl: string,
    logger?: Logger,
    private readonly apiVersion: string = "v1.3"
  ) {
    super(logger);
  }

  protected async resolveRefreshBranch(
    headers: Record<string, string | string[] | undefined>
  ): Promise<BearerAdapterResult | null> {
    const refreshCreds = parseTikTokRefreshCredentialsFromHeaders(headers);
    if (!refreshCreds) return null;

    const advertiserId = getTikTokAdvertiserIdFromHeaders(headers) ?? "";
    const adapter = new TikTokRefreshTokenAdapter(
      refreshCreds,
      advertiserId,
      this.baseUrl,
      this.apiVersion
    );
    await adapter.validate();

    return {
      adapter,
      fingerprint: getTikTokRefreshCredentialFingerprint(refreshCreds, advertiserId),
      userId: adapter.userId,
      authFlow: "refresh-token",
      // No account header: open the session for account-free tools only (#447).
      accountUnbound: advertiserId === "",
      logContext: { advertiserId },
    };
  }

  protected async resolveAccessBranch(
    headers: Record<string, string | string[] | undefined>
  ): Promise<BearerAdapterResult> {
    const token = parseTikTokTokenFromHeaders(headers);
    const appCredentials = parseTikTokAppCredentialsFromHeaders(headers);
    const advertiserId = getTikTokAdvertiserIdFromHeaders(headers) ?? "";
    const adapter = new TikTokAccessTokenAdapter(
      token,
      advertiserId,
      this.baseUrl,
      this.apiVersion,
      appCredentials
    );
    await adapter.validate();

    return {
      adapter,
      fingerprint: getTikTokCredentialFingerprint(token, advertiserId, appCredentials),
      userId: adapter.userId,
      authFlow: "static-token",
      // No account header: open the session for account-free tools only (#447).
      accountUnbound: advertiserId === "",
      logContext: { advertiserId },
    };
  }

  protected getRefreshFingerprint(
    headers: Record<string, string | string[] | undefined>
  ): string | undefined {
    const refreshCreds = parseTikTokRefreshCredentialsFromHeaders(headers);
    if (!refreshCreds) return undefined;
    const advertiserId = getTikTokAdvertiserIdFromHeaders(headers) ?? "";
    return getTikTokRefreshCredentialFingerprint(refreshCreds, advertiserId);
  }

  protected getTokenFingerprint(headers: Record<string, string | string[] | undefined>): string {
    const token = parseTikTokTokenFromHeaders(headers);
    const advertiserId = getTikTokAdvertiserIdFromHeaders(headers) ?? "";
    return getTikTokCredentialFingerprint(
      token,
      advertiserId,
      parseTikTokAppCredentialsFromHeaders(headers)
    );
  }
}

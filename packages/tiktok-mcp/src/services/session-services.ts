// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { TikTokAuthAdapter } from "../auth/tiktok-auth-adapter.js";
import type { RateLimiter } from "@cesteral/shared";
import { createSessionBoundReportCsvStore, SessionServiceStore } from "@cesteral/shared";
export { SessionServiceStore } from "@cesteral/shared";
import { TikTokHttpClient } from "./tiktok/tiktok-http-client.js";
import type { TikTokAppRateLimiter } from "./tiktok/app-quota/index.js";
import { TikTokService } from "./tiktok/tiktok-service.js";
import { TikTokReportingService } from "./tiktok/tiktok-reporting-service.js";
import { setApiVersion } from "../mcp-server/tools/utils/entity-mapping.js";

export interface SessionServices {
  tiktokService: TikTokService;
  tiktokReportingService: TikTokReportingService;
  /**
   * The advertiser id this session is bound to at authentication time. Used by
   * tool handlers to fail-fast (via `assertAccountScope`) when a caller-supplied
   * `advertiserId` names a different advertiser than the session is bound to.
   */
  boundAdvertiserId: string;
  /**
   * The session carries the app's id and secret, so `tiktok_list_advertisers`
   * can list every advertiser the token is authorized for.
   */
  canListAuthorizedAdvertisers: boolean;
}

export interface TikTokSessionConfig {
  baseUrl: string;
  reportPollIntervalMs: number;
  reportMaxPollAttempts: number;
  apiVersion: string;
}

export function createSessionServices(
  authAdapter: TikTokAuthAdapter,
  config: TikTokSessionConfig,
  logger: Logger,
  rateLimiter: RateLimiter,
  appRateLimiter?: TikTokAppRateLimiter
): SessionServices {
  // Ensure entity-mapping paths use the configured API version
  setApiVersion(config.apiVersion);

  const httpClient = new TikTokHttpClient(
    authAdapter,
    authAdapter.advertiserId,
    config.baseUrl,
    logger,
    config.apiVersion,
    appRateLimiter
  );
  const tiktokService = new TikTokService(rateLimiter, httpClient, logger, config.apiVersion);
  const tiktokReportingService = new TikTokReportingService(
    rateLimiter,
    httpClient,
    logger,
    config.reportPollIntervalMs,
    config.reportMaxPollAttempts,
    config.apiVersion
  );

  return {
    tiktokService,
    tiktokReportingService,
    boundAdvertiserId: authAdapter.advertiserId,
    canListAuthorizedAdvertisers: authAdapter.appCredentials !== undefined,
  };
}

export const sessionServiceStore = new SessionServiceStore<SessionServices>();

/**
 * Per-process store for raw report CSV bodies that `tiktok_download_report`
 * persists on demand (via `storeRawCsv: true`). Served through the
 * `report-csv://tiktok/{id}` MCP resource template. Entries expire after 30 minutes.
 */
export const reportCsvStore = createSessionBoundReportCsvStore({
  sessionServiceStore,
  spillPlatform: "tiktok",
});

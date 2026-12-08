// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { RateLimiter } from "@cesteral/shared";
import { createSessionBoundReportCsvStore, SessionServiceStore } from "@cesteral/shared";
import type { MsAdsAuthAdapter } from "../auth/msads-auth-adapter.js";
import { MsAdsHttpClient } from "./msads/msads-http-client.js";
import { MsAdsService } from "./msads/msads-service.js";
import { MsAdsReportingService } from "./msads/msads-reporting-service.js";

export interface SessionServices {
  msadsService: MsAdsService;
  msadsCustomerService: MsAdsService;
  msadsReportingService: MsAdsReportingService;
  /**
   * The account the `CustomerAccountId` header pinned for this session. Every
   * upstream request carries it, so a tool's own `accountId` argument may only
   * repeat it (see `assertMsAdsAccountScope`).
   */
  boundAccountId: string;
}

export interface MsAdsSessionConfig {
  campaignApiBaseUrl: string;
  reportingApiBaseUrl: string;
  customerApiBaseUrl: string;
  reportPollIntervalMs: number;
  reportMaxPollAttempts: number;
}

export const sessionServiceStore = new SessionServiceStore<SessionServices>();

/**
 * Per-process store for raw report CSV bodies that `msads_download_report`
 * persists on demand (via `storeRawCsv: true`). Served through the
 * `report-csv://msads/{id}` MCP resource template. Entries expire after 30 minutes.
 */
export const reportCsvStore = createSessionBoundReportCsvStore({
  sessionServiceStore,
  spillPlatform: "msads",
});

export function createSessionServices(
  authAdapter: MsAdsAuthAdapter,
  config: MsAdsSessionConfig,
  logger: Logger,
  rateLimiter: RateLimiter
): SessionServices {
  const campaignClient = new MsAdsHttpClient(authAdapter, config.campaignApiBaseUrl, logger);
  const reportingClient = new MsAdsHttpClient(authAdapter, config.reportingApiBaseUrl, logger);
  const customerClient = new MsAdsHttpClient(authAdapter, config.customerApiBaseUrl, logger);

  // The customer client lets the campaign service read the account currency
  // (GetAccount) for canonical budget snapshots.
  // The adapter is the quota scope: its userId (learned in validate()) and
  // customerId key the per-user and per-customer rate-limit buckets.
  const msadsService = new MsAdsService(rateLimiter, campaignClient, logger, authAdapter, {
    customerClient,
    accountId: authAdapter.accountId,
  });
  const msadsCustomerService = new MsAdsService(rateLimiter, customerClient, logger, authAdapter);
  const msadsReportingService = new MsAdsReportingService(
    rateLimiter,
    reportingClient,
    logger,
    authAdapter,
    config.reportMaxPollAttempts,
    // MSADS_REPORT_POLL_INTERVAL_MS was parsed and threaded through every
    // transport but never reached the service, which always polled at its 3 s
    // default (fleet review 2026-09, msads #22).
    config.reportPollIntervalMs
  );

  return {
    msadsService,
    msadsCustomerService,
    msadsReportingService,
    boundAccountId: authAdapter.accountId,
  };
}

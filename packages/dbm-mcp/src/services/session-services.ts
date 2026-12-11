// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Per-Session Service Factory & Store for DBM-MCP
 *
 * Each HTTP session gets its own BidManagerService instance backed by the
 * user-provided GoogleAuthAdapter. Services are created when the session
 * starts and cleaned up when it closes or times out.
 */

import { google } from "googleapis";
import type { Logger } from "pino";
import type { GoogleAuthAdapter, RateLimiter } from "@cesteral/shared";
import { SessionServiceStore } from "@cesteral/shared";
export { SessionServiceStore } from "@cesteral/shared";
import { BidManagerService } from "./bid-manager/BidManagerService.js";
import { DisplayVideoService } from "./display-video/DisplayVideoService.js";
import { createGoogleAuthFromAdapter } from "./bid-manager/auth-bridge.js";
import type { AppConfig } from "../config/index.js";

/**
 * All services scoped to a single session.
 */
export interface SessionServices {
  bidManagerService: BidManagerService;
  /** DV360 API reads for account discovery (partners, advertisers). */
  displayVideoService: DisplayVideoService;
}

/**
 * Create session-scoped services for a single authenticated session.
 */
export function createSessionServices(
  authAdapter: GoogleAuthAdapter,
  config: AppConfig,
  logger: Logger,
  rateLimiter: RateLimiter
): SessionServices {
  // Bridge GoogleAuthAdapter → googleapis OAuth2Client
  const googleAuth = createGoogleAuthFromAdapter(authAdapter);

  // Create Bid Manager API client (v2) using the bridged auth
  const bidManagerClient = google.doubleclickbidmanager({
    version: "v2",
    auth: googleAuth,
  });

  // Create BidManagerService with the pre-initialized client
  const bidManagerService = new BidManagerService(config, logger, bidManagerClient, rateLimiter);

  // DV360 API (v4) client on the same credential, for account listing only.
  const displayVideoClient = google.displayvideo({ version: "v4", auth: googleAuth });
  const displayVideoService = new DisplayVideoService(logger, displayVideoClient, rateLimiter);

  return {
    bidManagerService,
    displayVideoService,
  };
}

export const sessionServiceStore = new SessionServiceStore<SessionServices>();

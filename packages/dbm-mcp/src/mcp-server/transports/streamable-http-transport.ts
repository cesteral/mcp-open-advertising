// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Streamable HTTP Transport for DBM-MCP
 *
 * Implements MCP Specification 2025-11-25 Streamable HTTP Transport.
 * Uses the shared transport factory from @cesteral/shared.
 */

import type { Logger } from "pino";
import type { AppConfig } from "../../config/index.js";
import { createMcpServer } from "../server.js";
import {
  createAuthStrategy,
  type AuthMode,
  type GoogleAuthAdapter,
  type TransportFactoryConfig,
  buildServerCardExtras,
  createTransportEntrypoints,
  createSessionForAuthWithEnvFallback,
} from "@cesteral/shared";
import { sessionServiceStore } from "../../services/session-services.js";
import { buildSessionServices } from "../../services/session-wiring.js";
import { rateLimiter } from "../../utils/platform.js";
import { DBM_SCOPES } from "../../utils/stdio-credentials.js";

function buildPlatformConfig(config: AppConfig, logger: Logger): TransportFactoryConfig {
  return {
    authStrategy: createAuthStrategy(config.mcpAuthMode as AuthMode, {
      scopes: [...DBM_SCOPES],
      jwtSecret: config.mcpAuthSecretKey,
      logger,
    }),
    corsAllowHeaders: [
      "Content-Type",
      "Authorization",
      "Mcp-Session-Id",
      "MCP-Protocol-Version",
      "X-Cesteral-Decision-Token",
      "X-Cesteral-Google-Auth-Type",
      "X-Cesteral-Google-Credentials",
      "X-Cesteral-Google-Client-Id",
      "X-Cesteral-Google-Client-Secret",
      "X-Cesteral-Google-Refresh-Token",
    ],
    authErrorHint:
      config.mcpAuthMode === "google-headers"
        ? "Provide Google credentials via X-Cesteral-Google-Auth-Type and associated headers."
        : "Provide a valid Bearer token in the Authorization header.",
    sessionServiceStore,
    rateLimiter,
    // #201: dbm drives its own report-polling loop rather than the shared
    // `executeWithRetry`, so no retry policy can be observed from it. The card
    // publishes `retry: null` instead of the shared defaults it does not run.
    retryDescriptor: { usesSharedRetryLayer: false },
    // cesteral-governance-layer#3689: every dbm tool is read-only, so there is
    // no governed write whose duration to bound.
    writeDuration: {
      unboundedReason:
        "dbm-mcp exposes no write tool: all tools are read-only report and query reads, so no governed write can run on this server.",
    },
    createSessionForAuth: createSessionForAuthWithEnvFallback({
      sessionServiceStore,
      adapterFromAuth: (authResult) =>
        authResult.googleAuthAdapter as GoogleAuthAdapter | undefined,
      validateAuthAdapter: true,
      buildServices: buildSessionServices,
      credentialsRequiredMessage:
        "Google API credentials required for this server. Use MCP_AUTH_MODE=google-headers.",
    }),
    async createMcpServer(log, sessionId, gcsBucket) {
      return createMcpServer(log, sessionId, gcsBucket);
    },
    packageJsonPath: new URL("../../../package.json", import.meta.url).pathname,
    serverCard: buildServerCardExtras("dbm-mcp"),
  };
}

export const { createMcpHttpServer, startHttpServer } =
  createTransportEntrypoints<AppConfig>(buildPlatformConfig);

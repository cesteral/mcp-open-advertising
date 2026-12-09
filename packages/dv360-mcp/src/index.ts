#!/usr/bin/env node
// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { readFileSync } from "fs";

import { mcpConfig } from "./config/index.js";
import { createMcpServer } from "./mcp-server/server.js";
import { startHttpServer } from "./mcp-server/transports/streamable-http-transport.js";
import { initializeOpenTelemetry, otelLogMixin } from "@cesteral/shared";
import {
  createGoogleAuthAdapter,
  type ServiceAccountCredentials,
  detectTransportMode,
  createServerLogger,
  bootstrapMcpServer,
  createStdioSessionSetup,
} from "@cesteral/shared";
import { sessionServiceStore } from "./services/session-services.js";
import { buildSessionServices } from "./services/session-wiring.js";
import { DV360_SCOPE, selectStdioCredentials } from "./utils/stdio-credentials.js";
import { rateLimiter } from "./utils/platform.js";
import { allTools } from "./mcp-server/tools/definitions/index.js";

const transportMode = detectTransportMode();
const logger = createServerLogger("dv360-mcp", transportMode, otelLogMixin());

/** Stdio credentials come from env vars: a service account (file path or base64 JSON) or an OAuth2 user refresh token. */
const setupStdioCredentials = createStdioSessionSetup({
  sessionServiceStore,
  logger,
  buildEnvAdapter: () => {
    const selection = selectStdioCredentials(mcpConfig);

    if (selection.kind === "none") return undefined;

    if (selection.kind === "oauth2") {
      logger.info("Using OAuth2 user refresh token credentials (stdio mode)");
      return createGoogleAuthAdapter(selection.credentials, [DV360_SCOPE]);
    }

    let credentialsJson: string;
    if (selection.source === "file") {
      logger.info({ file: selection.file }, "Loading service account from file (stdio mode)");
      credentialsJson = readFileSync(selection.file, "utf-8");
    } else {
      credentialsJson = Buffer.from(selection.base64Json, "base64").toString();
    }

    let credentials: ServiceAccountCredentials;
    try {
      credentials = JSON.parse(credentialsJson) as ServiceAccountCredentials;
    } catch {
      throw new Error(
        "Failed to parse DV360 service account credentials — ensure the JSON in DV360_SERVICE_ACCOUNT_JSON (base64) or DV360_SERVICE_ACCOUNT_FILE is valid"
      );
    }
    return createGoogleAuthAdapter(credentials, [DV360_SCOPE]);
  },
  buildServices: (adapter) => buildSessionServices(mcpConfig, adapter, logger),
  missingCredentialsWarning:
    "No DV360 credentials found in env vars. For stdio mode set DV360_SERVICE_ACCOUNT_FILE or DV360_SERVICE_ACCOUNT_JSON, or DV360_CLIENT_ID, DV360_CLIENT_SECRET and DV360_REFRESH_TOKEN.",
});

bootstrapMcpServer({
  // Boot-time governance posture check + process-wide jti store (#166).
  tools: allTools,
  serviceName: "dv360-mcp",
  config: mcpConfig,
  logger,
  transportMode,
  initOtel: initializeOpenTelemetry,
  setupStdioSession: setupStdioCredentials,
  createMcpServer,
  startHttp: startHttpServer,
  onShutdown: () => rateLimiter.destroy(),
}).catch((err) => {
  logger.fatal({ err }, "Failed to start dv360-mcp");
  process.exit(1);
});

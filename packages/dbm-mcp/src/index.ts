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
import { DBM_SCOPES, selectStdioCredentials } from "./utils/stdio-credentials.js";
import { rateLimiter } from "./utils/platform.js";
import { allTools } from "./mcp-server/tools/definitions/index.js";

const transportMode = detectTransportMode();
const logger = createServerLogger("dbm-mcp", transportMode, otelLogMixin());

/** Stdio credentials come from env vars: a service account (file path or base64 JSON) or an OAuth2 user refresh token. */
const setupStdioCredentials = createStdioSessionSetup({
  sessionServiceStore,
  logger,
  buildEnvAdapter: () => {
    const selection = selectStdioCredentials(mcpConfig);

    if (selection.kind === "none") return undefined;

    if (selection.kind === "oauth2") {
      logger.info("Using OAuth2 user refresh token credentials (stdio mode)");
      return createGoogleAuthAdapter(selection.credentials, [...DBM_SCOPES]);
    }

    let credentialsJson: string;
    if (selection.source === "file") {
      logger.info({ file: selection.file }, "Loading service account from file (stdio mode)");
      credentialsJson = readFileSync(selection.file, "utf-8");
    } else {
      credentialsJson = Buffer.from(selection.base64Json, "base64").toString();
    }

    const credentials = JSON.parse(credentialsJson) as ServiceAccountCredentials;
    return createGoogleAuthAdapter(credentials, [...DBM_SCOPES]);
  },
  buildServices: (adapter) => buildSessionServices(mcpConfig, adapter, logger),
  missingCredentialsWarning:
    "No DBM credentials found in env vars. Set SERVICE_ACCOUNT_FILE or SERVICE_ACCOUNT_JSON, or DBM_CLIENT_ID, DBM_CLIENT_SECRET and DBM_REFRESH_TOKEN for stdio mode.",
});

bootstrapMcpServer({
  // Boot-time governance posture check + process-wide jti store (#166).
  tools: allTools,
  serviceName: "dbm-mcp",
  config: mcpConfig,
  logger,
  transportMode,
  initOtel: initializeOpenTelemetry,
  setupStdioSession: setupStdioCredentials,
  createMcpServer,
  startHttp: startHttpServer,
  onShutdown: () => rateLimiter.destroy(),
}).catch((err) => {
  logger.fatal({ err }, "Failed to start dbm-mcp");
  process.exit(1);
});

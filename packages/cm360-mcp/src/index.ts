#!/usr/bin/env node
// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { mcpConfig } from "./config/index.js";
import { createMcpServer } from "./mcp-server/server.js";
import { startHttpServer } from "./mcp-server/transports/streamable-http-transport.js";
import { initializeOpenTelemetry, otelLogMixin } from "@cesteral/shared";
import {
  detectTransportMode,
  createServerLogger,
  bootstrapMcpServer,
  createStdioSessionSetup,
} from "@cesteral/shared";
import { sessionServiceStore } from "./services/session-services.js";
import { buildSessionServices } from "./services/session-wiring.js";
import { buildStdioAdapter } from "./utils/stdio-credentials.js";
import { rateLimiter } from "./utils/platform.js";
import { allTools } from "./mcp-server/tools/definitions/index.js";

const transportMode = detectTransportMode();
const logger = createServerLogger("cm360-mcp", transportMode, otelLogMixin());

// The fingerprint of the credentials `buildEnvAdapter` loaded; keys the per-user rate limit.
let credentialFingerprint: string | undefined;

/** Stdio credentials come from env vars: a service account (file path or base64 JSON) or an OAuth2 user refresh token. */
const setupStdioCredentials = createStdioSessionSetup({
  sessionServiceStore,
  logger,
  buildEnvAdapter: () => {
    const built = buildStdioAdapter(mcpConfig, logger);
    credentialFingerprint = built?.fingerprint;
    return built?.adapter;
  },
  buildServices: (adapter) =>
    buildSessionServices(mcpConfig, adapter, logger, credentialFingerprint),
  missingCredentialsWarning:
    "No CM360 credentials found in env vars. Set CM360_SERVICE_ACCOUNT_FILE or CM360_SERVICE_ACCOUNT_JSON, or CM360_CLIENT_ID, CM360_CLIENT_SECRET and CM360_REFRESH_TOKEN for stdio mode.",
});

bootstrapMcpServer({
  // Boot-time governance posture check + process-wide jti store (#166).
  tools: allTools,
  serviceName: "cm360-mcp",
  config: mcpConfig,
  logger,
  transportMode,
  initOtel: initializeOpenTelemetry,
  setupStdioSession: setupStdioCredentials,
  createMcpServer,
  startHttp: startHttpServer,
  onShutdown: () => rateLimiter.destroy(),
}).catch((err) => {
  logger.fatal({ err }, "Failed to start cm360-mcp");
  process.exit(1);
});

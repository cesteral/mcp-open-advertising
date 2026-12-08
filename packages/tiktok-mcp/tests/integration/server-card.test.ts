// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describeServerCard } from "@cesteral/shared/testkit";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import { TIKTOK_RETRY_CONFIG } from "../../src/services/tiktok/tiktok-http-client.js";

describeServerCard({
  packageName: "tiktok-mcp",
  createServer: createMcpHttpServer,
  retryConfig: TIKTOK_RETRY_CONFIG,
  platformConfig: {
    port: 3007,
    tiktokApiBaseUrl: "https://business-api.tiktok.com",
    tiktokApiVersion: "v1.3",
  },
});

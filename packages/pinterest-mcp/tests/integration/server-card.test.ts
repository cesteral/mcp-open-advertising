// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describeServerCard } from "@cesteral/shared/testkit";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import { PINTEREST_RETRY_CONFIG } from "../../src/services/pinterest/pinterest-http-client.js";

describeServerCard({
  packageName: "pinterest-mcp",
  createServer: createMcpHttpServer,
  retryConfig: PINTEREST_RETRY_CONFIG,
  platformConfig: {
    port: 3011,
    pinterestApiBaseUrl: "https://api.pinterest.com",
    pinterestApiVersion: "v5",
  },
});

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describeServerCard } from "@cesteral/shared/testkit";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import { META_RETRY_CONFIG } from "../../src/services/meta/meta-graph-api-client.js";

describeServerCard({
  packageName: "meta-mcp",
  createServer: createMcpHttpServer,
  retryConfig: META_RETRY_CONFIG,
  platformConfig: {
    port: 3005,
    metaApiBaseUrl: "https://graph.facebook.com/v27.0",
    metaApiVersion: "v27.0",
  },
});

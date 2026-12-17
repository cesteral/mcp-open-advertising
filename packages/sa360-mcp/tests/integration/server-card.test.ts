// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describeServerCard } from "@cesteral/shared/testkit";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import { SA360_RETRY_CONFIG } from "../../src/services/sa360/sa360-http-client.js";

describeServerCard({
  packageName: "sa360-mcp",
  createServer: createMcpHttpServer,
  retryConfig: SA360_RETRY_CONFIG,
  platformConfig: {
    port: 3010,
    sa360ApiBaseUrl: "https://searchads360.googleapis.com/v0",
    sa360V2ApiBaseUrl: "https://www.googleapis.com/doubleclicksearch/v2",
  },
});

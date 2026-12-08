// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describeServerCard } from "@cesteral/shared/testkit";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import { AMAZON_DSP_RETRY_CONFIG } from "../../src/services/amazon-dsp/amazon-dsp-http-client.js";

describeServerCard({
  packageName: "amazon-dsp-mcp",
  createServer: createMcpHttpServer,
  retryConfig: AMAZON_DSP_RETRY_CONFIG,
  platformConfig: {
    port: 3012,
    amazonDspApiBaseUrl: "https://advertising-api.amazon.com",
    amazonDspApiVersion: "dsp",
  },
});

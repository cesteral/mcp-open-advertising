// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describeServerCard } from "@cesteral/shared/testkit";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";

describeServerCard({
  packageName: "dbm-mcp",
  createServer: createMcpHttpServer,
  noWriteTools: true,
  platformConfig: {
    port: 3001,
  },
});

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describeServerCard } from "@cesteral/shared/testkit";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import { {{ENV}}_RETRY_CONFIG } from "../../src/services/{{key}}/{{key}}-http-client.js";

describeServerCard({
  packageName: "{{package}}",
  createServer: createMcpHttpServer,
  retryConfig: {{ENV}}_RETRY_CONFIG,
  platformConfig: {
    port: {{port}},
    apiBaseUrl: "{{baseUrl}}",
  },
  // {{^writes}}
  noWriteTools: true,
  // {{/writes}}
  // {{#writes}}
  terminalTools: ["{{key}}_delete_entity"],
  // {{/writes}}
});

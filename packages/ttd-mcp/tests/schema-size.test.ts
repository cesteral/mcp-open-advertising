// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describeSchemaSizeGuard } from "@cesteral/shared/testkit";
import { allTools } from "../src/mcp-server/tools/index.js";

// 27 of this server's 45 tools state a `writeOutcome` (#422, #444), each adding
// the shared schema (about 1.6 KB) and its description to the tool's outputSchema,
// which took the aggregate over the 128 KB default (154.6 KB). Per-tool limits
// are unchanged.
describeSchemaSizeGuard(allTools, { totalOutputLimitBytes: 192 * 1024 });

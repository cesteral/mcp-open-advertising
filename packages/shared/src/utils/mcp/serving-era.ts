// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The protocol era a server instance is being built for (#241 item 6).
 *
 * The SDK builds one instance per era: `createMcpHandler` and `serveStdio` hand
 * their factory `ctx.era` (`"modern"` for 2026-07-28, `"legacy"` for 2025), and
 * an instance stays pinned to that era. What a server declares can therefore
 * differ per era. The fleet uses that for one thing: MCP Logging, deprecated in
 * 2026-07-28 (SEP-2577), is declared and sent on the 2025 era only.
 *
 * A server's `createMcpServer(logger, sessionId, gcsBucket)` is data-only and
 * knows nothing of eras, so the transport that knows the era (the HTTP
 * transport's `serveModern`, `serveStdioServer`) runs it inside
 * `runInServingEra`, and `createPlatformMcpServer` reads `currentServingEra()`.
 * Outside such a scope the era is `"legacy"`: the 2025 sessionful path, and
 * every caller that builds a server directly, keep today's behaviour.
 */

import { AsyncLocalStorage } from "node:async_hooks";

/** The SDK's `McpRequestContext["era"]`. */
export type McpServingEra = "legacy" | "modern";

const servingEra = new AsyncLocalStorage<McpServingEra>();

/** Runs `fn` (a server factory) with `era` as the era being built for. */
export function runInServingEra<T>(era: McpServingEra, fn: () => T): T {
  return servingEra.run(era, fn);
}

/** The era the enclosing `runInServingEra` names; `"legacy"` outside one. */
export function currentServingEra(): McpServingEra {
  return servingEra.getStore() ?? "legacy";
}

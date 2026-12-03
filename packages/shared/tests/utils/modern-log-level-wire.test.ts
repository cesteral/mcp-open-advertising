// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.

/**
 * #241 item 6 (SEP-2577): MCP Logging is deprecated in 2026-07-28, so a
 * modern request gets no `notifications/message` from the fleet at all, even
 * one that carries `_meta["io.modelcontextprotocol/logLevel"]`, and a modern
 * instance built by `createPlatformMcpServer` declares no `logging` capability.
 * The same events still reach Pino, the OTel tool span and the InteractionLogger.
 *
 * Driven through the SDK's own HTTP handler, the one place it serves the modern
 * era. The 2025 era is unchanged: its request-scoped notifications and
 * `logging/setLevel` filter are pinned by `related-request-wire.test.ts`.
 */

import { describe, it, expect } from "vitest";
import pino from "pino";
import { z } from "zod";
import {
  McpServer,
  ResourceTemplate,
  createMcpHandler,
  PROTOCOL_VERSION_META_KEY,
  CLIENT_INFO_META_KEY,
  CLIENT_CAPABILITIES_META_KEY,
  LOG_LEVEL_META_KEY,
} from "@modelcontextprotocol/server";
import { registerToolsFromDefinitions } from "../../src/utils/mcp/tool-handler-factory.js";
import { createPlatformMcpServer } from "../../src/utils/mcp/platform-server-factory.js";
import { runInServingEra } from "../../src/utils/mcp/serving-era.js";
import { extractZodShape } from "../../src/utils/mcp/zod-helpers.js";
import { NO_UNTRUSTED_CONTENT } from "../../src/utils/mcp/untrusted-content.js";
import type { ToolDefinitionForFactory } from "../../src/utils/mcp/tool-handler-factory.js";

const PROTOCOL = "2026-07-28";
const logger = pino({ level: "silent" });

const probeTool: ToolDefinitionForFactory = {
  name: "probe_log",
  description: "probe",
  inputSchema: z.object({}),
  untrustedContent: NO_UNTRUSTED_CONTENT,
  logic: async (_input, _context, sdkContext) => {
    // A tool's own log through the context goes the same way as the wrapper's.
    await sdkContext?.sendLoggingMessage?.({ level: "error", data: "from the tool" });
    return { ok: true };
  },
};

/**
 * A server that DOES declare `logging` (as one built outside the transports'
 * era scope would): the tool wrapper must still send nothing on a modern call.
 */
function buildServerWithLogging(): McpServer {
  const server = new McpServer(
    { name: "log-probe", version: "0.0.0" },
    { capabilities: { logging: {} } }
  );
  registerToolsFromDefinitions({
    server: server as never,
    tools: [probeTool],
    logger,
    transformSchema: (s) => extractZodShape(s),
    createRequestContext: ({ operation }) => ({
      requestId: "req-1",
      timestamp: new Date().toISOString(),
      operation,
    }),
  });
  return server;
}

/** The fleet's factory, run in the modern era as `serveModern` runs it. */
function buildFleetServer(): Promise<McpServer> {
  return runInServingEra("modern", () =>
    createPlatformMcpServer({
      sdk: { McpServer: McpServer as never, ResourceTemplate: ResourceTemplate as never },
      logger,
      // A registry package, for the server info; the tools are the probe's.
      packageName: "ttd-mcp",
      platform: "probe",
      version: "0.0.0",
      description: "probe",
      instructions: "probe",
      tools: [probeTool],
      resources: [],
      prompts: [],
      workflowIdByToolName: { probe_log: "mcp.execute.probe" },
      sessionServiceStore: { getAuthContext: () => undefined, delete: () => undefined },
    })
  ) as unknown as Promise<McpServer>;
}

/** One modern-era request; returns every JSON-RPC message sent back. */
async function postModern(
  build: () => McpServer | Promise<McpServer>,
  method: string,
  params: Record<string, unknown>,
  logLevel?: string
) {
  const handler = createMcpHandler(() => build());
  const res = await handler.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-method": method,
        ...(typeof params.name === "string" && { "mcp-name": params.name }),
        "mcp-protocol-version": PROTOCOL,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: PROTOCOL,
            [CLIENT_INFO_META_KEY]: { name: "c", version: "0.0.0" },
            [CLIENT_CAPABILITIES_META_KEY]: {},
            ...(logLevel && { [LOG_LEVEL_META_KEY]: logLevel }),
          },
        },
      }),
    })
  );
  const text = await res.text();
  const payloads = res.headers.get("content-type")?.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
    : [text];
  const messages = payloads.filter(Boolean).map((p) => JSON.parse(p) as Record<string, any>);
  return {
    messages,
    reply: messages.find((m) => m.id === 1),
    logs: messages.filter((m) => m.method === "notifications/message"),
  };
}

const callTool = (build: () => McpServer | Promise<McpServer>, logLevel?: string) =>
  postModern(build, "tools/call", { name: "probe_log", arguments: {} }, logLevel);

describe("no MCP Logging on 2026-07-28 requests (#241, SEP-2577)", () => {
  it("sends no notifications/message when the request has no logLevel", async () => {
    const { reply, logs } = await callTool(buildServerWithLogging);
    expect(reply?.result).toBeDefined();
    expect(logs).toEqual([]);
  });

  it("sends none even when the request asks for logLevel info", async () => {
    const { reply, logs } = await callTool(buildServerWithLogging, "info");
    expect(reply?.result).toBeDefined();
    expect(logs).toEqual([]);
  });

  it("a modern fleet instance declares no logging capability in server/discover", async () => {
    const { reply } = await postModern(buildFleetServer, "server/discover", {});
    expect(reply?.result?.capabilities).toBeDefined();
    expect(reply?.result?.capabilities).toHaveProperty("tools");
    expect(reply?.result?.capabilities).not.toHaveProperty("logging");
  });

  it("a modern fleet instance answers a tools/call with logLevel without any log", async () => {
    const { reply, logs } = await callTool(buildFleetServer, "debug");
    expect(reply?.result).toBeDefined();
    expect(reply?.result?.isError).not.toBe(true);
    expect(logs).toEqual([]);
  });
});

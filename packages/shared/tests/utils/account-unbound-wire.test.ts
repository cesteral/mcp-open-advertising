// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * #447 on the wire: a session opened without an ad account answers an
 * account-scoped tool with an MCP tool error (`isError: true`) whose text is
 * JSON carrying `error.data.reason: "account_not_selected"`, on both protocol
 * eras, while an account-free tool runs. The governance app reads that reason.
 *
 * Driven through the real transport and `registerToolsFromDefinitions`, with
 * the auth context resolved from the same store the transport writes.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import pino from "pino";
import { z } from "zod";

vi.mock("../../src/utils/observability/telemetry.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/utils/observability/telemetry.js")>();
  return {
    ...actual,
    withToolSpan: vi.fn().mockImplementation((_name, _input, fn) => fn({})),
  };
});

import {
  McpServer,
  PROTOCOL_VERSION_META_KEY,
  CLIENT_INFO_META_KEY,
  CLIENT_CAPABILITIES_META_KEY,
} from "@modelcontextprotocol/server";
import {
  createMcpHttpTransport,
  type TransportFactoryConfig,
  type TransportFactoryAppConfig,
} from "../../src/utils/transport/mcp-http-transport-factory.js";
import { SessionServiceStore } from "../../src/utils/transport/session-store.js";
import {
  registerToolsFromDefinitions,
  type ToolDefinitionForFactory,
} from "../../src/utils/mcp/tool-handler-factory.js";
import { extractZodShape } from "../../src/utils/mcp/zod-helpers.js";
import type { AuthStrategy, AuthResult } from "../../src/auth/auth-strategy.js";

const MODERN = "2026-07-28";
const LEGACY = "2025-06-18";

/** `x-fake-cred` is the credential; `x-fake-account` binds the session to an account. */
const authStrategy: AuthStrategy = {
  async verify(headers): Promise<AuthResult> {
    const cred = headers["x-fake-cred"];
    if (!cred) throw new Error("no credentials");
    const account = headers["x-fake-account"];
    return {
      authInfo: { clientId: String(cred), authType: "fake" },
      credentialFingerprint: `fp-${cred}-${account ?? ""}`,
      ...(account ? {} : { accountUnbound: true }),
    };
  },
  async getCredentialFingerprint(headers) {
    const cred = headers["x-fake-cred"];
    return cred ? `fp-${cred}-${headers["x-fake-account"] ?? ""}` : undefined;
  },
};

const tools: ToolDefinitionForFactory[] = [
  {
    name: "probe_list_accounts",
    description: "Lists the accounts a grant reaches",
    inputSchema: z.object({}),
    accountFree: true,
    logic: async () => ({ accounts: ["a1", "a2"] }),
  },
  {
    name: "probe_list_campaigns",
    description: "Lists one account's campaigns",
    inputSchema: z.object({}),
    logic: async () => ({ campaigns: [] }),
  },
];

function makeHarness() {
  const store = new SessionServiceStore<{ svc: string }>(100);
  const platformConfig: TransportFactoryConfig = {
    authStrategy,
    corsAllowHeaders: ["Content-Type", "X-Fake-Cred", "X-Fake-Account"],
    authErrorHint: "provide X-Fake-Cred",
    sessionServiceStore: store as unknown as TransportFactoryConfig["sessionServiceStore"],
    createSessionForAuth: (async (authResult: AuthResult, key: string) => {
      store.set(key, { svc: authResult.authInfo.clientId }, authResult.credentialFingerprint);
      return { services: {} };
    }) as unknown as TransportFactoryConfig["createSessionForAuth"],
    createMcpServer: (async (_log: unknown, key: string) => {
      const server = new McpServer({ name: "probe", version: "0.0.0" });
      registerToolsFromDefinitions({
        server: server as never,
        tools,
        logger: pino({ level: "silent" }),
        sessionId: key,
        transformSchema: (s) => extractZodShape(s),
        createRequestContext: ({ operation }) => ({
          requestId: "req-1",
          timestamp: new Date().toISOString(),
          operation,
        }),
        authContextResolver: () => store.getAuthContext(key),
      });
      return server;
    }) as unknown as TransportFactoryConfig["createMcpServer"],
    packageJsonPath: "nonexistent-package.json",
  };
  const config: TransportFactoryAppConfig = {
    serviceName: "probe-mcp",
    nodeEnv: "test",
    port: 0,
    host: "127.0.0.1",
    mcpAuthMode: "fake",
    mcpStatefulSessionTimeoutMs: 60_000,
  };
  return createMcpHttpTransport(config, pino({ level: "silent" }), platformConfig);
}

async function readJsonRpc(res: Response): Promise<Record<string, any>> {
  const text = await res.text();
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(data[data.length - 1]!);
  }
  return JSON.parse(text);
}

const BASE_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

/** One tools/call on the 2026-07-28 era: no session, the envelope in `_meta`. */
async function modernCall(
  app: { request: (p: string, i?: RequestInit) => Promise<Response> },
  name: string,
  headers: Record<string, string>
) {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      ...BASE_HEADERS,
      "mcp-protocol-version": MODERN,
      "mcp-method": "tools/call",
      "mcp-name": name,
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name,
        arguments: {},
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: MODERN,
          [CLIENT_INFO_META_KEY]: { name: "c", version: "0.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });
  expect(res.status).toBe(200);
  return (await readJsonRpc(res)).result;
}

/** initialize, then one tools/call on the session, on the 2025 era. */
async function legacyCall(
  app: { request: (p: string, i?: RequestInit) => Promise<Response> },
  name: string,
  headers: Record<string, string>
) {
  const init = await app.request("/mcp", {
    method: "POST",
    headers: { ...BASE_HEADERS, "mcp-protocol-version": LEGACY, ...headers },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: LEGACY,
        capabilities: {},
        clientInfo: { name: "legacy", version: "0.0.0" },
      },
    }),
  });
  expect(init.status).toBe(200);
  const sid = init.headers.get("mcp-session-id")!;
  const sessionHeaders = {
    ...BASE_HEADERS,
    "mcp-protocol-version": LEGACY,
    "mcp-session-id": sid,
    ...headers,
  };
  await app.request("/mcp", {
    method: "POST",
    headers: sessionHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  const res = await app.request("/mcp", {
    method: "POST",
    headers: sessionHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: {} },
    }),
  });
  expect(res.status).toBe(200);
  return (await readJsonRpc(res)).result;
}

describe.each([
  ["2026-07-28", modernCall],
  ["2025", legacyCall],
])("account-unbound session on the %s era (#447)", (_era, call) => {
  let active: ReturnType<typeof makeHarness> | undefined;
  afterEach(async () => {
    await active?.shutdown();
    active = undefined;
  });

  it("runs the account-free listing tool", async () => {
    active = makeHarness();
    const result = await call(active.app, "probe_list_accounts", { "x-fake-cred": "alice" });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain("a2");
  });

  it("answers an account-scoped tool with isError and reason account_not_selected", async () => {
    active = makeHarness();
    const result = await call(active.app, "probe_list_campaigns", { "x-fake-cred": "alice" });
    // The refusal is a tool result, not a JSON-RPC error: a client reads the
    // reason from the JSON in the first text block.
    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe("text");
    expect(JSON.parse(result.content[0].text)).toEqual({
      error: expect.stringContaining("probe_list_campaigns needs an ad account"),
      code: -32600,
      data: { reason: "account_not_selected", accountFreeTools: ["probe_list_accounts"] },
    });
  });

  it("runs the same tool once the session names an account", async () => {
    active = makeHarness();
    const result = await call(active.app, "probe_list_campaigns", {
      "x-fake-cred": "alice",
      "x-fake-account": "a1",
    });
    expect(result.isError).toBeFalsy();
  });
});

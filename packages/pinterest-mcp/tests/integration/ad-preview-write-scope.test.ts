// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * `pinterest_get_ad_preview` is a write at the MCP boundary (#493). Pinterest
 * previews through `POST /v5/ad_accounts/{id}/ad_previews`, which creates a
 * preview page and which Pinterest classes `ads_write` (openapi 5.32.0,
 * `ad_previews/create`, `x-ratelimit-category: ads_write`). The `/mcp` scope
 * gate reads `readOnlyHint`, so a token scoped to `mcp:read` must be stopped
 * with 403 `insufficient_scope` before the tool runs, and so before any
 * request reaches Pinterest.
 */

import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import { getAdPreviewTool } from "../../src/mcp-server/tools/definitions/get-ad-preview.tool.js";

const SECRET = "test-secret-for-the-scope-gate-0123456789";
const PROTO = "2025-11-25";

const logger: any = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
};
logger.child.mockReturnValue(logger);

const config: any = {
  serviceName: "pinterest-mcp",
  port: 3011,
  host: "127.0.0.1",
  nodeEnv: "test",
  mcpStatefulSessionTimeoutMs: 60_000,
  mcpAuthMode: "jwt",
  mcpAuthSecretKey: SECRET,
  mcpAllowedOrigins: "*",
  pinterestApiBaseUrl: "https://api.pinterest.com",
  pinterestApiVersion: "v5",
  pinterestAccessToken: "placeholder-access-token",
  pinterestAdAccountId: "1234567890",
};

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/** An HS256 token in the shape `verifyJwt` accepts, with a `scope` claim. */
function jwt(scope: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({
      sub: "scope-test",
      scope,
      iat: now,
      exp: now + 600,
      iss: process.env.JWT_ISSUER || "cesteral-mcp",
      aud: process.env.MCP_RESOURCE_URI || "cesteral-services",
    })
  );
  const sig = b64url(createHmac("sha256", SECRET).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}

const post = (app: any, token: string, body: unknown, sessionId?: string): Promise<Response> =>
  app.request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTO,
      authorization: `Bearer ${token}`,
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify(body),
  });

const callPreview = (id: number) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: {
    name: "pinterest_get_ad_preview",
    arguments: { adAccountId: "1234567890", adId: "1600123456789" },
  },
});

describe("pinterest_get_ad_preview needs mcp:write (#493)", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  let server: ReturnType<typeof createMcpHttpServer> | undefined;

  beforeEach(() => {
    fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(async () => {
    await server?.shutdown();
    server = undefined;
    vi.unstubAllGlobals();
  });

  it("is annotated as an additive write", () => {
    expect(getAdPreviewTool.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
  });

  it("refuses a read-scoped token with 403 before any request reaches Pinterest", async () => {
    server = createMcpHttpServer(config, logger);
    const { app } = server;

    // A read-scoped token opens its session (initialize needs no tool scope);
    // building the session's server registers every tool's required scope.
    const token = jwt("mcp:read");
    const init = await post(app, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTO,
        capabilities: {},
        clientInfo: { name: "scope-test", version: "1" },
      },
    });
    expect(init.status).toBe(200);
    const sessionId = init.headers.get("mcp-session-id") ?? undefined;
    expect(sessionId).toBeTruthy();
    fetchSpy.mockClear();

    const res = await post(app, token, callPreview(2), sessionId);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "insufficient_scope", scope: "mcp:write" });
    expect(res.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

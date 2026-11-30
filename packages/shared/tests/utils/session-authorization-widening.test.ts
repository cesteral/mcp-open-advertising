// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Scope step-up on a held session (#246, SEP-2350). A client that gets 403
 * `insufficient_scope` re-authorizes and retries on the same `Mcp-Session-Id`,
 * so a session takes a new token that only adds permissions for the same
 * principal. A token that removes any permission, or names anyone else, is still
 * refused (security review H-4: narrowed permissions must take effect).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import * as jose from "jose";
import pino from "pino";
import {
  createMcpHttpTransport,
  type TransportFactoryConfig,
} from "../../src/utils/transport/mcp-http-transport-factory.js";
import { validateSessionReuse } from "../../src/utils/transport/mcp-transport-helpers.js";
import { SessionServiceStore } from "../../src/utils/transport/session-store.js";
import { registerToolScopes } from "../../src/auth/tool-scopes.js";
import {
  createAuthStrategy,
  type AuthResult,
  type AuthStrategy,
} from "../../src/auth/auth-strategy.js";

const SECRET = "widening-test-secret-of-at-least-32-chars";

interface Claims {
  sub?: string;
  scope?: string;
  allowed_advertisers?: string[];
}

function sign({ sub = "alice", ...claims }: Claims): Promise<string> {
  return new jose.SignJWT({ sub, ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setIssuer("cesteral-mcp")
    .setAudience("cesteral-services")
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(SECRET));
}

describe("a held jwt session offered a different token", () => {
  let shutdown: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await shutdown?.();
    shutdown = undefined;
  });

  /** The real transport and jwt strategy; only the MCP server behind them is a stub. */
  async function openSession(claims: Claims) {
    registerToolScopes([
      { name: "widen_get_entity", annotations: { readOnlyHint: true } },
      { name: "widen_update_entity", annotations: { readOnlyHint: false } },
    ]);
    const logs: Array<Record<string, unknown>> = [];
    const logger = pino({ level: "info" }, { write: (line) => logs.push(JSON.parse(line)) });
    const store = new SessionServiceStore<object>(10);
    const transport = createMcpHttpTransport(
      {
        serviceName: "widen-mcp",
        nodeEnv: "test",
        port: 0,
        host: "127.0.0.1",
        mcpAuthMode: "jwt",
        mcpStatefulSessionTimeoutMs: 60_000,
      },
      logger,
      {
        authStrategy: createAuthStrategy("jwt", { jwtSecret: SECRET }),
        corsAllowHeaders: [],
        authErrorHint: "send a token",
        sessionServiceStore: store as unknown as TransportFactoryConfig["sessionServiceStore"],
        createSessionForAuth: async (auth, id) => {
          store.set(id, {}, auth.credentialFingerprint);
          return { services: {} };
        },
        createMcpServer: async () => ({
          connect: async (t) => {
            t.onmessage = (message) => {
              const id = (message as { id?: number | string }).id;
              if (id !== undefined) void t.send({ jsonrpc: "2.0", id, result: {} });
            };
          },
          close: async () => {},
        }),
        packageJsonPath: "nonexistent-package.json",
      }
    );
    shutdown = transport.shutdown;

    const call = async (as: Claims, tool: string, sessionId?: string) =>
      transport.app.request("/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
          authorization: `Bearer ${await sign(as)}`,
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: tool, arguments: {} },
        }),
      });

    const opened = await call(claims, "widen_get_entity");
    expect(opened.status).toBe(200);
    const sessionId = opened.headers.get("mcp-session-id")!;
    return {
      logs,
      context: () => store.getAuthContext(sessionId)!,
      read: (as: Claims) => call(as, "widen_get_entity", sessionId),
      write: (as: Claims) => call(as, "widen_update_entity", sessionId),
    };
  }

  const reader = { scope: "mcp:read" };
  const writer = { scope: "mcp:write" };

  it("serves the retry on the same session after a step-up to mcp:write", async () => {
    const session = await openSession(reader);
    expect((await session.write(reader)).status).toBe(403);

    expect((await session.write(writer)).status).toBe(200);
    expect(session.context().authInfo.scopes).toEqual(["mcp:write"]);
  });

  it("binds the session to the new token, so the narrower one is then refused", async () => {
    const session = await openSession(reader);
    expect((await session.write(writer)).status).toBe(200);

    const old = await session.read(reader);
    expect(old.status).toBe(401);
    expect(old.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("records the widening in the audit log without the full fingerprints", async () => {
    const session = await openSession(reader);
    const before = session.context().credentialFingerprint!;
    await session.write(writer);

    const entry = session.logs.find((l) => l.event === "session_authorization_widened")!;
    expect(entry.component).toBe("audit");
    expect(JSON.stringify(entry)).not.toContain(before);
    expect(JSON.stringify(entry)).not.toContain(session.context().credentialFingerprint);
  });

  it.each<[string, Claims, Claims]>([
    ["adds an advertiser", { allowed_advertisers: ["1"] }, { allowed_advertisers: ["2", "1"] }],
    ["lifts the advertiser limit", { allowed_advertisers: ["1"] }, {}],
    ["drops the scope claim, which means unrestricted", reader, {}],
  ])("takes a token that %s", async (_what, first, next) => {
    const session = await openSession(first);

    expect((await session.read(next)).status).toBe(200);
    expect(session.context().allowedAdvertisers).toEqual(next.allowed_advertisers);
  });

  it.each<[string, Claims, Claims]>([
    ["drops a scope", writer, reader],
    ["names another subject", reader, { ...writer, sub: "mallory" }],
    ["adds a scope claim to an unrestricted session", {}, writer],
    ["removes an advertiser", { allowed_advertisers: ["1", "2"] }, { allowed_advertisers: ["1"] }],
    ["swaps advertisers", { allowed_advertisers: ["1"] }, { allowed_advertisers: ["2"] }],
    ["adds an advertiser limit", {}, { allowed_advertisers: ["1"] }],
    [
      "adds a scope but removes an advertiser",
      { ...reader, allowed_advertisers: ["1", "2"] },
      { ...writer, allowed_advertisers: ["1"] },
    ],
  ])("refuses a token that %s, and keeps its permissions", async (_what, first, next) => {
    const session = await openSession(first);
    const before = session.context();

    expect((await session.read(next)).status).toBe(401);
    expect(session.context()).toEqual(before);
    expect((await session.read(first)).status).toBe(200);
  });
});

describe("validateSessionReuse with a changed credential", () => {
  afterEach(() => vi.useRealTimers());

  const result = (
    fingerprint: string,
    scopes: string[],
    authInfo: Partial<AuthResult["authInfo"]> = {}
  ): AuthResult => ({
    authInfo: { clientId: "alice", subject: "alice", authType: "oauth", scopes, ...authInfo },
    credentialFingerprint: fingerprint,
  });

  /** A strategy whose request presents `next`; `verify` can be made to disagree. */
  const strategy = (next: AuthResult, verify = async () => next): AuthStrategy => ({
    verify: vi.fn(verify),
    getCredentialFingerprint: async () => next.credentialFingerprint,
  });

  const held = (previous: AuthResult) => {
    const store = new SessionServiceStore<object>();
    store.set("s1", {}, previous.credentialFingerprint);
    store.setAuthContext("s1", previous);
    return store;
  };

  it.each<[string, string[], string[], boolean]>([
    ["grants a first scope", [], ["mcp:read"], true],
    ["replaces read with write, which implies it", ["mcp:read"], ["mcp:write"], true],
    ["keeps other scopes and adds one", ["openid", "mcp:read"], ["openid", "mcp:write"], true],
    ["removes every scope", ["mcp:read"], [], false],
    ["steps write down to read", ["mcp:write"], ["mcp:read"], false],
    ["drops an unrelated scope", ["openid", "mcp:read"], ["mcp:write"], false],
  ])("oauth: a token that %s", async (_what, before, after, accepted) => {
    const store = held(result("fp-old", before));
    const next = result("fp-new", after);

    const reuse = await validateSessionReuse(strategy(next), store, {}, "s1");

    expect(reuse.valid).toBe(accepted);
    expect(store.getFingerprint("s1")).toBe(accepted ? "fp-new" : "fp-old");
    expect(store.getAuthContext("s1")?.authInfo.scopes).toEqual(accepted ? after : before);
  });

  it.each<[string, Partial<AuthResult["authInfo"]>, Partial<AuthResult["authInfo"]>]>([
    ["another auth type", {}, { authType: "jwt" }],
    ["another client", {}, { clientId: "other-client" }],
    ["a missing subject", { subject: undefined }, { subject: undefined }],
    ["an auth type without scopes of ours", { authType: "custom" }, { authType: "custom" }],
  ])("refuses a changed credential with %s", async (_what, before, after) => {
    const store = held(result("fp-old", ["mcp:read"], before));

    const reuse = await validateSessionReuse(
      strategy(result("fp-new", ["mcp:write"], after)),
      store,
      {},
      "s1"
    );

    expect(reuse.valid).toBe(false);
    expect(store.getFingerprint("s1")).toBe("fp-old");
  });

  it("restarts the revalidation window, having just verified the new token", async () => {
    vi.useFakeTimers();
    const store = held(result("fp-old", ["mcp:read"]));
    vi.advanceTimersByTime(60_000);
    const next = result("fp-new", ["mcp:write"]);

    const reuse = await validateSessionReuse(strategy(next), store, {}, "s1");

    expect(reuse).toMatchObject({ valid: true, widened: true, authResult: next });
    expect(store.getValidatedAt("s1")).toBe(Date.now());
  });

  it("refuses when full verification of the new token fails", async () => {
    const store = held(result("fp-old", ["mcp:read"]));
    const failing = strategy(result("fp-new", ["mcp:write"]), async () => {
      throw new Error("revoked upstream");
    });

    const reuse = await validateSessionReuse(failing, store, {}, "s1");

    expect(reuse.valid).toBe(false);
    expect(store.getFingerprint("s1")).toBe("fp-old");
  });

  it("refuses when verification does not confirm the fingerprint presented", async () => {
    const store = held(result("fp-old", ["mcp:read"]));
    const disagreeing = strategy(result("fp-new", ["mcp:write"]), async () =>
      result("fp-else", ["mcp:write"])
    );

    expect((await validateSessionReuse(disagreeing, store, {}, "s1")).valid).toBe(false);
    expect(store.getFingerprint("s1")).toBe("fp-old");
  });

  it("refuses when the session holds no permissions to compare against", async () => {
    const store = new SessionServiceStore<object>();
    store.set("s1", {}, "fp-old");

    const reuse = await validateSessionReuse(
      strategy(result("fp-new", ["mcp:write"])),
      store,
      {},
      "s1"
    );

    expect(reuse.valid).toBe(false);
  });
});

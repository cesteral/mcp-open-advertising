// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import {
  ALLOWLIST_UNENFORCEABLE_TOOLS,
  ALLOWLIST_UNENFORCEABLE_WITH_ARGUMENT,
} from "../src/utils/mcp/assert-account-scope.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../src/utils/observability/request-context.js";
import { registerToolsFromDefinitions } from "../src/utils/mcp/tool-handler-factory.js";
import type { Logger } from "pino";

function inContext<T>(allowedAccounts: string[] | undefined, fn: () => T): T {
  const ctx = createRequestContext("test");
  ctx.allowedAccounts = allowedAccounts;
  return runWithRequestContext(ctx, fn);
}

const logic = vi.fn().mockResolvedValue({ ok: true });

function setup() {
  const handlers = new Map<string, (args: unknown) => Promise<unknown>>();
  const child = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const logger = { ...child, child: vi.fn().mockReturnValue(child) } as unknown as Logger;
  registerToolsFromDefinitions({
    server: {
      server: { elicitInput: vi.fn() },
      sendLoggingMessage: vi.fn(),
      registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<unknown>) => {
        handlers.set(n, h);
      },
    },
    tools: [
      // Declares no account key, like the raw GraphQL tools.
      {
        name: "ttd_graphql_query",
        description: "d",
        inputSchema: z.object({ q: z.string() }),
        logic,
      },
      { name: "ttd_list_report_schedules", description: "d", inputSchema: z.object({}), logic },
      { name: "plain_tool", description: "d", inputSchema: z.object({ q: z.string() }), logic },
      {
        name: "declared_tool",
        description: "d",
        inputSchema: z.object({ advertiserId: z.string(), partnerId: z.string().optional() }),
        logic,
      },
    ],
    logger,
    sessionId: "s",
    transformSchema: (s: unknown) => s,
    createRequestContext: ({ operation }: { operation: string }) => ({
      requestId: "r",
      timestamp: new Date().toISOString(),
      operation,
    }),
  } as never);
  return (name: string, args: unknown) =>
    (handlers.get(name) as (a: unknown) => Promise<unknown>)(args) as Promise<{
      isError?: boolean;
    }>;
}

describe("tools the allowlist cannot be enforced on", () => {
  it("names the six TTD tools", () => {
    expect([...ALLOWLIST_UNENFORCEABLE_TOOLS].sort()).toEqual([
      "ttd_bulk_manage_bid_lists",
      "ttd_graphql_mutation_bulk",
      "ttd_graphql_query",
      "ttd_graphql_query_bulk",
      "ttd_list_report_schedules",
      "ttd_manage_bid_list",
    ]);
  });

  it.each([
    ["no account argument", { q: "{ x }" }],
    ["an allowed account argument", { q: "{ x }", advertiserId: "adv111" }],
    ["an account argument outside the list", { q: "{ x }", advertiserId: "adv222" }],
  ])("is refused under an allowlist with %s, and the logic never runs", async (_n, args) => {
    logic.mockClear();
    const call = setup();
    const res = await inContext(["adv111"], () => call("ttd_graphql_query", args));
    expect(res.isError).toBe(true);
    expect(logic).not.toHaveBeenCalled();
  });

  it("a tool with no declared input is refused under an allowlist too", async () => {
    logic.mockClear();
    const call = setup();
    const res = await inContext(["adv111"], () => call("ttd_list_report_schedules", {}));
    expect(res.isError).toBe(true);
    expect(logic).not.toHaveBeenCalled();
  });

  it("names the argument that makes ttd_manage_seed unavailable", () => {
    expect(ALLOWLIST_UNENFORCEABLE_WITH_ARGUMENT).toEqual({ ttd_manage_seed: "seedId" });
  });

  it("runs as before when the connection carries no allowlist", async () => {
    logic.mockClear();
    const call = setup();
    const res = await inContext(undefined, () => call("ttd_graphql_query", { q: "{ x }" }));
    expect(res.isError).toBeFalsy();
    expect(logic).toHaveBeenCalledOnce();
  });
});

describe("an account argument the tool does not declare", () => {
  it("is refused under an allowlist", async () => {
    logic.mockClear();
    const call = setup();
    const res = await inContext(["adv111"], () =>
      call("plain_tool", { q: "x", advertiserId: "adv222" })
    );
    expect(res.isError).toBe(true);
    expect(logic).not.toHaveBeenCalled();
  });

  it("is refused whichever account it names", async () => {
    logic.mockClear();
    const call = setup();
    const res = await inContext(["adv111"], () =>
      call("plain_tool", { q: "x", advertiserId: "adv111" })
    );
    expect(res.isError).toBe(true);
  });

  it("is accepted when no allowlist is present", async () => {
    logic.mockClear();
    const call = setup();
    const res = await inContext(undefined, () =>
      call("plain_tool", { q: "x", advertiserId: "adv222" })
    );
    expect(res.isError).toBeFalsy();
  });

  it("a declared argument on the allowlist still runs", async () => {
    logic.mockClear();
    const call = setup();
    const res = await inContext(["adv111"], () =>
      call("declared_tool", { advertiserId: "adv111" })
    );
    expect(res.isError).toBeFalsy();
  });

  it("an undeclared partnerId is not an account argument and is not refused", async () => {
    logic.mockClear();
    const call = setup();
    const res = await inContext(["adv111"], () => call("plain_tool", { q: "x", partnerId: "p1" }));
    expect(res.isError).toBeFalsy();
  });
});

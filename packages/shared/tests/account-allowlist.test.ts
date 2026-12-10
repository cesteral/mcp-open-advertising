// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  assertAccountScope,
  assertMultiAccountReadAllowed,
  parseAllowedAccountsHeader,
} from "../src/utils/mcp/assert-account-scope.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../src/utils/observability/request-context.js";
import { writeOutcomeOf } from "../src/utils/mcp/write-outcome.js";
import { registerToolsFromDefinitions } from "../src/utils/mcp/tool-handler-factory.js";
import type { Logger } from "pino";

function inContext<T>(allowedAccounts: string[] | undefined, fn: () => T): T {
  const ctx = createRequestContext("test");
  ctx.allowedAccounts = allowedAccounts;
  return runWithRequestContext(ctx, fn);
}

describe("parseAllowedAccountsHeader", () => {
  it("is undefined when the header is absent", () => {
    expect(parseAllowedAccountsHeader(undefined)).toBeUndefined();
    expect(parseAllowedAccountsHeader(null)).toBeUndefined();
  });
  it("splits and trims a comma-separated list", () => {
    expect(parseAllowedAccountsHeader("111, act_222 ,urn:li:sponsoredAccount:3")).toEqual([
      "111",
      "act_222",
      "urn:li:sponsoredAccount:3",
    ]);
  });
  it("fails closed (empty list) when the header is empty or malformed", () => {
    expect(parseAllowedAccountsHeader("")).toEqual([]);
    expect(parseAllowedAccountsHeader("  ")).toEqual([]);
    expect(parseAllowedAccountsHeader(",")).toEqual([]);
    expect(parseAllowedAccountsHeader("111,,222")).toEqual([]);
    expect(parseAllowedAccountsHeader("111;drop table")).toEqual([]);
  });
});

describe("assertAccountScope with the allowlist", () => {
  it("allows any account when the header is absent", () => {
    expect(() =>
      inContext(undefined, () => assertAccountScope("A", "A", "advertiserId"))
    ).not.toThrow();
    expect(() => assertAccountScope("A", "A", "advertiserId")).not.toThrow();
  });
  it("allows an account on the list, across id spellings", () => {
    expect(() =>
      inContext(["act_123"], () => assertAccountScope("123", "123", "adAccountId"))
    ).not.toThrow();
  });
  it("refuses a declared account outside the list, as a refusal", () => {
    let caught: unknown;
    try {
      inContext(["999"], () => assertAccountScope("A", "A", "advertiserId"));
    } catch (e) {
      caught = e;
    }
    expect((caught as Error).message).toContain("advertiserId 'A'");
    expect(writeOutcomeOf(caught)?.state).toBe("refused");
  });
  it("tests the bound account when the call names none", () => {
    expect(() =>
      inContext(["999"], () => assertAccountScope(undefined, "A", "profileId"))
    ).toThrow();
    expect(() =>
      inContext(["A"], () => assertAccountScope(undefined, "A", "profileId"))
    ).not.toThrow();
  });
  it("refuses everything when the list is empty", () => {
    expect(() => inContext([], () => assertAccountScope(undefined, "A", "profileId"))).toThrow(
      /empty or malformed/
    );
  });
  it("marks a mismatch with the bound account as a refusal", () => {
    let caught: unknown;
    try {
      assertAccountScope("B", "A", "accountId");
    } catch (e) {
      caught = e;
    }
    expect(writeOutcomeOf(caught)?.state).toBe("refused");
  });
});

describe("tool handler factory with the allowlist", () => {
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
        {
          name: "t_named",
          description: "d",
          inputSchema: z.object({ advertiserId: z.string() }),
          logic,
        },
        { name: "t_unnamed", description: "d", inputSchema: z.object({}), logic },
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
      handlers.get(name)!(args) as Promise<{ isError?: boolean }>;
  }

  it("absent header: the call runs", async () => {
    logic.mockClear();
    const call = setup();
    const res = await inContext(undefined, () => call("t_named", { advertiserId: "A" }));
    expect(res.isError).toBeFalsy();
    expect(logic).toHaveBeenCalledOnce();
  });
  it("account outside the list: refused, logic never runs", async () => {
    logic.mockClear();
    const call = setup();
    const res = await inContext(["B"], () => call("t_named", { advertiserId: "A" }));
    expect(res.isError).toBe(true);
    expect(logic).not.toHaveBeenCalled();
  });
  it("account on the list: the call runs", async () => {
    logic.mockClear();
    const call = setup();
    const res = await inContext(["A"], () => call("t_named", { advertiserId: "A" }));
    expect(res.isError).toBeFalsy();
  });
  it("empty header: every call is refused, even one naming no account", async () => {
    logic.mockClear();
    const call = setup();
    const res = await inContext([], () => call("t_unnamed", {}));
    expect(res.isError).toBe(true);
    expect(logic).not.toHaveBeenCalled();
  });
});

describe("account-listing tools", () => {
  it("stay exempt from the allowlist, even when the header is empty", async () => {
    // Re-uses the factory harness above through a fresh registration.
    const logicFn = vi.fn().mockResolvedValue({ ok: true });
    const handlers = new Map<string, (a: unknown) => Promise<unknown>>();
    const child = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    registerToolsFromDefinitions({
      server: {
        server: { elicitInput: vi.fn() },
        sendLoggingMessage: vi.fn(),
        registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<unknown>) => {
          handlers.set(n, h);
        },
      },
      tools: [
        {
          name: "msads_list_accounts",
          description: "d",
          inputSchema: z.object({}),
          logic: logicFn,
        },
      ],
      logger: { ...child, child: vi.fn().mockReturnValue(child) } as unknown as Logger,
      sessionId: "s",
      transformSchema: (s: unknown) => s,
      createRequestContext: ({ operation }: { operation: string }) => ({
        requestId: "r",
        timestamp: new Date().toISOString(),
        operation,
      }),
    } as never);
    const res = (await inContext([], () => handlers.get("msads_list_accounts")!({}))) as {
      isError?: boolean;
    };
    expect(res.isError).toBeFalsy();
    expect(logicFn).toHaveBeenCalledOnce();
  });
});

describe("transport wiring", () => {
  it("the HTTP transport parses the header into the request context", () => {
    const src = readFileSync(
      new URL("../src/utils/transport/mcp-http-transport-factory.ts", import.meta.url),
      "utf8"
    );
    expect(src).toMatch(/reqCtx\.allowedAccounts\s*=\s*parseAllowedAccountsHeader\(/);
  });
});

describe("assertMultiAccountReadAllowed", () => {
  it("refuses a multi-account read when an allowlist is present, even an empty one", () => {
    expect(() => inContext(["111"], () => assertMultiAccountReadAllowed("Listing x"))).toThrow(
      /restricted to specific accounts/
    );
    expect(() => inContext([], () => assertMultiAccountReadAllowed("Listing x"))).toThrow();
  });
  it("does nothing without an allowlist", () => {
    expect(() =>
      inContext(undefined, () => assertMultiAccountReadAllowed("Listing x"))
    ).not.toThrow();
    expect(() => assertMultiAccountReadAllowed("Listing x")).not.toThrow();
  });
});

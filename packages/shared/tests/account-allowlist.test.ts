// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  ACCOUNT_SELECTION_DECLARATION,
  ALLOWED_ACCOUNTS_IN_META,
  ALLOWED_ACCOUNTS_META_KEY,
  assertAccountScope,
  assertMultiAccountReadAllowed,
  headerDefersToMeta,
  parseAllowedAccountsHeader,
  parseAllowedAccountsMeta,
  resolveAllowedAccounts,
} from "../src/utils/mcp/assert-account-scope.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../src/utils/observability/request-context.js";
import { writeOutcomeOf } from "../src/utils/mcp/write-outcome.js";
import { registerToolsFromDefinitions } from "../src/utils/mcp/tool-handler-factory.js";
import type { Logger } from "pino";

function inContext<T>(allowedAccounts: string[] | undefined, fn: () => T, deferToMeta = false): T {
  const ctx = createRequestContext("test");
  ctx.allowedAccounts = allowedAccounts;
  if (deferToMeta) ctx.allowedAccountsDeferToMeta = true;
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
    return (name: string, args: unknown, meta?: Record<string, unknown>) =>
      (handlers.get(name) as (a: unknown, c?: unknown) => Promise<unknown>)(
        args,
        meta ? { mcpReq: { _meta: meta } } : undefined
      ) as Promise<{ isError?: boolean }>;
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

describe("tool handler factory with the _meta allowlist (#505)", () => {
  const logic = vi.fn().mockResolvedValue({ ok: true });
  function setup() {
    const handlers = new Map<string, (args: unknown, ctx?: unknown) => Promise<unknown>>();
    const child = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const logger = { ...child, child: vi.fn().mockReturnValue(child) } as unknown as Logger;
    registerToolsFromDefinitions({
      server: {
        server: { elicitInput: vi.fn() },
        sendLoggingMessage: vi.fn(),
        registerTool: (
          n: string,
          _c: unknown,
          h: (a: unknown, ctx?: unknown) => Promise<unknown>
        ) => {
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
        { name: "meta_list_ad_accounts", description: "d", inputSchema: z.object({}), logic },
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
    return (name: string, args: unknown, list?: unknown) =>
      handlers.get(name)!(
        args,
        list === undefined
          ? undefined
          : { mcpReq: { _meta: { [ALLOWED_ACCOUNTS_META_KEY]: list } } }
      ) as Promise<{ isError?: boolean }>;
  }

  it("_meta alone narrows an unrestricted request", async () => {
    logic.mockClear();
    const call = setup();
    expect(
      (await inContext(undefined, () => call("t_named", { advertiserId: "A" }, ["B"]))).isError
    ).toBe(true);
    expect(
      (await inContext(undefined, () => call("t_named", { advertiserId: "B" }, ["B"]))).isError
    ).toBeFalsy();
    expect(logic).toHaveBeenCalledOnce();
  });
  it("header and _meta intersect: an account on only one of them is refused", async () => {
    logic.mockClear();
    const call = setup();
    const both = await inContext(["act_1", "2"], () =>
      call("t_named", { advertiserId: "1" }, ["1", "3"])
    );
    expect(both.isError).toBeFalsy();
    const headerOnly = await inContext(["1", "2"], () =>
      call("t_named", { advertiserId: "2" }, ["1", "3"])
    );
    expect(headerOnly.isError).toBe(true);
    const metaOnly = await inContext(["1", "2"], () =>
      call("t_named", { advertiserId: "3" }, ["1", "3"])
    );
    expect(metaOnly.isError).toBe(true);
    expect(logic).toHaveBeenCalledOnce();
  });
  it("a _meta list cannot widen an empty header", async () => {
    logic.mockClear();
    const call = setup();
    const res = await inContext([], () => call("t_named", { advertiserId: "A" }, ["A"]));
    expect(res.isError).toBe(true);
    expect(logic).not.toHaveBeenCalled();
  });
  it("a malformed _meta list refuses every call", async () => {
    logic.mockClear();
    const call = setup();
    for (const bad of ["A", [], [""], ["A", 1], ["A;drop"], null, { A: true }]) {
      const res = await inContext(undefined, () => call("t_named", { advertiserId: "A" }, bad));
      expect(res.isError, JSON.stringify(bad)).toBe(true);
    }
    expect(logic).not.toHaveBeenCalled();
  });
  it("header '@meta' takes the _meta list, and refuses everything without one", async () => {
    logic.mockClear();
    const call = setup();
    const withList = await inContext(
      parseAllowedAccountsHeader(ALLOWED_ACCOUNTS_IN_META),
      () => call("t_named", { advertiserId: "A" }, ["A"]),
      true
    );
    expect(withList.isError).toBeFalsy();
    const without = await inContext(
      parseAllowedAccountsHeader(ALLOWED_ACCOUNTS_IN_META),
      () => call("t_named", { advertiserId: "A" }),
      true
    );
    expect(without.isError).toBe(true);
    expect(logic).toHaveBeenCalledOnce();
  });
  it("one call's _meta list does not carry over to the next call", async () => {
    logic.mockClear();
    const call = setup();
    await inContext(undefined, () => call("t_named", { advertiserId: "A" }, ["B"]));
    const next = await inContext(undefined, () => call("t_named", { advertiserId: "A" }));
    expect(next.isError).toBeFalsy();
    expect(logic).toHaveBeenCalledOnce();
  });
  it("listing tools stay exempt from a _meta list", async () => {
    logic.mockClear();
    const call = setup();
    const res = await inContext(undefined, () => call("meta_list_ad_accounts", {}, []));
    expect(res.isError).toBeFalsy();
  });
  it("the session-bound account is checked against the effective list", () => {
    expect(() =>
      inContext(
        resolveAllowedAccounts({ header: ["A", "B"], headerDefersToMeta: false, meta: ["B"] }),
        () => assertAccountScope(undefined, "A", "advertiserId")
      )
    ).toThrow(/not among/);
  });
});

describe("_meta allowlist parsing and resolution", () => {
  it("parseAllowedAccountsMeta: absent key is undefined, a valid list is kept whole", () => {
    expect(parseAllowedAccountsMeta(undefined)).toBeUndefined();
    expect(parseAllowedAccountsMeta({ other: 1 })).toBeUndefined();
    const big = Array.from({ length: 5000 }, (_, i) => `act_${100000 + i}`);
    expect(parseAllowedAccountsMeta({ [ALLOWED_ACCOUNTS_META_KEY]: big })).toHaveLength(5000);
    expect(
      parseAllowedAccountsMeta({
        [ALLOWED_ACCOUNTS_META_KEY]: [" 1 ", "urn:li:sponsoredAccount:2"],
      })
    ).toEqual(["1", "urn:li:sponsoredAccount:2"]);
  });
  it("parseAllowedAccountsMeta: anything malformed is refuse-all", () => {
    for (const bad of ["1,2", [], [""], [1], ["ok", "-x"], ["@meta"]]) {
      expect(parseAllowedAccountsMeta({ [ALLOWED_ACCOUNTS_META_KEY]: bad })).toEqual([]);
    }
  });
  it("the '@meta' header is refuse-all to a connector that does not know it", () => {
    expect(parseAllowedAccountsHeader(ALLOWED_ACCOUNTS_IN_META)).toEqual([]);
    expect(headerDefersToMeta(ALLOWED_ACCOUNTS_IN_META)).toBe(true);
    expect(headerDefersToMeta(" @meta ")).toBe(true);
    expect(headerDefersToMeta("@meta,1")).toBe(false);
    expect(headerDefersToMeta(undefined)).toBe(false);
  });
  it("resolveAllowedAccounts: either source only narrows", () => {
    const r = (header: string[] | undefined, meta: string[] | undefined, defer = false) =>
      resolveAllowedAccounts({ header, meta, headerDefersToMeta: defer });
    expect(r(undefined, undefined)).toBeUndefined();
    expect(r(["1"], undefined)).toEqual(["1"]);
    expect(r(undefined, ["1"])).toEqual(["1"]);
    expect(r(["act_1", "2"], ["1"])).toEqual(["act_1"]);
    expect(r(["1"], ["2"])).toEqual([]);
    expect(r([], ["1"])).toEqual([]);
    expect(r(["1"], [])).toEqual([]);
    expect(r([], undefined, true)).toEqual([]);
    expect(r([], ["1"], true)).toEqual(["1"]);
  });
  it("the card declaration names the same key, header and sentinel", () => {
    expect(ACCOUNT_SELECTION_DECLARATION).toEqual({
      version: 1,
      header: "X-Cesteral-Allowed-Accounts",
      metaKey: "cesteral/allowedAccounts",
      headerValueForMetaOnly: "@meta",
      combine: "intersection",
    });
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
    expect(src).toMatch(/reqCtx\.allowedAccountsDeferToMeta\s*=\s*headerDefersToMeta\(/);
    expect(src).toMatch(/account_selection:\s*ACCOUNT_SELECTION_DECLARATION/);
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

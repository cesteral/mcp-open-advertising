// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect, vi } from "vitest";
import {
  ALLOWLIST_UNENFORCEABLE_TOOLS,
  ALLOWLIST_UNENFORCEABLE_WITH_ARGUMENT,
  createRequestContext,
  registerToolsFromDefinitions,
  runWithRequestContext,
} from "@cesteral/shared";
import type { Logger } from "pino";
import { allTools } from "../../src/mcp-server/tools/definitions/index.js";

const byName = new Map(allTools.map((t) => [t.name, t]));

function inAllowlist<T>(allowed: string[] | undefined, fn: () => T): T {
  const ctx = createRequestContext("test");
  ctx.allowedAccounts = allowed;
  return runWithRequestContext(ctx, fn);
}

/** The real tool definitions, with the logic replaced so nothing is sent. */
function setup(logic: ReturnType<typeof vi.fn>) {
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
    tools: allTools.map((t) => ({ ...t, logic })),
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

describe("tools that cannot be tied to one account", () => {
  it("are all real ttd tools, and declare no advertiserId", () => {
    for (const name of ALLOWLIST_UNENFORCEABLE_TOOLS) {
      const tool = byName.get(name);
      expect(tool, name).toBeDefined();
      expect(Object.keys((tool!.inputSchema as { shape: object }).shape)).not.toContain(
        "advertiserId"
      );
    }
    for (const name of Object.keys(ALLOWLIST_UNENFORCEABLE_WITH_ARGUMENT)) {
      expect(byName.has(name), name).toBe(true);
    }
  });

  it("each is refused under an allowlist before the logic runs, whatever it is given", async () => {
    const logic = vi.fn().mockResolvedValue({ ok: true });
    const call = setup(logic);
    for (const name of ALLOWLIST_UNENFORCEABLE_TOOLS) {
      for (const extra of [{}, { advertiserId: "adv111" }, { advertiserId: "adv222" }]) {
        const res = await inAllowlist(["adv111"], () => call(name, extra));
        expect(res.isError, `${name} ${JSON.stringify(extra)}`).toBe(true);
      }
    }
    expect(logic).not.toHaveBeenCalled();
  });

  it("ttd_manage_seed with a seedId is refused under an allowlist, create is not", async () => {
    const logic = vi.fn().mockResolvedValue({ ok: true });
    const call = setup(logic);
    const withSeed = await inAllowlist(["adv111"], () =>
      call("ttd_manage_seed", { operation: "get", seedId: "seed1", advertiserId: "adv111" })
    );
    expect(withSeed.isError).toBe(true);
    expect(logic).not.toHaveBeenCalled();

    const create = await inAllowlist(["adv111"], () =>
      call("ttd_manage_seed", { operation: "create", advertiserId: "adv111", data: { name: "n" } })
    );
    // Reaches the logic; the stub result is not a valid seed answer, so only the call is asserted.
    expect(create).toBeDefined();
    expect(logic).toHaveBeenCalledOnce();
  });

  it("ttd_manage_seed with a seedId runs when the connection has no allowlist", async () => {
    const logic = vi.fn().mockResolvedValue({ ok: true });
    const call = setup(logic);
    const res = await inAllowlist(undefined, () =>
      call("ttd_manage_seed", { operation: "get", seedId: "seed1" })
    );
    expect(res).toBeDefined();
    expect(logic).toHaveBeenCalledOnce();
  });
});

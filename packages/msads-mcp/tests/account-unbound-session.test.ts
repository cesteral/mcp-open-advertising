import { describe, it, expect, vi } from "vitest";
import { registerToolsFromDefinitions, isAccountFreeTool } from "@cesteral/shared";
import type { SessionAuthContext } from "@cesteral/shared";
import { productionTools as allTools } from "../src/mcp-server/tools/definitions/index.js";

// #447/#453: a session opened without the account header runs only the platform's
// account-listing tool and its search tool. Every other tool is refused before its
// logic (and so before any platform call); a bound session is left alone.
const INPUT = { predicates: [{ Field: "UserId", Operator: "Equals", Value: "1" }] };
const LISTING_TOOL = "msads_list_accounts";

function harness(authContext: SessionAuthContext) {
  const handlers = new Map<string, (args: unknown) => Promise<any>>();
  const logics = new Map<string, ReturnType<typeof vi.fn>>();
  const tools = allTools.map((t) => {
    const logic = vi.fn().mockResolvedValue({});
    logics.set(t.name, logic);
    return { ...t, logic, responseFormatter: undefined };
  });
  const logger: any = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  logger.child = () => logger;
  registerToolsFromDefinitions({
    server: {
      server: { elicitInput: vi.fn() },
      sendLoggingMessage: vi.fn().mockResolvedValue(undefined),
      registerTool: (name: string, _c: unknown, h: (args: unknown) => Promise<any>) => {
        handlers.set(name, h);
      },
    } as any,
    tools: tools as any,
    logger,
    sessionId: "s1",
    transformSchema: (s: any) => s,
    createRequestContext: ({ operation }: any) => ({
      requestId: "r",
      timestamp: new Date().toISOString(),
      operation,
    }),
    authContextResolver: () => authContext,
  });
  return { handlers, logics };
}

const base: SessionAuthContext = { authInfo: { clientId: "u", authType: "bearer" } };

describe("msads-mcp without an account header", () => {
  it("registers its account-listing tool", () => {
    expect(allTools.map((t) => t.name)).toContain(LISTING_TOOL);
  });

  it("runs only the listing and search tools; every other tool is refused before its logic", async () => {
    const { handlers, logics } = harness({ ...base, accountUnbound: true });
    for (const tool of allTools) {
      const res = await handlers.get(tool.name)!(INPUT);
      const logic = logics.get(tool.name)!;
      if (isAccountFreeTool(tool.name)) {
        expect(res.content[0].text, tool.name).not.toContain("account_not_selected");
      } else {
        expect(res.isError, tool.name).toBe(true);
        expect(res.content[0].text, tool.name).toContain("account_not_selected");
        expect(logic, tool.name).not.toHaveBeenCalled();
      }
    }
  });

  it("with the header, no tool is refused for want of an account", async () => {
    const { handlers } = harness(base);
    for (const tool of allTools) {
      const res = await handlers.get(tool.name)!(INPUT);
      expect(res.content?.[0]?.text ?? "", tool.name).not.toContain("account_not_selected");
    }
  });
});

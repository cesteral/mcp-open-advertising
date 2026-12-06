import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@cesteral/shared", async () => {
  const actual = await vi.importActual("@cesteral/shared");
  return { ...actual, resolveSessionServicesFromStore: vi.fn() };
});

import { resolveSessionServicesFromStore } from "@cesteral/shared";
import {
  listAccountsLogic,
  ListAccountsInputSchema,
} from "../../src/mcp-server/tools/definitions/list-accounts.tool.js";

const mockResolve = vi.mocked(resolveSessionServicesFromStore);
const ctx = { requestId: "r" } as any;
const predicates = [{ Field: "UserId", Operator: "Equals", Value: "1" }];

function accounts(n: number, from = 0) {
  return Array.from({ length: n }, (_, i) => ({ Id: from + i }));
}

describe("msads_list_accounts paging", () => {
  const executeReadOperation = vi.fn();
  beforeEach(() => {
    executeReadOperation.mockReset();
    mockResolve.mockReturnValue({ msadsCustomerService: { executeReadOperation } } as any);
  });

  it("asks for page 0 of 100 by default and says more exist when the page is full", async () => {
    executeReadOperation.mockResolvedValueOnce({ Accounts: accounts(100) });
    const out = await listAccountsLogic(ListAccountsInputSchema.parse({ predicates }), ctx);
    expect(executeReadOperation.mock.calls[0]![1].PageInfo).toEqual({ Index: 0, Size: 100 });
    expect(out.pagination).toMatchObject({
      hasMore: true,
      nextCursor: "1",
      nextPageInputKey: "cursor",
    });
  });

  it("follows the cursor to the next page", async () => {
    executeReadOperation.mockResolvedValueOnce({ Accounts: accounts(3, 100) });
    const out = await listAccountsLogic(
      ListAccountsInputSchema.parse({ predicates, cursor: "1" }),
      ctx
    );
    expect(executeReadOperation.mock.calls[0]![1].PageInfo).toEqual({ Index: 1, Size: 100 });
    expect(out.pagination).toMatchObject({ hasMore: false, nextCursor: null });
  });

  it("rejects a cursor that is not a page index", () => {
    expect(() => ListAccountsInputSchema.parse({ predicates, cursor: "abc" })).toThrow();
  });
});

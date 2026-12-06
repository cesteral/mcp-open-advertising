// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * msads_list_accounts paging (#447). Real tool logic over real session
 * services with only `globalThis.fetch` stubbed (tests/testkit/wire.ts).
 *
 * basis: MicrosoftDocs/Advertising advertising/bingads-13/customer-management-service/
 *   searchaccounts.md — Request JSON { Predicates, Ordering, PageInfo }, response { Accounts };
 *   paging.md — Index is the zero-based page index (xs:int), Size max 1,000 for SearchAccounts;
 *   orderby.md / orderbyfield.md / sortorder.md — { Field: "Id", Order: "Ascending" };
 *   predicate.md — SearchAccounts supports CustomerId with Equals.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  listAccountsLogic,
  ListAccountsInputSchema,
} from "../../src/mcp-server/tools/definitions/list-accounts.tool.js";
import {
  installFetchStub,
  createWireSession,
  acceptingSdkContext,
  CUSTOMER_HOST,
  type FetchStub,
  type WireRequest,
  type WireSession,
} from "../testkit/wire.js";

const SEARCH_PATH = "/CustomerManagement/v13/Accounts/Search";
const ctx = { requestId: "wire-req" } as any;
const byCustomer = [{ Field: "CustomerId", Operator: "Equals", Value: "987654" }];

/** A customer with `total` accounts; SearchAccounts answers the requested page of them. */
function customerWith(total: number) {
  const all = Array.from({ length: total }, (_, i) => ({ Id: 1000 + i, Name: `acct ${i}` }));
  return (req: WireRequest) => {
    const { Index, Size } = (req.body as { PageInfo: { Index: number; Size: number } }).PageInfo;
    return { Accounts: all.slice(Index * Size, Index * Size + Size) };
  };
}

let stub: FetchStub;
let session: WireSession;
let sdk: ReturnType<typeof acceptingSdkContext>;

beforeEach(async () => {
  stub = installFetchStub();
  session = await createWireSession();
  stub.requests.length = 0;
  sdk = acceptingSdkContext(session.sessionId);
});

afterEach(() => {
  session.dispose();
  stub.restore();
});

function searches(): WireRequest[] {
  return stub.requests.filter((r) => r.host === CUSTOMER_HOST && r.path === SEARCH_PATH);
}

describe("msads_list_accounts paging", () => {
  it("without paging input asks for the first page of 100, in Id order", async () => {
    stub.route({ method: "POST", path: SEARCH_PATH, response: customerWith(30) });
    const input = ListAccountsInputSchema.parse({ predicates: byCustomer });
    const result = await listAccountsLogic(input, ctx, sdk);

    expect(searches()).toHaveLength(1);
    expect(searches()[0]!.body).toEqual({
      Predicates: byCustomer,
      Ordering: [{ Field: "Id", Order: "Ascending" }],
      PageInfo: { Index: 0, Size: 100 },
    });
    expect(result.count).toBe(30);
    expect(result.pagination).toMatchObject({
      nextCursor: null,
      hasMore: false,
      nextPageInputKey: "cursor",
    });
  });

  it("a full page offers the next page index as the cursor", async () => {
    stub.route({ method: "POST", path: SEARCH_PATH, response: customerWith(250) });
    const result = await listAccountsLogic(
      ListAccountsInputSchema.parse({ predicates: byCustomer, cursor: "1:100" }),
      ctx,
      sdk
    );
    expect((searches()[0]!.body as { PageInfo: unknown }).PageInfo).toEqual({
      Index: 1,
      Size: 100,
    });
    expect(result.accounts[0]).toMatchObject({ Id: 1100 });
    expect(result.pagination).toMatchObject({ nextCursor: "2:100", hasMore: true });
  });

  it("caps pageSize at SearchAccounts' 1,000 and refuses a cursor it did not issue", () => {
    expect(() =>
      ListAccountsInputSchema.parse({ predicates: byCustomer, pageSize: 1001 })
    ).toThrow();
    for (const cursor of [
      "0:100",
      "-1:100",
      "1.5:100",
      "1",
      "abc",
      "",
      "1:0",
      "1:1001",
      "01:100",
      "1:100:1",
    ]) {
      expect(
        () => ListAccountsInputSchema.parse({ predicates: byCustomer, cursor }),
        cursor
      ).toThrow();
    }
  });

  it("bounds the cursor's page index to Paging.Index's xs:int range", async () => {
    // 2^31 - 1 is the last index Microsoft can take; one past it never leaves the process.
    expect(() =>
      ListAccountsInputSchema.parse({ predicates: byCustomer, cursor: "2147483648:100" })
    ).toThrow();
    expect(() =>
      ListAccountsInputSchema.parse({ predicates: byCustomer, cursor: "99999999999:100" })
    ).toThrow();
    await expect(
      listAccountsLogic({ predicates: byCustomer, cursor: "2147483648:100" }, ctx, sdk)
    ).rejects.toThrow(/cursor must be/);
    expect(searches()).toHaveLength(0);

    // The last valid index is sent as is, and even a full page there offers no next cursor.
    stub.route({
      method: "POST",
      path: SEARCH_PATH,
      response: { Accounts: Array.from({ length: 2 }, (_, i) => ({ Id: i })) },
    });
    const result = await listAccountsLogic(
      ListAccountsInputSchema.parse({ predicates: byCustomer, cursor: "2147483647:2" }),
      ctx,
      sdk
    );
    expect((searches()[0]!.body as { PageInfo: unknown }).PageInfo).toEqual({
      Index: 2_147_483_647,
      Size: 2,
    });
    expect(result.pagination.nextCursor).toBeNull();
  });

  it("the cursor carries pageSize, and a different pageSize beside it is refused", async () => {
    stub.route({ method: "POST", path: SEARCH_PATH, response: customerWith(120) });
    const first = await listAccountsLogic(
      ListAccountsInputSchema.parse({ predicates: byCustomer, pageSize: 50 }),
      ctx,
      sdk
    );
    expect(first.pagination.nextCursor).toBe("1:50");
    // Following only the cursor (no pageSize) keeps 50: accounts 51-100, none skipped.
    const second = await listAccountsLogic(
      ListAccountsInputSchema.parse({ predicates: byCustomer, cursor: "1:50" }),
      ctx,
      sdk
    );
    expect((searches()[1]!.body as { PageInfo: unknown }).PageInfo).toEqual({
      Index: 1,
      Size: 50,
    });
    expect(second.accounts.map((a) => a.Id)).toEqual(
      Array.from({ length: 50 }, (_, i) => 1050 + i)
    );
    expect(
      ListAccountsInputSchema.parse({ predicates: byCustomer, cursor: "1:50", pageSize: 50 })
    ).toBeTruthy();
    expect(() =>
      ListAccountsInputSchema.parse({ predicates: byCustomer, cursor: "1:50", pageSize: 100 })
    ).toThrow(/issued for pageSize 50/);
  });

  // What the governance discovery adapter does (`readPages`): pass nextCursor
  // back verbatim under nextPageInputKey until it is null.
  it.each([
    [250, 100, 3],
    [200, 100, 3], // a last full page costs one more, empty, page
    [99, 100, 1],
    [120, 50, 3],
    [2500, 1000, 3],
  ])(
    "a client following nextCursor reads all %i accounts (page %i) in %i calls",
    async (total, pageSize, calls) => {
      stub.route({ method: "POST", path: SEARCH_PATH, response: customerWith(total) });
      const ids: number[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 10; page++) {
        const input = ListAccountsInputSchema.parse({
          predicates: byCustomer,
          ...(cursor ? { cursor } : { pageSize }),
        });
        const result = await listAccountsLogic(input, ctx, sdk);
        ids.push(...result.accounts.map((a) => a.Id as number));
        cursor = result.pagination.nextCursor;
        if (!cursor) break;
      }
      expect(cursor).toBeNull();
      expect(searches()).toHaveLength(calls);
      expect(ids).toEqual(Array.from({ length: total }, (_, i) => 1000 + i));
    }
  );
});

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * msads_list_accounts paging (#447). Real tool logic over real session
 * services with only `globalThis.fetch` stubbed (tests/testkit/wire.ts).
 *
 * basis: MicrosoftDocs/Advertising advertising/bingads-13/customer-management-service/
 *   searchaccounts.md — Request JSON { Predicates, Ordering, PageInfo }, response { Accounts };
 *   paging.md — Index is the zero-based page index, Size max 1,000 for SearchAccounts;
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
      ListAccountsInputSchema.parse({ predicates: byCustomer, cursor: "1" }),
      ctx,
      sdk
    );
    expect((searches()[0]!.body as { PageInfo: unknown }).PageInfo).toEqual({
      Index: 1,
      Size: 100,
    });
    expect(result.accounts[0]).toMatchObject({ Id: 1100 });
    expect(result.pagination).toMatchObject({ nextCursor: "2", hasMore: true });
  });

  it("caps pageSize at SearchAccounts' 1,000 and refuses a cursor it did not issue", () => {
    expect(() =>
      ListAccountsInputSchema.parse({ predicates: byCustomer, pageSize: 1001 })
    ).toThrow();
    for (const cursor of ["0", "-1", "1.5", "abc", ""]) {
      expect(() => ListAccountsInputSchema.parse({ predicates: byCustomer, cursor })).toThrow();
    }
  });

  // What the governance discovery adapter does (`readPages`): pass nextCursor
  // back verbatim under nextPageInputKey until it is null.
  it.each([
    [250, 100, 3],
    [200, 100, 3], // a last full page costs one more, empty, page
    [99, 100, 1],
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
          pageSize,
          ...(cursor ? { cursor } : {}),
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

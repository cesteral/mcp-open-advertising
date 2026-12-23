// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * `selection` on the two bid list tools is written into the GraphQL document, so
 * only a plain field list may reach it. Driven through the real HTTP transport
 * with only `fetch` replaced (write-outcome-harness.ts): a refused value is
 * stopped by the input schema, which the SDK applies before the tool factory
 * looks at a decision token, and no request leaves the process.
 */

import { describe, expect, it } from "vitest";
import { TtdService } from "../../src/services/ttd/ttd-service.js";
import { GQL_HOST, ok, outcomeOf, useHarness } from "../helpers/write-outcome-harness.js";

const data = { id: "bl1" };
const answer = { data: { id: "bl1", name: "n" }, userErrors: [] };

const ACCEPTED = [
  "id",
  "id name",
  "id, name",
  "__typename id",
  "\n  id\n\tname\r\n",
  "id name adjustmentType lines { dimensionValues { dimension value } adjustment }",
  "owner{id}name",
];

/** One case per GraphQL construct that is not a field name or a nested field list. */
const REFUSED: Array<[string, string]> = [
  ["empty", ""],
  ["only whitespace", "  \n"],
  ["a brace that closes nothing", "id }"],
  ["a brace that is never closed", "owner { id"],
  ["braces that balance only in number", "id } owner { id"],
  ["an empty nested list", "owner { }"],
  ["a nested list with no field", "{ id }"],
  ["a nested list after a nested list", "owner { id } { id }"],
  ["arguments", "lines(first: 1) { id }"],
  ["an alias", "x: id"],
  ["a directive", "id @skip"],
  ["a fragment", "...Fields"],
  ["a comment", "id # name"],
  ["a string", 'id "name"'],
  ["a variable", "id $input"],
  ["a number", "id 1"],
  ["a name that starts with a digit", "id 1name"],
  ["punctuation inside a name", "id na-me"],
  ["a letter outside GraphQL names", "id namé"],
  ["a space outside GraphQL whitespace", "id\u00a0name"],
];

const CALLS: Array<[string, string, Record<string, unknown>, boolean]> = [
  ["create", "ttd_manage_bid_list", { operation: "create", data }, true],
  ["get", "ttd_manage_bid_list", { operation: "get", bidListId: "bl1" }, false],
  ["update", "ttd_manage_bid_list", { operation: "update", data }, true],
  ["set", "ttd_manage_bid_list", { operation: "set", data }, true],
  [
    "batch_get",
    "ttd_bulk_manage_bid_lists",
    { operation: "batch_get", bidListIds: ["bl1"] },
    false,
  ],
  ["batch_update", "ttd_bulk_manage_bid_lists", { operation: "batch_update", items: [data] }, true],
];

describe("bid list selection", () => {
  const h = useHarness();
  const route = () =>
    h.route({
      method: "POST",
      host: GQL_HOST,
      path: "/graphql",
      respond: ok({
        data: {
          bidList: answer.data,
          bidListCreate: answer,
          bidListUpdate: answer,
          bidListSet: answer,
        },
      }),
    });
  const documents = () =>
    h.writes().filter((r: any) => r.host === GQL_HOST && /bidList/.test(r.body?.query ?? ""));

  for (const [operation, tool, args, isWrite] of CALLS) {
    describe(`${tool} ${operation}`, () => {
      it.each(ACCEPTED)("sends a plain field list unchanged: %j", async (selection) => {
        route();
        const result = await h.call(tool, { ...args, selection });
        expect(result.isError).toBeFalsy();
        expect(documents()).toHaveLength(1);
        expect(documents()[0]!.body.query).toContain(`{ ${selection} }`);
      });

      it.each(REFUSED)("refuses %s, and sends nothing", async (_label, selection) => {
        route();
        const result = await h.call(tool, { ...args, selection });
        expect(result.isError).toBe(true);
        expect(result.content[0]!.text).toContain("selection must be a plain list of field names");
        expect(documents()).toHaveLength(0);
        if (isWrite) {
          expect(outcomeOf(result)).toMatchObject({
            state: "refused",
            evidence: { kind: "pre_dispatch" },
          });
        }
      });

      it("refuses it on a dry run too", async () => {
        const result = await h.call(tool, { ...args, selection: "id }", dry_run: true });
        expect(result.isError).toBe(true);
      });
    });
  }
});

describe("TtdService bid list methods", () => {
  it.each(["createBidList", "getBidList", "updateBidList", "setBidList"] as const)(
    "%s refuses a selection that did not pass through a tool schema",
    async (method) => {
      // No client and no limiter: reaching either would fail with another error.
      const service = Object.create(TtdService.prototype) as any;
      await expect(
        service[method](method === "getBidList" ? "bl1" : data, undefined, "id }")
      ).rejects.toThrow("selection must be a plain list of field names");
    }
  );
});

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect } from "vitest";
import {
  buildChangedValues,
  updateMaskFields,
  payloadFieldPaths,
  buildWrittenValues,
  BulkProjectedRowSchema,
  MAX_CHANGED_FIELDS_PER_ROW,
  MAX_CHANGED_VALUE_CHARS,
} from "../../src/utils/mcp/changed-values.js";

describe("buildChangedValues (#514)", () => {
  it("lists only the fields whose value differs, previous -> new", () => {
    const before = { displayName: "A", entityStatus: "ACTIVE", bid: { micros: "1" } };
    const after = { displayName: "B", entityStatus: "ACTIVE", bid: { micros: "2" } };
    expect(
      buildChangedValues(before, after, ["displayName", "entityStatus", "bid.micros"])
    ).toEqual({
      changed: [
        { field: "displayName", previous: "A", new: "B" },
        { field: "bid.micros", previous: "1", new: "2" },
      ],
    });
  });

  it("reads an unset field as null and ignores object key order", () => {
    expect(buildChangedValues({}, { pacing: { a: 1 } }, ["pacing"])).toEqual({
      changed: [{ field: "pacing", previous: null, new: { a: 1 } }],
    });
    expect(
      buildChangedValues({ pacing: { a: 1, b: 2 } }, { pacing: { b: 2, a: 1 } }, ["pacing"])
    ).toEqual({ changed: [] });
  });

  it("caps the fields per row and counts the rest", () => {
    const fields = Array.from({ length: MAX_CHANGED_FIELDS_PER_ROW + 3 }, (_, i) => `f${i}`);
    const after = Object.fromEntries(fields.map((f) => [f, 1]));
    const out = buildChangedValues({}, after, fields);
    expect(out.changed).toHaveLength(MAX_CHANGED_FIELDS_PER_ROW);
    expect(out.changedOmitted).toBe(3);
  });

  it("leaves out a value too long to inline", () => {
    const long = "x".repeat(MAX_CHANGED_VALUE_CHARS + 1);
    expect(buildChangedValues({ t: "short" }, { t: long }, ["t"])).toEqual({
      changed: [{ field: "t", valueOmitted: true }],
    });
  });

  it("splits an update mask", () => {
    expect(updateMaskFields(" a, b.c ,,")).toEqual(["a", "b.c"]);
  });

  it("a projected row is always labelled projected", () => {
    expect(
      BulkProjectedRowSchema.safeParse({ index: 0, projected: true, changed: [] }).success
    ).toBe(true);
    expect(BulkProjectedRowSchema.safeParse({ index: 0, changed: [] }).success).toBe(false);
  });
});

describe("payloadFieldPaths (#514)", () => {
  it("lists every leaf of a partial payload as a dot path, arrays whole", () => {
    expect(
      payloadFieldPaths({
        AdGroupName: "A",
        RTBAttributes: { BaseBidCPM: { Amount: 4, CurrencyCode: "USD" } },
        Tags: ["a", "b"],
        Cleared: {},
        Nulled: null,
      })
    ).toEqual([
      "AdGroupName",
      "RTBAttributes.BaseBidCPM.Amount",
      "RTBAttributes.BaseBidCPM.CurrencyCode",
      "Tags",
      "Cleared",
      "Nulled",
    ]);
  });

  it("skips a key with a dot in it and answers [] for a non-object", () => {
    expect(payloadFieldPaths({ "a.b": 1, c: 2 })).toEqual(["c"]);
    expect(payloadFieldPaths(undefined)).toEqual([]);
    expect(payloadFieldPaths([1])).toEqual([]);
  });
});

describe("buildWrittenValues (#514)", () => {
  it("lists each written field with `new` only, null when the answer lacks it", () => {
    expect(
      buildWrittenValues({ Name: "B", Bid: { Amount: 2 } }, ["Name", "Bid.Amount", "Gone", "Name"])
    ).toEqual({
      changed: [
        { field: "Name", new: "B" },
        { field: "Bid.Amount", new: 2 },
        { field: "Gone", new: null },
      ],
    });
  });

  it("applies the same caps as buildChangedValues", () => {
    const fields = Array.from({ length: MAX_CHANGED_FIELDS_PER_ROW + 2 }, (_, i) => `f${i}`);
    expect(buildWrittenValues({}, fields).changedOmitted).toBe(2);
    expect(
      buildWrittenValues({ big: "x".repeat(MAX_CHANGED_VALUE_CHARS + 1) }, ["big"]).changed
    ).toEqual([{ field: "big", valueOmitted: true }]);
  });
});

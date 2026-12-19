// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";

import {
  bulkAppliedRowsSchema,
  bulkDryRunRowsSchema,
  bulkProjectedRowSchema,
  changedValueSchema,
  type BulkProjectedRow,
  type ChangedValue,
} from "../src/index.js";

describe("per-row changed values (2.12.0)", () => {
  it("parses a dry run's projected rows and ignores the rest of the response", () => {
    const parsed = bulkDryRunRowsSchema.parse({
      results: [],
      dryRun: { wouldSucceed: true },
      projectedRows: [
        {
          index: 0,
          entityId: "123456789",
          projected: true,
          changed: [
            {
              field: "entityStatus",
              previous: "ENTITY_STATUS_ACTIVE",
              new: "ENTITY_STATUS_PAUSED",
            },
          ],
        },
        { index: 1, entityId: "987654321", projected: true, error: "not found" },
      ],
    });
    expect(parsed.projectedRows).toHaveLength(2);
    expect(parsed.projectedRows?.[1]?.changed).toBeUndefined();
  });

  it("reads a response with no projected rows as absent, for a connector that has not adopted them", () => {
    expect(bulkDryRunRowsSchema.parse({ results: [] }).projectedRows).toBeUndefined();
  });

  it("refuses a projected row that is not marked projected", () => {
    expect(bulkProjectedRowSchema.safeParse({ index: 0, projected: false }).success).toBe(false);
  });

  it("keeps an omitted value as omitted, with no values", () => {
    const v = changedValueSchema.parse({ field: "targeting", valueOmitted: true });
    expect(v).toEqual({ field: "targeting", valueOmitted: true });
  });

  it("reads applied rows with or without an index, keeping a failed row's missing changes absent", () => {
    const parsed = bulkAppliedRowsSchema.parse({
      results: [
        {
          index: 0,
          entityId: "1",
          success: true,
          outcome: "applied",
          changed: [{ field: "x", new: 2 }],
        },
        {
          entityId: "2",
          success: false,
          outcome: "unknown",
          error: "timeout",
          previousStatus: "x",
        },
      ],
    });
    expect(parsed.results[0]?.changed).toEqual([{ field: "x", new: 2 }]);
    expect(parsed.results[1]?.index).toBeUndefined();
    expect(parsed.results[1]?.changed).toBeUndefined();
  });

  it("infers the documented TS faces", () => {
    const row: BulkProjectedRow = bulkProjectedRowSchema.parse({ index: 0, projected: true });
    const value: ChangedValue = changedValueSchema.parse({ field: "a", previous: null, new: 1 });
    expect(row.projected).toBe(true);
    expect(value.previous).toBeNull();
  });
});

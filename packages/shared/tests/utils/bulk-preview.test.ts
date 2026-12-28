// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect, vi } from "vitest";
import {
  batchedEntityReader,
  projectBulkRows,
  formatRowChanges,
} from "../../src/utils/mcp/bulk-preview.js";
import {
  buildAcceptedValues,
  buildReadChangedValues,
  payloadTopLevelFields,
} from "../../src/utils/mcp/changed-values.js";

describe("buildAcceptedValues", () => {
  it("takes the answer's value, else the value sent, and never invents null", () => {
    expect(
      buildAcceptedValues({ name: "Kept", bid: null }, { name: "Sent", bid: 2, budget: { a: 1 } })
    ).toEqual({
      changed: [
        { field: "name", new: "Kept" },
        { field: "bid", new: null },
        { field: "budget.a", new: 1 },
      ],
    });
  });

  it("uses the sent values when the platform answers with no entity", () => {
    expect(buildAcceptedValues({}, { status: "PAUSED" })).toEqual({
      changed: [{ field: "status", new: "PAUSED" }],
    });
  });
});

describe("projectBulkRows", () => {
  const item = (entityId: string, read: () => Promise<{ changed: [] }>) => ({
    entityId,
    errorField: `items.${entityId}`,
    read,
  });

  it("keeps input order, reports a failed read and leaves an invalid item unread", async () => {
    let reads = 0;
    const ok = async () => {
      reads += 1;
      return { changed: [] as [] };
    };
    const { projectedRows, readErrors } = await projectBulkRows([
      item("1", ok),
      item("2", async () => {
        throw new Error("gone");
      }),
      { ...item("", ok), invalid: "no id" },
    ]);
    expect(projectedRows).toEqual([
      { index: 0, entityId: "1", projected: true, changed: [] },
      { index: 1, entityId: "2", projected: true, error: "Could not read 2: gone" },
      { index: 2, entityId: undefined, projected: true, error: "no id" },
    ]);
    expect(readErrors).toEqual([
      { code: "ENTITY_READ_FAILED", message: "Could not read 2: gone", field: "items.2" },
    ]);
    expect(reads).toBe(1);
  });

  it("reads nothing when the whole batch is skipped", async () => {
    const { projectedRows } = await projectBulkRows(
      [
        item("1", async () => {
          throw new Error("must not be called");
        }),
      ],
      "not read"
    );
    expect(projectedRows).toEqual([
      { index: 0, entityId: "1", projected: true, error: "not read" },
    ]);
  });
});

describe("formatRowChanges", () => {
  it("shows previous where known and says when nothing changed", () => {
    expect(formatRowChanges({ changed: [{ field: "a", previous: 1, new: 2 }] })).toBe("a 1 -> 2");
    expect(formatRowChanges({ changed: [{ field: "a", new: 2 }] })).toBe("a = 2");
    expect(formatRowChanges({ changed: [] })).toBe("no change");
    expect(formatRowChanges({})).toBe("");
  });
});

describe("buildReadChangedValues", () => {
  it("gives previous only where the read answered the field", () => {
    expect(
      buildReadChangedValues(
        { name: "Old", budget: null, same: 1 },
        { name: "New", budget: 5, same: 1, pacing: "EVEN" },
        ["name", "budget", "same", "pacing"]
      )
    ).toEqual({
      changed: [
        { field: "name", previous: "Old", new: "New" },
        { field: "budget", previous: null, new: 5 },
        { field: "pacing", new: "EVEN" },
      ],
    });
  });

  it("caps the two kinds of field together", () => {
    const next = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, i]));
    const current = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}`, "x"]));
    const row = buildReadChangedValues(current, next, Object.keys(next));
    expect(row.changed).toHaveLength(25);
    expect(row.changedOmitted).toBe(5);
  });
});

describe("payloadTopLevelFields", () => {
  it("names a nested field whole, without the excluded keys", () => {
    expect(
      payloadTopLevelFields({ id: "1", targeting: { geo: ["SE"] }, "a.b": 1 }, ["id"])
    ).toEqual(["targeting"]);
  });
});

describe("batchedEntityReader", () => {
  it("reads each chunk of ids once and reports an id the answer leaves out", async () => {
    const readChunk = vi.fn(
      async (ids: string[]) => new Map(ids.filter((id) => id !== "3").map((id) => [id, { id }]))
    );
    const read = batchedEntityReader({
      ids: ["1", "2", "1", "3"],
      size: 2,
      readChunk,
      label: "Campaign",
    });
    expect(await read("1")).toEqual({ id: "1" });
    expect(await read("2")).toEqual({ id: "2" });
    await expect(read("3")).rejects.toThrow("Campaign 3 not found");
    expect(readChunk.mock.calls).toEqual([[["1", "2"]], [["3"]]]);
  });
});

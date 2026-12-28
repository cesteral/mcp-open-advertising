// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The dry-run half of the per-row changed values (#514): read each item and
 * list what it would change. Sends nothing but the reads the caller passes in.
 */

import type { DryRunValidationError } from "@cesteral/contract-schema";
import type { BulkProjectedRow, RowChangedValues } from "./changed-values.js";

/** One item of a bulk preview. */
export interface BulkPreviewItem {
  /** Id the item targets; omitted from the row when empty. */
  entityId?: string;
  /** Why the item cannot be read at all (bad id, empty payload). The caller reports these itself. */
  invalid?: string;
  /** Where a failed read is reported, e.g. `items.0.entityId`. */
  errorField: string;
  /** Read the current entity and compare it with what the write would send. */
  read: () => Promise<RowChangedValues>;
}

/**
 * Build `projectedRows[]` for a dry run, one row per item in input order, read
 * one at a time. A failed read is an `error` row and an `ENTITY_READ_FAILED`
 * validation error. With `skipReason` (a batch the execute path would refuse,
 * e.g. over the rate limiter's capacity) nothing is read.
 */
export async function projectBulkRows(
  items: readonly BulkPreviewItem[],
  skipReason?: string
): Promise<{ projectedRows: BulkProjectedRow[]; readErrors: DryRunValidationError[] }> {
  const projectedRows: BulkProjectedRow[] = [];
  const readErrors: DryRunValidationError[] = [];
  for (const [index, item] of items.entries()) {
    const base = { index, entityId: item.entityId || undefined, projected: true as const };
    const unread = item.invalid ?? skipReason;
    if (unread !== undefined) {
      projectedRows.push({ ...base, error: unread });
      continue;
    }
    try {
      projectedRows.push({ ...base, ...(await item.read()) });
    } catch (error) {
      const message = `Could not read ${item.entityId}: ${error instanceof Error ? error.message : String(error)}`;
      readErrors.push({ code: "ENTITY_READ_FAILED", message, field: item.errorField });
      projectedRows.push({ ...base, error: message });
    }
  }
  return { projectedRows, readErrors };
}

/**
 * A reader of one current entity by id for a platform that reads many ids in
 * one request: each chunk of `size` ids is fetched once, when first asked for,
 * by `readChunk`, which maps each id it found to its entity. An id the answer
 * leaves out is an error, not an empty entity.
 */
export function batchedEntityReader<T>(options: {
  ids: readonly string[];
  size: number;
  readChunk: (ids: string[]) => Promise<ReadonlyMap<string, T>>;
  /** Names the entity in the "not found" error, e.g. `Campaign`. */
  label: string;
}): (id: string) => Promise<T> {
  const { ids, size, readChunk, label } = options;
  const unique = [...new Set(ids)];
  const chunks = new Map<number, Promise<ReadonlyMap<string, T>>>();
  return async (id) => {
    const position = unique.indexOf(id);
    if (position < 0) throw new Error(`${label} ${id} was not in the ids to read`);
    const n = Math.floor(position / size);
    let chunk = chunks.get(n);
    if (!chunk) {
      chunk = readChunk(unique.slice(n * size, (n + 1) * size));
      chunks.set(n, chunk);
    }
    const found = (await chunk).get(id);
    if (found === undefined) throw new Error(`${label} ${id} not found`);
    return found;
  };
}

/** The dry-run text block for `projectedRows`; empty when there are none. */
export function formatProjectedRows(rows: readonly BulkProjectedRow[] | undefined): string {
  return rows && rows.length > 0
    ? `\n\nProjected changes (NOT applied; a preview only):\n${JSON.stringify(rows, null, 2)}`
    : "";
}

/** One applied row's changes as `field previous -> new`, for the text block. */
export function formatRowChanges(row: Partial<RowChangedValues>): string {
  if (!row.changed) return "";
  if (row.changed.length === 0) return "no change";
  const parts = row.changed.map((c) => {
    if (c.valueOmitted) return `${c.field} changed`;
    const next = JSON.stringify(c.new);
    return c.previous === undefined
      ? `${c.field} = ${next}`
      : `${c.field} ${JSON.stringify(c.previous)} -> ${next}`;
  });
  if (row.changedOmitted) parts.push(`${row.changedOmitted} more`);
  return parts.join(", ");
}

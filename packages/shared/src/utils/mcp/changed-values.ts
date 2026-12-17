// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Per-row changed values for bulk and bid-adjust tools (#514).
 *
 * A bulk row reports what it changed as `{ field, previous, new }` entries
 * instead of echoing the whole entity, which ran to 2.5 to 4 KB per row. The
 * same entries appear on a real write (on each applied `results[]` row, built
 * from the read before the write and the platform's answer) and on a dry run
 * (on each `projectedRows[]` row, built from the read and the symbolic apply).
 * A row that failed, or could not be read, carries no `changed`: no value is
 * guessed. A server makes no extra upstream call for these values: where a
 * real write does not already read the entity, its rows list the written
 * fields with `new` only ({@link buildWrittenValues}), and the dry run, which
 * reads, is where `previous` comes from. See docs/CROSS_SERVER_CONTRACT.md,
 * "Per-row changed values".
 */

import { z } from "zod";

/** At most this many changed fields are listed on one row; the rest are counted. */
export const MAX_CHANGED_FIELDS_PER_ROW = 25;
/** A value whose JSON is longer than this is left out (`valueOmitted`). */
export const MAX_CHANGED_VALUE_CHARS = 512;

export const ChangedValueSchema = z.object({
  field: z
    .string()
    .describe(
      "Field path as the platform names it (dot-separated, e.g. `bidStrategy.fixedBid.bidAmountMicros`)"
    ),
  previous: z
    .any()
    .optional()
    .describe(
      "Value before the write, read from the platform; `null` when the field was unset. Absent (with `new` present) when the connector does not read the entity before writing it: the field was written, and a dry run of the same call shows its previous value."
    ),
  new: z
    .any()
    .optional()
    .describe(
      "Value after the write: the platform's answer on a real write, the symbolic apply on a dry run; `null` when unset"
    ),
  valueOmitted: z
    .literal(true)
    .optional()
    .describe(
      `Set when either value is longer than ${MAX_CHANGED_VALUE_CHARS} characters of JSON: \`previous\` and \`new\` are then left out; read the entity for them`
    ),
});

export type ChangedValue = z.infer<typeof ChangedValueSchema>;

/**
 * The fields a bulk row adds to report its changes. Spread into a row's
 * `z.object({...})`.
 */
export const rowChangedValuesShape = {
  changed: z
    .array(ChangedValueSchema)
    .optional()
    .describe(
      "Fields this row changed, `previous -> new`. Where the connector does not read before writing, each written field with `new` only. `[]` when the row applied but nothing differed; absent on a row that failed or could not be read, whose values are not guessed."
    ),
  changedOmitted: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      `How many further changed fields were left out after the first ${MAX_CHANGED_FIELDS_PER_ROW}; read the entity for them`
    ),
};

/**
 * One row of a dry run's `projectedRows[]`: what the row would change. A dry
 * run keeps `results` empty (Bulk Result Conventions), so its rows go here.
 */
export const BulkProjectedRowSchema = z.object({
  index: z.number().int().describe("Index of the item in the input array"),
  entityId: z.string().optional().describe("Entity ID the item targets, when it names one"),
  projected: z.literal(true).describe("Always true: a preview of the row, nothing was written"),
  ...rowChangedValuesShape,
  error: z
    .string()
    .optional()
    .describe("Why the row could not be projected (it would fail, or could not be read)"),
});

export type BulkProjectedRow = z.infer<typeof BulkProjectedRowSchema>;

export interface RowChangedValues {
  changed: ChangedValue[];
  changedOmitted?: number;
}

function valueAtPath(obj: unknown, path: string): unknown {
  let cursor: unknown = obj;
  for (const part of path.split(".")) {
    if (cursor == null || typeof cursor !== "object") return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

/** JSON with object keys sorted, so key order does not count as a change. */
function stableJson(value: unknown): string {
  return (
    JSON.stringify(value, (_key, v: unknown) => {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const src = v as Record<string, unknown>;
        return Object.fromEntries(
          Object.keys(src)
            .sort()
            .map((k) => [k, src[k]])
        );
      }
      return v;
    }) ?? "null"
  );
}

/**
 * Compare `previous` and `next` at each of `fields` (dot paths) and list the
 * ones that differ, capped at {@link MAX_CHANGED_FIELDS_PER_ROW}. An unset
 * field reads as `null`. Pure.
 */
export function buildChangedValues(
  previous: unknown,
  next: unknown,
  fields: readonly string[]
): RowChangedValues {
  const changed: ChangedValue[] = [];
  let omitted = 0;
  const seen = new Set<string>();
  for (const raw of fields) {
    const field = raw.trim();
    if (!field || seen.has(field)) continue;
    seen.add(field);
    const before = valueAtPath(previous, field) ?? null;
    const after = valueAtPath(next, field) ?? null;
    const beforeJson = stableJson(before);
    const afterJson = stableJson(after);
    if (beforeJson === afterJson) continue;
    if (changed.length >= MAX_CHANGED_FIELDS_PER_ROW) {
      omitted += 1;
      continue;
    }
    changed.push(
      beforeJson.length > MAX_CHANGED_VALUE_CHARS || afterJson.length > MAX_CHANGED_VALUE_CHARS
        ? { field, valueOmitted: true }
        : { field, previous: before, new: after }
    );
  }
  return omitted > 0 ? { changed, changedOmitted: omitted } : { changed };
}

/**
 * List the value of each of `fields` (dot paths) in `written`, the platform's
 * answer to a write, with no `previous`: for a connector that does not read
 * the entity before writing it (a partial PUT or PATCH), so it cannot tell
 * which fields differed. Same caps as {@link buildChangedValues}. Pure.
 */
export function buildWrittenValues(written: unknown, fields: readonly string[]): RowChangedValues {
  const changed: ChangedValue[] = [];
  let omitted = 0;
  const seen = new Set<string>();
  for (const raw of fields) {
    const field = raw.trim();
    if (!field || seen.has(field)) continue;
    seen.add(field);
    if (changed.length >= MAX_CHANGED_FIELDS_PER_ROW) {
      omitted += 1;
      continue;
    }
    const value = valueAtPath(written, field) ?? null;
    changed.push(
      stableJson(value).length > MAX_CHANGED_VALUE_CHARS
        ? { field, valueOmitted: true }
        : { field, new: value }
    );
  }
  return omitted > 0 ? { changed, changedOmitted: omitted } : { changed };
}

/** Split a comma-separated update mask into its field paths. */
export function updateMaskFields(updateMask: string): string[] {
  return updateMask
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean);
}

/**
 * The field paths a partial-update payload writes (PUT or PATCH semantics,
 * where only the sent properties change): every leaf as a dot path. Objects
 * are walked; an array is one leaf, because a sent array replaces the current
 * one. An empty object is a leaf too, so a payload that clears an object still
 * names it. Keys containing a dot are kept whole and not walked into, because
 * {@link buildChangedValues} could not tell them from a path. Pure.
 */
export function payloadFieldPaths(payload: unknown, prefix = ""): string[] {
  if (payload == null || typeof payload !== "object" || Array.isArray(payload)) {
    return prefix ? [prefix] : [];
  }
  const entries = Object.entries(payload as Record<string, unknown>);
  if (entries.length === 0) return prefix ? [prefix] : [];
  const paths: string[] = [];
  for (const [key, value] of entries) {
    if (key.includes(".")) continue;
    paths.push(...payloadFieldPaths(value, prefix ? `${prefix}.${key}` : key));
  }
  return paths;
}

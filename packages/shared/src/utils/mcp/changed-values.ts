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

import {
  MAX_CHANGED_FIELDS_PER_ROW,
  MAX_CHANGED_VALUE_CHARS,
  bulkProjectedRowSchema,
  changedValueSchema,
  rowChangedValuesShape,
  type BulkProjectedRow,
  type ChangedValue,
} from "@cesteral/contract-schema";

// The shapes are defined once in `@cesteral/contract-schema` (2.12.0), which
// the governance layer parses with; re-exported here under the names the tools
// already import.
export { MAX_CHANGED_FIELDS_PER_ROW, MAX_CHANGED_VALUE_CHARS, rowChangedValuesShape };
export type { BulkProjectedRow, ChangedValue };
export const ChangedValueSchema = changedValueSchema;
export const BulkProjectedRowSchema = bulkProjectedRowSchema;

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
  return listNewValues(fields, (field) => valueAtPath(written, field));
}

/**
 * {@link buildWrittenValues} for a write whose answer may leave a sent field
 * out (or carries no entity at all): the answer's value where it has one, else
 * the value sent in the request the platform accepted. A field the answer
 * omits is never reported as `null`. Pure.
 */
export function buildAcceptedValues(
  answer: unknown,
  sent: unknown,
  fields: readonly string[] = payloadFieldPaths(sent)
): RowChangedValues {
  return listNewValues(fields, (field) => {
    const answered = valueAtPath(answer, field);
    return answered === undefined ? valueAtPath(sent, field) : answered;
  });
}

function listNewValues(
  fields: readonly string[],
  valueOf: (field: string) => unknown
): RowChangedValues {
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
    const value = valueOf(field) ?? null;
    changed.push(
      stableJson(value).length > MAX_CHANGED_VALUE_CHARS
        ? { field, valueOmitted: true }
        : { field, new: value }
    );
  }
  return omitted > 0 ? { changed, changedOmitted: omitted } : { changed };
}

/** Whether a read that answered `current` says nothing about `field` (its path is absent). */
function isAbsent(current: unknown, _next: unknown, field: string): boolean {
  return valueAtPath(current, field) === undefined;
}

/**
 * {@link buildChangedValues} for a read that may leave a field out: one the
 * read does not answer is listed with `new` only, never with a guessed
 * `previous: null`. `isUnread` decides which those are; by default a field
 * whose path is absent from `current`. Pure.
 */
export function buildReadChangedValues(
  current: unknown,
  next: unknown,
  fields: readonly string[],
  isUnread: (current: unknown, next: unknown, field: string) => boolean = isAbsent
): RowChangedValues {
  const unread = new Set(fields.filter((field) => isUnread(current, next, field)));
  const compared = buildChangedValues(
    current,
    next,
    fields.filter((field) => !unread.has(field))
  );
  const listed = buildWrittenValues(next, [...unread]);
  const all = [...compared.changed, ...listed.changed];
  const omitted =
    (compared.changedOmitted ?? 0) +
    (listed.changedOmitted ?? 0) +
    Math.max(0, all.length - MAX_CHANGED_FIELDS_PER_ROW);
  const changed = all.slice(0, MAX_CHANGED_FIELDS_PER_ROW);
  return omitted > 0 ? { changed, changedOmitted: omitted } : { changed };
}

/**
 * The top-level fields a payload writes, without those in `exclude`: for a
 * platform that replaces a sent field whole, so that comparing only the sent
 * leaves would hide what the write drops. A key containing a dot is left out,
 * as in {@link payloadFieldPaths}. Pure.
 */
export function payloadTopLevelFields(payload: unknown, exclude: readonly string[] = []): string[] {
  if (payload == null || typeof payload !== "object" || Array.isArray(payload)) return [];
  return Object.keys(payload).filter((key) => !key.includes(".") && !exclude.includes(key));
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

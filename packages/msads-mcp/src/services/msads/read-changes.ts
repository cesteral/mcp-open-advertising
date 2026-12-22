// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  MAX_CHANGED_FIELDS_PER_ROW,
  buildChangedValues,
  buildWrittenValues,
  type RowChangedValues,
} from "@cesteral/shared";

function valueAtPath(obj: unknown, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (cursor, part) =>
        cursor != null && typeof cursor === "object"
          ? (cursor as Record<string, unknown>)[part]
          : undefined,
      obj
    );
}

/** `Type` of each element of a polymorphic list such as `Settings`. */
function elementTypes(list: unknown[]): unknown[] {
  return list.map((e) => (e as { Type?: unknown } | null)?.Type).filter((t) => t !== undefined);
}

/**
 * Whether the read tells us nothing about `path`. A by-ids read leaves the
 * fields behind `ReturnAdditionalFields` absent or `null` (`CpmBid`, `CpvBid`,
 * some `BiddingScheme`s), and drops such elements from a list (`TargetSetting`
 * in `Settings`), so neither can be reported as the old value.
 */
function isUnread(current: unknown, next: unknown, path: string): boolean {
  const before = valueAtPath(current, path);
  if (before == null) return true;
  const after = valueAtPath(next, path);
  if (!Array.isArray(before) || !Array.isArray(after)) return false;
  const read = elementTypes(before);
  return elementTypes(after).some((type) => !read.includes(type));
}

/**
 * `buildChangedValues` against a Microsoft Ads read: a field the read does not
 * answer is listed with `new` only.
 */
export function buildReadChanges(
  current: unknown,
  next: unknown,
  fields: readonly string[]
): RowChangedValues {
  const unread = fields.filter((field) => isUnread(current, next, field));
  const compared = buildChangedValues(
    current,
    next,
    fields.filter((field) => !unread.includes(field))
  );
  const listed = buildWrittenValues(next, unread);
  const all = [...compared.changed, ...listed.changed];
  const omitted =
    (compared.changedOmitted ?? 0) +
    (listed.changedOmitted ?? 0) +
    Math.max(0, all.length - MAX_CHANGED_FIELDS_PER_ROW);
  const changed = all.slice(0, MAX_CHANGED_FIELDS_PER_ROW);
  return omitted > 0 ? { changed, changedOmitted: omitted } : { changed };
}

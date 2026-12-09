// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Client-side bounding of TikTok `/tool/*` option lists. The endpoints take no
 * paging or search parameter and answer in full (the live `/tool/region/` answer
 * was 10.9 MB), so the tool filters and pages what came back. The upstream call
 * is unchanged.
 */

export const DEFAULT_OPTION_LIMIT = 100;
export const MAX_OPTION_LIMIT = 1000;

export interface BoundOptionsParams {
  /** Case-insensitive substring of an entry's name field(s). */
  query?: string;
  /** Keep entries whose `region_code` is one of these (compared case-insensitively). */
  regionCodes?: string[];
  /** Keep entries whose `level` is one of these (compared case-insensitively). */
  levels?: string[];
  offset: number;
  limit: number;
}

export interface OptionListSummary {
  /** Entries in the list after filtering, before paging. */
  total: number;
  /** Entries in this page. */
  returned: number;
  /** Offset to pass for the next page, or null when this page reaches the end. */
  nextOffset: number | null;
}

export interface BoundedOptions {
  options: Record<string, unknown>;
  /** One summary per top-level array in the upstream answer. */
  lists: Record<string, OptionListSummary>;
  /** True when any list has entries beyond this page. */
  truncated: boolean;
  /** The smallest `nextOffset` across lists that have more, or null. */
  nextOffset: number | null;
  /** Largest filtered list size, for the uniform pagination block. */
  totalCount: number;
  warnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** String values a `query` is matched against: name-like fields, else every string field. */
function searchableStrings(entry: unknown): string[] {
  if (typeof entry === "string") return [entry];
  if (!isRecord(entry)) return [];
  const strings = Object.entries(entry).filter(
    (kv): kv is [string, string] => typeof kv[1] === "string"
  );
  const named = strings.filter(([key]) => /name/i.test(key));
  return (named.length > 0 ? named : strings).map(([, value]) => value);
}

function fieldFilter(
  list: unknown[],
  listKey: string,
  field: string,
  allowed: string[] | undefined,
  warnings: string[]
): unknown[] {
  if (!allowed || allowed.length === 0) return list;
  const wanted = new Set(allowed.map((v) => v.toLowerCase()));
  const carriesField = list.some((entry) => isRecord(entry) && field in entry);
  if (!carriesField) {
    if (list.length > 0) {
      warnings.push(
        `\`${listKey}\` entries carry no \`${field}\` field, so that filter was not applied`
      );
    }
    return list;
  }
  return list.filter((entry) => {
    if (!isRecord(entry)) return false;
    const value = entry[field];
    return typeof value === "string" && wanted.has(value.toLowerCase());
  });
}

/**
 * Filter, then page, every top-level array of an option answer; other fields
 * pass through unchanged. A non-object answer is returned as is.
 */
export function boundOptions(raw: unknown, params: BoundOptionsParams): BoundedOptions {
  const lists: Record<string, OptionListSummary> = {};
  const warnings: string[] = [];
  if (!isRecord(raw)) {
    return {
      options: raw === undefined ? {} : { value: raw },
      lists,
      truncated: false,
      nextOffset: null,
      totalCount: 0,
      warnings,
    };
  }

  const needle = params.query?.trim().toLowerCase();
  const options: Record<string, unknown> = {};
  let totalCount = 0;
  let nextOffset: number | null = null;

  for (const [key, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) {
      options[key] = value;
      continue;
    }
    let filtered: unknown[] = value;
    if (needle) {
      filtered = filtered.filter((entry) =>
        searchableStrings(entry).some((s) => s.toLowerCase().includes(needle))
      );
    }
    filtered = fieldFilter(filtered, key, "region_code", params.regionCodes, warnings);
    filtered = fieldFilter(filtered, key, "level", params.levels, warnings);

    const page = filtered.slice(params.offset, params.offset + params.limit);
    const end = params.offset + page.length;
    const next = end < filtered.length ? end : null;
    options[key] = page;
    lists[key] = { total: filtered.length, returned: page.length, nextOffset: next };
    totalCount = Math.max(totalCount, filtered.length);
    if (next !== null && (nextOffset === null || next < nextOffset)) nextOffset = next;
  }

  return { options, lists, truncated: nextOffset !== null, nextOffset, totalCount, warnings };
}

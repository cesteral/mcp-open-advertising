// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Per-row changed values on bulk and bid-adjust tools (contract 2.12.0,
 * mcp-open-advertising#514).
 *
 * A bulk row reports what it changed as `{ field, previous, new }` entries. The
 * same entries appear on a real write (on each applied `results[]` row) and on
 * a dry run (on each `projectedRows[]` row, built from a read and the symbolic
 * apply; a dry run keeps `results` empty). A row that failed, or could not be
 * read, carries no `changed`: no value is guessed. Where a real write does not
 * read the entity first, its rows carry `new` only, and the dry run is where
 * `previous` comes from.
 *
 * The schemas the tools advertise (`changedValueSchema`, `rowChangedValuesShape`,
 * `bulkProjectedRowSchema`) are defined here once and re-exported by
 * `@cesteral/shared`, so a reader parses with the exact shape the servers
 * publish. `bulkDryRunRowsSchema` and `bulkAppliedRowSchema` are the reader
 * side: they read only the fields a consumer needs from a whole response and
 * ignore the rest of each row.
 */

import { z } from "zod";

/** At most this many changed fields are listed on one row; the rest are counted. */
export const MAX_CHANGED_FIELDS_PER_ROW = 25;
/** A value whose JSON is longer than this is left out (`valueOmitted`). */
export const MAX_CHANGED_VALUE_CHARS = 512;

export interface ChangedValue {
  /** Field path as the platform names it (dot-separated). */
  field: string;
  /** Value before the write; `null` when unset. Absent where the connector did not read first. */
  previous?: unknown;
  /** Value after the write (real write) or after the symbolic apply (dry run); `null` when unset. */
  new?: unknown;
  /** Set when either value was too long to list; `previous` and `new` are then left out. */
  valueOmitted?: true;
}

export const changedValueSchema = z.object({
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

/**
 * The fields a bulk row adds to report its changes. Spread into a row's
 * `z.object({...})`.
 */
export const rowChangedValuesShape = {
  changed: z
    .array(changedValueSchema)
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

export interface BulkProjectedRow {
  /** Index of the item in the input array. */
  index: number;
  /** Entity ID the item targets, when it names one. */
  entityId?: string;
  /** Always true: a preview of the row, nothing was written. */
  projected: true;
  changed?: ChangedValue[];
  changedOmitted?: number;
  /** Why the row could not be projected (it would fail, or could not be read). */
  error?: string;
}

/**
 * One row of a dry run's `projectedRows[]`: what the row would change. A dry
 * run keeps `results` empty (Bulk Result Conventions), so its rows go here.
 */
export const bulkProjectedRowSchema = z.object({
  index: z.number().int().describe("Index of the item in the input array"),
  entityId: z.string().optional().describe("Entity ID the item targets, when it names one"),
  projected: z.literal(true).describe("Always true: a preview of the row, nothing was written"),
  ...rowChangedValuesShape,
  error: z
    .string()
    .optional()
    .describe("Why the row could not be projected (it would fail, or could not be read)"),
});

/**
 * Reader: the `projectedRows[]` of a bulk tool's dry-run structured content.
 * Absent on a connector that has not adopted per-row values yet, so a reader
 * falls back to the dry run's summary. Other response fields are ignored.
 */
export const bulkDryRunRowsSchema = z.object({
  projectedRows: z.array(bulkProjectedRowSchema).optional(),
});

export type BulkDryRunRows = z.infer<typeof bulkDryRunRowsSchema>;

/**
 * Reader: the part of a real write's `results[]` row a consumer reconciles
 * against the dry run. `index` is present where the tool's rows carry it; a
 * row without it is in request order. A row with no `changed` (failed, or not
 * read back) must never be taken as having applied the projected values.
 */
export const bulkAppliedRowSchema = z.object({
  index: z.number().int().optional(),
  entityId: z.string().optional(),
  success: z.boolean(),
  ...rowChangedValuesShape,
  error: z.string().optional(),
});

export type BulkAppliedRow = z.infer<typeof bulkAppliedRowSchema>;

/** Reader: the `results[]` of a bulk tool's real-write structured content. */
export const bulkAppliedRowsSchema = z.object({
  results: z.array(bulkAppliedRowSchema),
});

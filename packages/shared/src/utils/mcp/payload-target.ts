// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * A write tool names what it acts on in its own arguments (`entityId`,
 * `advertiserId`, ...). Those arguments are what a person reviews, what a dry
 * run previews and what a pause is matched against. A free-form payload
 * (`data`, `options`, ...) can carry the same id again. These helpers refuse a
 * payload that names a different target, so the call never writes to anything
 * but what its arguments say.
 *
 * Run the check on the dry run ({@link withTargetConflicts}) and on the real
 * call ({@link assertNoTargetConflicts}) before any confirmation or request.
 */

import type { DryRunValidationError } from "../../types/dry-run-result.js";
import { JsonRpcErrorCode, McpError } from "../mcp-errors.js";

export interface PayloadTarget {
  /** The tool argument that names the target, for the message. */
  argument: string;
  /** Its value. Absent: the call names no such target, so nothing is compared. */
  value: string | number | readonly (string | number)[] | null | undefined;
  /**
   * Payload fields that name the same thing. Case, `_` and `-` are ignored:
   * some platforms read field names case-insensitively, and a misspelt id is
   * better refused than dropped.
   */
  fields: readonly string[];
  /** Brings both sides to one form, e.g. strips Meta's `act_`. */
  normalize?: (id: string) => string;
}

const fieldKey = (name: string): string => name.replace(/[_-]/g, "").toLowerCase();

/** The comparable form of one id; undefined for anything that is not a plain id. */
function comparableId(value: unknown, normalize?: (id: string) => string): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const id = String(value).trim();
  if (id === "") return undefined;
  return normalize ? normalize(id) : id;
}

function namesSameTarget(value: unknown, target: PayloadTarget): boolean {
  const { value: named, normalize } = target;
  if (Array.isArray(named)) {
    if (!Array.isArray(value)) return false;
    const given = new Set(value.map((id) => comparableId(id, normalize)));
    const expected = new Set(named.map((id) => comparableId(id, normalize)));
    return given.size === expected.size && [...given].every((id) => id && expected.has(id));
  }
  const id = comparableId(value, normalize);
  return id !== undefined && id === comparableId(named, normalize);
}

const show = (value: unknown): string =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));

/**
 * One `CONFLICTING_FIELDS` error per top-level payload field that names a
 * different target than the tool's own argument. A field that repeats the
 * argument is fine. Anything that is not exactly the same id (null, an object,
 * a number that lost digits) is a conflict.
 */
export function payloadTargetConflicts(
  payload: unknown,
  targets: readonly PayloadTarget[],
  path = "data"
): DryRunValidationError[] {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return [];
  const errors: DryRunValidationError[] = [];
  for (const target of targets) {
    if (target.value === undefined || target.value === null || target.value === "") continue;
    const fields = new Set(target.fields.map(fieldKey));
    for (const [key, value] of Object.entries(payload)) {
      if (value === undefined || !fields.has(fieldKey(key))) continue;
      if (namesSameTarget(value, target)) continue;
      errors.push({
        code: "CONFLICTING_FIELDS",
        message:
          `${path}.${key} (${show(value)}) differs from ${target.argument} (${show(target.value)}). ` +
          `Leave ${key} out of ${path}, or make both the same.`,
        field: `${path}.${key}`,
      });
    }
  }
  return errors;
}

/** Refuse a real call whose payload names another target, before anything is sent. */
export function assertNoTargetConflicts(conflicts: readonly DryRunValidationError[]): void {
  if (conflicts.length === 0) return;
  throw new McpError(
    JsonRpcErrorCode.InvalidParams,
    `The payload names a different target than the call: ${conflicts.map((c) => c.message).join(" ")}`,
    { validationErrors: conflicts }
  );
}

/** The dry run of such a call: it would fail, for that reason. */
export function withTargetConflicts<
  T extends { wouldSucceed: boolean; validationErrors: DryRunValidationError[] },
>(dryRun: T, conflicts: readonly DryRunValidationError[]): T {
  if (conflicts.length === 0) return dryRun;
  return {
    ...dryRun,
    wouldSucceed: false,
    validationErrors: [...conflicts, ...dryRun.validationErrors],
  };
}

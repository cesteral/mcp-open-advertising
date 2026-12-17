// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Validation-only controls a governed write tool declares
 * (cesteral/cesteral-governance-layer owner ruling, 5 Dec 2026).
 *
 * Some platforms accept a switch inside the write's own payload that asks them
 * to check the change and not make it: Meta's
 * `execution_options: ["validate_only"]` on a Marketing API create or update.
 * A caller who sends one through a governed write gets a write that never
 * happens reported as a write. The connector knows where its tools pass such a
 * switch through to the platform; the governance layer does not. So the tool
 * declares it, and the governance layer refuses a call that turns it on, before
 * an approval exists and again before the approved write is sent.
 *
 * A declaration says where the switch is and what turns it on:
 *
 * - `path`: object keys from the top of the tool's arguments to the switch.
 *   The segment `"*"` stands for every element of an array at that point (a
 *   bulk tool's `items`); it matches nothing that is not an array, and it is
 *   never the first segment, because the arguments are an object.
 * - `arrayContains`: when present, the switch is on when the value at `path` is
 *   an array holding this value. An array sent as its JSON text counts too: a
 *   connector that form-encodes its upstream body (Meta's Graph client
 *   `JSON.stringify`s an array and sends a string as it is) puts the same bytes
 *   on the wire for both. Any other value at the path, an array without the
 *   value, or no value at all, leaves the switch off. Other values in the same
 *   array are not the switch: the call is refused or passed whole, never
 *   rewritten.
 * - no `arrayContains`: the switch is on when the key at `path` is present,
 *   whatever its value (the form a top-level `validate_only` control takes).
 * - `name`: the switch as a person would name it. A refusal names it.
 *
 * Only what is declared is refused. No declaration means nothing is refused,
 * and a value nested deeper than `path` is ordinary payload.
 */

import { z } from "zod";

/** The path segment that stands for every element of an array. */
export const VALIDATION_ONLY_CONTROL_ANY_ELEMENT = "*" as const;

export interface ValidationOnlyControl {
  /** The switch as a person would name it, e.g. "Meta's validate_only execution option". */
  name: string;
  /** Object keys from the top of the arguments; `"*"` = every element of an array there. */
  path: string[];
  /** On when the array at `path` holds this value; absent: on when the key at `path` is present. */
  arrayContains?: string;
}

export const validationOnlyControlSchema: z.ZodType<ValidationOnlyControl> = z
  .object({
    name: z.string().min(1).max(200),
    path: z.array(z.string().min(1).max(200)).min(1).max(16),
    arrayContains: z.string().min(1).max(200).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.path[0] === VALIDATION_ONLY_CONTROL_ANY_ELEMENT) {
      ctx.addIssue({
        // String literal (not `z.ZodIssueCode.custom`) for zod 3 / zod 4 parity.
        code: "custom",
        path: ["path", 0],
        message: 'The first path segment names a top-level argument; it cannot be "*".',
      });
    }
  });

function own(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The array a value stands for: itself, or the array its JSON text encodes. */
function asArray(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isOnAt(value: unknown, path: readonly string[], control: ValidationOnlyControl): boolean {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    if (control.arrayContains === undefined) return true;
    const array = asArray(value);
    return array !== null && array.includes(control.arrayContains);
  }
  if (segment === VALIDATION_ONLY_CONTROL_ANY_ELEMENT) {
    return Array.isArray(value) && value.some((element) => isOnAt(element, rest, control));
  }
  if (!isPlainRecord(value) || !own(value, segment)) return false;
  return isOnAt(value[segment], rest, control);
}

/**
 * Whether the arguments turn the declared switch on. The reference reading of
 * a declaration: a consumer that cannot import this function mirrors it.
 */
export function validationOnlyControlIsOn(
  args: Record<string, unknown>,
  control: ValidationOnlyControl
): boolean {
  return isOnAt(args, control.path, control);
}

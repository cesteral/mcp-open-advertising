// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * An id argument names what a call acts on, so it must be in the platform's own
 * id form. The tool factory refuses any other value before the tool's logic
 * runs, on a dry run and on a real call alike.
 *
 * The check runs at call time and not in the input schema, because a schema
 * change would move every governed tool's `definitionHash`.
 *
 * Which arguments are ids is read from the tool's input schema by name (`…Id`,
 * `…Ids`, `…Urn`, `id`), at any depth. Free-form payloads
 * (`z.record`) declare no fields and are not checked here.
 */

import type { z } from "zod";
import { JsonRpcErrorCode, McpError } from "../mcp-errors.js";

export interface IdForm {
  matches: (id: string) => boolean;
  /** Completes "expected …" in the refusal. */
  expected: string;
}

const NUMERIC = "(?:0|[1-9]\\d*)";

/** An id form from a regular expression that must match the whole value. */
export function idForm(pattern: RegExp, expected: string): IdForm {
  const whole = new RegExp(`^(?:${pattern.source})$`, pattern.flags.replace(/[gy]/g, ""));
  return { matches: (id) => whole.test(id), expected };
}

/** Digits. A leading zero is refused: it would be a second spelling of another id. */
export const NUMERIC_ID = idForm(new RegExp(NUMERIC), "digits only");

/** {@link NUMERIC_ID} for a client that sends the id as a JSON number. */
export const SAFE_INTEGER_ID: IdForm = {
  matches: (id) => NUMERIC_ID.matches(id) && Number.isSafeInteger(Number(id)),
  expected: "digits only, at most 9007199254740991",
};

/** Letters, digits and `. _ ~ : -`: characters that keep their meaning in a URL path segment. */
export const PLAIN_ID = idForm(
  /(?!\.{1,2}$)[A-Za-z0-9._~:-]+/,
  "letters, digits and the characters . _ ~ : -"
);

/**
 * An opaque handle the platform issued (a report task, a job). Only for a value
 * the client encodes in the URL or sends in a request body, never for one it
 * writes into a path as it is. `.` and `..` are refused because encoding does
 * not change them, and a path resolves them.
 */
export const OPAQUE_TOKEN = idForm(
  /(?!\.{1,2}$)[\x21-\x7e]+/,
  "printable characters without spaces"
);

/** A field that is named like an id but holds the caller's own text. */
export const FREE_TEXT: IdForm = { matches: () => true, expected: "any text" };

export interface IdForms {
  /** Every id argument `fields` does not name. */
  default: IdForm;
  /** By argument name, or by dotted path without array indexes (`scope.campaignId`), which wins. */
  fields?: Readonly<Record<string, IdForm>>;
}

const SHARED_FIELDS: Readonly<Record<string, IdForm>> = {
  // A creative asset of the governance layer (creative-asset.ts), not a platform id.
  "asset.assetId": PLAIN_ID,
};

const ID_NAME = /(?:^id|^ids|Id|Ids|_id|_ids|Urn|Urns)$/;

/** Whether an input field of this name holds an id. */
export const isIdFieldName = (name: string): boolean => ID_NAME.test(name);

interface ZodDefLike {
  type?: string;
  innerType?: z.ZodTypeAny;
  in?: z.ZodTypeAny;
  out?: z.ZodTypeAny;
  getter?: () => z.ZodTypeAny;
  element?: z.ZodTypeAny;
  options?: z.ZodTypeAny[];
  left?: z.ZodTypeAny;
  right?: z.ZodTypeAny;
  shape?: Record<string, z.ZodTypeAny>;
  valueType?: z.ZodTypeAny;
}

// `_zod.def`, not `instanceof`: a server package can resolve its own copy of zod.
const defOf = (schema: z.ZodTypeAny | undefined): ZodDefLike =>
  (schema as unknown as { _zod?: { def?: ZodDefLike } } | undefined)?._zod?.def ?? {};

/** The schemas a wrapper or a composition stands for; empty for anything else. */
function innerSchemas(def: ZodDefLike): z.ZodTypeAny[] {
  if (def.getter) return [def.getter()];
  return [def.innerType, def.in, def.out, def.left, def.right, ...(def.options ?? [])].filter(
    (s): s is z.ZodTypeAny => s !== undefined
  );
}

export interface DeclaredId {
  /** `items[0].entityId` */
  path: string;
  /** `items.entityId` */
  fieldPath: string;
  name: string;
  value: string;
}

/** Every value `input` holds in a field that `schema` declares and whose name is an id's. */
export function declaredIds(schema: z.ZodTypeAny, input: unknown): DeclaredId[] {
  const found = new Map<string, DeclaredId>();

  const visit = (
    node: z.ZodTypeAny | undefined,
    value: unknown,
    at: Omit<DeclaredId, "value">
  ): void => {
    if (value === undefined || value === null) return;
    const def = defOf(node);
    if (def.type === "object" && typeof value === "object") {
      for (const [key, child] of Object.entries(def.shape ?? {})) {
        visit(child, (value as Record<string, unknown>)[key], {
          path: at.path ? `${at.path}.${key}` : key,
          fieldPath: at.fieldPath ? `${at.fieldPath}.${key}` : key,
          name: key,
        });
      }
    } else if (def.type === "array" && Array.isArray(value)) {
      value.forEach((item, i) => visit(def.element, item, { ...at, path: `${at.path}[${i}]` }));
    } else if (def.type === "record" && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        visit(def.valueType, item, {
          path: `${at.path}.${key}`,
          fieldPath: `${at.fieldPath}.*`,
          name: "",
        });
      }
    } else {
      const inner = innerSchemas(def);
      if (inner.length > 0) {
        for (const schemaInside of inner) visit(schemaInside, value, at);
      } else if (
        (typeof value === "string" || typeof value === "number") &&
        isIdFieldName(at.name)
      ) {
        found.set(at.path, { ...at, value: String(value) });
      }
    }
  };

  visit(schema, input, { path: "", fieldPath: "", name: "" });
  return [...found.values()];
}

/** The form a server expects of one id argument. */
export function idFormOf(id: Pick<DeclaredId, "fieldPath" | "name">, forms: IdForms): IdForm {
  return (
    forms.fields?.[id.fieldPath] ??
    SHARED_FIELDS[id.fieldPath] ??
    forms.fields?.[id.name] ??
    forms.default
  );
}

/** Refuse a call that carries an id not in its platform's form. */
export function assertIdForms(
  toolName: string,
  schema: z.ZodTypeAny,
  input: unknown,
  forms: IdForms = { default: PLAIN_ID }
): void {
  const issues = declaredIds(schema, input).flatMap((id) => {
    const form = idFormOf(id, forms);
    return form.matches(id.value)
      ? []
      : [{ path: id.path, message: `not a valid id (expected ${form.expected})` }];
  });
  if (issues.length === 0) return;
  throw new McpError(
    JsonRpcErrorCode.InvalidParams,
    `Invalid arguments for tool ${toolName}: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
    { reason: "malformed_id", issues }
  );
}

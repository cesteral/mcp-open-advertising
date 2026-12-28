// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The read behind a bulk dry run's `projectedRows` (#514): `GET /{id}` for the
 * fields an item sends, one read per item.
 */

import {
  buildReadChangedValues,
  payloadTopLevelFields,
  type RequestContext,
  type RowChangedValues,
} from "@cesteral/shared";
import type { MetaService } from "../../../services/meta/meta-service.js";
import { getEntityConfig, type MetaEntityType } from "./entity-mapping.js";

/** Fields every node a bulk call can write has, for a call that names no `entityType`. */
const UNTYPED_FIELDS = ["name", "status"];

/**
 * The fields an item changes: each top-level field it sends, whole (Graph
 * replaces a sent `targeting` or list), without the node's own id and the
 * request control `execution_options`. With `validate_only` there, Graph checks
 * the update and writes nothing, so the item changes no field.
 */
export function metaWrittenFields(data: unknown): string[] {
  const options = (data as Record<string, unknown> | null | undefined)?.execution_options;
  if (options !== undefined && JSON.stringify(options).includes("validate_only")) return [];
  return payloadTopLevelFields(data, ["id", "execution_options"]);
}

/**
 * Graph answers some numbers as strings (`daily_budget: "5000"`) and accepts
 * either form, so a read value is put in the form it was sent in before the two
 * are compared; otherwise an unchanged budget would read as a change.
 */
function inSentForm(read: unknown, sent: unknown): unknown {
  if (typeof read === "string" && typeof sent === "number" && String(Number(read)) === read) {
    return Number(read);
  }
  return typeof read === "number" && typeof sent === "string" ? String(read) : read;
}

/**
 * Read one entity and list what `data` would change. Only fields the entity
 * type is known to answer are asked for, because Graph refuses a whole read
 * that names a field the node lacks (`(#100)`); the others are listed with
 * `new` only.
 */
export async function readMetaChanges(
  metaService: Pick<MetaService, "getEntity">,
  entityType: MetaEntityType | undefined,
  entityId: string,
  data: Record<string, unknown>,
  context: RequestContext
): Promise<RowChangedValues> {
  const fields = metaWrittenFields(data);
  const known = entityType ? getEntityConfig(entityType).defaultFields : UNTYPED_FIELDS;
  const current = (await metaService.getEntity(
    // The type only picks default fields, and these are named.
    entityType ?? "campaign",
    entityId,
    ["id", ...fields.filter((field) => known.includes(field))],
    context
  )) as unknown as Record<string, unknown>;
  const comparable = Object.fromEntries(
    Object.entries(current ?? {}).map(([key, value]) => [key, inSentForm(value, data[key])])
  );
  return buildReadChangedValues(comparable, data, fields);
}

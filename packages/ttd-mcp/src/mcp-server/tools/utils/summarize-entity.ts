// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { getEntityConfig, type TtdEntityType } from "./entity-mapping.js";

/**
 * What a batch result carries per entity: its ID, its name and the fields the
 * caller sent. A whole TTD entity is about 4 KB, so a batch of 50 would put
 * some 200 KB into the model's context. `ttd_get_entity` returns the rest.
 */
export function summarizeTtdEntity(
  entityType: TtdEntityType,
  entity: unknown,
  sentFields: string[] = []
): Record<string, unknown> | undefined {
  if (!entity || typeof entity !== "object") return undefined;
  const record = entity as Record<string, unknown>;
  const nameField = entityType === "adGroup" ? "AdGroupName" : "CampaignName";
  const keys = [getEntityConfig(entityType).idField, nameField, ...sentFields];
  return Object.fromEntries(keys.filter((k) => k in record).map((k) => [k, record[k]]));
}

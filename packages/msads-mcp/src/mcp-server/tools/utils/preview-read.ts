// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The reads behind a bulk dry run's `projectedRows` (#514). Microsoft Ads
 * reads by ids, so the ids are fetched in chunks, one request per chunk.
 */

import type { RequestContext } from "@cesteral/shared";
import type { MsAdsService } from "../../../services/msads/msads-service.js";
import { getEntityConfig, type MsAdsEntityType } from "./entity-mapping.js";

/**
 * Ids per by-ids read: the "maximum identifiers" each operation documents
 * (GetCampaignsByIds 100, GetAdGroupsByIds 1,000, GetKeywordsByIds 1,000,
 * GetAdsByIds 20). Other types use the smallest of these.
 */
const PREVIEW_CHUNK: Partial<Record<MsAdsEntityType, number>> = {
  campaign: 100,
  adGroup: 1000,
  keyword: 1000,
};
const PREVIEW_CHUNK_DEFAULT = 20;

/**
 * Why this call cannot read `entityType` at all (a by-ids field it has no
 * input for, such as `AdExtensionType`), or `undefined` when it can. Not a
 * validation failure: the write itself does not need the field.
 */
export function previewUnavailable(
  entityType: MsAdsEntityType,
  params: Record<string, unknown>
): string | undefined {
  const missing = (getEntityConfig(entityType).requiredGetByIdsFields ?? []).filter(
    (field) => params[field] === undefined
  );
  return missing.length > 0
    ? `not read: reading a ${entityType} needs ${missing.join(", ")}, which this call does not carry`
    : undefined;
}

/** A reader of one current entity by id; a chunk is fetched once, when first asked for. */
export function chunkedEntityReader(
  service: MsAdsService,
  entityType: MsAdsEntityType,
  ids: readonly string[],
  params: Record<string, unknown>,
  context: RequestContext
): (id: string) => Promise<Record<string, unknown>> {
  const unique = [...new Set(ids.filter((id) => Number.isFinite(Number(id)) && id.trim()))];
  const chunks = new Map<number, Promise<Record<string, unknown>[]>>();
  const { idField, displayName } = getEntityConfig(entityType);
  const size = PREVIEW_CHUNK[entityType] ?? PREVIEW_CHUNK_DEFAULT;

  return async (id) => {
    const position = unique.indexOf(id);
    if (position < 0) throw new Error(`${displayName} ID ${id} is not a number`);
    const n = Math.floor(position / size);
    let chunk = chunks.get(n);
    if (!chunk) {
      chunk = service
        .getEntity(entityType, unique.slice(n * size, (n + 1) * size), params, context)
        .then((r) => r.entities as unknown as Record<string, unknown>[]);
      chunks.set(n, chunk);
    }
    const found = (await chunk).find((e) => e && String(e[idField]) === id);
    if (!found) throw new Error(`${displayName} ${id} not found`);
    return found;
  };
}

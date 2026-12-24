// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The per-row changed values (#514) of the Amazon DSP bulk tools: which fields
 * an update item writes, and the batched `query/{resource}` read behind a dry
 * run's `projectedRows`.
 */

import {
  batchedEntityReader,
  buildAcceptedValues,
  payloadTopLevelFields,
  type DryRunValidationError,
  type RequestContext,
  type RowChangedValues,
} from "@cesteral/shared";
import type { AmazonDspService } from "../../../services/amazon-dsp/amazon-dsp-service.js";
import type { AmazonDspUnifiedEntity } from "../../../services/amazon-dsp/types.js";
import { translateUpdatePayload } from "../../../services/amazon-dsp/unified-payload.js";
import {
  getCanonicalEntityType,
  getEntityContract,
  type AmazonDspEntityType,
} from "./entity-mapping.js";

/** Ids per read: every bulk update tool takes at most 50, and each id filter at least 100. */
const READ_CHUNK = 50;

/** A reader of the batch's current entities: one query for all of them. */
export function amazonDspEntityReader(
  service: Pick<AmazonDspService, "getEntitiesByIds">,
  entityType: AmazonDspEntityType,
  accountId: string,
  ids: readonly string[],
  context: RequestContext
): (id: string) => Promise<AmazonDspUnifiedEntity> {
  return batchedEntityReader({
    ids: ids.filter((id) => id.trim()),
    size: READ_CHUNK,
    readChunk: (chunk) => service.getEntitiesByIds(entityType, accountId, chunk, context),
    label: getEntityContract(entityType).displayName,
  });
}

/** Why the reads of a dry run were skipped, when the batch would be refused for its size. */
export function skipReadReason(
  capacityError: DryRunValidationError | undefined
): string | undefined {
  return capacityError ? "not read: the batch exceeds the rate limiter's capacity" : undefined;
}

/**
 * The item an update sends (legacy field names already mapped to Amazon's) and
 * the fields it writes: each top-level field whole, without the primary key.
 */
export function amazonDspWrittenItem(
  entityType: AmazonDspEntityType,
  entityId: string,
  data: Record<string, unknown>,
  accountId: string
): { item: Record<string, unknown>; fields: string[] } {
  const { item } = translateUpdatePayload(
    getCanonicalEntityType(entityType),
    entityId,
    data,
    accountId
  );
  return {
    item,
    fields: payloadTopLevelFields(item, [getEntityContract(entityType).unified.idField]),
  };
}

/**
 * What an applied update wrote: a plain field as Amazon answered it, else as
 * sent. An object or list is always reported as sent, because Amazon answers
 * it with read-only parts added (`bid.currencyCode`, a budget's ids).
 */
export function amazonDspAcceptedValues(
  answer: AmazonDspUnifiedEntity | undefined,
  { item, fields }: { item: Record<string, unknown>; fields: string[] }
): RowChangedValues {
  const plain = Object.fromEntries(
    Object.entries(answer ?? {}).filter(
      ([field, value]) => typeof value !== "object" && typeof item[field] !== "object"
    )
  );
  return buildAcceptedValues(plain, item, fields);
}

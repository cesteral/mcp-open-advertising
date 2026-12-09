// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { majorToMinorUnits } from "@cesteral/shared";
import type { NormalizedEntitySnapshot, RequestContext } from "@cesteral/shared";
import {
  budgetKindOf,
  ENTITY_KIND_MAP,
  normalizeStatus,
  snapshotAccountId,
  snapshotParentsOf,
  snapshotSchedule,
  resolveTiktokCurrency,
  type TiktokServiceLike,
} from "./capture-snapshot.js";
import { getSmartPlusEntityConfig, type SmartPlusEntityType } from "./smart-plus-mapping.js";

/**
 * Canonical snapshots for Upgraded Smart+ entities.
 *
 * The legacy builder (`capture-snapshot.ts`) shares the status mapping. The
 * Smart+ create / get responses carry
 * `operation_status` (`ENABLE` / `DISABLE` / `DELETE`; ads also `FROZEN`, "the ad
 * is terminated and cannot be enabled"), and a Smart+ campaign's default budget
 * mode is `BUDGET_MODE_DYNAMIC_DAILY_BUDGET` (an average daily budget), which the
 * legacy builder shares that mapping (`budgetKindOf`).
 */

/** Pure builder: `current` overlaid with `patch`, normalized. */
export function buildSmartPlusSnapshot(
  entityType: string,
  entityId: string,
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
  currency: string,
  fallbackAccountId?: string
): NormalizedEntitySnapshot | null {
  const entityKind = ENTITY_KIND_MAP[entityType];
  if (!entityKind) return null;

  const merged = { ...current, ...patch } as Record<string, any>;

  let money: { amountMinor: number; currency: string } | null = null;
  let isDaily = false;
  let isLifetime = false;
  if (entityKind !== "ad") {
    const amountMinor = majorToMinorUnits(merged.budget, currency);
    money = amountMinor != null ? { amountMinor, currency } : null;
    ({ isDaily, isLifetime } = budgetKindOf(merged.budget_mode));
  }

  const displayName =
    typeof merged.campaign_name === "string" && entityKind === "campaign"
      ? merged.campaign_name
      : typeof merged.adgroup_name === "string" && entityKind === "ad_group"
        ? merged.adgroup_name
        : typeof merged.ad_name === "string"
          ? merged.ad_name
          : null;

  return {
    schemaVersion: 1,
    platform: "tiktok",
    entityKind,
    platformEntityId: entityId,
    displayName,
    accountId: snapshotAccountId(merged, fallbackAccountId),
    status: normalizeStatus(merged.operation_status, merged.secondary_status),
    budget: {
      daily: isDaily ? money : null,
      lifetime: isLifetime ? money : null,
    },
    schedule: snapshotSchedule(merged),
    ...snapshotParentsOf(entityKind, merged),
  };
}

/** Normalize an entity already in hand (a create / update response). No I/O. */
export function smartPlusSnapshotFromEntity(
  entityType: string,
  entityId: string,
  entity: Record<string, unknown>,
  currency: string,
  fallbackAccountId?: string
): NormalizedEntitySnapshot | undefined {
  if (!ENTITY_KIND_MAP[entityType]) return undefined;
  if (
    !entity ||
    (entity.operation_status == null &&
      entity.campaign_name == null &&
      entity.adgroup_name == null &&
      entity.ad_name == null &&
      entity.budget == null)
  ) {
    return undefined;
  }
  return (
    buildSmartPlusSnapshot(entityType, entityId, entity, {}, currency, fallbackAccountId) ??
    undefined
  );
}

export interface SmartPlusServiceLike
  extends Pick<TiktokServiceLike, "advertiserId" | "getAccountCurrency"> {
  getSmartPlusEntity?: (
    entityType: SmartPlusEntityType,
    entityId: string,
    context?: RequestContext
  ) => Promise<unknown>;
}

/** Read through the Smart+ get endpoint and normalize; undefined when the read fails. */
export async function captureSmartPlusEntity(
  service: SmartPlusServiceLike,
  entityType: SmartPlusEntityType,
  entityId: string,
  context: RequestContext
): Promise<{ entity: Record<string, unknown>; snapshot?: NormalizedEntitySnapshot } | undefined> {
  if (!service.getSmartPlusEntity) return undefined;
  try {
    const current = (await service.getSmartPlusEntity(entityType, entityId, context)) as
      | Record<string, unknown>
      | undefined;
    if (!current || typeof current !== "object") return undefined;
    const currency = await resolveTiktokCurrency(service, entityType, current, context);
    const snapshot = buildSmartPlusSnapshot(
      entityType,
      entityId,
      current,
      {},
      currency,
      service.advertiserId
    );
    return { entity: current, ...(snapshot ? { snapshot } : {}) };
  } catch {
    return undefined;
  }
}

/** The id a Smart+ create / get response carries for this entity type. */
export function smartPlusIdOf(
  entityType: SmartPlusEntityType,
  entity: Record<string, unknown>
): string {
  const id = entity[getSmartPlusEntityConfig(entityType).idField];
  return id == null ? "" : String(id);
}

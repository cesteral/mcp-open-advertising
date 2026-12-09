// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Snapshot capture helpers for TikTok `update_entity`. R3-U4 wiring.
 *
 * The same read-and-normalize logic is reused for:
 * - Symbolic dry-run (R3-U4): read the current entity, shallow-merge the
 *   patch, normalize.
 * - Real-write before/after (R3-U4): read pre-state at handler start, execute
 *   the POST, normalize the updated entity the POST returns (with a re-read
 *   fallback), normalize both.
 *
 * Governed scope is `campaign`, `adGroup` (ad-group-equivalent) and `ad` — the
 * TikTok entities that carry an `operation_status`. `creative` has no canonical entity
 * kind and falls through.
 *
 * TikTok budget amounts are expressed in the advertiser's currency major
 * units, and no entity names that currency, so it is read from the advertiser
 * (`resolveTiktokCurrency`). The canonical snapshot stores its ISO 4217 minor
 * units. `ad` entities carry no budget — their snapshot budget is `{daily:null,
 * lifetime:null}`.
 */

import { majorToMinorUnits, resolveSnapshotCurrency, UNKNOWN_CURRENCY } from "@cesteral/shared";
import type {
  CanonicalEntityKind,
  CanonicalStatus,
  NormalizedEntitySnapshot,
  RequestContext,
} from "@cesteral/shared";

export interface TiktokServiceLike {
  // Loosened from `TikTokService.getEntity` (generic over the entity-type
  // union) so the helper accepts arbitrary `entityType` strings.
  getEntity?: (entityType: any, entityId: string, context?: RequestContext) => Promise<unknown>;
  /** ISO 4217 currency of the session's advertiser (`TikTokService.getAccountCurrency`). */
  getAccountCurrency?: (context?: RequestContext) => Promise<string>;
}

/**
 * Public `entityType` input → canonical kind. TikTok's `campaign` is the
 * campaign-level object, `adGroup` the ad-group-level object, and `ad` the
 * ad-level object. `creative` is intentionally absent — out of governed scope.
 */
export const ENTITY_KIND_MAP: Record<string, CanonicalEntityKind> = {
  campaign: "campaign",
  adGroup: "ad_group",
  ad: "ad",
};

/**
 * TikTok reads (`campaign/get/`, `adgroup/get/`, `ad/get/`) carry the
 * advertiser's own on/off switch as `operation_status` (`ENABLE` / `DISABLE` /
 * `DELETE`), the same field and values the status-update writes use, so a dry-run
 * patch and a read overlay on one key. `secondary_status` (the delivery state,
 * `CAMPAIGN_STATUS_DELIVERY_OK` and the like) is not the canonical status. The
 * `status` field the v1.3 read endpoints reject is not read.
 */
export function normalizeStatus(raw: unknown): {
  canonical: CanonicalStatus;
  platformRaw: string;
} {
  const platformRaw = typeof raw === "string" ? raw : "";
  let canonical: CanonicalStatus = "unknown";
  if (platformRaw === "ENABLE") canonical = "active";
  else if (platformRaw === "DISABLE") canonical = "paused";
  else if (platformRaw === "DELETE") canonical = "deleted";
  return { canonical, platformRaw };
}

/** The entity fields that carry an amount, and so need a currency. */
const AMOUNT_FIELDS = ["budget"] as const;

/**
 * The currency a snapshot of `entity` is stated in: the advertiser's, or XXX when
 * it cannot be read. `entity` is what the snapshot is built from: with no amount
 * in it, or no canonical kind, there is nothing to label and nothing is read.
 */
export async function resolveTiktokCurrency(
  service: TiktokServiceLike,
  entityType: string,
  entity: Record<string, unknown>,
  context?: RequestContext
): Promise<string> {
  const hasAmount = AMOUNT_FIELDS.some((field) => entity[field] != null);
  if (!ENTITY_KIND_MAP[entityType] || !hasAmount) return UNKNOWN_CURRENCY;
  const lookup = service.getAccountCurrency?.bind(service);
  return resolveSnapshotCurrency(lookup && (() => lookup(context)));
}

/**
 * Pure builder: combine `current` + `patch` into a canonical snapshot. TikTok
 * updates are POST overlays, so the patch is a shallow overlay (mirrors the
 * platform's own write semantics).
 *
 * Used by both the dry-run symbolic apply (patch = requested mutation) and the
 * real-write `after` capture (patch = `{}`, current = post-write entity).
 */
export function buildTiktokSnapshot(
  entityType: string,
  entityId: string,
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
  currency: string
): NormalizedEntitySnapshot | null {
  const entityKind = ENTITY_KIND_MAP[entityType];
  if (!entityKind) return null;

  const merged = { ...current, ...patch } as Record<string, any>;

  // `ad` entities carry no budget; `campaign` / `adGroup` carry a flat
  // `budget` number with a sibling `budget_mode`.
  let money: { amountMinor: number; currency: string } | null = null;
  let isDaily = false;
  let isLifetime = false;
  if (entityKind !== "ad") {
    const amountMinor = majorToMinorUnits(merged.budget, currency);
    money = amountMinor != null ? { amountMinor, currency } : null;
    isDaily = merged.budget_mode === "BUDGET_MODE_DAY";
    isLifetime = merged.budget_mode === "BUDGET_MODE_TOTAL";
  }

  const displayName =
    typeof merged.campaign_name === "string"
      ? merged.campaign_name
      : typeof merged.adgroup_name === "string"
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
    accountId: typeof merged.advertiser_id === "string" ? merged.advertiser_id : null,
    status: normalizeStatus(merged.operation_status),
    budget: {
      daily: isDaily ? money : null,
      lifetime: isLifetime ? money : null,
    },
    schedule: {
      startAt: typeof merged.schedule_start_time === "string" ? merged.schedule_start_time : null,
      endAt: typeof merged.schedule_end_time === "string" ? merged.schedule_end_time : null,
    },
  };
}

/**
 * Read the entity through the service layer and normalize. Returns `undefined`
 * if the entity type is out of governed scope or the read fails — callers
 * leave the corresponding `before` / `after` field undefined rather than
 * throwing.
 */
export async function captureTiktokSnapshot(
  service: TiktokServiceLike,
  entityType: string,
  entityId: string,
  context: RequestContext
): Promise<NormalizedEntitySnapshot | undefined> {
  return (await captureTiktokEntity(service, entityType, entityId, context))?.snapshot;
}

/**
 * {@link captureTiktokSnapshot}, also returning the raw entity it read — so a
 * caller that needs a field the snapshot drops (an ad's `adgroup_id`, which
 * TikTok's ad/update/ body requires) does not read the entity twice. Same
 * best-effort contract: undefined when out of scope or the read fails.
 */
export async function captureTiktokEntity(
  service: TiktokServiceLike,
  entityType: string,
  entityId: string,
  context: RequestContext
): Promise<{ entity: Record<string, unknown>; snapshot?: NormalizedEntitySnapshot } | undefined> {
  if (!ENTITY_KIND_MAP[entityType] || !service.getEntity) return undefined;
  try {
    const current = (await service.getEntity(entityType, entityId, context)) as
      | Record<string, unknown>
      | undefined;
    if (!current || typeof current !== "object") return undefined;
    const currency = await resolveTiktokCurrency(service, entityType, current, context);
    const snapshot = buildTiktokSnapshot(entityType, entityId, current, {}, currency);
    return { entity: current, ...(snapshot ? { snapshot } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * Normalize an entity object already in hand (e.g. the entity returned by the
 * TikTok update POST). No I/O.
 *
 * Returns undefined when the object carries none of the fields the canonical
 * snapshot surfaces (status, name, budget) — callers should fall back to a
 * re-read rather than emit a snapshot derived from absent data.
 */
export function snapshotFromTiktokEntity(
  entityType: string,
  entityId: string,
  entity: Record<string, unknown>,
  currency: string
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
  const snapshot = buildTiktokSnapshot(entityType, entityId, entity, {}, currency);
  return snapshot ?? undefined;
}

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

import {
  buildSnapshotParents,
  majorToMinorUnits,
  resolveSnapshotCurrency,
  UNKNOWN_CURRENCY,
} from "@cesteral/shared";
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
  /** The session's advertiser id (`TikTokService.advertiserId`), the `accountId` fallback. */
  advertiserId?: string;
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
 *
 * The one exception is deletion. A deleted entity still reads back with
 * `operation_status: "DISABLE"`; only `secondary_status` says
 * `{CAMPAIGN,ADGROUP,AD}_STATUS_DELETE` (seen live, 2026-12-09, after
 * `adgroup/status/update/` with DELETE). So a `_STATUS_DELETE` secondary status
 * wins and reports `deleted`, with that value as `platformRaw`.
 */
export function normalizeStatus(
  raw: unknown,
  secondaryStatus?: unknown
): {
  canonical: CanonicalStatus;
  platformRaw: string;
} {
  if (typeof secondaryStatus === "string" && secondaryStatus.endsWith("_STATUS_DELETE")) {
    return { canonical: "deleted", platformRaw: secondaryStatus };
  }
  const platformRaw = typeof raw === "string" ? raw : "";
  let canonical: CanonicalStatus = "unknown";
  if (platformRaw === "ENABLE") canonical = "active";
  else if (platformRaw === "DISABLE") canonical = "paused";
  else if (platformRaw === "DELETE") canonical = "deleted";
  return { canonical, platformRaw };
}

/**
 * The pieces of a snapshot the legacy and Upgraded Smart+ builders share, so a
 * budget mode, an account id or a parent is read one way.
 */

/**
 * `BUDGET_MODE_DAY` is a daily budget and so is `BUDGET_MODE_DYNAMIC_DAILY_BUDGET`
 * (TikTok's default campaign mode, an average daily budget); `BUDGET_MODE_TOTAL`
 * is a lifetime budget. `BUDGET_MODE_INFINITE` (and an absent mode) is neither.
 */
export function budgetKindOf(budgetMode: unknown): { isDaily: boolean; isLifetime: boolean } {
  return {
    isDaily: budgetMode === "BUDGET_MODE_DAY" || budgetMode === "BUDGET_MODE_DYNAMIC_DAILY_BUDGET",
    isLifetime: budgetMode === "BUDGET_MODE_TOTAL",
  };
}

/**
 * The advertiser the entity belongs to: its own `advertiser_id` (TikTok returns
 * a string; a number is stringified), else the session's advertiser the read was
 * made for, else null.
 */
export function snapshotAccountId(
  merged: Record<string, unknown>,
  fallbackAccountId?: string
): string | null {
  const own = merged.advertiser_id;
  if (typeof own === "string" && own.trim()) return own.trim();
  if (typeof own === "number" && Number.isFinite(own)) return String(own);
  return fallbackAccountId?.trim() || null;
}

/**
 * `schedule_start_time` / `schedule_end_time` are ad group fields only (a
 * campaign has no schedule). The contract takes any string, so TikTok's own
 * `YYYY-MM-DD HH:MM:SS` is passed through unchanged: it names no zone, and
 * guessing one would be wrong.
 */
export function snapshotSchedule(merged: Record<string, unknown>): {
  startAt: string | null;
  endAt: string | null;
} {
  const text = (raw: unknown) => (typeof raw === "string" && raw.trim() ? raw : null);
  return { startAt: text(merged.schedule_start_time), endAt: text(merged.schedule_end_time) };
}

/**
 * An ad group's and an ad's campaign: the only ancestor kind the contract has
 * (`campaign` / `insertion_order`; an ad group is neither). A campaign has none
 * above it (its advertiser is `accountId`). Absent means unknown, so a response
 * without `campaign_id` yields no key.
 */
export function snapshotParentsOf(
  entityKind: CanonicalEntityKind,
  merged: Record<string, unknown>
): { parents?: NonNullable<ReturnType<typeof buildSnapshotParents>> } {
  if (entityKind === "campaign") return {};
  const parents = buildSnapshotParents([
    { kind: "campaign", id: merged.campaign_id, name: merged.campaign_name },
  ]);
  return parents ? { parents } : {};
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
 * The one new ad of an `ad/create/` body or answer, both of which list ads under `creatives`.
 * Anything else, or more than one ad, is returned as it is.
 */
export function newAdOf(
  entityType: string,
  record: Record<string, unknown>
): Record<string, unknown> {
  const ads = record?.creatives;
  if (entityType !== "ad" || !Array.isArray(ads) || ads.length !== 1) return record;
  const { creatives: _ads, ...rest } = record;
  return { ...rest, ...(ads[0] as Record<string, unknown>) };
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
  currency: string,
  fallbackAccountId?: string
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
    ({ isDaily, isLifetime } = budgetKindOf(merged.budget_mode));
  }

  // The entity's own name field: ad group and ad reads also carry their
  // ancestors' names (campaign_name, adgroup_name), which are not theirs.
  const ownNameField =
    entityKind === "campaign"
      ? "campaign_name"
      : entityKind === "ad_group"
        ? "adgroup_name"
        : "ad_name";
  const displayName = typeof merged[ownNameField] === "string" ? merged[ownNameField] : null;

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
    const snapshot = buildTiktokSnapshot(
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
  const snapshot = buildTiktokSnapshot(
    entityType,
    entityId,
    entity,
    {},
    currency,
    fallbackAccountId
  );
  return snapshot ?? undefined;
}

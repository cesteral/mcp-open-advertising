// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Snapshot capture helpers for TTD `update_entity`. R3-U2 wiring.
 *
 * The same read-and-normalize logic is reused for:
 * - Symbolic dry-run (R3-U2): read the current entity, shallow-merge the
 *   patch, normalize.
 * - Real-write before/after (R3-U2): read pre-state at handler start, execute
 *   the PUT, normalize the updated entity the PUT returns (with a re-read
 *   fallback), normalize both.
 *
 * Governed scope is `campaign` and `adGroup` — the TTD entities that carry an
 * `Availability` status. `advertiser` / `creative` / `conversionTracker` have
 * no canonical entity kind and fall through.
 *
 * TTD budget amounts (`DailyBudget`, `Budget`) are `{ Amount, CurrencyCode }`
 * objects in the advertiser-currency major units; the canonical snapshot
 * stores that currency's ISO 4217 minor units, and "XXX" for a budget that
 * names no currency. `campaign` carries both budget fields at the top level;
 * an `adGroup` carries them in the `RTBAttributes.BudgetSettings` object.
 *
 * A campaign's flight is `StartDate` / `EndDate`, UTC without a zone
 * designator. An ad group is also switched off by `IsEnabled: false`, which
 * leaves its `Availability` at "Available". Its payload names no advertiser
 * either; `withAdvertiserId` takes that from the campaign.
 */

import { buildSnapshotParents, majorToMinorUnits, snapshotCurrency } from "@cesteral/shared";
import type {
  CanonicalEntityKind,
  CanonicalStatus,
  NormalizedEntitySnapshot,
  RequestContext,
} from "@cesteral/shared";

export interface TtdServiceLike {
  // Loosened from `TtdService.getEntity` (generic over the entity-type union)
  // so the helper accepts arbitrary `entityType` strings.
  getEntity?: (entityType: any, entityId: string, context?: RequestContext) => Promise<unknown>;
}

/**
 * Public `entityType` input → canonical kind. TTD's `campaign` is the
 * campaign-level object and `adGroup` the ad-group-level object.
 * `advertiser` / `creative` / `conversionTracker` are out of governed scope.
 */
export const ENTITY_KIND_MAP: Record<string, CanonicalEntityKind> = {
  campaign: "campaign",
  adGroup: "ad_group",
};

const STATUS_MAP: Record<string, CanonicalStatus> = {
  Available: "active",
  Paused: "paused",
  Archived: "archived",
};

function normalizeStatus(
  raw: unknown,
  disabled: boolean
): { canonical: CanonicalStatus; platformRaw: string } {
  const platformRaw = typeof raw === "string" ? raw : "";
  const canonical = STATUS_MAP[platformRaw] ?? "unknown";
  return { canonical: disabled && canonical !== "archived" ? "paused" : canonical, platformRaw };
}

function toUtc(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  return /(Z|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw}Z`;
}

/** Normalize a TTD `{ Amount, CurrencyCode }` budget object → canonical money. */
function toMoney(raw: unknown): { amountMinor: number; currency: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const budget = raw as Record<string, unknown>;
  const currency = snapshotCurrency(budget.CurrencyCode);
  const amountMinor = majorToMinorUnits(budget.Amount, currency);
  if (amountMinor == null) return null;
  return { amountMinor, currency };
}

/**
 * An ad group's `RTBAttributes.BudgetSettings`, with the patch's budget fields
 * over the current ones. TTD's PUT is partial (an omitted property is left as
 * is), so a patch naming only `DailyBudget` keeps the current `Budget`.
 */
function adGroupBudgetSettings(
  current: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const settings = (entity: Record<string, unknown>): Record<string, unknown> => {
    const rtb = entity?.RTBAttributes as Record<string, unknown> | undefined;
    const budget = rtb?.BudgetSettings;
    return budget && typeof budget === "object" ? (budget as Record<string, unknown>) : {};
  };
  return { ...settings(current), ...settings(patch) };
}

/**
 * Pure builder: combine `current` + `patch` into a canonical snapshot. TTD
 * updates replace the provided fields, so the patch is a shallow overlay
 * (mirrors the platform's own PUT semantics).
 *
 * Used by both the dry-run symbolic apply (patch = requested mutation) and the
 * real-write `after` capture (patch = `{}`, current = post-write entity).
 */
export function buildTtdSnapshot(
  entityType: string,
  entityId: string,
  current: Record<string, unknown>,
  patch: Record<string, unknown>
): NormalizedEntitySnapshot | null {
  const entityKind = ENTITY_KIND_MAP[entityType];
  if (!entityKind) return null;

  const merged = { ...current, ...patch } as Record<string, any>;

  // Budget: `campaign` carries `DailyBudget` / `Budget` objects directly; an
  // ad group carries them in `RTBAttributes.BudgetSettings`.
  const budgetSource = entityKind === "campaign" ? merged : adGroupBudgetSettings(current, patch);
  const daily = toMoney(budgetSource.DailyBudget);
  const lifetime = toMoney(budgetSource.Budget);

  const nameField = entityKind === "campaign" ? "CampaignName" : "AdGroupName";

  // An ad group names its campaign in `CampaignId`; a campaign's only ancestor
  // is the advertiser, which is `accountId`. The read-back carries no campaign
  // name, so none is sent.
  const parents =
    entityKind === "ad_group"
      ? buildSnapshotParents([{ kind: "campaign", id: merged.CampaignId }])
      : undefined;

  return {
    schemaVersion: 1,
    platform: "ttd",
    entityKind,
    platformEntityId: entityId,
    displayName: typeof merged[nameField] === "string" ? merged[nameField] : null,
    accountId: typeof merged.AdvertiserId === "string" ? merged.AdvertiserId : null,
    status: normalizeStatus(
      merged.Availability,
      entityKind === "ad_group" && merged.IsEnabled === false
    ),
    budget: {
      daily,
      lifetime,
    },
    schedule: {
      startAt: entityKind === "campaign" ? toUtc(merged.StartDate) : null,
      endAt: entityKind === "campaign" ? toUtc(merged.EndDate) : null,
    },
    ...(parents ? { parents } : {}),
  };
}

/**
 * TTD's ad group payload has no `AdvertiserId`, so read it from the campaign
 * that owns the ad group. Best-effort: a failed read leaves `accountId` null.
 */
export async function withAdvertiserId(
  service: TtdServiceLike,
  entityType: string,
  entity: Record<string, unknown>,
  context?: RequestContext
): Promise<Record<string, unknown>> {
  const campaignId = entity?.CampaignId;
  if (
    entityType !== "adGroup" ||
    typeof entity.AdvertiserId === "string" ||
    typeof campaignId !== "string" ||
    !service.getEntity
  ) {
    return entity;
  }
  try {
    const campaign = (await service.getEntity("campaign", campaignId, context)) as
      | Record<string, unknown>
      | undefined;
    return typeof campaign?.AdvertiserId === "string"
      ? { ...entity, AdvertiserId: campaign.AdvertiserId }
      : entity;
  } catch {
    return entity;
  }
}

/**
 * Read the entity through the service layer and normalize. Returns `undefined`
 * if the entity type is out of governed scope or the read fails — callers
 * leave the corresponding `before` / `after` field undefined rather than
 * throwing.
 */
export async function captureTtdSnapshot(
  service: TtdServiceLike,
  entityType: string,
  entityId: string,
  context: RequestContext
): Promise<NormalizedEntitySnapshot | undefined> {
  if (!ENTITY_KIND_MAP[entityType] || !service.getEntity) return undefined;
  try {
    const current = (await service.getEntity(entityType, entityId, context)) as
      | Record<string, unknown>
      | undefined;
    if (!current || typeof current !== "object") return undefined;
    const record = await withAdvertiserId(service, entityType, current, context);
    const snapshot = buildTtdSnapshot(entityType, entityId, record, {});
    return snapshot ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Normalize an entity object already in hand (e.g. the entity returned by the
 * TTD PUT). No I/O.
 *
 * Returns undefined when the object carries none of the fields the canonical
 * snapshot surfaces (Availability, name, budget) — callers should fall back to
 * a re-read rather than emit a snapshot derived from absent data.
 */
export function snapshotFromTtdEntity(
  entityType: string,
  entityId: string,
  entity: Record<string, unknown>
): NormalizedEntitySnapshot | undefined {
  if (!ENTITY_KIND_MAP[entityType]) return undefined;
  const nameField = ENTITY_KIND_MAP[entityType] === "campaign" ? "CampaignName" : "AdGroupName";
  if (
    !entity ||
    (entity.Availability == null &&
      entity[nameField] == null &&
      entity.Budget == null &&
      entity.DailyBudget == null &&
      (entity.RTBAttributes as Record<string, unknown> | undefined)?.BudgetSettings == null)
  ) {
    return undefined;
  }
  const snapshot = buildTtdSnapshot(entityType, entityId, entity, {});
  return snapshot ?? undefined;
}

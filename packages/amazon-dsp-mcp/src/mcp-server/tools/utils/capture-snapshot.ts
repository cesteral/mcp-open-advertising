// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Snapshot capture helpers for Amazon DSP `update_entity` / `create_entity` /
 * `duplicate_entity`. R2-U4 wiring, Unified API shapes since #234.
 *
 * The same read-and-normalize logic is reused for:
 * - Symbolic dry-run: read the current entity, shallow-merge the patch
 *   (already translated to Unified shape), normalize.
 * - Real-write before/after: read pre-state at handler start, execute the
 *   update, normalize the entity the 207 multi-status returns (with a re-read
 *   fallback).
 *
 * Governed scope is `order` (Unified campaign) and `lineItem` (Unified ad
 * group) — the entities carrying a `state` and budgets. `creative` / `target`
 * / `creativeAssociation` have no canonical entity kind and fall through.
 *
 * Budgets (basis: unified-api-dsp.json `DSPBudget`, `DSPMonetaryBudget`,
 * amzn/ads-advanced-tools-docs @ e25aace0): `budgets[]` of
 * `{ budgetType: "MONETARY", budgetValue: { monetaryBudgetValue: {
 * monetaryBudget: { value, currencyCode } } }, recurrenceTimePeriod }` —
 * DAILY → canonical daily, LIFETIME → canonical lifetime (MONTHLY has no
 * canonical slot). Amounts are advertiser-currency major units; the canonical
 * snapshot stores that currency's ISO 4217 minor units. `currencyCode` is
 * read-only (absent on create payloads); when no budget or bid carries one the
 * snapshot falls back to "USD", as before #234: nothing a create can read names
 * the advertiser's currency, and "XXX" would refuse every budgeted create.
 * A caller that has read an entity naming it passes it as `currencyHint`
 * instead: a duplicate its source, a line-item create its parent campaign.
 *
 * A campaign also carries money on its `flights[]`: each flight's `budget` is
 * a MONETARY budget of the same shape, and a campaign's total is the sum of
 * its flights (live, 2026-12-11: a campaign with `budgets: []` and one flight
 * budget). When `budgets[]` names no LIFETIME budget, the canonical lifetime
 * is that sum, provided every flight states an amount and all share one
 * currency; otherwise it stays null (unknown).
 *
 * Schedule: a campaign's dates come from its `flights[]` (min start / max end)
 * when present — `DSPCampaign.startDateTime` / `endDateTime` are read-only
 * aggregates and absent from create payloads; ad groups carry top-level dates.
 */

import { buildSnapshotParents, majorToMinorUnits, snapshotCurrency } from "@cesteral/shared";
import type {
  CanonicalEntityKind,
  CanonicalStatus,
  NormalizedEntitySnapshot,
  RequestContext,
} from "@cesteral/shared";

export interface AmazonDspServiceLike {
  // Loosened from `AmazonDspService.getEntity` (generic over the entity-type
  // union) so the helper accepts arbitrary `entityType` strings.
  getEntity?: (
    entityType: any,
    accountId: string,
    entityId: string,
    context?: RequestContext
  ) => Promise<unknown>;
}

/**
 * `entityType` input → canonical kind. An Amazon DSP `order` is the Unified
 * campaign and a `lineItem` the Unified ad group.
 */
export const ENTITY_KIND_MAP: Record<string, CanonicalEntityKind> = {
  order: "order",
  lineItem: "line_item",
};

const STATUS_MAP: Record<string, CanonicalStatus> = {
  ENABLED: "active",
  PAUSED: "paused",
  ARCHIVED: "archived",
};

function normalizeStatus(raw: unknown): { canonical: CanonicalStatus; platformRaw: string } {
  const platformRaw = typeof raw === "string" ? raw : "";
  return { canonical: STATUS_MAP[platformRaw] ?? "unknown", platformRaw };
}

function monetaryBudget(budget: unknown): { value?: unknown; currencyCode?: unknown } {
  return ((budget as any)?.budgetValue?.monetaryBudgetValue?.monetaryBudget ?? {}) as {
    value?: unknown;
    currencyCode?: unknown;
  };
}

/**
 * The advertiser currency an entity states anywhere Amazon returns one (a
 * budget, a flight budget, an ad group bid). A patch's budgets carry only
 * `value` (create/update schemas), so the current entity's currency is used.
 */
export function entityCurrency(entity: Record<string, any>): string | undefined {
  const candidates: unknown[] = [];
  if (Array.isArray(entity.budgets)) {
    for (const b of entity.budgets) candidates.push(monetaryBudget(b).currencyCode);
  }
  if (Array.isArray(entity.flights)) {
    for (const f of entity.flights) candidates.push(monetaryBudget(f?.budget).currencyCode);
  }
  candidates.push(entity.bid?.currencyCode);
  return candidates.find((c): c is string => typeof c === "string" && c.length > 0);
}

/**
 * A campaign's flight budgets summed in minor units, or null when there are no
 * flights, a flight states no amount, or the flights disagree on currency.
 */
function flightBudgetTotal(
  flights: unknown,
  fallbackCurrency: string
): { amountMinor: number; currency: string } | null {
  if (!Array.isArray(flights) || flights.length === 0) return null;
  let currency: string | null = null;
  let amountMinor = 0;
  for (const flight of flights) {
    const mb = monetaryBudget((flight as any)?.budget);
    const flightCurrency = snapshotCurrency(
      typeof mb.currencyCode === "string" ? mb.currencyCode : fallbackCurrency
    );
    if (currency != null && flightCurrency !== currency) return null;
    currency = flightCurrency;
    const minor = majorToMinorUnits(mb.value, flightCurrency);
    if (minor == null) return null;
    amountMinor += minor;
  }
  return currency == null ? null : { amountMinor, currency };
}

function flightBounds(flights: unknown): { start: string | null; end: string | null } | null {
  if (!Array.isArray(flights) || flights.length === 0) return null;
  const starts = flights
    .map((f) => (f as any)?.startDateTime)
    .filter((v): v is string => typeof v === "string")
    .sort();
  const ends = flights
    .map((f) => (f as any)?.endDateTime)
    .filter((v): v is string => typeof v === "string")
    .sort();
  return { start: starts[0] ?? null, end: ends[ends.length - 1] ?? null };
}

/**
 * Pure builder: combine `current` + `patch` into a canonical snapshot. The
 * patch is a shallow overlay (a Unified update replaces each field it sends).
 *
 * Used by both the dry-run symbolic apply (patch = requested mutation in
 * Unified shape) and the real-write `after` capture (patch = `{}`, current =
 * post-write entity). `accountId` is the Amazon-Ads-AccountId the call ran
 * under — Unified entities carry no advertiser field.
 */
export function buildAmazonDspSnapshot(
  entityType: string,
  entityId: string,
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
  accountId: string | null = null,
  currencyHint?: string,
  profileId?: string
): NormalizedEntitySnapshot | null {
  const entityKind = ENTITY_KIND_MAP[entityType];
  if (!entityKind) return null;

  const merged = { ...current, ...patch } as Record<string, any>;

  let daily: { amountMinor: number; currency: string } | null = null;
  let lifetime: { amountMinor: number; currency: string } | null = null;
  const fallbackCurrency =
    entityCurrency(current) ?? entityCurrency(merged) ?? currencyHint ?? "USD";
  if (Array.isArray(merged.budgets)) {
    for (const b of merged.budgets) {
      const mb = monetaryBudget(b);
      const currency = snapshotCurrency(mb.currencyCode ?? fallbackCurrency);
      const amountMinor = majorToMinorUnits(mb.value, currency);
      if (amountMinor == null) continue;
      const money = { amountMinor, currency };
      const recurrence = (b as any)?.recurrenceTimePeriod;
      if (recurrence === "DAILY" && daily == null) daily = money;
      else if (recurrence === "LIFETIME" && lifetime == null) lifetime = money;
    }
  }

  if (lifetime == null && entityKind === "order") {
    lifetime = flightBudgetTotal(merged.flights, fallbackCurrency);
  }

  const flights = entityKind === "order" ? flightBounds(merged.flights) : null;
  const startAt =
    flights?.start ?? (typeof merged.startDateTime === "string" ? merged.startDateTime : null);
  const endAt =
    flights?.end ?? (typeof merged.endDateTime === "string" ? merged.endDateTime : null);

  // A line item (Unified ad group) sits under one campaign, which the Unified API
  // names `campaignId` and this connector uses as the order's `platformEntityId`.
  // An order's only ancestor is the advertiser, which is `accountId`. A create
  // payload's legacy `orderId` is already renamed to `campaignId` here.
  const parents =
    entityKind === "line_item"
      ? buildSnapshotParents([{ kind: "campaign", id: merged.campaignId }])
      : undefined;

  return {
    schemaVersion: 1,
    platform: "amazon_dsp",
    entityKind,
    platformEntityId: entityId,
    displayName: typeof merged.name === "string" ? merged.name : null,
    accountId,
    status: normalizeStatus(merged.state),
    budget: { daily, lifetime },
    schedule: { startAt, endAt },
    ...(parents ? { parents } : {}),
    // The Amazon Ads profile the call ran under (the scope beside `accountId`), which a consumer
    // binds a send's `profileId` to. Unified entities carry no such field.
    ...(profileId ? { profileId } : {}),
  };
}

/**
 * Read the entity through the service layer and normalize. Returns `undefined`
 * if the entity type is out of governed scope or the read fails — callers
 * leave the corresponding `before` / `after` field undefined rather than
 * throwing.
 */
export async function captureAmazonDspSnapshot(
  service: AmazonDspServiceLike,
  entityType: string,
  accountId: string,
  entityId: string,
  context: RequestContext,
  profileId?: string
): Promise<NormalizedEntitySnapshot | undefined> {
  if (!ENTITY_KIND_MAP[entityType] || !service.getEntity) return undefined;
  try {
    const current = (await service.getEntity(entityType, accountId, entityId, context)) as
      | Record<string, unknown>
      | undefined;
    if (!current || typeof current !== "object") return undefined;
    const snapshot = buildAmazonDspSnapshot(
      entityType,
      entityId,
      current,
      {},
      accountId,
      undefined,
      profileId
    );
    return snapshot ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Normalize an entity object already in hand (e.g. the entity a 207
 * multi-status returns). No I/O.
 *
 * Returns undefined when the object carries none of the fields the canonical
 * snapshot surfaces (state, name, budgets) — callers should fall back to a
 * re-read rather than emit a snapshot derived from absent data.
 */
export function snapshotFromAmazonDspEntity(
  entityType: string,
  entityId: string,
  entity: Record<string, unknown>,
  accountId: string | null = null,
  profileId?: string
): NormalizedEntitySnapshot | undefined {
  if (!ENTITY_KIND_MAP[entityType]) return undefined;
  if (!entity || (entity.state == null && entity.name == null && entity.budgets == null)) {
    return undefined;
  }
  const snapshot = buildAmazonDspSnapshot(
    entityType,
    entityId,
    entity,
    {},
    accountId,
    undefined,
    profileId
  );
  return snapshot ?? undefined;
}

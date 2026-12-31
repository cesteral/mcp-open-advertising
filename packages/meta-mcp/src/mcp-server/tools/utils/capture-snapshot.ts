// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Snapshot capture helpers for Meta `update_entity`. PR-D wiring.
 *
 * Extracted from `dry-run.ts` so the same read-and-normalize logic is reused
 * for:
 * - Symbolic dry-run (PR-C): read current entity, overlay patch, normalize.
 * - Real-write before/after (PR-D): read pre-state at handler start, execute
 *   the write, read post-state (since Meta's update endpoint returns only
 *   `{ success: true }`), normalize both.
 *
 * Reference data scope is intentionally narrow — the canonical shape covers
 * status, daily/lifetime budget, and basic schedule. Anything outside that
 * surface is round-2.
 *
 * Money: Meta states a budget in the account currency's own smallest unit, as
 * set by that currency's "offset" (100 or 1, from the table below). No campaign
 * or ad set names its currency, so it is read from the owning ad account
 * (`resolveMetaCurrency`). `amountMinor` is always Meta's own integer, because
 * a consumer writes it back as `daily_budget`; where Meta's unit is not the
 * currency's ISO 4217 minor unit, the snapshot says "XXX" (#417).
 */

import {
  buildSnapshotParents,
  currencyMinorUnitExponent,
  resolveSnapshotCurrency,
  snapshotCurrency,
  UNKNOWN_CURRENCY,
} from "@cesteral/shared";
import type {
  CanonicalEntityKind,
  CanonicalStatus,
  NormalizedEntitySnapshot,
  RequestContext,
} from "@cesteral/shared";

export interface MetaServiceLike {
  // Loosened from `MetaService.getEntity` (typed against `MetaEntityType`)
  // so we can accept arbitrary `entityType` strings without leaking the
  // platform-specific union into the helper.
  getEntity?: (
    entityType: any,
    entityId: string,
    fields?: string[] | undefined,
    context?: RequestContext
  ) => Promise<unknown>;
  /** ISO 4217 currency of an ad account (`MetaService.getAccountCurrency`). */
  getAccountCurrency?: (accountId: string, context?: RequestContext) => Promise<string>;
}

const STATUS_MAP: Record<string, CanonicalStatus> = {
  ACTIVE: "active",
  PAUSED: "paused",
  ARCHIVED: "archived",
  DELETED: "deleted",
};

export const ENTITY_KIND_MAP: Record<string, CanonicalEntityKind> = {
  campaign: "campaign",
  adSet: "ad_set",
  ad: "ad",
};

function normalizeStatus(raw: unknown): { canonical: CanonicalStatus; platformRaw: string } {
  const platformRaw = typeof raw === "string" ? raw : "";
  return { canonical: STATUS_MAP[platformRaw] ?? "unknown", platformRaw };
}

/**
 * How many of Meta's units make one of each currency (its "offset"): the whole
 * table of Meta Marketing API "Currencies"
 * (developers.facebook.com/docs/marketing-api/currencies, read 2026-11-30),
 * less its non-ISO "credits" row (FBZ). A code it does not list has no known
 * unit. That a budget uses the offset's unit is read from that page together
 * with the "Budgets" page's "minimum denomination"; no live account has
 * confirmed it. The governance layer keeps the same table
 * (`lib/features/ad-platform/connectors/meta-money.ts`).
 */
const META_CURRENCY_OFFSETS: ReadonlyMap<string, 1 | 100> = new Map([
  ...offsetOf(1, "CLP COP CRC HUF IDR ISK JPY KRW PYG TWD VND"),
  ...offsetOf(
    100,
    "AED ARS AUD BDT BGN BHD BOB BRL CAD CHF CNY CZK DKK DZD EGP EUR GBP GTQ " +
      "HKD HNL HRK ILS INR JOD KES LTL LVL MOP MXN MYR NGN NIO NOK NZD PEN PHP " +
      "PKR PLN QAR RON RSD RUB SAR SEK SGD SKK THB TRY UAH USD UYU VEF VES ZAR"
  ),
]);

function offsetOf(offset: 1 | 100, codes: string): Array<[string, 1 | 100]> {
  return codes.split(" ").map((code) => [code, offset]);
}

/** Meta's units to one of `currency`, or `undefined` for a code its table does not list. */
export function metaCurrencyOffset(currency: string): 1 | 100 | undefined {
  return META_CURRENCY_OFFSETS.get(currency);
}

/**
 * A Meta budget integer → canonical money. The number is never rescaled. It is
 * labelled with the account's currency only where Meta lists the currency and
 * its unit is that currency's ISO 4217 minor unit (USD cents, whole yen). For HUF (whole units
 * at Meta, two decimals in ISO) or BHD (hundredths at Meta, three in ISO) the
 * integer means something else to a consumer reading ISO units, and for a code
 * Meta does not list the unit is not known, so the currency is stated as
 * unknown, which governance refuses on. Restating the amount
 * instead would make a consumer that writes it back send 100x the budget.
 */
function toMoney(
  amount: unknown,
  currency: string
): { amountMinor: number; currency: string } | undefined {
  if (amount == null) return undefined;
  const n = typeof amount === "string" ? Number.parseInt(amount, 10) : Number(amount);
  if (!Number.isFinite(n)) return undefined;
  const exponent = currencyMinorUnitExponent(currency);
  const isIsoUnit = exponent !== null && 10 ** exponent === META_CURRENCY_OFFSETS.get(currency);
  return { amountMinor: n, currency: isIsoUnit ? currency : UNKNOWN_CURRENCY };
}

/**
 * Strict reading of Meta's `bid_amount`: a whole, non-negative number (or its digit string).
 * `undefined` for an absent field or one that is anything else (unknown), `null` amount only for
 * an explicit null.
 */
function toBid(
  raw: unknown,
  currency: string
): { amount: { amountMinor: number; currency: string } | null } | undefined {
  if (raw === null) return { amount: null };
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+$/.test(raw)
        ? Number(raw)
        : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 0) return undefined;
  const money = toMoney(n, currency);
  return money ? { amount: money } : undefined;
}

/** The entity fields that carry an amount, and so need a currency. */
const AMOUNT_FIELDS = ["daily_budget", "lifetime_budget", "bid_amount"] as const;

/**
 * The currency a snapshot of `entity` is stated in. A currency the entity itself
 * carries wins; otherwise it is the owning ad account's, named by the entity's
 * `account_id`. XXX when neither can be had. `entity` is what the snapshot is
 * built from: with no amount in it, or no canonical kind, there is nothing to
 * label and nothing is read.
 */
export async function resolveMetaCurrency(
  service: MetaServiceLike,
  entityType: string,
  entity: Record<string, unknown>,
  context?: RequestContext
): Promise<string> {
  const hasAmount = AMOUNT_FIELDS.some((field) => entity[field] != null);
  if (!ENTITY_KIND_MAP[entityType] || !hasAmount) return UNKNOWN_CURRENCY;
  const own = entity.currency ?? entity.account_currency;
  if (own != null) return snapshotCurrency(own);
  const accountId = entity.account_id;
  const lookup = service.getAccountCurrency?.bind(service);
  if (typeof accountId !== "string" || !lookup) return UNKNOWN_CURRENCY;
  return resolveSnapshotCurrency(() => lookup(accountId, context));
}

/**
 * Meta answers an unset date with the Unix epoch (a live campaign created without
 * a start returned "1970-01-01T00:59:59+0100"), which is not a date to report.
 */
function toScheduleDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return Date.parse(value) <= 0 ? null : value;
}

/**
 * Pure builder: combine `current` + `patch` into a canonical snapshot.
 *
 * Used by both the dry-run symbolic apply (patch = requested mutation) and
 * the real-write `after` capture (patch = `{}`, current = post-write read).
 */
export function buildMetaSnapshot(
  entityType: string,
  entityId: string,
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
  currency: string
): NormalizedEntitySnapshot | null {
  const entityKind = ENTITY_KIND_MAP[entityType];
  if (!entityKind) return null;

  const merged: Record<string, unknown> = { ...current, ...patch };
  const daily = toMoney(merged.daily_budget, currency);
  const lifetime = toMoney(merged.lifetime_budget, currency);

  // An ad set and an ad both name their campaign in `campaign_id` (the Graph API
  // returns it only when requested, so an absent field leaves the ancestor
  // unknown). A campaign has no ancestor but the account. An ad's `campaign_id`
  // is read-only on Meta (its place comes from `adset_id`), so it is taken from
  // the read-back only; a new ad's campaign stays unknown.
  const parents =
    entityKind === "ad_set"
      ? buildSnapshotParents([{ kind: "campaign", id: merged.campaign_id }])
      : entityKind === "ad"
        ? buildSnapshotParents([{ kind: "campaign", id: current.campaign_id }])
        : undefined;

  // An ad set's bid cap is `bid_amount`, in the same per-currency unit as its budgets. Only an ad
  // set reports one as the governed bid. Three answers stay apart: the key is omitted when the
  // read-back did not carry the field or carried something that is not a whole non-negative
  // amount (unknown); `{ amount: null }` only when Meta explicitly says there is none; an amount
  // otherwise. A malformed value is never read as "no bid".
  const bid = entityKind === "ad_set" ? toBid(merged.bid_amount, currency) : undefined;

  // A campaign ends at `stop_time`; an ad set at `end_time`. The Graph API has no
  // `end_time` on a campaign, so reading only that left a campaign's `endAt` null.
  const endRaw = entityKind === "campaign" ? merged.stop_time : merged.end_time;

  return {
    schemaVersion: 1,
    platform: "meta_ads",
    entityKind,
    platformEntityId: entityId,
    displayName: typeof merged.name === "string" ? merged.name : null,
    accountId:
      typeof current.account_id === "string"
        ? current.account_id
        : typeof current.adAccountId === "string"
          ? current.adAccountId
          : null,
    status: normalizeStatus(merged.status ?? current.status),
    budget: {
      daily: daily ?? null,
      lifetime: lifetime ?? null,
    },
    schedule: {
      startAt: toScheduleDate(merged.start_time),
      endAt: toScheduleDate(endRaw),
    },
    ...(bid ? { bid } : {}),
    ...(parents ? { parents } : {}),
  };
}

/**
 * Read the entity through the service-layer abstraction and normalize.
 * Returns `undefined` if the entity type is not in the canonical scope or
 * the read fails — callers leave the corresponding `before`/`after` field
 * `undefined` rather than throwing.
 */
export async function captureMetaSnapshot(
  metaService: MetaServiceLike,
  entityType: string | undefined,
  entityId: string,
  context: RequestContext
): Promise<NormalizedEntitySnapshot | undefined> {
  if (!entityType || !ENTITY_KIND_MAP[entityType] || !metaService.getEntity) return undefined;
  try {
    const current = (await metaService.getEntity(entityType, entityId, undefined, context)) as
      | Record<string, unknown>
      | undefined;
    if (!current || typeof current !== "object") return undefined;
    const currency = await resolveMetaCurrency(metaService, entityType, current, context);
    const snapshot = buildMetaSnapshot(entityType, entityId, current, {}, currency);
    return snapshot ?? undefined;
  } catch {
    return undefined;
  }
}

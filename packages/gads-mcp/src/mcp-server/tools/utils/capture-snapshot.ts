// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Snapshot capture helpers for Google Ads `update_entity`. R2-U3 wiring.
 *
 * The same read-and-normalize logic is reused for:
 * - Symbolic dry-run (R2-U3): read the current entity, overlay the masked
 *   patch fields, normalize.
 * - Real-write before/after (R2-U3): read pre-state at handler start, execute
 *   the :mutate write, re-read post-state (the Google Ads :mutate endpoint
 *   returns only a `resourceName`, never the patched resource), normalize both.
 *
 * The canonical shape covers status and budget. Budget only exists on the
 * `campaignBudget` entity (`amountMicros`); `campaign` / `adGroup` carry no
 * budget field, so their snapshot leaves `budget` null. Entity types outside
 * the governed scope (campaign / adGroup / campaignBudget) fall through.
 */

import {
  buildSnapshotParents,
  microsToMinorUnits,
  resolveSnapshotCurrency,
  UNKNOWN_CURRENCY,
} from "@cesteral/shared";
import type {
  CanonicalEntityKind,
  CanonicalStatus,
  NormalizedEntitySnapshot,
  RequestContext,
} from "@cesteral/shared";

export interface GAdsServiceLike {
  // Loosened from `GAdsService.getEntity` (typed against `GAdsEntityType`) so
  // the helper accepts arbitrary `entityType` strings without leaking the
  // platform-specific union.
  getEntity?: (
    entityType: any,
    customerId: string,
    entityId: string,
    context?: RequestContext
  ) => Promise<unknown>;
  /** ISO 4217 currency of the customer account (`GAdsService.getCustomerCurrency`). */
  getCustomerCurrency?: (customerId: string, context?: RequestContext) => Promise<string>;
}

/**
 * ISO 4217 "no currency involved" code, used when the customer's currency
 * cannot be read, so a snapshot never claims a currency it does not know.
 */
export const GADS_UNKNOWN_CURRENCY = UNKNOWN_CURRENCY;

/**
 * The customer's currency for snapshots. Degrades to GADS_UNKNOWN_CURRENCY
 * when the service cannot provide it, rather than failing the write or dry run
 * the snapshot belongs to.
 */
export async function resolveGAdsCurrency(
  service: GAdsServiceLike,
  customerId: string,
  context?: RequestContext
): Promise<string> {
  const lookup = service.getCustomerCurrency?.bind(service);
  return resolveSnapshotCurrency(lookup && (() => lookup(customerId, context)));
}

/** Governed entity types → canonical kind. Keyed by the MCP `entityType` input. */
export const ENTITY_KIND_MAP: Record<string, CanonicalEntityKind> = {
  campaign: "campaign",
  adGroup: "ad_group",
  campaignBudget: "campaign_budget",
};

/**
 * Keys the Google Ads `googleAds:search` response nests resource fields under,
 * per entity type. The live REST API uses camelCase; the snake_case variants
 * are tolerated so a row shaped by either convention un-nests cleanly.
 */
const ROW_KEYS: Record<string, string[]> = {
  campaign: ["campaign"],
  adGroup: ["adGroup", "ad_group"],
  campaignBudget: ["campaignBudget", "campaign_budget"],
};

const STATUS_MAP: Record<string, CanonicalStatus> = {
  ENABLED: "active",
  PAUSED: "paused",
  // Google Ads `REMOVED` is permanent — there is no un-remove. Canonical
  // `deleted` rather than `archived`.
  REMOVED: "deleted",
};

function normalizeStatus(raw: unknown): { canonical: CanonicalStatus; platformRaw: string } {
  const platformRaw = typeof raw === "string" ? raw : "";
  return { canonical: STATUS_MAP[platformRaw] ?? "unknown", platformRaw };
}

/**
 * Un-nest the resource object from a `googleAds:search` result row. The row
 * nests the entity under a resource key (`{ campaign: {...} }`); a row that is
 * already the flat resource (e.g. a testkit fixture) is returned unchanged.
 */
export function unwrapResource(
  entityType: string,
  row: Record<string, unknown>
): Record<string, unknown> | undefined {
  for (const key of ROW_KEYS[entityType] ?? []) {
    const nested = row[key];
    if (nested && typeof nested === "object") return nested as Record<string, unknown>;
  }
  return row;
}

/**
 * The campaign id inside a `customers/{cid}/campaigns/{campaignId}` resource
 * name. A campaign's snapshot carries the bare numeric id as `platformEntityId`
 * (it is the id every `gads_*` tool takes, and the one `buildGetByIdQuery`
 * accepts), so an ad group's parent id must take that same form, not the
 * resource name: a consumer matches a campaign-scoped control by comparing the
 * two as strings. A value that is not a campaign resource name names no parent.
 */
export function campaignIdFromResourceName(resourceName: unknown): string | undefined {
  if (typeof resourceName !== "string") return undefined;
  const match = /^customers\/\d+\/campaigns\/(\d+)$/.exec(resourceName.trim());
  return match?.[1];
}

/**
 * Pure builder: normalize a flat Google Ads resource object into the canonical
 * snapshot. `resource` is the un-nested entity (post-overlay for dry-run, or
 * the post-write read for `after`). `currency` is the customer's ISO 4217 code
 * (`resolveGAdsCurrency`): Google Ads amounts are micros of the account
 * currency, which the entity row does not carry.
 */
export function buildGAdsSnapshot(
  entityType: string,
  customerId: string,
  entityId: string,
  resource: Record<string, unknown>,
  currency: string
): NormalizedEntitySnapshot | null {
  const entityKind = ENTITY_KIND_MAP[entityType];
  if (!entityKind) return null;

  const r = resource as Record<string, any>;

  // Budget lives only on the campaignBudget entity (`amountMicros`, a daily
  // budget). campaign / adGroup rows carry no budget field.
  const dailyMinor =
    entityKind === "campaign_budget"
      ? microsToMinorUnits(r.amountMicros ?? r.amount_micros, currency)
      : undefined;

  // Since v23, Campaign carries the flight as `startDateTime` / `endDateTime`
  // ("yyyy-MM-dd HH:mm:ss" in the customer's time zone); the date-only
  // `startDate` / `endDate` fields no longer exist on Campaign.
  const startAt = r.startDateTime ?? r.start_date_time;
  const endAt = r.endDateTime ?? r.end_date_time;

  // An ad group names its campaign in `campaign` (a resource name); a campaign
  // or budget has no ancestor between it and the customer, which is `accountId`.
  const parents =
    entityKind === "ad_group"
      ? buildSnapshotParents([{ kind: "campaign", id: campaignIdFromResourceName(r.campaign) }])
      : undefined;

  return {
    schemaVersion: 1,
    platform: "google_ads",
    entityKind,
    platformEntityId: entityId,
    displayName: typeof r.name === "string" ? r.name : null,
    accountId: customerId || null,
    status: normalizeStatus(r.status),
    budget: {
      daily: dailyMinor != null ? { amountMinor: dailyMinor, currency } : null,
      lifetime: null,
    },
    schedule: {
      startAt: typeof startAt === "string" ? startAt : null,
      endAt: typeof endAt === "string" ? endAt : null,
    },
    ...(parents ? { parents } : {}),
  };
}

/**
 * Read the entity through the service layer and normalize. Returns `undefined`
 * if the entity type is out of governed scope or the read fails — callers
 * leave the corresponding `before` / `after` field undefined rather than
 * throwing.
 */
export async function captureGAdsSnapshot(
  gadsService: GAdsServiceLike,
  entityType: string,
  customerId: string,
  entityId: string,
  context: RequestContext
): Promise<NormalizedEntitySnapshot | undefined> {
  if (!ENTITY_KIND_MAP[entityType] || !gadsService.getEntity) return undefined;
  try {
    const row = (await gadsService.getEntity(entityType, customerId, entityId, context)) as
      | Record<string, unknown>
      | undefined;
    if (!row || typeof row !== "object") return undefined;
    const resource = unwrapResource(entityType, row);
    if (!resource) return undefined;
    const currency = await resolveGAdsCurrency(gadsService, customerId, context);
    const snapshot = buildGAdsSnapshot(entityType, customerId, entityId, resource, currency);
    return snapshot ?? undefined;
  } catch {
    return undefined;
  }
}

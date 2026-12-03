// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { JsonRpcErrorCode, McpError } from "@cesteral/shared";

/**
 * TTD Entity Mapping
 *
 * Static configuration for TTD entity types.
 * TTD API is more regular than DV360 — no dynamic introspection needed.
 *
 * Covers the entity types currently exposed as first-class MCP CRUD tools:
 * advertiser, campaign, adGroup, creative, and conversionTracker.
 *
 * Other TTD objects such as deals, bid lists, and site lists are not exposed
 * here as CRUD entities (TTD has no standalone "ad" object at all: creatives
 * attach to an ad group's RTBAttributes.CreativeIds). Use GraphQL
 * (ttd_graphql_query) or the dedicated tools (e.g. ttd_manage_bid_list) for
 * objects outside this first-class entity set.
 */

export type TtdEntityType =
  | "advertiser"
  | "campaign"
  | "adGroup"
  | "creative"
  | "conversionTracker";

/**
 * Subset the bulk create/update tools accept. They send concurrent per-item
 * REST calls. TTD's bulk path for >100 records is GraphQL (ttd_graphql_mutation_bulk),
 * which is sandbox-only and capped at 25 inputs until it has run against TTD (#231).
 */
export type BulkSupportedEntityType = "campaign" | "adGroup";

export interface TtdEntityConfig {
  apiPath: string;
  /** TTD query endpoint path (e.g., "/campaign/query/advertiser"). */
  queryPath: string;
  parentIds: ParentIdKey[];
  idField: string;
  /** Whether the bulk create/update tools accept this entity type. */
  supportsBulk?: boolean;
  /** Whether the entity can be archived (soft-deleted). */
  supportsArchive?: boolean;
  /**
   * Whether this entity type can be duplicated via the read+create clone
   * pattern. Only entities whose create body is self-contained (carries its own
   * parent IDs, e.g. AdvertiserId) are marked duplicable.
   */
  supportsDuplicate?: boolean;
}

export type ParentIdKey = "advertiserId" | "campaignId" | "adGroupId" | "partnerId";

const ENTITY_CONFIGS: Record<TtdEntityType, TtdEntityConfig> = {
  advertiser: {
    apiPath: "/advertiser",
    queryPath: "/advertiser/query/partner",
    parentIds: [],
    idField: "AdvertiserId",
  },
  campaign: {
    apiPath: "/campaign",
    queryPath: "/campaign/query/advertiser",
    parentIds: ["advertiserId"],
    idField: "CampaignId",
    supportsBulk: true,
    supportsArchive: true,
    supportsDuplicate: true,
  },
  adGroup: {
    apiPath: "/adgroup",
    queryPath: "/adgroup/query/advertiser",
    parentIds: ["advertiserId", "campaignId"],
    idField: "AdGroupId",
    supportsBulk: true,
    supportsArchive: true,
  },
  creative: {
    apiPath: "/creative",
    queryPath: "/creative/query/advertiser",
    parentIds: ["advertiserId"],
    idField: "CreativeId",
  },
  conversionTracker: {
    apiPath: "/trackingtag",
    queryPath: "/trackingtag/query/advertiser",
    parentIds: ["advertiserId"],
    idField: "TrackingTagId",
  },
};

export function getEntityConfig(entityType: TtdEntityType): TtdEntityConfig {
  const config = ENTITY_CONFIGS[entityType];
  if (!config) {
    throw new McpError(JsonRpcErrorCode.InvalidParams, `Unknown TTD entity type: ${entityType}`);
  }
  return config;
}

export function getSupportedEntityTypes(): TtdEntityType[] {
  return Object.keys(ENTITY_CONFIGS) as TtdEntityType[];
}

export function getEntityTypeEnum(): [string, ...string[]] {
  const types = getSupportedEntityTypes();
  return types as [string, ...string[]];
}

export function getBulkSupportedEntityTypes(): BulkSupportedEntityType[] {
  return (Object.entries(ENTITY_CONFIGS) as [TtdEntityType, TtdEntityConfig][])
    .filter(([, config]) => config.supportsBulk)
    .map(([type]) => type) as BulkSupportedEntityType[];
}

/** Entity types that support duplication via the read+create clone pattern. */
export function getDuplicateSupportedEntityTypes(): TtdEntityType[] {
  return (Object.entries(ENTITY_CONFIGS) as [TtdEntityType, TtdEntityConfig][])
    .filter(([, config]) => config.supportsDuplicate)
    .map(([type]) => type);
}

export function getDuplicateEntityTypeEnum(): [string, ...string[]] {
  return getDuplicateSupportedEntityTypes() as [string, ...string[]];
}

export function getBulkEntityTypeEnum(): [string, ...string[]] {
  const types = getBulkSupportedEntityTypes();
  return types as [string, ...string[]];
}

export function getArchiveSupportedEntityTypes(): TtdEntityType[] {
  return (Object.entries(ENTITY_CONFIGS) as [TtdEntityType, TtdEntityConfig][])
    .filter(([, config]) => config.supportsArchive)
    .map(([type]) => type);
}

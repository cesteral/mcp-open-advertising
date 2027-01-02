// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { JsonRpcErrorCode, McpError } from "@cesteral/shared";

/**
 * Snapchat Entity Mapping
 *
 * Static configuration for Snapchat Ads API v1 entity types.
 * Entity hierarchy: Campaigns → Ad Squads (adGroups) → Ads, Creatives
 *
 * Key Snapchat API patterns:
 * - List/create use adAccountId or parent entity ID in path
 * - Update/delete use entity-specific path with {entityId}
 * - Response envelope: { request_status, <responseKey>: [{ sub_request_status, <entityKey>: {...} }] }
 */

export type SnapchatEntityType = "campaign" | "adGroup" | "ad" | "creative";

export interface SnapchatEntityConfig {
  /** Path template for GET list (may contain {adAccountId}, {campaignId}, {adSquadId}) */
  listPath: string;
  /** Path template for POST create (usually adAccountId-based) */
  createPath: string;
  /** Path template for GET by id (entity-specific) */
  getPath: string;
  /** Path template for PUT update collection (parent scoped) */
  updatePath: string;
  /** Path template for DELETE (entity-specific: /v1/{entity}s/{entityId}) */
  deletePath: string;
  /** Primary ID field in the response object */
  idField: string;
  /** Response envelope array key (e.g., "campaigns", "adsquads") */
  responseKey: string;
  /** Inner entity key within each envelope item (e.g., "campaign", "adsquad") */
  entityKey: string;
  /** Display name for error messages */
  displayName: string;
  /** Default fields to include in responses */
  defaultFields: string[];
  /**
   * Whether this entity type can be duplicated via the read+create clone
   * pattern. Only entities whose create endpoint is reachable from the source's
   * own fields (i.e. needs no extra parent ID) are marked duplicable.
   */
  supportsDuplicate?: boolean;
  /** Query parameters every read (get, and each list page) sends. */
  readParams?: Readonly<Record<string, string>>;
  /** Fields a read returns that an update must not send back. */
  omitOnUpdate?: readonly string[];
  /** The fields holding this kind's budget; absent for a kind that has none. */
  budgetFields?: Readonly<{ daily: string; lifetime: string }>;
}

const ENTITY_CONFIGS: Record<SnapchatEntityType, SnapchatEntityConfig> = {
  campaign: {
    listPath: "/v1/adaccounts/{adAccountId}/campaigns",
    createPath: "/v1/adaccounts/{adAccountId}/campaigns",
    getPath: "/v1/campaigns/{entityId}",
    updatePath: "/v1/adaccounts/{adAccountId}/campaigns",
    deletePath: "/v1/campaigns/{entityId}",
    idField: "id",
    responseKey: "campaigns",
    entityKey: "campaign",
    displayName: "Campaign",
    supportsDuplicate: true,
    budgetFields: { daily: "daily_budget_micro", lifetime: "lifetime_spend_cap_micro" },
    defaultFields: [
      "id",
      "name",
      "status",
      "ad_account_id",
      "objective_v2_properties",
      "daily_budget_micro",
      "lifetime_spend_cap_micro",
      "start_time",
      "end_time",
    ],
  },
  adGroup: {
    listPath: "/v1/campaigns/{campaignId}/adsquads",
    createPath: "/v1/campaigns/{campaignId}/adsquads",
    getPath: "/v1/adsquads/{entityId}",
    updatePath: "/v1/campaigns/{campaignId}/adsquads",
    deletePath: "/v1/adsquads/{entityId}",
    idField: "id",
    responseKey: "adsquads",
    entityKey: "adsquad",
    displayName: "Ad Squad",
    // Snap returns `placement_v2` only when asked (Ad Squads, "Get a Specific Ad Squad").
    readParams: { return_placement_v2: "true" },
    // Deprecated bid settings: returned on read, rejected on update (Ad Squads, "Bid Strategy").
    omitOnUpdate: ["auto_bid", "target_bid"],
    budgetFields: { daily: "daily_budget_micro", lifetime: "lifetime_budget_micro" },
    defaultFields: [
      "id",
      "name",
      "status",
      "campaign_id",
      "daily_budget_micro",
      "bid_micro",
      "optimization_goal",
      "placement_v2",
    ],
  },
  ad: {
    listPath: "/v1/adsquads/{adSquadId}/ads",
    createPath: "/v1/adsquads/{adSquadId}/ads",
    getPath: "/v1/ads/{entityId}",
    updatePath: "/v1/adsquads/{adSquadId}/ads",
    deletePath: "/v1/ads/{entityId}",
    idField: "id",
    responseKey: "ads",
    entityKey: "ad",
    displayName: "Ad",
    defaultFields: ["id", "name", "status", "ad_squad_id", "creative_id", "type"],
  },
  creative: {
    listPath: "/v1/adaccounts/{adAccountId}/creatives",
    createPath: "/v1/adaccounts/{adAccountId}/creatives",
    getPath: "/v1/creatives/{entityId}",
    updatePath: "/v1/adaccounts/{adAccountId}/creatives",
    deletePath: "/v1/creatives/{entityId}",
    idField: "id",
    responseKey: "creatives",
    entityKey: "creative",
    displayName: "Creative",
    defaultFields: [
      "id",
      "name",
      "type",
      "ad_account_id",
      "brand_name",
      "headline",
      "call_to_action",
    ],
  },
};

export function getEntityConfig(entityType: SnapchatEntityType): SnapchatEntityConfig {
  const config = ENTITY_CONFIGS[entityType];
  if (!config) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Unknown Snapchat entity type: ${entityType}`
    );
  }
  return config;
}

/** The budget fields of an entity type; undefined for one with no budget or an unknown type. */
export function getBudgetFields(entityType: string): SnapchatEntityConfig["budgetFields"] {
  return ENTITY_CONFIGS[entityType as SnapchatEntityType]?.budgetFields;
}

export function getSupportedEntityTypes(): SnapchatEntityType[] {
  return Object.keys(ENTITY_CONFIGS) as SnapchatEntityType[];
}

export function getEntityTypeEnum(): [string, ...string[]] {
  const types = getSupportedEntityTypes();
  return types as [string, ...string[]];
}

/** Entity types that support duplication via the read+create clone pattern. */
export function getDuplicateSupportedEntityTypes(): SnapchatEntityType[] {
  return (Object.entries(ENTITY_CONFIGS) as [SnapchatEntityType, SnapchatEntityConfig][])
    .filter(([, config]) => config.supportsDuplicate)
    .map(([type]) => type);
}

export function getDuplicateEntityTypeEnum(): [string, ...string[]] {
  return getDuplicateSupportedEntityTypes() as [string, ...string[]];
}

/**
 * Interpolate path template placeholders.
 * e.g. interpolatePath("/v1/adaccounts/{adAccountId}/campaigns", { adAccountId: "123" })
 * → "/v1/adaccounts/123/campaigns"
 */
export function interpolatePath(path: string, params: Record<string, string>): string {
  return Object.entries(params).reduce((acc, [key, val]) => acc.replace(`{${key}}`, val), path);
}

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  JsonRpcErrorCode,
  McpError,
  payloadTargetConflicts,
  type DryRunValidationError,
} from "@cesteral/shared";

/**
 * Google Ads Entity Mapping
 *
 * Static configuration for Google Ads entity types.
 * Maps entity types to GAQL resource names and REST API mutate endpoints.
 *
 * Google Ads API uses:
 *  - GAQL (Google Ads Query Language) for read operations
 *  - :mutate endpoints for create/update/remove operations
 *
 * Entity hierarchy: Customer → Campaign (with CampaignBudget) → Ad Group → Ad / Keyword
 * Assets are standalone entities linked via CampaignAsset / AdGroupAsset associations.
 */

export type GAdsEntityType = "campaign" | "adGroup" | "ad" | "keyword" | "campaignBudget" | "asset";

export type ParentIdKey = "customerId" | "campaignId" | "adGroupId";

export type MutateOp = "create" | "update" | "remove";

export interface GAdsEntityConfig {
  /** GAQL resource name for SELECT queries (e.g., "campaign", "ad_group") */
  gaqlResource: string;
  /** REST API endpoint path segment for :mutate (e.g., "campaigns", "adGroups") */
  mutateEndpoint: string;
  /** Resource name pattern (e.g., "customers/{customerId}/campaigns/{campaignId}") */
  resourceNamePattern: string;
  /** Required parent IDs for this entity */
  parentIds: ParentIdKey[];
  /** GAQL field path to the entity's ID (e.g., "campaign.id") */
  idField: string;
  /** GAQL field path to the entity's status (e.g., "campaign.status") */
  statusField?: string;
  /** GAQL field path to the entity's name (e.g., "campaign.name") */
  nameField?: string;
  /** Mutate operations the API supports for this entity. Defaults to all three. */
  supportedMutateOps: readonly MutateOp[];
  /**
   * Whether this entity type can be duplicated via the read+create clone
   * pattern. Only `campaign` is supported — the fields its duplicate read
   * copies are all writable-on-create, so stripping the id/resourceName yields a valid create.
   */
  supportsDuplicate?: boolean;
}

const ALL_MUTATE_OPS: readonly MutateOp[] = ["create", "update", "remove"];

const ENTITY_CONFIGS: Record<GAdsEntityType, GAdsEntityConfig> = {
  campaign: {
    gaqlResource: "campaign",
    mutateEndpoint: "campaigns",
    resourceNamePattern: "customers/{customerId}/campaigns/{campaignId}",
    parentIds: ["customerId"],
    idField: "campaign.id",
    statusField: "campaign.status",
    nameField: "campaign.name",
    supportedMutateOps: ALL_MUTATE_OPS,
    supportsDuplicate: true,
  },
  adGroup: {
    gaqlResource: "ad_group",
    mutateEndpoint: "adGroups",
    resourceNamePattern: "customers/{customerId}/adGroups/{adGroupId}",
    parentIds: ["customerId"],
    idField: "ad_group.id",
    statusField: "ad_group.status",
    nameField: "ad_group.name",
    supportedMutateOps: ALL_MUTATE_OPS,
  },
  ad: {
    gaqlResource: "ad_group_ad",
    mutateEndpoint: "adGroupAds",
    resourceNamePattern: "customers/{customerId}/adGroupAds/{adGroupId}~{adId}",
    parentIds: ["customerId"],
    idField: "ad_group_ad.ad.id",
    statusField: "ad_group_ad.status",
    nameField: "ad_group_ad.ad.name",
    supportedMutateOps: ALL_MUTATE_OPS,
  },
  keyword: {
    gaqlResource: "ad_group_criterion",
    mutateEndpoint: "adGroupCriteria",
    resourceNamePattern: "customers/{customerId}/adGroupCriteria/{adGroupId}~{criterionId}",
    parentIds: ["customerId"],
    idField: "ad_group_criterion.criterion_id",
    statusField: "ad_group_criterion.status",
    supportedMutateOps: ALL_MUTATE_OPS,
  },
  campaignBudget: {
    gaqlResource: "campaign_budget",
    mutateEndpoint: "campaignBudgets",
    resourceNamePattern: "customers/{customerId}/campaignBudgets/{budgetId}",
    parentIds: ["customerId"],
    idField: "campaign_budget.id",
    nameField: "campaign_budget.name",
    supportedMutateOps: ALL_MUTATE_OPS,
  },
  asset: {
    // v26 Discovery AssetOperation has `create`, `update` and `updateMask` (no
    // `remove`). Only create is offered here: allowing `update` would put
    // `asset` under gads_update_entity's governed entity kinds, which is a
    // governance decision (gads #9).
    gaqlResource: "asset",
    mutateEndpoint: "assets",
    resourceNamePattern: "customers/{customerId}/assets/{assetId}",
    parentIds: ["customerId"],
    idField: "asset.id",
    nameField: "asset.name",
    supportedMutateOps: ["create"],
  },
};

export function assertMutateOpSupported(entityType: GAdsEntityType, op: MutateOp): void {
  const config = ENTITY_CONFIGS[entityType];
  if (!config.supportedMutateOps.includes(op)) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Google Ads API does not support ${op} on ${entityType} entities (supported: ${config.supportedMutateOps.join(", ")})`
    );
  }
}

export function getEntityConfig(entityType: GAdsEntityType): GAdsEntityConfig {
  const config = ENTITY_CONFIGS[entityType];
  if (!config) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Unknown Google Ads entity type: ${entityType}`
    );
  }
  return config;
}

export function getSupportedEntityTypes(): GAdsEntityType[] {
  return Object.keys(ENTITY_CONFIGS) as GAdsEntityType[];
}

export function getEntityTypeEnum(): [string, ...string[]] {
  const types = getSupportedEntityTypes();
  return types as [string, ...string[]];
}

/** Entity types that support duplication via the read+create clone pattern. */
export function getDuplicateSupportedEntityTypes(): GAdsEntityType[] {
  return (Object.entries(ENTITY_CONFIGS) as [GAdsEntityType, GAdsEntityConfig][])
    .filter(([, config]) => config.supportsDuplicate)
    .map(([type]) => type);
}

export function getDuplicateEntityTypeEnum(): [string, ...string[]] {
  return getDuplicateSupportedEntityTypes() as [string, ...string[]];
}

/**
 * Returns entity types that have a statusField defined (can be paused/enabled).
 * Use this to restrict tools like bulkUpdateStatus to valid entity types.
 */
export function getStatusCapableEntityTypes(): GAdsEntityType[] {
  return (Object.entries(ENTITY_CONFIGS) as [GAdsEntityType, GAdsEntityConfig][])
    .filter(([, config]) => !!config.statusField)
    .map(([type]) => type);
}

export function getStatusCapableEntityTypeEnum(): [string, ...string[]] {
  const types = getStatusCapableEntityTypes();
  return types as [string, ...string[]];
}

/**
 * Build a resource name string for a specific entity.
 * e.g., "customers/123/campaigns/456"
 */
export function buildResourceName(
  entityType: GAdsEntityType,
  customerId: string,
  entityId: string
): string {
  const config = getEntityConfig(entityType);
  return `customers/${customerId}/${config.mutateEndpoint}/${entityId}`;
}

/**
 * Build the :mutate URL path for a given entity type and customer ID.
 * e.g., "/customers/123/campaigns:mutate"
 */
export function buildMutateUrl(entityType: GAdsEntityType, customerId: string): string {
  const config = getEntityConfig(entityType);
  return `/customers/${customerId}/${config.mutateEndpoint}:mutate`;
}

/**
 * A payload whose `resourceName` or `id` names another entity than `entityId`,
 * or, where the call names no entity (a create), another customer than
 * `customerId`.
 */
export function entityTargetConflicts(
  input: { entityType: string; customerId: string; entityId?: string },
  data: unknown,
  path = "data"
): DryRunValidationError[] {
  const { customerId, entityId } = input;
  if (entityId === undefined) {
    return payloadTargetConflicts(
      data,
      [
        {
          argument: "customerId",
          value: customerId,
          fields: ["resourceName"],
          normalize: customerOfResourceName,
        },
      ],
      path
    );
  }
  const resourceName = buildResourceName(input.entityType as GAdsEntityType, customerId, entityId);
  return payloadTargetConflicts(
    data,
    [
      { argument: "entityId", value: entityId, fields: ["id"] },
      { argument: "entityId", value: resourceName, fields: ["resourceName"] },
    ],
    path
  );
}

/** `customers/123/campaigns/55` is of customer `123`; anything else is itself. */
export function customerOfResourceName(name: string): string {
  return /^customers\/([^/]+)\//.exec(name)?.[1] ?? name;
}

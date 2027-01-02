// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { JsonRpcErrorCode, McpError } from "@cesteral/shared";
import type { DryRunValidationError } from "@cesteral/shared";
import { getApiVersion } from "./entity-mapping.js";

/**
 * TikTok Upgraded Smart+ entity mapping.
 *
 * From 2027-01-01 TikTok's legacy `/campaign/create/`, `/adgroup/create/`,
 * `/ad/create/` (and `/campaign/copy/task/create/`, `/ad/aco/create/`) no longer
 * create non-Search Legacy Manual Flow campaigns, or ad groups and ads under
 * them, for the Sales (`WEB_CONVERSIONS`), App Promotion (`APP_PROMOTION`) and
 * Lead Generation (`LEAD_GENERATION`) objectives
 * (https://business-api.tiktok.com/portal/docs/whats-new/v1.3). The
 * replacement is the Upgraded Smart+ API under `/smart_plus/`.
 *
 * Differences from the legacy entities that the paths and id fields encode:
 * - The Smart+ ad is addressed by `smart_plus_ad_id` (update body, create
 *   response) and `smart_plus_ad_ids` (status update); campaigns and ad groups
 *   keep `campaign_id` / `adgroup_id`.
 * - `campaign/create/` and `adgroup/create/` require a `request_id`; `ad/create/`
 *   does not.
 * - Legacy `{campaign,adgroup,ad}/update/` cannot touch Upgraded Smart+
 *   entities (TikTok's compatibility table, doc id 1854112742370306).
 * - Reads need no Smart+ path: legacy `/campaign/get/`, `/adgroup/get/` and
 *   `/ad/get/` return Smart+ entities by default (`tiktok_get_entity`).
 *
 * Paths and required fields: tiktok/tiktok-business-api-sdk
 * `yml_files/smart_plus_{campaign,adgroup,ad}_{create,update,status_update}.yml`.
 */

export type SmartPlusEntityType = "campaign" | "adGroup" | "ad";

/** Objectives the 2027-01-01 cutoff applies to, as TikTok's `objective_type` values. */
export const SMART_PLUS_CUTOFF_OBJECTIVES = [
  "APP_PROMOTION",
  "WEB_CONVERSIONS",
  "LEAD_GENERATION",
] as const;

export interface SmartPlusEntityConfig {
  /** GET `/smart_plus/{entity}/get/` */
  getPath: string;
  /** POST `/smart_plus/{entity}/create/` */
  createPath: string;
  /** POST `/smart_plus/{entity}/update/` */
  updatePath: string;
  /** POST `/smart_plus/{entity}/status/update/` — also how an entity is deleted. */
  statusUpdatePath: string;
  /** Id field in the update body and the create response. */
  idField: string;
  /** Id-array field in the status-update body. */
  idsField: string;
  /** Whether `create/` requires a `request_id` (idempotency token). */
  requiresRequestId: boolean;
  /** Display name for messages. */
  displayName: string;
}

const SMART_PLUS_ENTITY_TYPE_KEYS: SmartPlusEntityType[] = ["campaign", "adGroup", "ad"];

function buildSmartPlusConfigs(): Record<SmartPlusEntityType, SmartPlusEntityConfig> {
  const base = `/open_api/${getApiVersion()}/smart_plus`;
  return {
    campaign: {
      getPath: `${base}/campaign/get/`,
      createPath: `${base}/campaign/create/`,
      updatePath: `${base}/campaign/update/`,
      statusUpdatePath: `${base}/campaign/status/update/`,
      idField: "campaign_id",
      idsField: "campaign_ids",
      requiresRequestId: true,
      displayName: "Upgraded Smart+ Campaign",
    },
    adGroup: {
      getPath: `${base}/adgroup/get/`,
      createPath: `${base}/adgroup/create/`,
      updatePath: `${base}/adgroup/update/`,
      statusUpdatePath: `${base}/adgroup/status/update/`,
      idField: "adgroup_id",
      idsField: "adgroup_ids",
      requiresRequestId: true,
      displayName: "Upgraded Smart+ Ad Group",
    },
    ad: {
      getPath: `${base}/ad/get/`,
      createPath: `${base}/ad/create/`,
      updatePath: `${base}/ad/update/`,
      statusUpdatePath: `${base}/ad/status/update/`,
      idField: "smart_plus_ad_id",
      idsField: "smart_plus_ad_ids",
      requiresRequestId: false,
      displayName: "Upgraded Smart+ Ad",
    },
  };
}

export function getSmartPlusEntityConfig(entityType: SmartPlusEntityType): SmartPlusEntityConfig {
  const config = buildSmartPlusConfigs()[entityType];
  if (!config) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Unknown Upgraded Smart+ entity type: ${String(entityType)}`
    );
  }
  return config;
}

/**
 * The Smart+ type of an entity the legacy read returned, or null for any other.
 * Never an ad: its legacy `ad_id` is not the `smart_plus_ad_id` the Smart+
 * endpoints take.
 */
export function smartPlusTypeOf(
  entityType: string,
  entity: Record<string, unknown> | undefined
): "campaign" | "adGroup" | null {
  if (entity?.campaign_automation_type !== "UPGRADED_SMART_PLUS") return null;
  return entityType === "campaign" || entityType === "adGroup" ? entityType : null;
}

/**
 * The fields `tiktok_update_entity` sends to a Smart+ update endpoint. The body
 * differs from the legacy one (targeting sits in `targeting_spec`, and several
 * legacy fields do not exist), and TikTok does not say what it does with a field
 * it does not know. `tiktok_update_smart_plus_entity` takes every other field.
 *
 * basis: business-api.tiktok.com/portal/docs/update-an-upgraded-smart-ad-group/v1.3,
 * read 2027-01-02; yml_files/smart_plus_campaign_update.yml.
 */
const ROUTED_UPDATE_FIELDS: Record<"campaign" | "adGroup", ReadonlySet<string>> = {
  campaign: new Set(["advertiser_id", "campaign_id", "campaign_name", "budget", "po_number"]),
  adGroup: new Set([
    "advertiser_id",
    "adgroup_id",
    "adgroup_name",
    "budget",
    "budget_mode",
    "bid_price",
    "conversion_bid_price",
    "roas_bid",
    "schedule_type",
    "schedule_start_time",
    "schedule_end_time",
    "dayparting",
    "comment_disabled",
    "share_disabled",
    "targeting_optimization_mode",
    "suggestion_audience_enabled",
    "targeting_spec",
  ]),
};

/** What stops a legacy-shaped update of a Smart+ entity; empty for any other entity. Pure. */
export function routedUpdateFieldErrors(
  type: "campaign" | "adGroup" | null,
  data: Record<string, unknown>
): DryRunValidationError[] {
  if (!type || "operation_status" in data) return [];
  return Object.keys(data)
    .filter((field) => !ROUTED_UPDATE_FIELDS[type].has(field))
    .map((field) => ({
      code: "NOT_A_SMART_PLUS_FIELD",
      message: `This is an Upgraded Smart+ ${type}, whose update is not known to take \`${field}\`${type === "adGroup" ? " at the top level (targeting goes in `targeting_spec`)" : ""}. tiktok_update_smart_plus_entity lists the fields it can take.`,
      field: `data.${field}`,
    }));
}

export function getSmartPlusEntityTypeEnum(): [string, ...string[]] {
  return SMART_PLUS_ENTITY_TYPE_KEYS as [string, ...string[]];
}

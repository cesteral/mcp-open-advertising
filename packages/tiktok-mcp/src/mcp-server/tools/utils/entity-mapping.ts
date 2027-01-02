// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { JsonRpcErrorCode, McpError } from "@cesteral/shared";

/**
 * TikTok Entity Mapping
 *
 * Static configuration for TikTok Marketing API entity types.
 * All entities require advertiser_id in query params (GET) or body (POST).
 *
 * Paths are the ones TikTok's official Business API SDK
 * (github.com/tiktok/tiktok-business-api-sdk) defines for v1.3:
 * `{campaign,adgroup,ad}/{get,create,update,status/update}/`. The SDK has no
 * `*\/delete/` or `*\/copy/` endpoint for these entities — deletion is
 * `status/update/` with `operation_status: "DELETE"` (the StatusOptType enum
 * is ENABLE/DISABLE/DELETE), and there is no server-side copy.
 *
 * There is also no `creative` entity: the v1.2-era `creative/adcreative/*`
 * endpoints are absent from the v1.3 SDK. Creatives are part of the ad
 * (`creatives[]` on ad/create and ad/update); assets are uploaded with
 * tiktok_upload_image / tiktok_upload_video.
 */

export type TikTokEntityType = "campaign" | "adGroup" | "ad";

export interface TikTokEntityConfig {
  /** API path for list/get (GET) */
  listPath: string;
  /** API path for create (POST) */
  createPath: string;
  /** API path for update (POST) */
  updatePath: string;
  /** API path for status update (POST) — also how an entity is deleted (operation_status DELETE) */
  statusUpdatePath: string;
  /** The field name used as the entity's primary ID */
  idField: string;
  /** The field name used in arrays for bulk operations (e.g., campaign_ids) */
  idsField: string;
  /** Display name for messages */
  displayName: string;
  /** Default fields to return when listing/getting */
  defaultFields: string[];
  /** Whether the entity supports dedicated status update endpoint */
  supportsStatusUpdate?: boolean;
}

/** Module-level API version used for building entity config paths. */
let apiVersion = "v1.3";

/** Set the API version used for entity config paths. Call before first tool invocation. */
export function setApiVersion(version: string): void {
  apiVersion = version;
}

/** The API version segment currently used to build paths (shared with the Smart+ mapping). */
export function getApiVersion(): string {
  return apiVersion;
}

/**
 * What an ad group delivers to, where and for what: the settings a person checks before a launch.
 * Without them a read says when an ad group runs and what it costs, but not which country it
 * reaches. Names as in TikTok's "Get ad groups" response
 * (https://business-api.tiktok.com/portal/docs/get-ad-groups/v1.3).
 */
const AD_GROUP_DELIVERY_FIELDS = [
  "campaign_automation_type",
  "promotion_type",
  "optimization_goal",
  "optimization_event",
  "custom_conversion_id",
  "pixel_id",
  "billing_event",
  "pacing",
  "dayparting",
  "frequency",
  "frequency_schedule",
  "placement_type",
  "placements",
  "location_ids",
  "zipcode_ids",
  "languages",
  "gender",
  "age_groups",
  "operating_systems",
  "audience_ids",
  "excluded_audience_ids",
  "interest_category_ids",
  "interest_keyword_ids",
  "actions",
];

function buildEntityConfigs(): Record<TikTokEntityType, TikTokEntityConfig> {
  const v = apiVersion;
  return {
    campaign: {
      listPath: `/open_api/${v}/campaign/get/`,
      createPath: `/open_api/${v}/campaign/create/`,
      updatePath: `/open_api/${v}/campaign/update/`,
      statusUpdatePath: `/open_api/${v}/campaign/status/update/`,
      idField: "campaign_id",
      idsField: "campaign_ids",
      displayName: "Campaign",
      defaultFields: [
        "advertiser_id",
        "campaign_id",
        "campaign_name",
        "operation_status",
        "secondary_status",
        "objective_type",
        "sales_destination",
        "campaign_automation_type",
        "is_search_campaign",
        "special_industries",
        "budget_optimize_on",
        "budget",
        "budget_mode",
        "create_time",
        "modify_time",
      ],
      supportsStatusUpdate: true,
    },
    adGroup: {
      listPath: `/open_api/${v}/adgroup/get/`,
      createPath: `/open_api/${v}/adgroup/create/`,
      updatePath: `/open_api/${v}/adgroup/update/`,
      statusUpdatePath: `/open_api/${v}/adgroup/status/update/`,
      idField: "adgroup_id",
      idsField: "adgroup_ids",
      displayName: "Ad Group",
      defaultFields: [
        "advertiser_id",
        "adgroup_id",
        "adgroup_name",
        "campaign_id",
        "campaign_name",
        "operation_status",
        "secondary_status",
        "budget",
        "budget_mode",
        "schedule_type",
        "schedule_start_time",
        "schedule_end_time",
        // tiktok_adjust_bids reads the current bid through getEntity.
        "bid_type",
        "bid_price",
        "conversion_bid_price",
        "deep_cpa_bid",
        "roas_bid",
        ...AD_GROUP_DELIVERY_FIELDS,
        "create_time",
      ],
      supportsStatusUpdate: true,
    },
    ad: {
      listPath: `/open_api/${v}/ad/get/`,
      createPath: `/open_api/${v}/ad/create/`,
      updatePath: `/open_api/${v}/ad/update/`,
      statusUpdatePath: `/open_api/${v}/ad/status/update/`,
      idField: "ad_id",
      idsField: "ad_ids",
      displayName: "Ad",
      defaultFields: [
        "advertiser_id",
        "ad_id",
        "adgroup_id",
        "adgroup_name",
        "campaign_id",
        "campaign_name",
        "ad_name",
        "operation_status",
        "secondary_status",
        "campaign_automation_type",
        "smart_plus_ad_id",
        "creative_type",
        "ad_format",
        "image_ids",
        "video_id",
        "tiktok_item_id",
        "identity_type",
        "identity_id",
        "ad_text",
        "call_to_action",
        "landing_page_url",
        "page_id",
        "deeplink",
        "create_time",
      ],
      supportsStatusUpdate: true,
    },
  };
}

/** Supported entity type keys (stable — not version-dependent). */
const ENTITY_TYPE_KEYS: TikTokEntityType[] = ["campaign", "adGroup", "ad"];

export function getEntityConfig(entityType: TikTokEntityType): TikTokEntityConfig {
  const configs = buildEntityConfigs();
  const config = configs[entityType];
  if (!config) {
    if ((entityType as string) === "creative") {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        "TikTok Marketing API v1.3 has no standalone creative entity (no creative/adcreative/* endpoints). " +
          "Creatives are set on the ad itself via `creatives[]` in tiktok_create_entity / tiktok_update_entity " +
          "with entityType 'ad'; upload assets first with tiktok_upload_image / tiktok_upload_video."
      );
    }
    throw new McpError(JsonRpcErrorCode.InvalidParams, `Unknown TikTok entity type: ${entityType}`);
  }
  return config;
}

export function getSupportedEntityTypes(): TikTokEntityType[] {
  return ENTITY_TYPE_KEYS;
}

export function getEntityTypeEnum(): [string, ...string[]] {
  const types = getSupportedEntityTypes();
  return types as [string, ...string[]];
}

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * TikTok Marketing API v1.3 entity type definitions
 * Hand-crafted from TikTok Marketing API v1.3 reference
 */

// ─── Enums ──────────────────────────────────────────────────────────────────

export type TikTokOperationStatus = "ENABLE" | "DISABLE" | "DELETE";

export type TikTokObjectiveType =
  | "REACH"
  | "TRAFFIC"
  | "APP_PROMOTION"
  | "VIDEO_VIEWS"
  | "LEAD_GENERATION"
  | "ENGAGEMENT"
  | "WEB_CONVERSIONS"
  | "PRODUCT_SALES"
  | "RF_REACH";

export type TikTokBudgetMode = "BUDGET_MODE_DAY" | "BUDGET_MODE_TOTAL" | "BUDGET_MODE_INFINITE";

export type TikTokOptimizationGoal =
  | "SHOW"
  | "CLICK"
  | "REACH"
  | "VIDEO_VIEW"
  | "LEAD"
  | "APP_INSTALL"
  | "PURCHASE"
  | "ADD_TO_WISHLIST"
  | "REGISTRATION"
  | "FORM"
  | "PAGE_EVENT";

export type TikTokBillingEvent = "CPC" | "CPM" | "CPV" | "OCPC" | "OCPM";

// ─── Entity Interfaces ───────────────────────────────────────────────────────

export interface TikTokTargetingInterest {
  interest_category_id: string;
  interest_category_name?: string;
}

export interface TikTokTargeting {
  location_ids?: string[];
  age_groups?: string[];
  gender?: string;
  interests?: TikTokTargetingInterest[];
  device_model_ids?: string[];
  operating_systems?: string[];
  languages?: string[];
}

export interface TikTokCampaign {
  campaign_id: string;
  campaign_name: string;
  advertiser_id: string;
  operation_status: TikTokOperationStatus;
  /** Delivery state, e.g. CAMPAIGN_STATUS_DELIVERY_OK / CAMPAIGN_STATUS_DISABLE. */
  secondary_status?: string;
  objective_type: TikTokObjectiveType;
  budget?: number;
  budget_mode?: TikTokBudgetMode;
  create_time?: string;
  modify_time?: string;
}

export interface TikTokAdGroup {
  adgroup_id: string;
  adgroup_name: string;
  campaign_id: string;
  advertiser_id: string;
  operation_status: TikTokOperationStatus;
  secondary_status?: string;
  budget?: number;
  budget_mode?: TikTokBudgetMode;
  schedule_start_time?: string;
  schedule_end_time?: string;
  optimization_goal?: TikTokOptimizationGoal;
  billing_event?: TikTokBillingEvent;
  bid_price?: number;
  targeting?: TikTokTargeting;
  create_time?: string;
  modify_time?: string;
}

export interface TikTokAd {
  ad_id: string;
  ad_name: string;
  adgroup_id: string;
  campaign_id: string;
  advertiser_id: string;
  operation_status: TikTokOperationStatus;
  secondary_status?: string;
  creative_type?: string;
  call_to_action?: string;
  create_time?: string;
  modify_time?: string;
}

export interface TikTokCreative {
  creative_id: string;
  creative_name: string;
  advertiser_id: string;
  creative_type: string;
  image_ids?: string[];
  video_id?: string;
  ad_name?: string;
  brand_name?: string;
  call_to_action?: string;
  landing_page_url?: string;
  create_time?: string;
  modify_time?: string;
}

export interface TikTokAdAccount {
  advertiser_id: string;
  advertiser_name: string;
  status: string;
  currency: string;
  timezone: string;
  balance?: number;
  create_time?: string;
}

export interface TikTokImage {
  image_id: string;
  size: number;
  width: number;
  height: number;
  format: string;
  url: string;
  create_time?: string;
}

// ─── Response Wrapper Types ──────────────────────────────────────────────────

export interface TikTokPageInfoShape {
  page: number;
  page_size: number;
  total_number: number;
  total_page: number;
}

export interface TikTokEntityPage<T> {
  list: T[];
  page_info: TikTokPageInfoShape;
}

// ─── Request Body Types ──────────────────────────────────────────────────────

export interface CreateTikTokCampaignRequest {
  campaign_name: string;
  advertiser_id: string;
  objective_type: TikTokObjectiveType;
  budget?: number;
  budget_mode?: TikTokBudgetMode;
  app_promotion_type?: string;
  operation_status?: "ENABLE" | "DISABLE";
}

export interface UpdateTikTokCampaignRequest {
  campaign_id: string;
  advertiser_id: string;
  campaign_name?: string;
  budget?: number;
  po_number?: string;
  special_industries?: string[];
}

export interface CreateTikTokAdGroupRequest {
  adgroup_name: string;
  campaign_id: string;
  advertiser_id: string;
  placement_type?: string;
  placements?: string[];
  schedule_type?: string;
  pacing?: string;
  optimization_goal?: TikTokOptimizationGoal;
  billing_event?: TikTokBillingEvent;
  operation_status?: "ENABLE" | "DISABLE";
  bid_price?: number;
  budget?: number;
  budget_mode?: TikTokBudgetMode;
  schedule_start_time?: string;
  schedule_end_time?: string;
  targeting?: TikTokTargeting;
}

export interface TikTokAdCreativeRef {
  ad_name: string;
  image_ids?: string[];
  video_id?: string;
  call_to_action?: string;
  landing_page_url?: string;
}

export interface CreateTikTokAdRequest {
  adgroup_id: string;
  advertiser_id: string;
  creatives: TikTokAdCreativeRef[];
}

// ─── Type Guards ─────────────────────────────────────────────────────────────

export function isTikTokCampaign(value: unknown): value is TikTokCampaign {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>).campaign_id === "string" &&
    typeof (value as Record<string, unknown>).campaign_name === "string"
  );
}

export function isTikTokAdGroup(value: unknown): value is TikTokAdGroup {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>).adgroup_id === "string" &&
    typeof (value as Record<string, unknown>).adgroup_name === "string"
  );
}

export function isTikTokAd(value: unknown): value is TikTokAd {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>).ad_id === "string" &&
    typeof (value as Record<string, unknown>).ad_name === "string"
  );
}

export function isTikTokAdAccount(value: unknown): value is TikTokAdAccount {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>).advertiser_id === "string" &&
    typeof (value as Record<string, unknown>).advertiser_name === "string"
  );
}

// ─── Error Type ──────────────────────────────────────────────────────────────

export interface TikTokApiError {
  code: number;
  message: string;
  request_id?: string;
  data?: unknown;
}

export function isTikTokApiError(value: unknown): value is TikTokApiError {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>).code === "number" &&
    typeof (value as Record<string, unknown>).message === "string"
  );
}

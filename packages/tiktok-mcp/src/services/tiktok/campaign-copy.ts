// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * TikTok's asynchronous Manual Campaign copy task: request building, option
 * validation and result reading. Pure (no I/O), so the service, the dry run
 * and the tests share one definition.
 *
 * basis: TikTok for Business API docs, read in a rendered browser 2026-12-07:
 *   - Copy a Manual Campaign (guide):
 *     https://business-api.tiktok.com/portal/docs/copy-a-campaign/v1.3
 *   - POST /campaign/copy/task/create/ (doc id 1788434394151938):
 *     https://business-api.tiktok.com/portal/docs?id=1788434394151938
 *   - GET /campaign/copy/task/check/ (doc id 1788434463507458):
 *     https://business-api.tiktok.com/portal/docs?id=1788434463507458
 * The official SDK (tiktok/tiktok-business-api-sdk) has no copy endpoint.
 */

import type { DryRunValidationError } from "@cesteral/shared";

/**
 * The campaign-level settings a caller may change on the copy. Every one is a
 * documented top-level parameter of `/campaign/copy/task/create/`. The copy's
 * `operation_status` is not among them: it is always `DISABLE`.
 * `schedule_*` apply to every new ad group (the doc's "shared schedule").
 */
export const CAMPAIGN_COPY_OPTION_FIELDS = [
  "campaign_name",
  "budget",
  "schedule_type",
  "schedule_start_time",
  "schedule_end_time",
] as const;

/** Objectives the copy task accepts (the `campaign_id` note of the create endpoint). */
export const CAMPAIGN_COPY_SUPPORTED_OBJECTIVES: readonly string[] = [
  "REACH",
  "TRAFFIC",
  "VIDEO_VIEWS",
  "ENGAGEMENT",
  "APP_PROMOTION",
  "LEAD_GENERATION",
  "WEB_CONVERSIONS",
];

export const CAMPAIGN_COPY_CUTOFF_HINT =
  "From 2027-01-01 TikTok's copy task no longer copies non-Search Legacy Manual Flow campaigns " +
  "for the Sales (PRODUCT_SALES / WEB_CONVERSIONS), App Promotion and Lead Generation objectives " +
  "and fails the task for them; recreate those through the Upgraded Smart+ tools " +
  "(tiktok_create_smart_plus_entity). This tool does not wrap the Smart+ copy task.";

/** `data` of `/campaign/copy/task/check/`. */
export interface CampaignCopyCheckData {
  /** `RUNNING` | `SUCCESS` | `FAILURE`. */
  task_status?: string;
  task_info?: {
    total_ad_count?: number;
    success_ad_count?: number;
    total_smart_creative_adgroup_count?: number;
    success_smart_creative_adgroup_count?: number;
  };
  task_result?: {
    campaign_id?: string;
    campaign_name?: string;
    campaign_error_infos?: string[];
    adgroup_result_list?: Array<{
      adgroup_id?: string;
      adgroup_name?: string;
      total_ad_count?: number;
      success_ad_count?: number;
      adgroup_error_list?: string[];
      /** `ALL_SUCCESS` | `PARTIAL_SUCCESS`. */
      ad_status?: string;
      is_smart_creative?: boolean;
      smart_creative_result?: { is_success?: boolean; smart_creative_error_list?: string[] };
    }>;
  };
}

/** `data` of `/campaign/copy/task/create/`. */
export interface CampaignCopyCreateData {
  task_id?: string;
  adgroup_error_list?: Array<{ adgroup_id?: string; error_message?: string }>;
}

/**
 * Why `options` cannot be sent as the copy's campaign-level settings, or none.
 * The same list drives the dry run and the execute path.
 */
export function campaignCopyOptionErrors(
  options: Record<string, unknown> | undefined
): DryRunValidationError[] {
  const errors: DryRunValidationError[] = [];
  if (!options) return errors;
  const bad = (code: string, message: string, field: string) =>
    errors.push({ code, message, field });
  const allowed = new Set<string>(CAMPAIGN_COPY_OPTION_FIELDS);
  for (const key of Object.keys(options)) {
    // operation_status is ignored: the copy is always DISABLE.
    if (key !== "operation_status" && !allowed.has(key)) {
      bad(
        "UNSUPPORTED_COPY_OPTION",
        `options.${key} is not a campaign copy setting. Supported: ${CAMPAIGN_COPY_OPTION_FIELDS.join(", ")} (operation_status is ignored: the copy is always DISABLE). Ad groups and ads are copied as they are.`,
        `options.${key}`
      );
    }
  }
  if (options.campaign_name !== undefined && typeof options.campaign_name !== "string") {
    bad("INVALID_COPY_OPTION", "options.campaign_name must be a string.", "options.campaign_name");
  }
  if (
    options.budget !== undefined &&
    (typeof options.budget !== "number" || !Number.isFinite(options.budget) || options.budget <= 0)
  ) {
    bad(
      "INVALID_COPY_OPTION",
      "options.budget must be a positive number in the advertiser's currency.",
      "options.budget"
    );
  }
  const scheduleType = options.schedule_type;
  if (scheduleType === undefined) {
    if (options.schedule_start_time !== undefined || options.schedule_end_time !== undefined) {
      bad(
        "INVALID_COPY_OPTION",
        "options.schedule_start_time / schedule_end_time need options.schedule_type.",
        "options.schedule_type"
      );
    }
  } else if (scheduleType !== "SCHEDULE_START_END" && scheduleType !== "SCHEDULE_FROM_NOW") {
    bad(
      "INVALID_COPY_OPTION",
      "options.schedule_type must be SCHEDULE_START_END or SCHEDULE_FROM_NOW.",
      "options.schedule_type"
    );
  } else {
    if (typeof options.schedule_start_time !== "string") {
      bad(
        "INVALID_COPY_OPTION",
        "options.schedule_start_time is required with schedule_type.",
        "options.schedule_start_time"
      );
    }
    if (scheduleType === "SCHEDULE_START_END" && typeof options.schedule_end_time !== "string") {
      bad(
        "INVALID_COPY_OPTION",
        "options.schedule_end_time is required when schedule_type is SCHEDULE_START_END.",
        "options.schedule_end_time"
      );
    }
    if (scheduleType === "SCHEDULE_FROM_NOW" && options.schedule_end_time !== undefined) {
      bad(
        "INVALID_COPY_OPTION",
        "options.schedule_end_time is not supported with SCHEDULE_FROM_NOW.",
        "options.schedule_end_time"
      );
    }
  }
  return errors;
}

/**
 * The `/campaign/copy/task/create/` body (`advertiser_id` is added by the HTTP
 * client). Default copy mode: every undeleted ad group and ad is copied.
 * `operation_status: "DISABLE"` is sent explicitly even though it is the
 * documented default, so the safety of the copy never rests on a default.
 */
export function buildCampaignCopyBody(
  campaignId: string,
  options: Record<string, unknown> | undefined,
  requestId: string
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    campaign_id: campaignId,
    request_id: requestId,
    operation_status: "DISABLE",
    deep_copy_mode: "DEFAULT",
  };
  for (const field of CAMPAIGN_COPY_OPTION_FIELDS) {
    if (options?.[field] !== undefined) body[field] = options[field];
  }
  return body;
}

/** The task has reached a terminal state. */
export function isCampaignCopyTaskFinished(data: CampaignCopyCheckData | undefined): boolean {
  return data?.task_status === "SUCCESS" || data?.task_status === "FAILURE";
}

function nonEmpty(list: unknown[] | undefined): string[] {
  return (list ?? []).filter((e): e is string => typeof e === "string" && e.length > 0);
}

/** Every error the check result carries, campaign level apart from ad group level. */
export function campaignCopyErrors(data: CampaignCopyCheckData | undefined): {
  campaign: string[];
  adGroups: string[];
} {
  const result = data?.task_result;
  const adGroups: string[] = [];
  for (const group of result?.adgroup_result_list ?? []) {
    const label = group.adgroup_name ?? group.adgroup_id ?? "ad group";
    for (const e of nonEmpty(group.adgroup_error_list)) adGroups.push(`${label}: ${e}`);
    for (const e of nonEmpty(group.smart_creative_result?.smart_creative_error_list)) {
      adGroups.push(`${label} (Smart Creative): ${e}`);
    }
    if (group.ad_status === "PARTIAL_SUCCESS") {
      adGroups.push(
        `${label}: only ${group.success_ad_count ?? "some"} of ${group.total_ad_count ?? "its"} ads were copied`
      );
    }
  }
  return { campaign: nonEmpty(result?.campaign_error_infos), adGroups };
}

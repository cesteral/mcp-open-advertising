// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * GAQL (Google Ads Query Language) Helpers
 *
 * Utility functions for building GAQL queries dynamically.
 * GAQL reference: https://developers.google.com/google-ads/api/docs/query/structure
 */

import { getEntityConfig, type GAdsEntityType } from "./entity-mapping.js";

/**
 * Common GAQL fields for each entity type: identity, configuration and, for a
 * campaign, its budget's amount. The `campaign` list is also the base of the
 * duplicate read (`buildCampaignDuplicateQuery`), whose row becomes a create
 * body, so fields that are only there to be read go in
 * {@link DELIVERY_SELECT_FIELDS}.
 */
const BASE_SELECT_FIELDS: Record<GAdsEntityType, string[]> = {
  campaign: [
    "campaign.id",
    "campaign.name",
    "campaign.status",
    "campaign.advertising_channel_type",
    // v23 replaced `start_date` / `end_date` with these ("yyyy-MM-dd HH:mm:ss",
    // customer time zone) — selecting the old names fails the whole query.
    "campaign.start_date_time",
    "campaign.end_date_time",
    // EU political-advertising self-declaration. Selected so a duplicated
    // campaign carries the source's declaration into its create payload.
    "campaign.contains_eu_political_advertising",
    "campaign.campaign_budget",
    "campaign.resource_name",
    // The referenced budget's amount, for the campaign's snapshot budget.
    // `campaign_budget` is an attributed resource of `campaign` (v26 field
    // reference); the row nests these under `campaignBudget`.
    "campaign_budget.amount_micros",
    "campaign_budget.period",
    "campaign_budget.total_amount_micros",
  ],
  adGroup: [
    "ad_group.id",
    "ad_group.name",
    "ad_group.status",
    "ad_group.type",
    "ad_group.campaign",
    "ad_group.cpc_bid_micros",
    "ad_group.cpm_bid_micros",
    "ad_group.resource_name",
  ],
  ad: [
    "ad_group_ad.ad.id",
    "ad_group_ad.ad.name",
    "ad_group_ad.ad.type",
    "ad_group_ad.status",
    "ad_group_ad.ad_group",
    "ad_group_ad.ad.final_urls",
    "ad_group_ad.resource_name",
  ],
  keyword: [
    "ad_group_criterion.criterion_id",
    "ad_group_criterion.keyword.text",
    "ad_group_criterion.keyword.match_type",
    "ad_group_criterion.status",
    "ad_group_criterion.ad_group",
    "ad_group_criterion.resource_name",
  ],
  campaignBudget: [
    "campaign_budget.id",
    "campaign_budget.name",
    "campaign_budget.amount_micros",
    "campaign_budget.period",
    "campaign_budget.total_amount_micros",
    "campaign_budget.delivery_method",
    "campaign_budget.status",
    "campaign_budget.resource_name",
  ],
  asset: ["asset.id", "asset.name", "asset.type", "asset.resource_name"],
};

/**
 * Read-only fields `gads_list_entities` / `gads_get_entity` (and every other
 * default read) add: whether the entity serves and why not, the names of its
 * parents, and whether a campaign budget is shared. `status` is only what was
 * configured.
 *
 * Each field and attributed resource is listed on the v26 field reference page
 * of its FROM resource (https://developers.google.com/google-ads/api/fields/v26/
 * campaign, ad_group, ad_group_ad, ad_group_criterion, campaign_budget). One
 * field GAQL cannot select fails the whole query.
 *
 * `campaign.serving_status` is left out on purpose: it says SERVING for paused
 * and removed campaigns too, so only `primary_status` tells whether one serves.
 */
const DELIVERY_SELECT_FIELDS: Partial<Record<GAdsEntityType, string[]>> = {
  campaign: [
    "campaign.primary_status",
    "campaign.primary_status_reasons",
    "campaign.bidding_strategy_type",
    "campaign_budget.id",
    "campaign_budget.name",
    "campaign_budget.explicitly_shared",
    "campaign_budget.reference_count",
    "campaign_budget.delivery_method",
  ],
  adGroup: [
    "ad_group.primary_status",
    "ad_group.primary_status_reasons",
    "campaign.id",
    "campaign.name",
    "campaign.status",
  ],
  ad: [
    "ad_group_ad.primary_status",
    "ad_group_ad.primary_status_reasons",
    "ad_group_ad.policy_summary.approval_status",
    "ad_group_ad.policy_summary.review_status",
    "ad_group.id",
    "ad_group.name",
    "campaign.id",
    "campaign.name",
  ],
  keyword: [
    "ad_group_criterion.primary_status",
    "ad_group_criterion.primary_status_reasons",
    "ad_group_criterion.negative",
    "ad_group_criterion.effective_cpc_bid_micros",
    "ad_group.id",
    "ad_group.name",
    "campaign.id",
    "campaign.name",
  ],
  campaignBudget: ["campaign_budget.explicitly_shared", "campaign_budget.reference_count"],
};

function defaultSelectFields(entityType: GAdsEntityType): string[] {
  const base = BASE_SELECT_FIELDS[entityType] || [getEntityConfig(entityType).idField];
  return [...base, ...(DELIVERY_SELECT_FIELDS[entityType] ?? [])];
}

/**
 * Build a GAQL query to list entities of a given type with optional filters.
 */
export function buildListQuery(
  entityType: GAdsEntityType,
  filters?: Record<string, string>,
  orderBy?: string
): string {
  const config = getEntityConfig(entityType);
  const fields = defaultSelectFields(entityType);

  let query = `SELECT ${fields.join(", ")} FROM ${config.gaqlResource}`;

  const conditions: string[] = [];

  if (filters) {
    for (const [field, value] of Object.entries(filters)) {
      // Support operator in the value: "= ENABLED", "> 1000", "IN ('ENABLED', 'PAUSED')"
      if (value.match(/^(=|!=|>=|<=|>|<|(?:IN|LIKE|CONTAINS|NOT|BETWEEN|DURING|IS)\b)\s/)) {
        conditions.push(`${field} ${value}`);
      } else {
        // Escape single quotes in filter values for GAQL safety
        conditions.push(`${field} = '${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`);
      }
    }
  }

  if (conditions.length > 0) {
    query += ` WHERE ${conditions.join(" AND ")}`;
  }

  if (orderBy) {
    query += ` ORDER BY ${orderBy}`;
  }

  // Note: No LIMIT clause — a GAQL LIMIT caps the total result set, which would
  // make every page after the first unreachable. Page bounding is applied
  // client-side in GAdsService.gaqlSearch() (Google Ads rejects `pageSize`).

  // Reduce payload size by omitting resource names for fields not in SELECT
  query += " PARAMETERS omit_unselected_resource_names=true";

  return query;
}

/**
 * Build a GAQL query to get a single entity by ID.
 */
export function buildGetByIdQuery(entityType: GAdsEntityType, entityId: string): string {
  return selectById(entityType, entityId, defaultSelectFields(entityType));
}

/**
 * The read `gads_duplicate_entity` copies a campaign from: the base fields and
 * the ones the copy needs, never {@link DELIVERY_SELECT_FIELDS}.
 */
export function buildCampaignDuplicateQuery(
  entityId: string,
  extraFields: readonly string[]
): string {
  return selectById("campaign", entityId, [...BASE_SELECT_FIELDS.campaign, ...extraFields]);
}

function selectById(
  entityType: GAdsEntityType,
  entityId: string,
  fields: readonly string[]
): string {
  if (!/^\d+$/.test(entityId)) {
    throw new Error(`Invalid entity ID: "${entityId}". Entity IDs must be numeric.`);
  }

  const config = getEntityConfig(entityType);

  return `SELECT ${fields.join(", ")} FROM ${config.gaqlResource} WHERE ${config.idField} = ${entityId} LIMIT 1 PARAMETERS omit_unselected_resource_names=true`;
}

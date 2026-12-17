// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * TTD field-rule constants.
 *
 * Single source of truth for the per-entity required-field rules, optional
 * enum-typed fields, and read-only fields used by `ttd_validate_entity`. The
 * same tables back the `field-rules://ttd/{entityType}` MCP resource so
 * clients can discover what to send before invoking write tools.
 *
 * TTD REST API enum reference:
 *   https://partner.thetradedesk.com/v3/portal/api/doc/
 */

import type { FieldRule } from "@cesteral/shared";
import type { TtdEntityType } from "../../tools/utils/entity-mapping.js";

// TTD's live PacingMode enum (probed against the live API 2026-05-15).
// `PaceEvenly` and `PaceAsap` are no longer accepted; only `Off` and
// `PaceAhead` round-trip cleanly. Production campaigns use `Off` by default.
export const PACING_MODES = ["Off", "PaceAhead"] as const;
export const AVAILABILITY = ["Available", "Archived"] as const;
export const TRACKING_TAG_TYPES = [
  "Universal",
  "Standard",
  "Pixel",
  "JavaScript",
  "ServerToServer",
] as const;
export const COMMON_CURRENCIES = [
  "USD",
  "EUR",
  "GBP",
  "JPY",
  "CAD",
  "AUD",
  "SGD",
  "CHF",
  "SEK",
  "NOK",
  "DKK",
  "MXN",
  "BRL",
  "INR",
  "CNY",
  "HKD",
  "NZD",
  "ZAR",
] as const;

export const REQUIRED_FIELDS_CREATE: Record<TtdEntityType, FieldRule[]> = {
  advertiser: [
    { field: "PartnerId", expectedType: "string" },
    { field: "AdvertiserName", expectedType: "string" },
    {
      field: "CurrencyCode",
      expectedType: "string",
      hint: "ISO 4217 currency code",
      suggestedValues: COMMON_CURRENCIES,
    },
  ],
  campaign: [
    { field: "AdvertiserId", expectedType: "string" },
    { field: "CampaignName", expectedType: "string" },
    { field: "Budget", expectedType: "object", hint: "{ Amount, CurrencyCode }" },
    { field: "StartDate", expectedType: "string", hint: "ISO-8601 datetime" },
    {
      field: "PacingMode",
      expectedType: "string",
      hint: "Budget pacing strategy",
      suggestedValues: PACING_MODES,
    },
    {
      field: "CampaignConversionReportingColumns",
      expectedType: "array",
      hint: "may be empty",
    },
  ],
  adGroup: [
    { field: "AdvertiserId", expectedType: "string" },
    { field: "CampaignId", expectedType: "string" },
    { field: "AdGroupName", expectedType: "string" },
    {
      field: "RTBAttributes",
      expectedType: "object",
      hint: "must contain BudgetSettings and BaseBidCPM",
    },
  ],
  creative: [
    { field: "AdvertiserId", expectedType: "string" },
    { field: "CreativeName", expectedType: "string" },
  ],
  conversionTracker: [
    { field: "AdvertiserId", expectedType: "string" },
    { field: "TrackingTagName", expectedType: "string" },
  ],
};

/**
 * Create requirements TTD enforces (observed in its 400 responses, 2026-12-07)
 * checked by the create dry run and `ttd_validate_entity`.
 */
export function findTtdCreateRuleViolations(
  entityType: string,
  data: Record<string, unknown>
): { field: string; message: string }[] {
  const violations: { field: string; message: string }[] = [];

  if (entityType === "campaign") {
    if (!Array.isArray(data.CampaignConversionReportingColumns)) {
      violations.push({
        field: "CampaignConversionReportingColumns",
        message: "CampaignConversionReportingColumns is required when creating (may be [])",
      });
    }
    const goalFields = ["Objective", "PrimaryChannel", "PrimaryGoal"];
    const missing = goalFields.filter((field) => data[field] == null);
    if (missing.length > 0 && missing.length < goalFields.length) {
      for (const field of missing) {
        violations.push({
          field,
          message: `${field} is required: set all of ${goalFields.join(", ")}, or none`,
        });
      }
    }
  }

  if (entityType === "adGroup" && data.RTBAttributes && typeof data.RTBAttributes === "object") {
    const budget = (data.RTBAttributes as Record<string, any>).BudgetSettings;
    if (!budget?.PacingMode) {
      violations.push({
        field: "RTBAttributes.BudgetSettings.PacingMode",
        message: "RTBAttributes.BudgetSettings.PacingMode is required when creating an ad group",
      });
    }
  }

  return violations;
}

/** Optional enum-typed fields validated when present (not required). */
export const OPTIONAL_ENUM_FIELDS: Record<TtdEntityType, FieldRule[]> = {
  advertiser: [
    {
      field: "Availability",
      expectedType: "string",
      hint: "Advertiser availability state",
      suggestedValues: AVAILABILITY,
    },
  ],
  campaign: [
    {
      field: "Availability",
      expectedType: "string",
      hint: "Campaign availability state",
      suggestedValues: AVAILABILITY,
    },
  ],
  adGroup: [
    {
      field: "Availability",
      expectedType: "string",
      hint: "Ad group availability state",
      suggestedValues: AVAILABILITY,
    },
  ],
  creative: [],
  conversionTracker: [
    {
      field: "TrackingTagType",
      expectedType: "string",
      hint: "Conversion tracker tag type",
      suggestedValues: TRACKING_TAG_TYPES,
    },
  ],
};

/** Fields that are always read-only and cannot be set via the API. */
export const READ_ONLY_FIELDS = ["CreatedAtUtc", "LastUpdatedAtUtc"];

/** Top-level numeric fields where a non-positive value is suspicious. */
export const POSITIVE_NUMBER_FIELDS = ["Amount"];

/**
 * Bundle of rules for a single entity type, suitable for serializing as a
 * resource payload.
 */
export interface TtdEntityFieldRules {
  entityType: TtdEntityType;
  requiredOnCreate: FieldRule[];
  optionalEnums: FieldRule[];
  readOnlyFields: string[];
}

export function getFieldRulesForEntity(entityType: TtdEntityType): TtdEntityFieldRules {
  return {
    entityType,
    requiredOnCreate: REQUIRED_FIELDS_CREATE[entityType] ?? [],
    optionalEnums: OPTIONAL_ENUM_FIELDS[entityType] ?? [],
    readOnlyFields: READ_ONLY_FIELDS,
  };
}

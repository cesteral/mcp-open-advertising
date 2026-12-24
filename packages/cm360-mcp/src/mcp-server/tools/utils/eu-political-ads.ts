// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The campaign's `euPoliticalAdsDeclaration` on a create.
 *
 * Google's own pages disagree on whether it is needed: the v5 release notes
 * (https://developers.google.com/doubleclick-advertisers/rel_notes) say a v5
 * campaign insert requires it, while the v5 `Campaign` resource describes it as
 * "Optional". So a create without it is WARNED about, never refused, and the
 * value is never filled in: it is a declaration only the advertiser can make.
 *
 * On a create's dry run the warning is in the response text only: it never enters
 * `validationErrors`, where a governance consumer may read any entry as
 * blocking. `cm360_validate_entity` lists it as an issue of severity `warning`.
 */

const EU_POLITICAL_ADS_FIELD = "euPoliticalAdsDeclaration";

const DECLARATIONS = ["CONTAINS_EU_POLITICAL_ADS", "DOES_NOT_CONTAIN_EU_POLITICAL_ADS"];

const EU_POLITICAL_ADS_WARNING =
  "`euPoliticalAdsDeclaration` is not set to one of its two values. Google's v5 release notes require it when a campaign is " +
  "created, so Campaign Manager 360 may refuse this create. Ask the advertiser which applies and " +
  "send CONTAINS_EU_POLITICAL_ADS or DOES_NOT_CONTAIN_EU_POLITICAL_ADS; do not guess it.";

/** The warning for one create payload, or `undefined` when none applies. */
export function missingEuPoliticalAdsDeclaration(
  entityType: string,
  data: Record<string, unknown> | undefined
): { field: string; message: string } | undefined {
  if (entityType !== "campaign") return undefined;
  if (DECLARATIONS.some((value) => value === data?.[EU_POLITICAL_ADS_FIELD])) return undefined;
  return { field: EU_POLITICAL_ADS_FIELD, message: EU_POLITICAL_ADS_WARNING };
}

/** The same warning as a block of a dry run's response text; empty when none applies. */
export function formatEuPoliticalAdsWarning(
  entityType: string,
  payloads: readonly Record<string, unknown>[]
): string {
  const missing = payloads.flatMap((data, i) =>
    missingEuPoliticalAdsDeclaration(entityType, data) ? [i] : []
  );
  if (missing.length === 0) return "";
  const where = payloads.length > 1 ? ` (items ${missing.join(", ")})` : "";
  return `\n\nWarning${where}: ${EU_POLITICAL_ADS_WARNING}`;
}

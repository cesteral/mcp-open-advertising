// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The `containsEuPoliticalAds` rule for creating a line item.
 *
 * DV360 v4 (`advertisers.lineItems`): "If containsEuPoliticalAds has been set to
 * DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING in the parent advertiser, then this
 * field will be assigned DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING if not
 * otherwise specified. ... This field must be assigned when creating a new line
 * item. Otherwise, the advertisers.lineItems.create request will fail."
 *
 * So the line item must carry the field unless its advertiser declares
 * DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING. An advertiser that declares
 * CONTAINS_EU_POLITICAL_ADVERTISING, or none, supplies nothing. The generated
 * schema cannot express this (it depends on another entity), so it is checked
 * where the advertiser can be read: the create path and the bulk create dry run.
 */

import type { DryRunValidationError, RequestContext } from "@cesteral/shared";
import type { Dv360ServiceLike } from "./dry-run.js";

export const EU_POLITICAL_ADS_REQUIRED = "EU_POLITICAL_ADS_REQUIRED";
export const DOES_NOT_CONTAIN_EU_POLITICAL_ADS = "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING";

/** True when the line item payload states the declaration itself. */
export function declaresEuPoliticalAds(data: Record<string, unknown> | undefined): boolean {
  return data?.containsEuPoliticalAds != null;
}

/**
 * Whether the advertiser's own `containsEuPoliticalAds` supplies the line item's
 * (only DOES_NOT_CONTAIN does). An advertiser that cannot be read supplies
 * nothing: the field is then required, the safe side.
 */
export async function advertiserSuppliesEuPoliticalAds(
  dv360Service: Dv360ServiceLike,
  advertiserId: string | undefined,
  context: RequestContext
): Promise<boolean> {
  if (!advertiserId) return false;
  try {
    const advertiser = (await dv360Service.getEntity?.("advertiser", { advertiserId }, context)) as
      | Record<string, unknown>
      | undefined;
    return advertiser?.containsEuPoliticalAds === DOES_NOT_CONTAIN_EU_POLITICAL_ADS;
  } catch {
    return false;
  }
}

/** The validation error for a line item that must declare the field and does not. */
export function euPoliticalAdsRequiredError(
  advertiserId: string | undefined,
  location?: { index: number }
): DryRunValidationError {
  const where = location ? `items[${location.index}]: ` : "";
  return {
    code: EU_POLITICAL_ADS_REQUIRED,
    message:
      `${where}DV360 requires \`containsEuPoliticalAds\` when creating a line item, unless advertiser ` +
      `${advertiserId ?? "(unknown)"} sets it to ${DOES_NOT_CONTAIN_EU_POLITICAL_ADS} (a line item then ` +
      `inherits that). This advertiser does not. Set CONTAINS_EU_POLITICAL_ADVERTISING or ` +
      `${DOES_NOT_CONTAIN_EU_POLITICAL_ADS} on the line item.`,
    field: location
      ? `items.${location.index}.containsEuPoliticalAds`
      : "data.containsEuPoliticalAds",
  };
}

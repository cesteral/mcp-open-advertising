// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { ColumnAliases } from "@cesteral/shared";

/** Which report columns CPA, ROAS, CPM, CTR and CPC are computed from, first match first. */
export const TIKTOK_COMPUTED_METRIC_ALIASES: ColumnAliases = {
  cost: ["spend", "cost"],
  impressions: ["impressions"],
  clicks: ["clicks"],
  conversions: ["conversion", "conversions"],
  conversionValue: ["conversion_value", "total_purchase_value"],
};

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { ColumnAliases } from "@cesteral/shared";

/** Which report columns CPA, ROAS, CPM, CTR and CPC are computed from, first match first. */
export const AMAZON_DSP_COMPUTED_METRIC_ALIASES: ColumnAliases = {
  cost: ["totalCost", "cost", "spend"],
  impressions: ["impressions"],
  clicks: ["clickThroughs", "clicks"],
  conversions: ["purchases14d", "purchases", "totalPurchases"],
  conversionValue: ["sales14d", "totalSales", "purchasesValue14d"],
};

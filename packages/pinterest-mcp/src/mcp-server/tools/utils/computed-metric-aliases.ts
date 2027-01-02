// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { ColumnAliases } from "@cesteral/shared";

/** Dollar columns are major units and MICRO columns are millionths of them, whatever the currency. */
const micros = (column: string) => ({ column, divisor: 1_000_000 });

// `_1` columns are paid delivery and `_2` are earned: paid spend is divided by paid delivery only.
/** Which report columns CPA, ROAS, CPM, CTR and CPC are computed from, first match first. */
export const PINTEREST_COMPUTED_METRIC_ALIASES: ColumnAliases = {
  cost: ["SPEND_IN_DOLLAR", micros("SPEND_IN_MICRO_DOLLAR")],
  impressions: ["IMPRESSION_1", "IMPRESSIONS"],
  clicks: ["CLICKTHROUGH_1", "CLICKS"],
  conversions: ["TOTAL_CONVERSIONS", "TOTAL_CHECKOUT", "CONVERSIONS"],
  conversionValue: [
    "TOTAL_CONVERSIONS_VALUE_IN_DOLLAR",
    micros("TOTAL_CONVERSIONS_VALUE_IN_MICRO_DOLLAR"),
    "TOTAL_CHECKOUT_VALUE_IN_DOLLAR",
    micros("TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR"),
  ],
};

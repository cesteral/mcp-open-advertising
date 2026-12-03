// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Meta Entity Example Resources
 */
import type { Resource } from "../types.js";
import {
  getSupportedEntityTypes,
  getEntityConfig,
  type MetaEntityType,
} from "../../tools/utils/entity-mapping.js";

const ENTITY_EXAMPLES: Record<MetaEntityType, string> = {
  campaign: `# Campaign Examples

## Create a traffic campaign
\`\`\`json
{
  "name": "Summer Sale 2026 - Traffic",
  "objective": "OUTCOME_TRAFFIC",
  "status": "PAUSED",
  "special_ad_categories": [],
  "daily_budget": 5000,
  "bid_strategy": "LOWEST_COST_WITHOUT_CAP"
}
\`\`\`

## Create a conversions campaign with CBO
\`\`\`json
{
  "name": "Q1 Conversions",
  "objective": "OUTCOME_SALES",
  "status": "PAUSED",
  "special_ad_categories": [],
  "daily_budget": 10000,
  "bid_strategy": "COST_CAP"
}
\`\`\``,

  adSet: `# Ad Set Examples

## Basic ad set with interest targeting
\`\`\`json
{
  "name": "US 25-44 Fitness Enthusiasts",
  "campaign_id": "CAMPAIGN_ID",
  "optimization_goal": "LINK_CLICKS",
  "billing_event": "IMPRESSIONS",
  "daily_budget": 5000,
  "targeting": {
    "age_min": 25,
    "age_max": 44,
    "geo_locations": { "countries": ["US"] },
    "interests": [{ "id": "6003139266461", "name": "Fitness and wellness" }],
    "targeting_automation": { "advantage_audience": 0 }
  },
  "status": "PAUSED"
}
\`\`\`

## Ad set with custom audience and frequency cap
\`\`\`json
{
  "name": "Retargeting - Website Visitors",
  "campaign_id": "CAMPAIGN_ID",
  "optimization_goal": "OFFSITE_CONVERSIONS",
  "billing_event": "IMPRESSIONS",
  "daily_budget": 3000,
  "promoted_object": { "pixel_id": "PIXEL_ID", "custom_event_type": "PURCHASE" },
  "targeting": {
    "custom_audiences": [{ "id": "AUDIENCE_ID" }],
    "geo_locations": { "countries": ["US"] }
  },
  "frequency_control_specs": [{
    "event": "IMPRESSIONS",
    "interval_days": 7,
    "max_frequency": 3
  }],
  "status": "PAUSED"
}
\`\`\`

## Device and operating system targeting
If \`targeting\` names \`user_device\` or \`user_os\`, set \`targeting.targeting_automation.individual_setting.device\` explicitly. When it is omitted on an eligible ad set (a Sales campaign without the Mobile App conversion location, outside the special ad categories), Meta turns on "Reach more people across other mobile devices" (\`1\`): on v27.0+, and on every version about 90 days after the 2026-11-04 launch (date to be confirmed). \`0\` keeps delivery to the targeted devices:
\`\`\`json
{
  "targeting": {
    "geo_locations": { "countries": ["US"] },
    "user_os": ["iOS"],
    "targeting_automation": { "individual_setting": { "device": 0 } }
  }
}
\`\`\``,

  ad: `# Ad Examples

## Create an ad referencing an existing creative
\`\`\`json
{
  "name": "Summer Sale - Image Ad v1",
  "adset_id": "ADSET_ID",
  "creative": { "creative_id": "CREATIVE_ID" },
  "status": "PAUSED"
}
\`\`\``,

  adCreative: `# Ad Creative Examples

## Link ad creative
\`\`\`json
{
  "name": "Summer Sale Creative",
  "object_story_spec": {
    "page_id": "PAGE_ID",
    "link_data": {
      "link": "https://example.com/sale",
      "message": "Don't miss our Summer Sale!",
      "name": "Summer Sale - 50% Off",
      "description": "Shop now and save big.",
      "call_to_action": { "type": "SHOP_NOW" },
      "image_hash": "IMAGE_HASH"
    }
  }
}
\`\`\`

## Catalog products (v27.0+)
From v27.0, Meta may turn on product showcase (\`product_extensions\`) for a creative that does not set it, when it is confident a catalog product set matches the ad. The setting stays on the creative. To opt out, add:
\`\`\`json
{
  "degrees_of_freedom_spec": {
    "creative_features_spec": { "product_extensions": { "enroll_status": "OPT_OUT" } }
  }
}
\`\`\``,

  customAudience: `# Custom Audience Examples

## Website visitors audience
\`\`\`json
{
  "name": "Website Visitors - Last 30 Days",
  "subtype": "WEBSITE",
  "description": "People who visited our website in the last 30 days"
}
\`\`\`

## Lookalike audience
\`\`\`json
{
  "name": "Lookalike - Top Purchasers US 1%",
  "subtype": "LOOKALIKE",
  "lookalike_spec": {
    "origin": [{ "id": "SOURCE_AUDIENCE_ID", "type": "custom_audience" }],
    "ratio": 0.01
  }
}
\`\`\`

Do not put \`country\` or \`location_spec\` in \`lookalike_spec\`: Meta rejects both from v27.0, and on earlier versions once its 90-day window after the v27.0 launch closes. A lookalike delivers to the locations in the ad set that uses it, so set \`targeting.geo_locations\` (for example \`{ "countries": ["US"] }\`) with \`custom_audiences: [{ "id": "LOOKALIKE_ID" }]\` on the ad set; an ad set without location targeting errors.`,
};

export const entityExampleResources: Resource[] = getSupportedEntityTypes().map((entityType) => ({
  uri: `entity-examples://meta/${entityType}`,
  name: `${getEntityConfig(entityType).displayName} Examples`,
  description: `Example payloads for Meta ${getEntityConfig(entityType).displayName} operations`,
  mimeType: "text/markdown",
  getContent: () => ENTITY_EXAMPLES[entityType] || `# ${entityType}\n\nNo examples yet.`,
}));

export const entityExampleAllResource: Resource = {
  uri: "entity-examples://meta/all",
  name: "All Meta Entity Examples",
  description: "Combined examples for all Meta Ads entity types",
  mimeType: "text/markdown",
  getContent: () =>
    getSupportedEntityTypes()
      .map((t) => ENTITY_EXAMPLES[t])
      .join("\n\n---\n\n"),
};

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Resource } from "../types.js";

export const entityExampleAllResource: Resource = {
  uri: "entity-examples://msads/all",
  name: "Microsoft Ads Entity Examples (All)",
  description: "Example payloads for all Microsoft Ads entity types",
  mimeType: "text/markdown",
  getContent: () => `# Microsoft Ads Entity Examples

Each example is a complete \`data\` payload for \`msads_create_entity\`: the
entity array under its plural key, plus the parent element the v13 Add
operation takes next to it (AddCampaigns: \`AccountId\`; AddAdGroups:
\`CampaignId\`; AddKeywords / AddAds: \`AdGroupId\`). The parent id belongs at
this top level, not inside the entity object: AdGroup, Keyword and Ad have no
\`CampaignId\` / \`AdGroupId\` element. Budgets take no parent element (the
account comes from the \`CustomerAccountId\` header).

## Campaign
\`\`\`json
{
  "AccountId": 123456789,
  "Campaigns": [{
    "Name": "Summer Sale 2026",
    "BudgetType": "DailyBudgetStandard",
    "DailyBudget": 50.00,
    "TimeZone": "EasternTimeUSCanada",
    "CampaignType": "Search",
    "Languages": ["English"],
    "Status": "Paused"
  }]
}
\`\`\`

## Ad Group
\`\`\`json
{
  "CampaignId": 123456789,
  "AdGroups": [{
    "Name": "Brand Keywords",
    "CpcBid": { "Amount": 1.50 },
    "Language": "English",
    "Status": "Active"
  }]
}
\`\`\`

## Keyword
\`\`\`json
{
  "AdGroupId": 987654321,
  "Keywords": [{
    "Text": "buy shoes online",
    "MatchType": "Phrase",
    "Bid": { "Amount": 2.00 },
    "Status": "Active"
  }]
}
\`\`\`

## Responsive Search Ad
\`\`\`json
{
  "AdGroupId": 987654321,
  "Ads": [{
    "Type": "ResponsiveSearch",
    "Headlines": [
      { "Text": "Buy Shoes Online", "PinnedField": "Headline1" },
      { "Text": "Free Shipping Available" },
      { "Text": "Summer Sale - 30% Off" }
    ],
    "Descriptions": [
      { "Text": "Shop our wide selection of shoes. Free returns on all orders." },
      { "Text": "Top brands at great prices. Order today!" }
    ],
    "FinalUrls": ["https://example.com/shoes"],
    "Path1": "shoes",
    "Path2": "sale"
  }]
}
\`\`\`

## Budget
\`\`\`json
{
  "Budgets": [{
    "Name": "Shared Daily Budget",
    "Amount": 100.00,
    "BudgetType": "DailyBudgetStandard"
  }]
}
\`\`\`
`,
};

export const entityExampleResources: Resource[] = [];

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Prompt } from "@modelcontextprotocol/server";

export const amazonDspToolSchemaExplorationPrompt: Prompt = {
  name: "amazon_dsp_tool_schema_exploration",
  description:
    "Guide for discovering and understanding AmazonDsp MCP tools, resources, and schemas",
  arguments: [
    {
      name: "objective",
      description:
        "Exploration objective (e.g., campaign management, reporting, targeting, bulk operations)",
      required: false,
    },
  ],
};

export function getAmazonDspToolSchemaExplorationMessage(args?: Record<string, string>): string {
  const objective = args?.objective || "general capability discovery";

  return `# AmazonDsp MCP Tool & Schema Exploration Guide

## Context
- Server: amazon-dsp-mcp (AmazonDsp Ads Campaign Management)
- Objective: ${objective}

Use this workflow to discover AmazonDsp MCP capabilities while minimizing token usage.

---

## Available MCP Resources

Fetch these resources for detailed schema information:

| Resource URI | Content |
|-------------|---------|
| \`entity-hierarchy://amazon_dsp\` | Entity relationships, Unified API paths, creation order |
| \`entity-schema://amazon_dsp/order\` | Order (Unified campaign) fields |
| \`entity-schema://amazon_dsp/lineItem\` | Line item (Unified ad group) fields + targeting settings |
| \`entity-schema://amazon_dsp/creative\` | Creative (Unified ad) fields |
| \`entity-schema://amazon_dsp/target\` | Target fields |
| \`entity-schema://amazon_dsp/creativeAssociation\` | Creative association (Unified ad association) fields |
| \`entity-examples://amazon_dsp/all\` | All entity examples |
| \`entity-examples://amazon_dsp/{type}\` | Examples for specific type |
| \`reporting-reference://amazon_dsp\` | Metrics, dimensions, and breakdown options |

## Tool Categories

### Read Operations
- \`amazon_dsp_list_advertisers\` — List accessible advertiser accounts
- \`amazon_dsp_list_profiles\` — List the Amazon Ads profiles (profile IDs by marketplace) the credentials can see
- \`amazon_dsp_list_entities\` — List entities (Unified query, \`nextToken\` pagination)
- \`amazon_dsp_get_entity\` — Get single entity by ID

### Write Operations
- \`amazon_dsp_create_entity\` — Create entity
- \`amazon_dsp_update_entity\` — Update entity fields
- \`amazon_dsp_delete_entity\` — Delete targets / creative associations (orders, line items and creatives cannot be removed)

### Reporting (Async)
- \`amazon_dsp_get_report\` — Submit async report and download results
- \`amazon_dsp_get_report_breakdowns\` — Report with breakdown dimensions

### Bulk Operations
- \`amazon_dsp_bulk_update_status\` — Batch enable/pause entities
- \`amazon_dsp_bulk_create_entities\` — Batch creation (up to 50)
- \`amazon_dsp_bulk_update_entities\` — Batch updates (up to 50)
- \`amazon_dsp_adjust_bids\` — Batch adjust line item (ad group) base bids

### Specialized
- \`amazon_dsp_duplicate_entity\` — Copy orders, line items, creatives, creative associations
- \`amazon_dsp_get_campaign_forecast\` — Delivery forecast for one campaign, with forecast warnings
- \`amazon_dsp_get_ad_preview\` — An ad's creative definition (Amazon has no rendered preview)
- \`amazon_dsp_get_pacing_status\` — Calculate campaign pacing from spend, budget, and flight dates (client-side, no API call)

### Validation
- \`amazon_dsp_validate_entity\` — Client-side entity validation

### Discovery
- \`amazon_dsp_search_tools\` — Rank server tools by a natural-language query

## Workflow Prompts

| Task | Prompt |
|------|--------|
| Create a full campaign structure | \`amazon_dsp_campaign_setup_workflow\` |
| Update entities safely | \`amazon_dsp_entity_update_workflow\` |
| Duplicate campaigns/ad groups/ads | \`amazon_dsp_entity_duplication_workflow\` |
| Bulk create/update/status/bids | \`amazon_dsp_bulk_operations_workflow\` |
| Async reporting & breakdowns | \`amazon_dsp_reporting_workflow\` |
| Troubleshoot entity issues | \`amazon_dsp_troubleshoot_entity\` |

## Recommended Exploration Order

1. Start with \`amazon_dsp_list_advertisers\` to find the \`dspAdvertiserId\` (in an account's \`alternateIds\`) you pass as \`accountId\`
2. Fetch \`entity-hierarchy://amazon_dsp\` for API patterns
3. Fetch \`entity-schema://amazon_dsp/{type}\` for field details
4. Fetch \`entity-examples://amazon_dsp/{type}\` for payload templates
`;
}

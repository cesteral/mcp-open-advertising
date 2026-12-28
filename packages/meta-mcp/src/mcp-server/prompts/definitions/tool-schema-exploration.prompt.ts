// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Prompt } from "@modelcontextprotocol/server";

export const toolSchemaExplorationPrompt: Prompt = {
  name: "meta_tool_schema_exploration",
  description: "Guide for discovering and understanding Meta MCP tools, resources, and schemas",
  arguments: [
    {
      name: "objective",
      description:
        "Exploration objective (e.g., campaign management, insights, targeting, bulk operations)",
      required: false,
    },
  ],
};

export function getToolSchemaExplorationMessage(args?: Record<string, string>): string {
  const objective = args?.objective || "general capability discovery";
  return `# Meta MCP Tool & Schema Exploration Guide

## Context
- Server: meta-mcp (Meta Ads Campaign Management)
- Objective: ${objective}

Use this workflow to discover Meta MCP capabilities while minimizing token usage.

---

## Available MCP Resources

Fetch these resources for detailed schema information:

| Resource URI | Content |
|-------------|---------|
| \`entity-hierarchy://meta\` | Entity relationships, API patterns, creation order |
| \`entity-schema://meta/all\` | All entity field schemas |
| \`entity-schema://meta/campaign\` | Campaign fields |
| \`entity-schema://meta/adSet\` | Ad Set fields + targeting spec |
| \`entity-schema://meta/ad\` | Ad fields |
| \`entity-schema://meta/adCreative\` | Creative fields |
| \`entity-schema://meta/customAudience\` | Custom Audience fields |
| \`entity-examples://meta/all\` | All entity examples |
| \`entity-examples://meta/{type}\` | Examples for specific type |
| \`insights-reference://meta\` | Metrics, breakdowns, date presets |
| \`targeting-reference://meta\` | Targeting spec structure |

## Tool Categories (31 tools)

### Read Operations
- \`meta_list_ad_accounts\` — Discover accessible accounts
- \`meta_list_entities\` — List entities with filters
- \`meta_get_entity\` — Get single entity
- \`meta_list_pixels\` — Pixels of an account and when each last fired
- \`meta_list_activities\` — Account change history
- \`meta_list_budget_schedules\` — Budget schedules of a campaign

### Write Operations
- \`meta_create_entity\` — Create entity
- \`meta_update_entity\` — Update entity (PATCH semantics)
- \`meta_delete_entity\` — Delete entity

### Insights
- \`meta_get_available_metrics\` — List valid metrics, breakdowns, and action breakdowns per entity level (call before \`meta_get_insights\`)
- \`meta_get_insights\` — Performance metrics
- \`meta_get_insights_breakdowns\` — Metrics with dimensional breakdowns
- \`meta_submit_report\` — Submit async insights report job
- \`meta_check_report_status\` — Poll async report job status
- \`meta_download_report\` — Download async report results

### Bulk Operations
- \`meta_bulk_update_status\` — Batch status updates
- \`meta_bulk_create_entities\` — Batch creation
- \`meta_bulk_update_entities\` — Batch updates with individual data
- \`meta_adjust_bids\` — Batch adjust ad set bids

### Targeting
- \`meta_search_targeting\` — Search interests, locations, etc.
- \`meta_get_targeting_options\` — Browse targeting categories

### Specialized
- \`meta_duplicate_entity\` — Copy campaigns/adSets/ads
- \`meta_get_delivery_estimate\` — Audience size estimation (reachestimate with delivery_estimate fallback)
- \`meta_get_ad_preview\` — Ad preview HTML
- \`meta_manage_budget_schedule\` — Create/list budget schedules for high-demand periods
- \`meta_get_pacing_status\` — Calculate campaign pacing from spend, budget, and flight dates

### Media Uploads
- \`meta_upload_image\` — Upload image from URL to ad images library (returns imageHash)
- \`meta_upload_video\` — Upload video from URL to ad videos library (polls until ready)
- \`meta_attach_creative\` — Attach an uploaded image or video to an ad set as one PAUSED ad (creative inline)

### Validation
- \`meta_validate_entity\` — Client-side entity validation

### Discovery
- \`meta_search_tools\` — Rank server tools by a natural-language query

## Workflow Prompts

| Task | Prompt |
|------|--------|
| Create a full campaign structure | \`meta_campaign_setup_workflow\` |
| Research audiences & build targeting | \`meta_targeting_discovery_workflow\` |
| Update entities safely | \`meta_entity_update_workflow\` |
| Duplicate campaigns/ad sets/ads | \`meta_entity_duplication_workflow\` |
| Bulk create/update/status/bids | \`meta_bulk_operations_workflow\` |
| Performance insights & breakdowns | \`meta_insights_reporting_workflow\` |
| Troubleshoot entity issues | \`meta_troubleshoot_entity\` |

## Recommended Exploration Order

1. Start with \`meta_list_ad_accounts\` to find your account
2. Fetch \`entity-hierarchy://meta\` for API patterns
3. Fetch \`entity-schema://meta/{type}\` for field details
4. Fetch \`entity-examples://meta/{type}\` for payload templates
`;
}

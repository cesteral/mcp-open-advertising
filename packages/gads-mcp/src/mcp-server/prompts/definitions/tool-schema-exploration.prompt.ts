// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Google Ads Tool and Schema Exploration Workflow Prompt
 *
 * Context-efficient capability discovery for Google Ads MCP server.
 */
import type { Prompt } from "@modelcontextprotocol/server";

export const toolSchemaExplorationPrompt: Prompt = {
  name: "gads_tool_schema_exploration",
  description:
    "Step-by-step workflow for exploring available Google Ads MCP tools, prompts, and resources with minimal context usage",
  arguments: [
    {
      name: "objective",
      description:
        "Exploration objective (e.g., entity management, GAQL reporting, troubleshooting)",
      required: false,
    },
  ],
};

export function getToolSchemaExplorationMessage(args?: Record<string, string>): string {
  const objective = args?.objective || "general capability discovery";

  return `# Google Ads Tool and Schema Exploration

## Context
- Server: gads-mcp (Google Ads)
- Objective: ${objective}

Use this workflow to discover Google Ads MCP capabilities while minimizing token usage.

---

## Step 1: List Capabilities

Run these three calls to see what's available:
1. \`tools/list\` — See all available tools
2. \`prompts/list\` — See workflow prompts
3. \`resources/list\` — See on-demand documentation resources

Do **not** fetch large resources before narrowing your scope.

---

## Step 2: Identify Your Task Path

Pick one immediate action:

| Task | Start Here |
|------|-----------|
| Create a campaign structure | Prompt: \`gads_campaign_setup_workflow\` |
| Debug an entity issue | Prompt: \`gads_troubleshoot_entity\` |
| Understand entity fields | Resource: \`entity-schema://gads/{entityType}\` |
| See CRUD examples | Resource: \`entity-examples://gads/{entityType}\` |
| Learn entity relationships | Resource: \`entity-hierarchy://gads\` |
| Write GAQL queries | Resource: \`gaql-reference://gads\` |

---

## Step 3: Fetch Targeted Resources

Prefer specific resources over aggregate ones:

| Need | Fetch |
|------|-------|
| Campaign fields | \`entity-schema://gads/campaign\` (not \`://all\`) |
| Ad group examples | \`entity-examples://gads/adGroup\` (not \`://all\`) |
| Keyword examples | \`entity-examples://gads/keyword\` |
| GAQL syntax | \`gaql-reference://gads\` |
| Available metrics & date ranges | \`insights-reference://gads\` |

Only use \`://all\` resources when you need a cross-entity view.

---

## Step 4: Execute a Minimal Tool Call

Start with the simplest useful call:

| Action | Tool | Minimal Input |
|--------|------|---------------|
| Check an entity | \`gads_get_entity\` | \`entityType\` + \`customerId\` + \`entityId\` |
| List entities | \`gads_list_entities\` | \`entityType\` + \`customerId\` |
| Run a GAQL query | \`gads_gaql_search\` | \`customerId\` + \`query\` |
| List accounts | \`gads_list_accounts\` | _(no arguments needed)_ |

Inspect the output, then iterate with more specific calls.

---

## Available Tools Summary (21 tools)

### Read Tools
| Tool | Purpose | Notes |
|------|---------|-------|
| \`gads_gaql_search\` | Execute GAQL queries for ad-hoc reporting | Most flexible read tool |
| \`gads_list_accounts\` | List accessible customer accounts | No arguments needed |
| \`gads_list_change_events\` | Who changed what | Last 30 days only |
| \`gads_get_entity\` | Get a single entity by type/ID | Returns full entity |
| \`gads_list_entities\` | List entities with optional GAQL filters | Supports pagination |
| \`gads_get_insights\` | Performance insights with preset params | Convenience wrapper |
| \`gads_search_tools\` | Find this server's tools by natural-language query | Ranks by name, title and description |

### Write Tools
| Tool | Purpose | Notes |
|------|---------|-------|
| \`gads_create_entity\` | Create a new entity | Returns resource name |
| \`gads_update_entity\` | Update an entity | Requires \`updateMask\` |
| \`gads_remove_entity\` | Remove an entity | Sets status to REMOVED (permanent) |
| \`gads_duplicate_entity\` | Duplicate an entity (clone via read + create) | Campaign only |
| \`gads_bulk_mutate\` | Batch create/update/remove | Up to 5000 operations |
| \`gads_bulk_create_entities\` | Batch create entities | Max 50, partial failure |
| \`gads_bulk_update_status\` | Batch enable/pause/remove | Convenience wrapper |
| \`gads_adjust_bids\` | Batch adjust ad group bids | Safe read-modify-write |
| \`gads_validate_entity\` | Dry-run validate entity payload | Returns validation errors |
| \`gads_get_ad_preview\` | Get ad preview HTML/URL | Returns preview for an ad |
| \`gads_get_pacing_status\` | Real-time pacing calc for a campaign | Reads spend + budget |
| \`gads_upload_image\` | Upload an image asset from a URL | Downloads + base64, creates ImageAsset |
| \`gads_upload_video\` | Create a video asset from a YouTube video ID | No binary upload; references a YouTube-hosted video |
| \`gads_attach_creative\` | Attach an uploaded image asset to an ad group as a PAUSED image ad | Display ad groups only |

### Supported Entity Types (6)
\`campaign\`, \`adGroup\`, \`ad\`, \`keyword\`, \`campaignBudget\`, \`asset\`

---

## Context-Minimization Rules

- Summarize fetched resources in your own words instead of pasting full content
- Reuse facts from previous tool calls instead of re-fetching
- Start with one tool call, inspect results, then decide next steps
- Avoid requesting \`://all\` resources unless you need a complete overview

## Suggested Next Steps
- For campaign setup: invoke \`gads_campaign_setup_workflow\` prompt
- For debugging: invoke \`gads_troubleshoot_entity\` prompt
- For ad-hoc reporting: use \`gads_gaql_search\` directly
- For bulk operations: use \`gads_bulk_mutate\` or \`gads_bulk_update_status\`
`;
}

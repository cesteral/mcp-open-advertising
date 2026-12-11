// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Google Ads Entity Duplication Workflow Prompt
 *
 * Guides AI agents through duplicating Google Ads entities. Campaigns go through
 * gads_duplicate_entity (dry run first), which handles the budget atomically; ad groups,
 * ads and keywords are copied by reading the source and creating a new entity.
 */
import type { Prompt } from "@modelcontextprotocol/server";

export const entityDuplicationWorkflowPrompt: Prompt = {
  name: "gads_entity_duplication_workflow",
  description:
    "Step-by-step guide for duplicating Google Ads entities: campaigns with gads_duplicate_entity (dry run first, budget handled atomically), ad groups, ads and keywords by reading the source and creating a copy.",
  arguments: [
    {
      name: "customerId",
      description: "Google Ads customer ID (no dashes)",
      required: true,
    },
    {
      name: "entityType",
      description: "Entity type to duplicate: campaign, adGroup, ad, or keyword",
      required: true,
    },
    {
      name: "sourceEntityId",
      description: "ID of the source entity to copy from",
      required: true,
    },
  ],
};

export function getEntityDuplicationWorkflowMessage(args?: Record<string, string>): string {
  const customerId = args?.customerId || "{customerId}";
  const entityType = args?.entityType || "{entityType}";
  const sourceEntityId = args?.sourceEntityId || "{sourceEntityId}";

  return `# Google Ads Entity Duplication Workflow

## Context
- Customer ID: \`${customerId}\`
- Entity Type: \`${entityType}\`
- Source Entity ID: \`${sourceEntityId}\`
- Platform: Google Ads API v26

Google Ads has no native "duplicate" endpoint. **Campaigns** are copied with \`gads_duplicate_entity\`, which reads the source, handles the budget and bidding, and creates the copy \`PAUSED\`. **Ad groups, ads and keywords** are copied by reading the source and creating a new entity with \`gads_create_entity\`.

---

## Duplicate a Campaign

### Step 1: Dry run

\`\`\`
Tool: gads_duplicate_entity
Input: {
  "entityType": "campaign",
  "customerId": "${customerId}",
  "entityId": "${sourceEntityId}",
  "options": { "name": "{original name} — Copy" },
  "dry_run": true
}
\`\`\`

The dry run validates the copy with Google (\`validateOnly\`) and creates nothing. Check:
- \`dryRun.wouldSucceed\` and \`dryRun.validationErrors\`
- \`dryRun.expectedPostState\`: name, \`PAUSED\` status and budget amount
- \`copyAdjustments\`: every value changed from the source (an omitted start date, a new budget, …)

### Step 2: Budget

Do **not** create a budget yourself first: if the campaign create then failed, that budget would be left unused.
- An **explicitly shared** source budget is reused.
- Otherwise the copy gets its own new budget with the source's amount, created in the same atomic request as the copy, so nothing is left behind if Google refuses it.
- To use a different, existing budget, pass its resource name as \`options.campaignBudget\` (\`customers/${customerId}/campaignBudgets/{budgetId}\`). A budget that is not explicitly shared can serve only one campaign.

### Step 3: Create the copy

Repeat the call without \`dry_run\`. The copy is always created \`PAUSED\`; a \`status\` in \`options\` is ignored. The response carries the new campaign's resource name, an \`after\` snapshot and \`copyAdjustments\`.

### Step 4: Copy child entities (if needed)

\`gads_duplicate_entity\` copies the campaign only. To copy its ad groups, ads and keywords, list them under the source and recreate each under the copy with the steps in the next section:

\`\`\`
Tool: gads_list_entities
Input: {
  "entityType": "adGroup",
  "customerId": "${customerId}",
  "filters": {
    "ad_group.campaign": "= 'customers/${customerId}/campaigns/${sourceEntityId}'"
  }
}
\`\`\`

---

## Duplicate an Ad Group, Ad or Keyword

### Step 1: Fetch the source

\`\`\`
Tool: gads_get_entity
Input: {
  "entityType": "${entityType}",
  "customerId": "${customerId}",
  "entityId": "${sourceEntityId}"
}
\`\`\`

### Step 2: Strip server-assigned fields

Remove \`id\` and \`resourceName\` (and \`ad.id\` for an ad). Set \`status\` to \`PAUSED\`, and give an ad group a new \`name\` that tells the copy from the original.

### Step 3: Dry run, then create

Call \`gads_create_entity\` with \`dry_run: true\` first, then without it:

\`\`\`
Tool: gads_create_entity
Input: {
  "entityType": "adGroup",
  "customerId": "${customerId}",
  "data": {
    "name": "{original name} — Copy",
    "campaign": "customers/${customerId}/campaigns/{targetCampaignId}",
    "status": "PAUSED",
    "type": "{original type}",
    "cpcBidMicros": "{original cpcBidMicros}"
  },
  "dry_run": true
}
\`\`\`

\`\`\`
Tool: gads_create_entity
Input: {
  "entityType": "ad",
  "customerId": "${customerId}",
  "data": {
    "adGroup": "customers/${customerId}/adGroups/{targetAdGroupId}",
    "status": "PAUSED",
    "ad": {
      "responsiveSearchAd": {
        "headlines": "{original headlines}",
        "descriptions": "{original descriptions}"
      },
      "finalUrls": "{original finalUrls}"
    }
  },
  "dry_run": true
}
\`\`\`

For several keywords or ads at once, use \`gads_bulk_create_entities\`.

---

## Verify the Duplicate

\`\`\`
Tool: gads_get_entity
Input: {
  "entityType": "${entityType}",
  "customerId": "${customerId}",
  "entityId": "{newEntityId}"
}
\`\`\`

Review the name, status, budget and settings. Enable the copy with \`gads_update_entity\` or \`gads_bulk_update_status\` when it is ready.

---

## Success Checklist

- [ ] Campaign: \`gads_duplicate_entity\` dry run checked (\`wouldSucceed\`, \`expectedPostState\`, \`copyAdjustments\`)
- [ ] Campaign: copy created by \`gads_duplicate_entity\`, with no budget created by hand beforehand
- [ ] Ad group / ad / keyword: server-assigned fields stripped, \`gads_create_entity\` dry run, then create
- [ ] Child entities copied if needed
- [ ] Copy verified with \`gads_get_entity\` and still \`PAUSED\`
- [ ] Copy enabled when ready

## Related Resources
- \`entity-schema://gads/${entityType}\` — Full field reference for this entity type
- \`entity-hierarchy://gads\` — Entity parent-child relationships
- \`entity-examples://gads/${entityType}\` — Example create payloads
`;
}

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Prompt } from "@modelcontextprotocol/server";

/**
 * TikTok Entity Duplication Workflow Prompt
 *
 * Guides AI agents through duplicating campaigns (TikTok's copy task via
 * `tiktok_duplicate_entity`) and ad groups / ads (client-side get + create)
 * for A/B testing, scaling, and templating.
 */
export const tiktokEntityDuplicationWorkflowPrompt: Prompt = {
  name: "tiktok_entity_duplication_workflow",
  description:
    "Step-by-step guide for duplicating TikTok Ads campaigns (tiktok_duplicate_entity, TikTok's asynchronous copy task) and ad groups and ads (client-side get + create; TikTok has no copy endpoint for them) — covers A/B testing, scaling, and common patterns.",
  arguments: [
    {
      name: "entityType",
      description: "Entity type to duplicate: campaign, adGroup, or ad",
      required: true,
    },
    {
      name: "entityId",
      description: "Numeric ID of the entity to duplicate",
      required: true,
    },
    {
      name: "advertiserId",
      description: "TikTok Advertiser ID",
      required: true,
    },
  ],
};

export function getTiktokEntityDuplicationWorkflowMessage(args?: Record<string, string>): string {
  const entityType = args?.entityType || "{entityType}";
  const entityId = args?.entityId || "{entityId}";
  const advertiserId = args?.advertiserId || "{advertiserId}";

  return `# TikTok Entity Duplication Workflow

Entity Type: \`${entityType}\`
Entity ID: \`${entityId}\`
Advertiser ID: \`${advertiserId}\`

---

## Overview

- **Campaign:** \`tiktok_duplicate_entity\` copies it with all its ad groups and ads through TikTok's
  asynchronous copy task, waits for the task (about 3 minutes at most), and returns the new campaign. The
  copy is always created **disabled**. Follow Step 1 (review) and the **Campaign copy** section.
- **Ad group or ad:** TikTok has no copy endpoint for them, so \`tiktok_duplicate_entity\` refuses them.
  Duplicate client-side: read the source with \`tiktok_get_entity\`, then create a new entity with
  \`tiktok_create_entity\` (Steps 1-4 below).

---

## Campaign copy

\`\`\`json
{
  "tool": "tiktok_duplicate_entity",
  "params": {
    "entityType": "campaign",
    "advertiserId": "${advertiserId}",
    "entityId": "${entityType === "campaign" ? entityId : "{campaignId}"}",
    "dry_run": true
  }
}
\`\`\`

Run it with \`dry_run: true\` first: it reads the source and shows the copy it would create. Then call it
again without \`dry_run\`. Optional \`options\`: \`campaign_name\` (default \`COPIED_{source name}\`), \`budget\`, and one
shared ad group schedule (\`schedule_type\`, \`schedule_start_time\`, \`schedule_end_time\`, UTC).

⚠️ **GOTCHAS**
- Allowlisted apps only. Not for Smart+ or Upgraded Smart+ campaigns, nor campaigns over 20 ad groups or 50 ads per ad group.
- From **2027-01-01** TikTok fails the copy of non-Search Legacy Manual Flow Sales (PRODUCT_SALES / WEB_CONVERSIONS), App Promotion and Lead Generation campaigns. For those, create the campaign with the Upgraded Smart+ tools instead.
- If the call times out, the task may still finish: list campaigns and look for it before copying again, or you will get two copies.
- The result lists \`warnings\` if an ad group or some ads were not copied; the campaign exists regardless.

---

## Step 1: Review the Source Entity (ad group or ad copies; also useful before a campaign copy)

Before duplicating, inspect the entity you're copying:

\`\`\`json
{
  "tool": "tiktok_get_entity",
  "params": {
    "entityType": "${entityType}",
    "advertiserId": "${advertiserId}",
    "entityId": "${entityId}"
  }
}
\`\`\`

Confirm this is the right entity and note its current state.

---

## Step 2: Create the Copy

Build a create payload from the fields returned in Step 1 (drop read-only IDs and timestamps):

\`\`\`json
{
  "tool": "tiktok_create_entity",
  "params": {
    "entityType": "${entityType}",
    "advertiserId": "${advertiserId}",
    "data": {
      "operation_status": "DISABLE"
    }
  }
}
\`\`\`

The response includes the new entity ID.

⚠️ **GOTCHA**: TikTok defaults \`operation_status\` to ENABLE on create — pass \`DISABLE\` so the copy does not start delivering before review.

---

## Step 3: Customize the Copy

Use the returned entity ID to modify the copy:

### Update Name and Budget

\`\`\`json
{
  "tool": "tiktok_update_entity",
  "params": {
    "entityType": "${entityType}",
    "advertiserId": "${advertiserId}",
    "entityId": "{newEntityId}",
    "data": {
      "campaign_name": "Campaign B - Broad Targeting Test",
      "budget": 150
    }
  }
}
\`\`\`

### Update Targeting (Ad Group)

\`\`\`json
{
  "tool": "tiktok_update_entity",
  "params": {
    "entityType": "adGroup",
    "advertiserId": "${advertiserId}",
    "entityId": "{newAdGroupId}",
    "data": {
      "age": ["AGE_35_44", "AGE_45_54"],
      "gender": ["GENDER_FEMALE"],
      "location_ids": ["GB", "CA"]
    }
  }
}
\`\`\`

⚠️ **GOTCHA**: Budget values are in **account currency** — \`budget: 150\` means $150.00.

---

## Step 4: Activate When Ready

After reviewing and customizing the copy:

\`\`\`json
{
  "tool": "tiktok_bulk_update_status",
  "params": {
    "entityType": "${entityType}",
    "advertiserId": "${advertiserId}",
    "entityIds": ["{newEntityId}"],
    "operationStatus": "ENABLE"
  }
}
\`\`\`

---

## Common Patterns

### A/B Testing

1. Duplicate the ad group
2. Change targeting or bid on the copy
3. Enable both and compare via \`tiktok_get_report\`

### Scaling to New Geos

1. Duplicate a proven ad group
2. Update \`location_ids\` on the copy
3. Adjust budget for the new market
4. Enable

### Creative Testing

1. Duplicate an ad
2. Update \`ad_text\` or CTA on the copy
3. Run both ads in the same ad group

⚠️ **GOTCHA**: Video IDs are immutable — you cannot change the video on an existing ad. Create a new ad instead of duplicating if you want different video creative.

---

## Verification

After duplication, verify the copy:

\`\`\`json
{
  "tool": "tiktok_get_entity",
  "params": {
    "entityType": "${entityType}",
    "advertiserId": "${advertiserId}",
    "entityId": "{newEntityId}"
  }
}
\`\`\`

## Success Criteria

- [ ] Source entity reviewed before duplication
- [ ] Copy created (check DISABLE status)
- [ ] Copy renamed to distinguish from original
- [ ] Desired changes applied (targeting, budget, creative)
- [ ] Copy verified via \`tiktok_get_entity\`
- [ ] Enabled only after review via \`tiktok_bulk_update_status\`
`;
}

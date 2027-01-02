// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * TikTok MCP Resources - Definitions Barrel Export
 */

export { entityHierarchyResource } from "./entity-hierarchy.resource.js";
export { entitySchemaResources, entitySchemaAllResource } from "./entity-schemas.resource.js";
export { entityExampleResources, entityExampleAllResource } from "./entity-examples.resource.js";
export { reportingReferenceResource } from "./reporting-reference.resource.js";
export { targetingReferenceResource } from "./targeting-reference.resource.js";

import { entityHierarchyResource } from "./entity-hierarchy.resource.js";
import { entitySchemaResources, entitySchemaAllResource } from "./entity-schemas.resource.js";
import { entityExampleResources, entityExampleAllResource } from "./entity-examples.resource.js";
import { reportingReferenceResource } from "./reporting-reference.resource.js";
import { targetingReferenceResource } from "./targeting-reference.resource.js";
import { allTools } from "../../tools/definitions/index.js";
import { createToolExamplesResource, createServerCapabilitiesResource } from "@cesteral/shared";
import type { Resource } from "../types.js";

const toolExamplesResource = createToolExamplesResource(allTools, "tiktok-mcp", "tiktok");
const serverCapabilitiesResource = createServerCapabilitiesResource({
  serverName: "tiktok-mcp",
  namespace: "tiktok",
  allTools,
  toolGroups: {
    account: ["tiktok_list_advertisers"],
    crud: [
      "tiktok_list_entities",
      "tiktok_get_entity",
      "tiktok_create_entity",
      "tiktok_update_entity",
      "tiktok_delete_entity",
    ],
    smartPlus: [
      "tiktok_get_smart_plus_entity",
      "tiktok_create_smart_plus_entity",
      "tiktok_update_smart_plus_entity",
      "tiktok_update_smart_plus_status",
    ],
    reporting: [
      "tiktok_get_report",
      "tiktok_get_report_breakdowns",
      "tiktok_submit_report",
      "tiktok_check_report_status",
      "tiktok_download_report",
    ],
    bulk: [
      "tiktok_bulk_update_status",
      "tiktok_bulk_create_entities",
      "tiktok_bulk_update_entities",
      "tiktok_adjust_bids",
    ],
    targeting: ["tiktok_search_targeting", "tiktok_get_targeting_options"],
    media: [
      "tiktok_upload_image",
      "tiktok_upload_video",
      "tiktok_list_videos",
      "tiktok_list_images",
    ],
    specialized: [
      "tiktok_duplicate_entity",
      "tiktok_get_audience_estimate",
      "tiktok_get_ad_preview",
      "tiktok_get_pacing_status",
    ],
    validation: ["tiktok_validate_entity"],
    discovery: ["tiktok_search_tools"],
  },
  commonWorkflows: ["campaign_setup", "async_reporting", "audience_targeting"],
  discoveryFlow: [
    "Read server-capabilities://tiktok to choose a capability group.",
    "Call tiktok_list_advertisers to confirm the session-bound advertiser account.",
    "Read entity-hierarchy://tiktok and entity-schema://tiktok/{entityType} before entity writes.",
    "Read reporting-reference://tiktok before report tools.",
    "Read targeting-reference://tiktok before targeting search or audience estimation.",
    "Use tool-examples://tiktok/all only when concrete payload examples are needed.",
  ],
  relatedResources: [
    "entity-hierarchy://tiktok",
    "entity-schema://tiktok/all",
    "entity-examples://tiktok/all",
    "reporting-reference://tiktok",
    "targeting-reference://tiktok",
    "tool-examples://tiktok/all",
  ],
  startHere: "tiktok_list_advertisers",
});

/**
 * All resources for registration
 */
export const allResources: Resource[] = [
  entityHierarchyResource,
  entitySchemaAllResource,
  ...entitySchemaResources,
  entityExampleAllResource,
  ...entityExampleResources,
  reportingReferenceResource,
  targetingReferenceResource,
  ...(toolExamplesResource ? [toolExamplesResource as unknown as Resource] : []),
  serverCapabilitiesResource as unknown as Resource,
];

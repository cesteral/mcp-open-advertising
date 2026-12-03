// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Resource definitions barrel export
 */

// Entity Resources
export { entitySchemaResource } from "./entity-schema.resource.js";
export { entityFieldsResource } from "./entity-fields.resource.js";
export { entityExamplesResource } from "./entity-examples.resource.js";

// Targeting Resources
export { targetingTypesResource } from "./targeting-types.resource.js";
export { targetingSchemaResource } from "./targeting-schema.resource.js";

// Export all resources as an array for easy registration
import { entitySchemaResource } from "./entity-schema.resource.js";
import { entityFieldsResource } from "./entity-fields.resource.js";
import { entityExamplesResource } from "./entity-examples.resource.js";
import { targetingTypesResource } from "./targeting-types.resource.js";
import { targetingSchemaResource } from "./targeting-schema.resource.js";
import { allTools } from "../../tools/definitions/index.js";
import {
  createServerCapabilitiesResource,
  type StaticResourceDefinition,
  type TemplatedResourceDefinition,
} from "@cesteral/shared";

const sharedCapabilities = createServerCapabilitiesResource({
  serverName: "dv360-mcp",
  namespace: "dv360",
  allTools,
  toolGroups: {
    crud: [
      "dv360_list_entities",
      "dv360_get_entity",
      "dv360_create_entity",
      "dv360_update_entity",
      "dv360_delete_entity",
    ],
    bulk: [
      "dv360_bulk_create_entities",
      "dv360_bulk_update_entities",
      "dv360_bulk_update_status",
      "dv360_adjust_line_item_bids",
    ],
    customBidding: [
      "dv360_create_custom_bidding_algorithm",
      "dv360_manage_custom_bidding_script",
      "dv360_manage_custom_bidding_rules",
      "dv360_list_custom_bidding_algorithms",
    ],
    targeting: [
      "dv360_list_assigned_targeting",
      "dv360_get_assigned_targeting",
      "dv360_create_assigned_targeting",
      "dv360_delete_assigned_targeting",
      "dv360_validate_targeting_config",
    ],
    media: ["dv360_upload_image", "dv360_upload_video", "dv360_attach_creative"],
    delivery: ["dv360_get_delivery_estimate", "dv360_get_pacing_status"],
    preview: ["dv360_get_ad_preview"],
    specialized: ["dv360_duplicate_entity"],
    validation: ["dv360_validate_entity"],
    discovery: ["dv360_search_tools"],
  },
  commonWorkflows: [
    "dv360_full_campaign_setup_workflow",
    "targeting_assignment",
    "custom_bidding_setup",
  ],
  discoveryFlow: [
    "Read server-capabilities://dv360 to choose a capability group.",
    "Read entity-schema://dv360/{entityType} and entity-fields://dv360/{entityType} before entity writes.",
    "Read targeting-types://dv360 and targeting-schema://dv360/{targetingType} before targeting writes.",
    "Read entity-examples://dv360/{entityType} for concrete payload shape.",
  ],
  relatedResources: [
    "entity-schema://dv360/{entityType}",
    "entity-fields://dv360/{entityType}",
    "entity-examples://dv360/{entityType}",
    "targeting-types://dv360",
    "targeting-schema://dv360/{targetingType}",
  ],
  startHere: "dv360_list_entities",
});

const serverCapabilitiesResource: StaticResourceDefinition = {
  ...sharedCapabilities,
  title: sharedCapabilities.name,
};

/** Fixed-URI resources. */
export const allResources: StaticResourceDefinition[] = [
  // Targeting Resources
  targetingTypesResource,
  // Server Capabilities
  serverCapabilitiesResource,
];

/** URI-template resources. */
export const allTemplatedResources: TemplatedResourceDefinition[] = [
  // Entity Resources
  entitySchemaResource,
  entityFieldsResource,
  entityExamplesResource,
  // Targeting Resources
  targetingSchemaResource,
];

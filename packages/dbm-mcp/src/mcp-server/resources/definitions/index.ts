// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * MCP Resources - Barrel Export
 */

export { metricTypesResource, metricTypeCategoryResources } from "./metric-types.resource.js";
export { filterTypesResource, filterTypeCategoryResources } from "./filter-types.resource.js";
export { queryExamplesResource, QUERY_EXAMPLES } from "./query-examples.resource.js";
export { reportTypesResource } from "./report-types.resource.js";
export { compatibilityRulesResource } from "./compatibility-rules.resource.js";

import { metricTypesResource, metricTypeCategoryResources } from "./metric-types.resource.js";
import { filterTypesResource, filterTypeCategoryResources } from "./filter-types.resource.js";
import { queryExamplesResource } from "./query-examples.resource.js";
import { reportTypesResource } from "./report-types.resource.js";
import { compatibilityRulesResource } from "./compatibility-rules.resource.js";
import { allTools } from "../../tools/index.js";
import { createToolExamplesResource, createServerCapabilitiesResource } from "@cesteral/shared";
import type { Resource } from "../types.js";

const toolExamplesResource = createToolExamplesResource(allTools, "dbm-mcp", "dbm");
const serverCapabilitiesResource = createServerCapabilitiesResource({
  serverName: "dbm-mcp",
  namespace: "dbm",
  allToolNames: allTools.map((tool) => tool.name),
  toolGroups: {
    accounts: ["dbm_list_partners", "dbm_list_advertisers"],
    delivery: ["dbm_get_campaign_delivery", "dbm_get_pacing_status"],
    performance: ["dbm_get_performance_metrics", "dbm_get_historical_metrics"],
    custom: ["dbm_run_custom_query"],
    discovery: ["dbm_search_tools"],
  },
  commonWorkflows: ["delivery_troubleshooting", "custom_query"],
  discoveryFlow: [
    "Use dbm_list_partners, then dbm_list_advertisers, to find advertiser IDs (needs the display-video OAuth scope).",
    "Use dbm_get_campaign_delivery or dbm_get_pacing_status for quick campaign health checks.",
    "Read metric-types://dbm/all, filter-types://dbm/all, and compatibility-rules://dbm before custom reports.",
  ],
  relatedResources: [
    "metric-types://dbm/all",
    "filter-types://dbm/all",
    "compatibility-rules://dbm",
    "report-types://dbm",
    "query-examples://dbm",
    "tool-examples://dbm/all",
  ],
  startHere: "dbm_get_campaign_delivery",
});

/**
 * All resources for registration
 */
export const allResources: Resource[] = [
  metricTypesResource,
  filterTypesResource,
  ...metricTypeCategoryResources,
  ...filterTypeCategoryResources,
  queryExamplesResource,
  reportTypesResource,
  compatibilityRulesResource,
  ...(toolExamplesResource ? [toolExamplesResource as unknown as Resource] : []),
  serverCapabilitiesResource as unknown as Resource,
];

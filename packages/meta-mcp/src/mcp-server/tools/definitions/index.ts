// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Tool definitions barrel export
 *
 * 30 tools total:
 *   6 core: list entities, get entity, create entity, update entity, delete entity, list ad accounts
 *   2 account reads: list pixels, list account activity
 *   3 insights: get insights, get insights breakdowns, get available metrics
 *   3 async reporting: submit report, check report status, download report
 *   2 targeting: search targeting, get targeting options
 *   3 bulk: bulk update status, bulk create entities, bulk update entities
 *   1 bids: adjust bids
 *   7 specialized: duplicate entity, get delivery estimate, get ad preview, upload image, upload video, attach creative, manage budget schedule
 *   1 validation: validate entity (client-side)
 *   1 pacing: get pacing status
 *   1 discovery: search tools
 */

export { listEntitiesTool } from "./list-entities.tool.js";
export { getEntityTool } from "./get-entity.tool.js";
export { createEntityTool } from "./create-entity.tool.js";
export { updateEntityTool } from "./update-entity.tool.js";
export { deleteEntityTool } from "./delete-entity.tool.js";
export { listAdAccountsTool } from "./list-ad-accounts.tool.js";
export { listPixelsTool } from "./list-pixels.tool.js";
export { listActivitiesTool } from "./list-activities.tool.js";
export { getInsightsTool } from "./get-insights.tool.js";
export { getInsightsBreakdownsTool } from "./get-insights-breakdowns.tool.js";
export { getAvailableMetricsTool } from "./get-available-metrics.tool.js";
export { submitReportTool } from "./submit-report.tool.js";
export { checkReportStatusTool } from "./check-report-status.tool.js";
export { downloadReportTool } from "./download-report.tool.js";
export { bulkUpdateStatusTool } from "./bulk-update-status.tool.js";
export { bulkCreateEntitiesTool } from "./bulk-create-entities.tool.js";
export { searchTargetingTool } from "./search-targeting.tool.js";
export { getTargetingOptionsTool } from "./get-targeting-options.tool.js";
export { duplicateEntityTool } from "./duplicate-entity.tool.js";
export { getDeliveryEstimateTool } from "./get-delivery-estimate.tool.js";
export { getAdPreviewTool } from "./get-ad-preview.tool.js";
export { validateEntityTool } from "./validate-entity.tool.js";
export { adjustBidsTool } from "./adjust-bids.tool.js";
export { bulkUpdateEntitiesTool } from "./bulk-update-entities.tool.js";
export { uploadImageTool } from "./upload-image.tool.js";
export { uploadVideoTool } from "./upload-video.tool.js";
export { attachCreativeTool } from "./attach-creative.tool.js";
export { manageBudgetScheduleTool } from "./manage-budget-schedule.tool.js";
export { listBudgetSchedulesTool } from "./list-budget-schedules.tool.js";
export { getPacingStatusTool } from "./get-pacing-status.tool.js";

import { listEntitiesTool } from "./list-entities.tool.js";
import { getEntityTool } from "./get-entity.tool.js";
import { createEntityTool } from "./create-entity.tool.js";
import { updateEntityTool } from "./update-entity.tool.js";
import { deleteEntityTool } from "./delete-entity.tool.js";
import { listAdAccountsTool } from "./list-ad-accounts.tool.js";
import { listPixelsTool } from "./list-pixels.tool.js";
import { listActivitiesTool } from "./list-activities.tool.js";
import { getInsightsTool } from "./get-insights.tool.js";
import { getInsightsBreakdownsTool } from "./get-insights-breakdowns.tool.js";
import { getAvailableMetricsTool } from "./get-available-metrics.tool.js";
import { submitReportTool } from "./submit-report.tool.js";
import { checkReportStatusTool } from "./check-report-status.tool.js";
import { downloadReportTool } from "./download-report.tool.js";
import { bulkUpdateStatusTool } from "./bulk-update-status.tool.js";
import { bulkCreateEntitiesTool } from "./bulk-create-entities.tool.js";
import { searchTargetingTool } from "./search-targeting.tool.js";
import { getTargetingOptionsTool } from "./get-targeting-options.tool.js";
import { duplicateEntityTool } from "./duplicate-entity.tool.js";
import { getDeliveryEstimateTool } from "./get-delivery-estimate.tool.js";
import { getAdPreviewTool } from "./get-ad-preview.tool.js";
import { validateEntityTool } from "./validate-entity.tool.js";
import { adjustBidsTool } from "./adjust-bids.tool.js";
import { bulkUpdateEntitiesTool } from "./bulk-update-entities.tool.js";
import { uploadImageTool } from "./upload-image.tool.js";
import { uploadVideoTool } from "./upload-video.tool.js";
import { attachCreativeTool } from "./attach-creative.tool.js";
import { manageBudgetScheduleTool } from "./manage-budget-schedule.tool.js";
import { listBudgetSchedulesTool } from "./list-budget-schedules.tool.js";
import { getPacingStatusTool } from "./get-pacing-status.tool.js";
import {
  conformanceTools,
  createToolSearchTool,
  type ToolDefinitionForFactory,
} from "@cesteral/shared";

const productionTools: ToolDefinitionForFactory[] = [
  // ── Core CRUD ──
  listEntitiesTool,
  getEntityTool,
  createEntityTool,
  updateEntityTool,
  deleteEntityTool,
  // ── Account ──
  listAdAccountsTool,
  listPixelsTool,
  listActivitiesTool,
  // ── Insights ──
  getInsightsTool,
  getInsightsBreakdownsTool,
  getAvailableMetricsTool,
  // ── Async Reporting ──
  submitReportTool,
  checkReportStatusTool,
  downloadReportTool,
  // ── Bulk Operations ──
  bulkUpdateStatusTool,
  bulkCreateEntitiesTool,
  bulkUpdateEntitiesTool,
  // ── Targeting ──
  searchTargetingTool,
  getTargetingOptionsTool,
  // ── Specialized ──
  duplicateEntityTool,
  getDeliveryEstimateTool,
  getAdPreviewTool,
  adjustBidsTool,
  uploadImageTool,
  uploadVideoTool,
  attachCreativeTool,
  manageBudgetScheduleTool,
  listBudgetSchedulesTool,
  getPacingStatusTool,
  // ── Validation ──
  validateEntityTool,
  // ── Discovery ──
  createToolSearchTool({ platform: "meta", getTools: () => allTools }),
];

/**
 * All tool definitions for the Meta Ads MCP server.
 * Conformance tools are only included when MCP_INCLUDE_CONFORMANCE_TOOLS=true.
 */
export const allTools: ToolDefinitionForFactory[] = [
  ...productionTools,
  ...(process.env.MCP_INCLUDE_CONFORMANCE_TOOLS === "true" ? conformanceTools : []),
];

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Tool definitions barrel export
 *
 * 28 tools total:
 *   4 Upgraded Smart+: get, create, update, update status (the replacement for the legacy create path
 *     for Sales, App Promotion and Lead Generation campaigns from 2027-01-01)
 *   5 core: list entities, get entity, create entity, update entity, delete entity
 *   1 account: list advertisers
 *   5 reporting: get report, get report breakdowns, submit report, check report status, download report
 *   3 bulk: bulk update status, bulk create entities, bulk update entities
 *   1 bids: adjust bids
 *   2 targeting: search targeting, get targeting options
 *   5 specialized: duplicate entity, get audience estimate, get ad preview, upload image, upload video
 *   1 validation: validate entity (client-side)
 *   1 pacing: get pacing status (client-side, no API call)
 */

export { listEntitiesTool } from "./list-entities.tool.js";
export { getEntityTool } from "./get-entity.tool.js";
export { getPacingStatusTool } from "./get-pacing-status.tool.js";
export { createEntityTool } from "./create-entity.tool.js";
export { updateEntityTool } from "./update-entity.tool.js";
export { deleteEntityTool } from "./delete-entity.tool.js";
export { listAdvertisersTool } from "./list-advertisers.tool.js";
export { getReportTool } from "./get-report.tool.js";
export { getReportBreakdownsTool } from "./get-report-breakdowns.tool.js";
export { submitReportTool } from "./submit-report.tool.js";
export { checkReportStatusTool } from "./check-report-status.tool.js";
export { downloadReportTool } from "./download-report.tool.js";
export { bulkUpdateStatusTool } from "./bulk-update-status.tool.js";
export { bulkCreateEntitiesTool } from "./bulk-create-entities.tool.js";
export { bulkUpdateEntitiesTool } from "./bulk-update-entities.tool.js";
export { adjustBidsTool } from "./adjust-bids.tool.js";
export { searchTargetingTool } from "./search-targeting.tool.js";
export { getTargetingOptionsTool } from "./get-targeting-options.tool.js";
export { listVideosTool } from "./list-videos.tool.js";
export { listImagesTool } from "./list-images.tool.js";
export { createSmartPlusEntityTool } from "./create-smart-plus-entity.tool.js";
export { updateSmartPlusEntityTool } from "./update-smart-plus-entity.tool.js";
export { updateSmartPlusStatusTool } from "./update-smart-plus-status.tool.js";
export { getSmartPlusEntityTool } from "./get-smart-plus-entity.tool.js";
export { duplicateEntityTool } from "./duplicate-entity.tool.js";
export { getAudienceEstimateTool } from "./get-audience-estimate.tool.js";
export { getAdPreviewTool } from "./get-ad-preview.tool.js";
export { validateEntityTool } from "./validate-entity.tool.js";
export { uploadImageTool } from "./upload-image.tool.js";
export { uploadVideoTool } from "./upload-video.tool.js";

import { listEntitiesTool } from "./list-entities.tool.js";
import { getEntityTool } from "./get-entity.tool.js";
import { getPacingStatusTool } from "./get-pacing-status.tool.js";
import { createEntityTool } from "./create-entity.tool.js";
import { updateEntityTool } from "./update-entity.tool.js";
import { deleteEntityTool } from "./delete-entity.tool.js";
import { listAdvertisersTool } from "./list-advertisers.tool.js";
import { getReportTool } from "./get-report.tool.js";
import { getReportBreakdownsTool } from "./get-report-breakdowns.tool.js";
import { submitReportTool } from "./submit-report.tool.js";
import { checkReportStatusTool } from "./check-report-status.tool.js";
import { downloadReportTool } from "./download-report.tool.js";
import { bulkUpdateStatusTool } from "./bulk-update-status.tool.js";
import { bulkCreateEntitiesTool } from "./bulk-create-entities.tool.js";
import { bulkUpdateEntitiesTool } from "./bulk-update-entities.tool.js";
import { adjustBidsTool } from "./adjust-bids.tool.js";
import { searchTargetingTool } from "./search-targeting.tool.js";
import { getTargetingOptionsTool } from "./get-targeting-options.tool.js";
import { listVideosTool } from "./list-videos.tool.js";
import { listImagesTool } from "./list-images.tool.js";
import { createSmartPlusEntityTool } from "./create-smart-plus-entity.tool.js";
import { updateSmartPlusEntityTool } from "./update-smart-plus-entity.tool.js";
import { updateSmartPlusStatusTool } from "./update-smart-plus-status.tool.js";
import { getSmartPlusEntityTool } from "./get-smart-plus-entity.tool.js";
import { duplicateEntityTool } from "./duplicate-entity.tool.js";
import { getAudienceEstimateTool } from "./get-audience-estimate.tool.js";
import { getAdPreviewTool } from "./get-ad-preview.tool.js";
import { validateEntityTool } from "./validate-entity.tool.js";
import { uploadImageTool } from "./upload-image.tool.js";
import { uploadVideoTool } from "./upload-video.tool.js";
import {
  conformanceTools,
  createToolSearchTool,
  type ToolDefinitionForFactory,
} from "@cesteral/shared";

const productionTools: ToolDefinitionForFactory[] = [
  // ── Core CRUD ──
  listEntitiesTool,
  getEntityTool,
  getPacingStatusTool,
  createEntityTool,
  updateEntityTool,
  deleteEntityTool,
  // ── Upgraded Smart+ ──
  getSmartPlusEntityTool,
  createSmartPlusEntityTool,
  updateSmartPlusEntityTool,
  updateSmartPlusStatusTool,
  // ── Account ──
  listAdvertisersTool,
  // ── Reporting ──
  getReportTool,
  getReportBreakdownsTool,
  submitReportTool,
  checkReportStatusTool,
  downloadReportTool,
  // ── Bulk Operations ──
  bulkUpdateStatusTool,
  bulkCreateEntitiesTool,
  bulkUpdateEntitiesTool,
  // ── Bids ──
  adjustBidsTool,
  // ── Targeting ──
  searchTargetingTool,
  getTargetingOptionsTool,
  listVideosTool,
  listImagesTool,
  // ── Specialized ──
  duplicateEntityTool,
  getAudienceEstimateTool,
  getAdPreviewTool,
  uploadImageTool,
  uploadVideoTool,
  // ── Validation ──
  validateEntityTool,
  // ── Discovery ──
  createToolSearchTool({ platform: "tiktok", getTools: () => allTools }),
];

/**
 * All tool definitions for the TikTok Ads MCP server.
 * Conformance tools are only included when MCP_INCLUDE_CONFORMANCE_TOOLS=true.
 */
export const allTools: ToolDefinitionForFactory[] = [
  ...productionTools,
  ...(process.env.MCP_INCLUDE_CONFORMANCE_TOOLS === "true" ? conformanceTools : []),
];

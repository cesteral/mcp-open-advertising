// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Tool definitions barrel export
 *
 * 29 business tools total (30 once the auto-generated tool-search tool joins via
 * createToolSearchTool below):
 *   5 core: list entities, get entity, create entity, update entity, delete entity
 *   3 account: list advertisers, list profiles, list product categories
 *   5 reporting: get report, get report breakdowns, submit report, check report status, download report
 *   3 bulk: bulk update status, bulk create entities, bulk update entities
 *   1 bids: adjust bids
 *   1 specialized: get ad preview
 *   1 duplication: duplicate entity (manual read-strip-create)
 *   1 validation: validate entity (client-side)
 *   1 assets: upload video
 *   1 pacing: get pacing status (client-side, no API call)
 *   7 v1 commitments: list, get-batch, get-singular, create, update (governed),
 *                     get-campaign-forecast, get-commitment-spend
 */

export { listEntitiesTool } from "./list-entities.tool.js";
export { getEntityTool } from "./get-entity.tool.js";
export { getPacingStatusTool } from "./get-pacing-status.tool.js";
export { createEntityTool } from "./create-entity.tool.js";
export { updateEntityTool } from "./update-entity.tool.js";
export { deleteEntityTool } from "./delete-entity.tool.js";
export { listAdvertisersTool } from "./list-advertisers.tool.js";
export { listProfilesTool } from "./list-profiles.tool.js";
export { listProductCategoriesTool } from "./list-product-categories.tool.js";
export { getReportTool } from "./get-report.tool.js";
export { getReportBreakdownsTool } from "./get-report-breakdowns.tool.js";
export { submitReportTool } from "./submit-report.tool.js";
export { checkReportStatusTool } from "./check-report-status.tool.js";
export { downloadReportTool } from "./download-report.tool.js";
export { bulkUpdateStatusTool } from "./bulk-update-status.tool.js";
export { bulkCreateEntitiesTool } from "./bulk-create-entities.tool.js";
export { bulkUpdateEntitiesTool } from "./bulk-update-entities.tool.js";
export { adjustBidsTool } from "./adjust-bids.tool.js";
export { getAdPreviewTool } from "./get-ad-preview.tool.js";
export { duplicateEntityTool } from "./duplicate-entity.tool.js";
export { validateEntityTool } from "./validate-entity.tool.js";
export { uploadVideoTool } from "./upload-video.tool.js";
export { listCommitmentsTool } from "./list-commitments.tool.js";
export { getCommitmentsTool } from "./get-commitments.tool.js";
export { getCampaignForecastTool } from "./get-campaign-forecast.tool.js";
export { getCommitmentSpendTool } from "./get-commitment-spend.tool.js";
export { getCommitmentTool } from "./get-commitment.tool.js";
export { createCommitmentTool } from "./create-commitment.tool.js";
export { updateCommitmentTool } from "./update-commitment.tool.js";

import { listEntitiesTool } from "./list-entities.tool.js";
import { getEntityTool } from "./get-entity.tool.js";
import { getPacingStatusTool } from "./get-pacing-status.tool.js";
import { createEntityTool } from "./create-entity.tool.js";
import { updateEntityTool } from "./update-entity.tool.js";
import { deleteEntityTool } from "./delete-entity.tool.js";
import { listAdvertisersTool } from "./list-advertisers.tool.js";
import { listProfilesTool } from "./list-profiles.tool.js";
import { listProductCategoriesTool } from "./list-product-categories.tool.js";
import { getReportTool } from "./get-report.tool.js";
import { getReportBreakdownsTool } from "./get-report-breakdowns.tool.js";
import { submitReportTool } from "./submit-report.tool.js";
import { checkReportStatusTool } from "./check-report-status.tool.js";
import { downloadReportTool } from "./download-report.tool.js";
import { bulkUpdateStatusTool } from "./bulk-update-status.tool.js";
import { bulkCreateEntitiesTool } from "./bulk-create-entities.tool.js";
import { bulkUpdateEntitiesTool } from "./bulk-update-entities.tool.js";
import { adjustBidsTool } from "./adjust-bids.tool.js";
import { getAdPreviewTool } from "./get-ad-preview.tool.js";
import { duplicateEntityTool } from "./duplicate-entity.tool.js";
import { validateEntityTool } from "./validate-entity.tool.js";
import { uploadVideoTool } from "./upload-video.tool.js";
import { listCommitmentsTool } from "./list-commitments.tool.js";
import { getCommitmentsTool } from "./get-commitments.tool.js";
import { getCampaignForecastTool } from "./get-campaign-forecast.tool.js";
import { getCommitmentSpendTool } from "./get-commitment-spend.tool.js";
import { getCommitmentTool } from "./get-commitment.tool.js";
import { createCommitmentTool } from "./create-commitment.tool.js";
import { updateCommitmentTool } from "./update-commitment.tool.js";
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
  // ── Account ──
  listAdvertisersTool,
  listProfilesTool,
  listProductCategoriesTool,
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
  // ── Specialized ──
  getAdPreviewTool,
  duplicateEntityTool,
  // ── Validation ──
  validateEntityTool,
  // ── Assets ──
  uploadVideoTool,
  // ── v1 Commitments ──
  listCommitmentsTool,
  getCommitmentsTool,
  getCommitmentTool,
  createCommitmentTool,
  updateCommitmentTool,
  getCampaignForecastTool,
  getCommitmentSpendTool,
  // ── Discovery ──
  createToolSearchTool({ platform: "amazon_dsp", getTools: () => allTools }),
];

/**
 * All tool definitions for the Amazon DSP MCP server.
 * Conformance tools are only included when MCP_INCLUDE_CONFORMANCE_TOOLS=true.
 */
export const allTools: ToolDefinitionForFactory[] = [
  ...productionTools,
  ...(process.env.MCP_INCLUDE_CONFORMANCE_TOOLS === "true" ? conformanceTools : []),
];

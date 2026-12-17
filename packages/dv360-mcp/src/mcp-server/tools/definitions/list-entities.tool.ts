// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  getSupportedEntityTypesDynamic,
  getEntityConfigDynamic,
} from "../utils/entity-mapping-dynamic.js";
import { extractParentIds } from "../utils/entity-id-extraction.js";
import {
  McpError,
  JsonRpcErrorCode,
  PaginationOutputSchema,
  buildPaginationOutput,
  formatPaginationHint,
  assertAccountAllowed,
  assertMultiAccountReadAllowed,
} from "@cesteral/shared";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";

const TOOL_NAME = "dv360_list_entities";
const TOOL_TITLE = "List DV360 Entities";

function generateToolDescription(): string {
  return `List DV360 entities with optional filtering and pagination.

**Entity Hierarchy:**
partner > advertiser > campaign > insertionOrder > lineItem

**Filtering:** Use campaignId to filter insertion orders, insertionOrderId to filter line items.

Supports all entity types: ${getSupportedEntityTypesDynamic().join(", ")}`;
}

const TOOL_DESCRIPTION = generateToolDescription();

/**
 * Input schema for list entities tool with dynamic validation
 * Uses Zod refinement to enforce entity-specific parent ID requirements
 */
export const ListEntitiesInputSchema = z
  .object({
    entityType: z
      .enum(getSupportedEntityTypesDynamic() as [string, ...string[]])
      .describe("Type of entities to list"),
    partnerId: z.string().optional().describe("Partner ID (required for advertisers)"),
    advertiserId: z
      .string()
      .optional()
      .describe("Advertiser ID (required for campaigns, insertion orders, line items, etc.)"),
    campaignId: z.string().optional().describe("Campaign ID (for filtering)"),
    insertionOrderId: z.string().optional().describe("Insertion Order ID (for filtering)"),
    filter: z
      .string()
      .optional()
      .describe(
        'Filter expression, values quoted as in the DV360 docs (e.g., entityStatus="ENTITY_STATUS_ACTIVE")'
      ),
    pageToken: z.string().optional().describe("Page token for pagination"),
    pageSize: z.number().min(1).max(100).optional().describe("Number of entities to return"),
  })
  .superRefine((data, ctx) => {
    const config = getEntityConfigDynamic(data.entityType);

    // All required parent IDs (e.g. advertiserId for campaigns) must be present.
    for (const requiredParentId of config.parentIds) {
      if (!data[requiredParentId as keyof typeof data]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Missing required parent ID '${requiredParentId}' for entity type '${data.entityType}'. Required: ${config.parentIds.join(", ")}`,
          path: [requiredParentId],
        });
      }
    }

    // Entities like inventorySource accept partnerId OR advertiserId as a query
    // param; the DV360 API rejects calls without either, so require at least one.
    const scopedQueryParamEntities = new Set(["inventorySource", "inventorySourceGroup"]);
    if (scopedQueryParamEntities.has(data.entityType) && !data.partnerId && !data.advertiserId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Listing '${data.entityType}' requires either partnerId or advertiserId as a query parameter`,
        path: ["partnerId"],
      });
    }
  })
  .describe("Parameters for listing DV360 entities");

/**
 * Output schema for list entities tool
 */
export const ListEntitiesOutputSchema = z
  .object({
    entities: z.array(z.record(z.string(), z.any())).describe("List of entities"),
    pagination: PaginationOutputSchema,
    timestamp: z.string().datetime(),
  })
  .describe("Entity list result");

type ListEntitiesInput = z.infer<typeof ListEntitiesInputSchema>;
type ListEntitiesOutput = z.infer<typeof ListEntitiesOutputSchema>;

/**
 * Entity types listed by partner: `partner` itself, and every type whose only
 * owner scope is `partnerId` (`advertiser`) or that DV360 lists by `partnerId`
 * OR `advertiserId` (custom bidding algorithms, inventory sources and groups).
 * A partner-wide listing returns every advertiser's and other partners'
 * configurations, so an advertiser-restricted connection may not make one.
 */
function isPartnerWideListing(input: ListEntitiesInput): boolean {
  if (input.entityType === "partner") return true;
  const config = getEntityConfigDynamic(input.entityType);
  const listedByPartner =
    config.parentIds.includes("partnerId") || config.queryParamIds.includes("partnerId");
  if (!listedByPartner) return false;
  // Listed by partner or advertiser: advertiser-scoped only when the caller
  // names an advertiser and no partner (both sent is ambiguous, so it counts).
  return Boolean(input.partnerId) || !input.advertiserId;
}

function assertListScopeAllowed(input: ListEntitiesInput): void {
  if (isPartnerWideListing(input)) {
    assertMultiAccountReadAllowed(`Listing '${input.entityType}' entities by partner`);
  }
  assertAccountAllowed(input.advertiserId, "advertiserId");
}

/**
 * List entities tool logic
 */
export async function listEntitiesLogic(
  input: ListEntitiesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListEntitiesOutput> {
  // Resolve services for this session
  const { dv360Service } = resolveSessionServices(sdkContext);

  // On a connection restricted to specific advertisers
  // (X-Cesteral-Allowed-Accounts) a listing may not reach other advertisers or
  // other partners' data: refuse before DV360 is called.
  assertListScopeAllowed(input);

  // Extract parent IDs using utility
  const parentIds = extractParentIds(input);

  // Get entity configuration to determine which IDs should become filters
  const config = getEntityConfigDynamic(input.entityType);

  // Build filter expression combining user filter + dynamic hierarchy filters.
  // v4 Discovery documents restriction values quoted (`insertionOrderId="1234"`)
  // and allows `OR` between restrictions, so the hierarchy restrictions are
  // quoted and the caller's expression is parenthesised before being ANDed —
  // `a OR b AND campaignId=x` would otherwise bind the AND to `b` only.
  const hierarchyParts: string[] = [];

  // Auto-convert filterParamIds to filter expressions
  for (const filterParamId of config.filterParamIds) {
    const value = (input as any)[filterParamId];
    if (value) {
      if (/["\\]/.test(String(value))) {
        throw new McpError(
          JsonRpcErrorCode.InvalidParams,
          `${filterParamId} must be a plain ID; got ${JSON.stringify(value)}`
        );
      }
      hierarchyParts.push(`${filterParamId}="${value}"`);
      // Remove from parentIds since it's a filter, not a path/query param
      delete parentIds[filterParamId];
    }
  }

  const filterParts =
    input.filter && hierarchyParts.length > 0
      ? [`(${input.filter})`, ...hierarchyParts]
      : [...(input.filter ? [input.filter] : []), ...hierarchyParts];
  const combinedFilter = filterParts.length > 0 ? filterParts.join(" AND ") : undefined;

  // List entities
  const result = await dv360Service.listEntities(
    input.entityType,
    parentIds,
    combinedFilter,
    input.pageToken,
    input.pageSize,
    context
  );

  const entities = result.entities as Record<string, any>[];
  return {
    entities,
    pagination: buildPaginationOutput({
      nextCursor: result.nextPageToken,
      pageSize: entities.length,
      nextPageInputKey: "pageToken",
    }),
    timestamp: new Date().toISOString(),
  };
}

/**
 * Format response for MCP client
 */
export function listEntitiesResponseFormatter(result: ListEntitiesOutput): McpTextContent[] {
  const count = result.pagination.pageSize;
  const summary = `Found ${count} entities`;
  const entities =
    count > 0
      ? `\n\nEntities:\n${JSON.stringify(result.entities, null, 2)}`
      : "\n\nNo entities found";

  return [
    {
      type: "text" as const,
      text: `${summary}${entities}${formatPaginationHint(result.pagination)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

/**
 * List Entities Tool Definition
 */
export const listEntitiesTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListEntitiesInputSchema,
  outputSchema: ListEntitiesOutputSchema,
  inputExamples: [
    {
      label: "List all active line items under an advertiser",
      input: {
        entityType: "lineItem",
        advertiserId: "1234567",
        filter: 'entityStatus="ENTITY_STATUS_ACTIVE"',
        pageSize: 50,
      },
    },
    {
      label: "List insertion orders for a specific campaign",
      input: {
        entityType: "insertionOrder",
        advertiserId: "1234567",
        campaignId: "9876543",
        pageSize: 20,
      },
    },
    {
      label: "List all campaigns for an advertiser",
      input: {
        entityType: "campaign",
        advertiserId: "1234567",
        pageSize: 100,
      },
    },
  ],
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
    idempotentHint: true,
  },
  logic: listEntitiesLogic,
  responseFormatter: listEntitiesResponseFormatter,
  untrustedContent: { structuredPaths: ["$.entities"], contentBlocks: [0] },
};

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getEntityTypeEnum, type MetaEntityType } from "../utils/entity-mapping.js";
import { metaCurrencyOffset } from "../utils/capture-snapshot.js";
import {
  PaginationOutputSchema,
  buildPaginationOutput,
  formatPaginationHint,
} from "@cesteral/shared";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";

const TOOL_NAME = "meta_list_entities";
const TOOL_TITLE = "List Meta Ads Entities";
const TOOL_DESCRIPTION = `List Meta Ads entities with optional filtering and cursor-based pagination. All entities are scoped to an ad account. Specify \`fields\` to control returned data (Meta returns no fields by default). Use \`after\` cursor for subsequent pages.`;

const AMOUNT_NAMES =
  "daily_budget, lifetime_budget, budget_remaining, bid_amount, spend caps and minimum spend targets";

/** Fields Meta answers as integers in the account currency's smallest unit. */
const AMOUNT_FIELDS = [
  "daily_budget",
  "lifetime_budget",
  "budget_remaining",
  "bid_amount",
  "spend_cap",
  "daily_spend_cap",
  "lifetime_spend_cap",
  "daily_min_spend_target",
  "lifetime_min_spend_target",
];

function hasAmount(entities: Record<string, unknown>[]): boolean {
  return entities.some((entity) => AMOUNT_FIELDS.some((field) => entity[field] != null));
}

export const ListEntitiesInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entities to list"),
    adAccountId: z.string().describe("Ad Account ID (with or without act_ prefix)"),
    fields: z
      .array(z.string())
      .optional()
      .describe("Fields to return (defaults to common fields for the entity type)"),
    filtering: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Meta filtering array, e.g. [{field:'status',operator:'IN',value:['ACTIVE']}]"),
    limit: z
      .number()
      .min(1)
      .max(100)
      .optional()
      .describe("Number of entities per page (default 25)"),
    after: z.string().optional().describe("Cursor for next page of results"),
  })
  .describe("Parameters for listing Meta Ads entities");

export const ListEntitiesOutputSchema = z
  .object({
    entities: z.array(z.record(z.string(), z.any())).describe("List of entities"),
    pagination: PaginationOutputSchema,
    moneyUnit: z
      .object({
        currency: z.string().describe("The ad account's ISO 4217 currency"),
        unitsPerMajor: z
          .number()
          .int()
          .optional()
          .describe(
            "How many units of an amount make one of the currency. Absent when Meta's currency table does not list it"
          ),
      })
      .optional()
      .describe(
        "The unit of the rows' daily_budget, lifetime_budget, budget_remaining, bid_amount, spend caps and minimum spend targets. Not of ROAS values. Absent when no row has such an amount or the currency could not be read"
      ),
    timestamp: z.string().datetime(),
  })
  .describe("Entity list result");

type ListEntitiesInput = z.infer<typeof ListEntitiesInputSchema>;
type ListEntitiesOutput = z.infer<typeof ListEntitiesOutputSchema>;

export async function listEntitiesLogic(
  input: ListEntitiesInput,
  _context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListEntitiesOutput> {
  const { metaService } = resolveSessionServices(sdkContext);

  const result = await metaService.listEntities(
    input.entityType as MetaEntityType,
    input.adAccountId,
    input.fields,
    input.filtering,
    input.limit,
    input.after,
    _context
  );

  const entities = result.entities as unknown as Record<string, unknown>[];
  // The account is read (once per session) only when a row has an amount to label.
  let moneyUnit: ListEntitiesOutput["moneyUnit"];
  if (hasAmount(entities)) {
    const currency = await metaService.getListCurrency(input.adAccountId, _context);
    if (currency) {
      const unitsPerMajor = metaCurrencyOffset(currency);
      moneyUnit = { currency, ...(unitsPerMajor ? { unitsPerMajor } : {}) };
    }
  }

  return {
    entities,
    ...(moneyUnit ? { moneyUnit } : {}),
    pagination: buildPaginationOutput({
      nextCursor: result.nextCursor,
      pageSize: entities.length,
      nextPageInputKey: "after",
    }),
    timestamp: new Date().toISOString(),
  };
}

function moneyUnitLine(result: ListEntitiesOutput): string {
  const unit = result.moneyUnit;
  const amounts = `Amounts (${AMOUNT_NAMES}; not ROAS values)`;
  if (unit?.unitsPerMajor) {
    return `\n${amounts} are in ${unit.currency}, ${unit.unitsPerMajor} = 1 ${unit.currency}.`;
  }
  if (unit) return `\n${amounts} are in ${unit.currency}; how Meta counts them is not known.`;
  return hasAmount(result.entities)
    ? `\nThe account's currency is not known, so neither is the unit of the amounts (${AMOUNT_NAMES}).`
    : "";
}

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
      text: `${summary}${moneyUnitLine(result)}${entities}${formatPaginationHint(result.pagination)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const listEntitiesTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListEntitiesInputSchema,
  outputSchema: ListEntitiesOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "List active campaigns for an ad account",
      input: {
        entityType: "campaign",
        adAccountId: "act_123456789",
        filtering: [{ field: "status", operator: "IN", value: ["ACTIVE"] }],
        limit: 25,
      },
    },
    {
      label: "List all ad sets",
      input: {
        entityType: "adSet",
        adAccountId: "act_123456789",
      },
    },
    {
      label: "List ad creatives with specific fields",
      input: {
        entityType: "adCreative",
        adAccountId: "act_123456789",
        fields: ["id", "name", "body", "image_url"],
        limit: 50,
      },
    },
  ],
  logic: listEntitiesLogic,
  responseFormatter: listEntitiesResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.entities"],
    contentBlocks: [0],
  },
};

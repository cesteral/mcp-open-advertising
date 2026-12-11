// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { CustomerIdSchema } from "../utils/customer-id.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getEntityTypeEnum, type GAdsEntityType } from "../utils/entity-mapping.js";
import { addParentValidationIssue } from "../utils/parent-id-validation.js";
import {
  buildGAdsSnapshot,
  linkedCampaignBudget,
  ENTITY_KIND_MAP,
  resolveGAdsCurrency,
  unwrapResource,
} from "../utils/capture-snapshot.js";
import { readPartnerSnapshotShape } from "@cesteral/shared";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext, CesteralReadToolAnnotations } from "@cesteral/shared";

const TOOL_NAME = "gads_get_entity";
const TOOL_TITLE = "Get Google Ads Entity";
const TOOL_DESCRIPTION = `Get a single Google Ads entity by type and ID using a GAQL query.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

Returns all default fields for the entity type. Use \`gads_gaql_search\` for custom field selection.

**Note on entity IDs:** For \`ad\` entities, use the ad's simple ID. For \`keyword\` entities, use the criterion ID. GAQL queries filter by the simple ID field, so composite IDs are not needed for reads.`;

export const GetEntityInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entity to retrieve"),
    customerId: CustomerIdSchema,
    entityId: z.string().min(1).describe("The entity ID to retrieve"),
  })
  .superRefine((input, ctx) => {
    addParentValidationIssue(
      ctx,
      input.entityType as GAdsEntityType,
      input as Record<string, unknown>
    );
  })
  .describe("Parameters for getting a Google Ads entity");

export const GetEntityOutputSchema = z
  .object({
    entity: z.record(z.string(), z.any()).describe("Retrieved entity data"),
    timestamp: z.string().datetime(),
    // The canonical snapshot of the entity, at the top level, for a governed
    // entity kind: governance reads this tool as the read partner of the
    // entity writes and parses `structuredContent` as a snapshot.
    ...readPartnerSnapshotShape,
  })
  .describe("Entity retrieval result");

type GetEntityInput = z.infer<typeof GetEntityInputSchema>;
type GetEntityOutput = z.infer<typeof GetEntityOutputSchema>;

export async function getEntityLogic(
  input: GetEntityInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GetEntityOutput> {
  const { gadsService } = resolveSessionServices(sdkContext);

  const entity = await gadsService.getEntity(
    input.entityType as GAdsEntityType,
    input.customerId,
    input.entityId,
    context
  );

  const row = entity as unknown as Record<string, any>;

  // The canonical snapshot, for a governed kind only (not ad / keyword / asset).
  // The row nests the resource under its type key; the account currency is read
  // once, and degrades to the "unknown currency" code rather than failing the read.
  let snapshot: ReturnType<typeof buildGAdsSnapshot> = null;
  if (ENTITY_KIND_MAP[input.entityType]) {
    const resource = unwrapResource(input.entityType, row);
    if (resource) {
      const currency = await resolveGAdsCurrency(gadsService, input.customerId, context);
      snapshot = buildGAdsSnapshot(
        input.entityType,
        input.customerId,
        input.entityId,
        resource,
        currency,
        linkedCampaignBudget(input.entityType, row)
      );
    }
  }

  return {
    entity: row,
    timestamp: new Date().toISOString(),
    ...(snapshot ?? {}),
  };
}

export function getEntityResponseFormatter(result: GetEntityOutput): McpTextContent[] {
  return [
    {
      type: "text" as const,
      text: `Entity retrieved\n${JSON.stringify(result.entity, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const getEntityTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GetEntityInputSchema,
  outputSchema: GetEntityOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    destructiveHint: false,
    idempotentHint: true,
    cesteral: {
      kind: "read",
      platform: "google_ads",
      contractPlatformSlug: "google_ads",
      contractToolSlug: "get_entity",
      // Mirror `gads_update_entity`'s governed entity coverage so a write tool
      // declaring this as its read partner can capture pre/post snapshots for
      // any entity the writer can mutate. `ad` / `keyword` / `asset` are out of
      // governed scope (see the write tool) and intentionally omitted.
      entityKinds: ["campaign", "ad_group", "campaign_budget"],
      entityIdArgs: ["customerId", "entityId"],
      schemaVersion: 1,
      contractId: "google_ads.get_entity.v1",
    } satisfies CesteralReadToolAnnotations,
  },
  inputExamples: [
    {
      label: "Get a campaign by ID",
      input: {
        entityType: "campaign",
        customerId: "1234567890",
        entityId: "9876543210",
      },
    },
    {
      label: "Get an ad group by ID",
      input: {
        entityType: "adGroup",
        customerId: "1234567890",
        entityId: "1122334455",
      },
    },
    {
      label: "Get a keyword by criterion ID",
      input: {
        entityType: "keyword",
        customerId: "1234567890",
        entityId: "6677889900",
      },
    },
  ],
  logic: getEntityLogic,
  responseFormatter: getEntityResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.entity", "$.displayName", "$.parents"],
    contentBlocks: [0],
  },
};

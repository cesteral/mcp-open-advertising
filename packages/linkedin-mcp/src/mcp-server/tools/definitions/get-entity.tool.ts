// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getEntityTypeEnum, type LinkedInEntityType } from "../utils/entity-mapping.js";
import { adAccountUrnSchema, refineAdAccountUrn } from "../utils/ad-account-param.js";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext, CesteralReadToolAnnotations } from "@cesteral/shared";
import { readPartnerSnapshotShape } from "@cesteral/shared";
import { snapshotFromLinkedInEntity } from "../utils/capture-snapshot.js";

const TOOL_NAME = "linkedin_get_entity";
const TOOL_TITLE = "Get LinkedIn Ads Entity";
const TOOL_DESCRIPTION = `Get a single LinkedIn Ads entity by URN.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}

**Important:** LinkedIn entity IDs are URNs like \`urn:li:sponsoredCampaign:123\`. Pass the owning ad account as \`adAccountUrn\` for every type except adAccount: LinkedIn addresses campaigns, campaign groups, creatives and conversion rules under their account. A creative's status field is \`intendedStatus\`.`;

export const GetEntityInputSchema = z
  .object({
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entity to retrieve"),
    entityUrn: z
      .string()
      .min(1)
      .describe("The entity URN to retrieve (e.g., urn:li:sponsoredCampaign:123)"),
    adAccountUrn: adAccountUrnSchema,
  })
  .superRefine(refineAdAccountUrn)
  .describe("Parameters for getting a LinkedIn Ads entity");

export const GetEntityOutputSchema = z
  .object({
    entity: z.record(z.string(), z.any()).describe("Retrieved entity data"),
    entityType: z.string(),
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
  const { linkedInService } = resolveSessionServices(sdkContext);

  const entity = await linkedInService.getEntity(
    input.entityType as LinkedInEntityType,
    input.entityUrn,
    input.adAccountUrn,
    context
  );

  const record = entity as unknown as Record<string, unknown>;
  // Undefined for a type outside the governed kinds.
  const snapshot = snapshotFromLinkedInEntity(input.entityType, input.entityUrn, record);

  return {
    entity: record,
    entityType: input.entityType,
    timestamp: new Date().toISOString(),
    ...(snapshot ?? {}),
  };
}

export function getEntityResponseFormatter(result: GetEntityOutput): McpTextContent[] {
  return [
    {
      type: "text" as const,
      text: `${result.entityType} retrieved\n${JSON.stringify(result.entity, null, 2)}\n\nTimestamp: ${result.timestamp}`,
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
    idempotentHint: true,
    destructiveHint: false,
    cesteral: {
      kind: "read",
      platform: "linkedin_ads",
      contractPlatformSlug: "linkedin_ads",
      contractToolSlug: "get_entity",
      // Mirror `linkedin_update_entity`'s governed entity coverage so a write
      // tool declaring this as its read partner can capture pre/post
      // snapshots. Governed scope is `campaign`; campaignGroup is intentionally
      // out of scope (governance taxonomy decision pending); creative /
      // adAccount / conversionRule have no canonical kind.
      entityKinds: ["campaign"],
      entityIdArgs: ["entityUrn"],
      schemaVersion: 1,
      contractId: "linkedin_ads.get_entity.v1",
    } satisfies CesteralReadToolAnnotations,
  },
  inputExamples: [
    {
      label: "Get a campaign by URN",
      input: {
        entityType: "campaign",
        entityUrn: "urn:li:sponsoredCampaign:123456789",
        adAccountUrn: "urn:li:sponsoredAccount:512345678",
      },
    },
    {
      label: "Get an ad account",
      input: {
        entityType: "adAccount",
        entityUrn: "urn:li:sponsoredAccount:123456789",
      },
    },
  ],
  logic: getEntityLogic,
  responseFormatter: getEntityResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.entity", "$.displayName"],
    contentBlocks: [0],
  },
};

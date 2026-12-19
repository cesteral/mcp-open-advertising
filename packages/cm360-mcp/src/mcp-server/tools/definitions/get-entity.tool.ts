// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { Cm360ProfileIdSchema, cm360EntityIdSchema } from "../utils/cm360-ids.js";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { getEntityTypeEnum, type CM360EntityType } from "../utils/entity-mapping.js";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext, CesteralReadToolAnnotations } from "@cesteral/shared";
import { readPartnerSnapshotShape } from "@cesteral/shared";
import { snapshotFromCm360Entity } from "../utils/capture-snapshot.js";

const TOOL_NAME = "cm360_get_entity";
const TOOL_TITLE = "Get CM360 Entity";
const TOOL_DESCRIPTION = `Get a single Campaign Manager 360 entity by ID.

**Supported entity types:** ${getEntityTypeEnum().join(", ")}`;

export const GetEntityInputSchema = z
  .object({
    profileId: Cm360ProfileIdSchema,
    entityType: z.enum(getEntityTypeEnum()).describe("Type of entity to retrieve"),
    entityId: cm360EntityIdSchema("The entity ID to retrieve"),
  })
  .describe("Parameters for getting a CM360 entity");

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
  const { cm360Service } = resolveSessionServices(sdkContext);

  const entity = await cm360Service.getEntity(
    input.entityType as CM360EntityType,
    input.profileId,
    input.entityId,
    context
  );

  const record = entity as unknown as Record<string, any>;
  // Undefined for a type outside the governed kinds.
  const snapshot = snapshotFromCm360Entity(
    input.entityType,
    input.entityId,
    record,
    input.profileId
  );

  return {
    entity: record,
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
      platform: "cm360",
      contractPlatformSlug: "cm360",
      contractToolSlug: "get_entity",
      // Mirror `cm360_update_entity`'s governed entity coverage so a write
      // tool declaring this as its read partner can capture pre/post
      // snapshots. Governed scope is campaign / ad; placement / advertiser /
      // creative have no canonical kind and are out of scope.
      entityKinds: ["campaign", "ad"],
      entityIdArgs: ["entityId"],
      schemaVersion: 1,
      contractId: "cm360.get_entity.v1",
    } satisfies CesteralReadToolAnnotations,
  },
  inputExamples: [
    {
      label: "Get a campaign by ID",
      input: {
        profileId: "123456",
        entityType: "campaign",
        entityId: "789012",
      },
    },
    {
      label: "Get a floodlight activity",
      input: {
        profileId: "123456",
        entityType: "floodlightActivity",
        entityId: "345678",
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

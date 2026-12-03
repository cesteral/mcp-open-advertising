// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Entity Schema Resource
 * Provides full JSON Schema for DV360 entity types with metadata
 */

import { z } from "zod";
import type { TemplatedResourceDefinition, TemplatedResourceListing } from "@cesteral/shared";
import {
  getEntityConfigDynamic,
  getEntitySchemaForOperation,
  getSupportedEntityTypesDynamic,
  isEntityTypeSupported,
} from "../../tools/utils/entity-mapping-dynamic.js";
import { getRequiredFieldsFromSchema } from "../../tools/utils/entity-mapping-dynamic.js";
import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
import { resourceCache } from "../utils/resource-cache.js";

const RESOURCE_NAME = "DV360 Entity Schema";
const RESOURCE_DESCRIPTION = "Full JSON Schema for DV360 entity types with operation metadata";
const URI_TEMPLATE = "entity-schema://dv360/{entityType}";

/**
 * Read entity schema resource
 */
async function readEntitySchema(params: Record<string, string>): Promise<string> {
  const { entityType } = params;

  if (!entityType) {
    throw new McpError(JsonRpcErrorCode.InvalidParams, "Missing required parameter: entityType", {
      availableTypes: getSupportedEntityTypesDynamic(),
    });
  }

  if (!isEntityTypeSupported(entityType)) {
    throw new McpError(JsonRpcErrorCode.NotFound, `Unknown entity type: ${entityType}`, {
      entityType,
      availableTypes: getSupportedEntityTypesDynamic(),
    });
  }

  const cacheKey = `entity-schema://dv360/${entityType}`;
  const cached = resourceCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const config = getEntityConfigDynamic(entityType);

  // Get Zod schema for entity (use update schema as it's the most complete)
  const zodSchema = getEntitySchemaForOperation(entityType, "update");

  // Convert to JSON Schema with rich descriptions
  const jsonSchema = z.toJSONSchema(zodSchema, {
    // Draft-07, as these resources always served; a type JSON Schema cannot
    // express is rendered as `{}` rather than failing the whole document.
    target: "draft-7",
    io: "input",
    unrepresentable: "any",
  });

  // Extract required fields for different operations
  const requiredFields = getRequiredFieldsFromSchema(entityType);

  // Build comprehensive schema document
  const schemaDocument = {
    entityType,
    schema: jsonSchema,
    metadata: {
      requiredFields,
      supportedOperations: {
        create: config.supportsCreate,
        update: config.supportsUpdate,
        delete: config.supportsDelete,
        filter: config.supportsFilter,
      },
      filterFields: config.filterFields || [],
      parentIds: config.parentIds,
      relationships: config.relationships || [],
    },
    apiPath:
      typeof config.apiPath === "function"
        ? `Dynamic: requires ${config.parentIds.join(", ")}`
        : config.apiPath,
  };

  const text = JSON.stringify(schemaDocument, null, 2);
  resourceCache.set(cacheKey, text);

  return text;
}

/**
 * List all available entity schemas
 */
async function listEntitySchemas(): Promise<TemplatedResourceListing[]> {
  const entityTypes = getSupportedEntityTypesDynamic();

  return entityTypes.map((entityType) => ({
    uri: `entity-schema://dv360/${entityType}`,
    name: `${entityType} Schema`,
    description: `JSON Schema for ${entityType} entity type`,
    mimeType: "application/json",
  }));
}

/**
 * Entity Schema Resource Definition
 */
export const entitySchemaResource: TemplatedResourceDefinition = {
  uriTemplate: URI_TEMPLATE,
  name: RESOURCE_NAME,
  description: RESOURCE_DESCRIPTION,
  mimeType: "application/json",
  resolveContent: (_uri, variables) => readEntitySchema(variables as Record<string, string>),
  list: listEntitySchemas,
};

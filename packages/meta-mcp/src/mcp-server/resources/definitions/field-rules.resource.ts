// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * `field-rules://meta/{entityType}` — machine-readable validation rules per
 * Meta Ads entity type, exposed for LLM clients so they can discover required
 * fields and enum suggestions before calling create/update tools.
 *
 * Backed by the same tables `meta_validate_entity` consumes
 * (`resources/utils/field-rules.ts`).
 */

import { McpError, JsonRpcErrorCode, type TemplatedResourceDefinition } from "@cesteral/shared";
import {
  getEntityTypeEnum,
  getSupportedEntityTypes,
  type MetaEntityType,
} from "../../tools/utils/entity-mapping.js";
import { getFieldRulesForEntity } from "../utils/field-rules.js";

export const fieldRulesResource: TemplatedResourceDefinition = {
  uriTemplate: "field-rules://meta/{entityType}",
  name: "Meta Ads Field Rules",
  description:
    "Required-field rules, enum suggestions, and read-only field list for a Meta Ads entity type. " +
    `Valid {entityType}: ${getEntityTypeEnum().join(", ")}.`,
  mimeType: "application/json",
  resolveContent: (_uri, variables) => {
    const raw = variables.entityType;
    const entityType = (Array.isArray(raw) ? raw[0] : raw) as MetaEntityType | undefined;
    if (!entityType) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        "meta-field-rules: missing {entityType} in URI"
      );
    }
    if (!getSupportedEntityTypes().includes(entityType)) {
      throw new McpError(
        JsonRpcErrorCode.NotFound,
        `meta-field-rules: unknown entityType "${entityType}". ` +
          `Supported: ${getSupportedEntityTypes().join(", ")}.`,
        { availableTypes: getSupportedEntityTypes() }
      );
    }
    return JSON.stringify(getFieldRulesForEntity(entityType), null, 2);
  },
  list: async () =>
    getSupportedEntityTypes().map((t) => ({
      uri: `field-rules://meta/${t}`,
      name: `Meta Ads field rules — ${t}`,
      description: `Required + enum + read-only fields for Meta ${t}`,
      mimeType: "application/json",
    })),
};

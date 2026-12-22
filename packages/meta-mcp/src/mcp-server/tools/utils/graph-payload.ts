// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { payloadTargetConflicts, type DryRunValidationError } from "@cesteral/shared";

/**
 * Graph request parameters. The Graph API reads them from the form body next to
 * the entity's fields, so one inside `data` would change the request itself
 * (`method=delete` turns an update into a delete).
 */
const REQUEST_PARAMETERS = new Set(["method", "access_token", "ids", "batch"]);

/**
 * A payload that names another entity or ad account than the call, or that
 * carries a Graph request parameter.
 */
export function graphPayloadConflicts(
  input: { entityId?: string; adAccountId?: string },
  payload: Record<string, unknown> | undefined,
  path = "data"
): DryRunValidationError[] {
  return [
    ...payloadTargetConflicts(
      payload,
      [
        { argument: "entityId", value: input.entityId, fields: ["id"] },
        {
          argument: "adAccountId",
          value: input.adAccountId,
          fields: ["account_id"],
          normalize: (id) => id.replace(/^act_/, ""),
        },
      ],
      path
    ),
    ...Object.keys(payload ?? {})
      .filter((key) => REQUEST_PARAMETERS.has(key.toLowerCase()))
      .map((key) => ({
        code: "CONFLICTING_FIELDS",
        message: `${path}.${key} is a Graph API request parameter, not a field of the entity. Leave it out.`,
        field: `${path}.${key}`,
      })),
  ];
}

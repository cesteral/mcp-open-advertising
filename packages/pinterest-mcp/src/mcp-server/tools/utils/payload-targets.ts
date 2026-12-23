// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { payloadTargetConflicts, type DryRunValidationError } from "@cesteral/shared";

/** A payload that names another entity or ad account than the call does. */
export function pinterestPayloadConflicts(
  input: { entityId?: string; adAccountId: string },
  payload: Record<string, unknown> | undefined,
  path = "data"
): DryRunValidationError[] {
  return payloadTargetConflicts(
    payload,
    [
      { argument: "entityId", value: input.entityId, fields: ["id"] },
      { argument: "adAccountId", value: input.adAccountId, fields: ["ad_account_id"] },
    ],
    path
  );
}

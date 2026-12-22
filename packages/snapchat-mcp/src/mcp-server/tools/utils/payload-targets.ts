// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { payloadTargetConflicts, type DryRunValidationError } from "@cesteral/shared";

/** A payload that names another entity, ad account or parent than the call does. */
export function snapchatPayloadConflicts(
  input: { entityId?: string; adAccountId: string; campaignId?: string; adSquadId?: string },
  payload: Record<string, unknown> | undefined,
  path = "data"
): DryRunValidationError[] {
  return payloadTargetConflicts(
    payload,
    [
      { argument: "entityId", value: input.entityId, fields: ["id"] },
      { argument: "adAccountId", value: input.adAccountId, fields: ["ad_account_id"] },
      { argument: "campaignId", value: input.campaignId, fields: ["campaign_id"] },
      { argument: "adSquadId", value: input.adSquadId, fields: ["ad_squad_id"] },
    ],
    path
  );
}

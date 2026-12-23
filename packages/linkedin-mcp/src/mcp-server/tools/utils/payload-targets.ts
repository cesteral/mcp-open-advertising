// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { payloadTargetConflicts, type DryRunValidationError } from "@cesteral/shared";

/** `urn:li:sponsoredCampaign:55` and `55` name the same campaign. */
const idOfUrn = (urn: string): string => urn.replace(/^urn:(li|lla):[A-Za-z]+:/, "");

/** A payload that names another entity or ad account than the call's own arguments. */
export function urnConflicts(
  input: { entityUrn?: string; adAccountUrn?: string },
  payload: unknown,
  path = "data"
): DryRunValidationError[] {
  return payloadTargetConflicts(
    payload,
    [
      {
        argument: "entityUrn",
        value: input.entityUrn,
        fields: ["id", "urn"],
        normalize: idOfUrn,
      },
      {
        argument: "adAccountUrn",
        value: input.adAccountUrn,
        fields: ["account"],
        normalize: idOfUrn,
      },
    ],
    path
  );
}

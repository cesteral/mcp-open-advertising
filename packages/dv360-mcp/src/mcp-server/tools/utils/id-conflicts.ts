// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { payloadTargetConflicts, type DryRunValidationError } from "@cesteral/shared";

/**
 * Every id the call names (`campaignId`, `advertiserId`, ...) that `data` gives
 * another value. Refused, because `mergeIdsIntoData` would drop it silently.
 */
export function idConflicts(
  input: Record<string, unknown>,
  data: unknown
): DryRunValidationError[] {
  return payloadTargetConflicts(
    data,
    Object.entries(input).flatMap(([key, value]) =>
      key.endsWith("Id") && typeof value === "string"
        ? [{ argument: key, value: value.trim(), fields: [key] }]
        : []
    )
  );
}

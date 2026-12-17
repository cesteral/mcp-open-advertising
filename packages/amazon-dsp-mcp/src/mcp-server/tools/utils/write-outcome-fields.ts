// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { bulkRowOutcomeSchema, writeOutcomeSchema } from "@cesteral/shared";

/**
 * The `writeOutcome` output field of a declared Amazon DSP write tool (#444).
 * Amazon has no definitive-rejection set, so a refusal here is always a check
 * before any request (`pre_dispatch`); an upstream 4xx is `unknown`.
 */
export const WriteOutcomeField = writeOutcomeSchema
  .optional()
  .describe(
    "What the write did: `applied` (Amazon's answer confirms it), `refused` (a check before any Amazon request stopped it; an Amazon 4xx is never shown as a refusal) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx, a 2xx that does not confirm the write). Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing. Treat `unknown` as possibly applied."
  );

/** The batch `writeOutcome` of a declared bulk tool. */
export const BulkWriteOutcomeField = writeOutcomeSchema
  .optional()
  .describe(
    "What the batch did: `applied` when every row applied, `refused` (with evidence) when a check before any Amazon request stopped it (validation, capacity, a declined confirmation), otherwise `unknown`: read each row's `outcome`. Present on every answer of a real write, error answers included; absent on a dry run, which writes nothing."
  );

/** The `outcome` of one row of a bulk write. */
export const RowOutcomeField = bulkRowOutcomeSchema.describe(
  "What this row's write did: `applied` exactly when `success` is true; a failed row is `refused` (a check failed before its request left) or `unknown` (Amazon's answer, or its absence, does not show the write did not happen). Treat `unknown` as possibly applied."
);

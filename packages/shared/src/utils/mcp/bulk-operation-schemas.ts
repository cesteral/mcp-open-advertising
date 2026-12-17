// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { bulkRowOutcomeSchema } from "@cesteral/contract-schema";

/** Single item result in a bulk operation */
export const BulkOperationResultSchema = z.object({
  success: z.boolean(),
  entity: z.record(z.string(), z.any()).optional(),
  error: z.string().optional(),
});

/**
 * A bulk row that states its own outcome (`applied`, `refused`, `unknown`; see
 * CROSS_SERVER_CONTRACT.md, Bulk Result Conventions). Use it in the output
 * schema of a tool that declares `writeOutcomeVersion`.
 */
export const BulkOperationResultWithOutcomeSchema = BulkOperationResultSchema.extend({
  outcome: bulkRowOutcomeSchema.describe(
    "What this row's write did: `applied` exactly when `success` is true; a failed row is `refused` (shown not to have happened) or `unknown` (a timeout, a lost reply, a 5xx, an unrecognized 4xx). Treat `unknown` as possibly applied."
  ),
});

export type BulkOperationResult = z.infer<typeof BulkOperationResultSchema>;

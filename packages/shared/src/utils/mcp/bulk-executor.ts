// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { BulkRowOutcome } from "@cesteral/contract-schema";

export interface BulkResult<R = unknown> {
  success: boolean;
  entity?: R;
  error?: string;
  /**
   * What this row's write did. Set only when the caller passed
   * `classifyFailure` (a tool that states per-row outcomes): `applied` on
   * success, the classification on failure.
   */
  outcome?: BulkRowOutcome;
}

/**
 * Execute operations in batches with bounded concurrency.
 * Processes items in groups of `concurrency` (default 5) using Promise.allSettled.
 */
export async function executeBulkConcurrent<T, R = unknown>(
  items: T[],
  operation: (item: T) => Promise<R>,
  options?: {
    concurrency?: number;
    logger?: Logger;
    /**
     * Classify a failed row (`bulkRowOutcomeOfFailure` with the platform's
     * options). Passing it turns on per-row `outcome` for every row.
     */
    classifyFailure?: (error: unknown) => Exclude<BulkRowOutcome, "applied">;
  }
): Promise<BulkResult<R>[]> {
  const concurrency = options?.concurrency ?? 5;
  const logger = options?.logger;
  const classifyFailure = options?.classifyFailure;
  const results: BulkResult<R>[] = new Array(items.length);

  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    const batchResults = await Promise.allSettled(batch.map((item) => operation(item)));

    for (let j = 0; j < batchResults.length; j++) {
      const result = batchResults[j];
      if (result.status === "fulfilled") {
        results[i + j] = {
          success: true,
          entity: result.value,
          ...(classifyFailure ? { outcome: "applied" as const } : {}),
        };
      } else {
        logger?.debug({ error: result.reason }, "Bulk operation item failed");
        results[i + j] = {
          success: false,
          error: result.reason?.message ?? String(result.reason),
          ...(classifyFailure ? { outcome: classifyFailure(result.reason) } : {}),
        };
      }
    }
  }

  return results;
}

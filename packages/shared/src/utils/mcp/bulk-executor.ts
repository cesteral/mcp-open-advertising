// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { BulkRowOutcome } from "@cesteral/contract-schema";
import { getRequestContext, runWithRequestContext } from "../observability/request-context.js";
import { getTimeBudget } from "../http/time-budget.js";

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
 *
 * With a time budget (`time-budget.ts`), each row tracks on its own whether a
 * write request may have left for IT, so a row stopped by the deadline before
 * its own request is `refused` even while a sibling row has already written. A
 * row starts from what the call had sent before the batch began; the batch's
 * flag is set only when the batch is done, so no row is tainted by another.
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

  const budget = getTimeBudget();
  const ctx = getRequestContext();
  const startedDispatched = budget?.writeMayHaveLeft ?? false;
  let anyRowDispatched = false;
  const runRow = (item: T): Promise<R> => {
    if (!budget || !ctx) return operation(item);
    const rowBudget = { ...budget, writeMayHaveLeft: startedDispatched };
    return runWithRequestContext({ ...ctx, timeBudget: rowBudget }, () => operation(item)).finally(
      () => {
        if (rowBudget.writeMayHaveLeft) anyRowDispatched = true;
      }
    );
  };

  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    const batchResults = await Promise.allSettled(batch.map((item) => runRow(item)));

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

  if (budget && anyRowDispatched) budget.writeMayHaveLeft = true;
  return results;
}

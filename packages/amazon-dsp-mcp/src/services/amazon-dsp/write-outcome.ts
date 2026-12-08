// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  attachWriteFailureOutcome,
  attachWriteOutcome,
  bulkRowOutcomeOfFailure,
  writeOutcomeOf,
  writeOutcomeApplied,
  writeOutcomeUnknown,
} from "@cesteral/shared";
import type { BulkRowOutcome, UpstreamWriteErrorOptions, WriteOutcome } from "@cesteral/shared";

/**
 * How a failed Amazon DSP write reads for the write outcome (#422, #444), shared
 * by every Amazon DSP write tool that declares `writeOutcomeVersion`. The rules
 * are written up in docs/write-outcome.md.
 *
 * There is NO definitive-rejection set. A 4xx is a refusal only when it is in
 * the platform's own error format AND carries a code the repo can cite as one
 * Amazon answers without running the request. Nothing the repo cites does:
 * - `amazon_dsp.unified_entity_api` (the only fact describing the write
 *   surface's answers) is `unverified` in platform-facts.json, and no request
 *   on that surface has ever succeeded live;
 * - the client re-sends nothing after a 429 (`isAmazonDspRetryable` is 5xx
 *   only), so its retry logic names no code as safe;
 * - the vendor's OpenAPI specs declare only 429 (platform-facts
 *   `amazon_dsp.rate_limit_default`, unverified).
 * With `definitiveRejection` absent, `classifyUpstreamWriteError` reads every
 * upstream 4xx as `unknown`. Only a check that ran before any request left is
 * `refused` (`pre_dispatch`).
 *
 * Amazon states no request id the repo cites (no `x-amzn-requestid` or similar
 * header is named anywhere in the package), so no outcome carries an
 * `operationId` from a write's own answer.
 */
export const AMAZON_DSP_WRITE_OUTCOME: UpstreamWriteErrorOptions = {};

/**
 * `McpError.data` key marking an error raised from a 2xx multi-status answer
 * (207) whose body did not confirm the item: a per-item `error[]` entry, or a
 * shape with no success entry for it. The request was answered, so it has no
 * `httpStatus`, and the answer is not a 4xx: the write is `unknown`.
 */
export const AMAZON_MULTI_STATUS_KEY = "amazonMultiStatus";

export type AmazonMultiStatusKind = "item_error" | "unexpected_shape";

/**
 * Attach the outcome of a failed write to `error` and return it, for a tool's
 * `catch` block. Before dispatch (`dispatched: false`) the failure is a
 * `pre_dispatch` refusal; from it on the failure is `unknown` unless the shared
 * classifier finds a definitive rejection (it never does here, see above).
 */
export function attachAmazonDspFailureOutcome<E>(error: E, state: { dispatched: boolean }): E {
  if (state.dispatched) {
    const kind = multiStatusKindOf(error);
    if (kind !== undefined) {
      return attachWriteOutcome(
        error,
        writeOutcomeUnknown(
          kind === "item_error"
            ? "Amazon answered 2xx (multi-status) with an error entry for the item: not a 4xx, so the write is not shown to have been rejected"
            : "Amazon answered 2xx (multi-status) without a success entry for the item, so the write is not confirmed"
        )
      );
    }
  }
  return attachWriteFailureOutcome(error, {
    dispatched: state.dispatched,
    upstream: AMAZON_DSP_WRITE_OUTCOME,
  });
}

function multiStatusKindOf(error: unknown): AmazonMultiStatusKind | undefined {
  const data = (error as { data?: Record<string, unknown> } | undefined)?.data;
  const kind = data?.[AMAZON_MULTI_STATUS_KEY];
  return kind === "item_error" || kind === "unexpected_shape" ? kind : undefined;
}

/**
 * The outcome of one failed row of a bulk write. `dispatched` is whether the
 * row's own request had been reached: a failure before it is `refused`; from it
 * on `unknown`.
 */
export function amazonDspRowFailureOutcome(
  error: unknown,
  dispatched: boolean
): Exclude<BulkRowOutcome, "applied"> {
  if (dispatched && multiStatusKindOf(error) !== undefined) return "unknown";
  return bulkRowOutcomeOfFailure(error, { dispatched, upstream: AMAZON_DSP_WRITE_OUTCOME });
}

/**
 * Run one bulk row, tagging the error it throws with the row's outcome so
 * `executeBulkConcurrent`'s `classifyFailure` ({@link outcomeOfRowError}) can
 * read it. `run` calls `markDispatched` just before the row's request.
 */
export async function runOutcomeRow<R>(
  run: (markDispatched: () => void) => Promise<R>
): Promise<R> {
  let dispatched = false;
  try {
    return await run(() => {
      dispatched = true;
    });
  } catch (error) {
    throw attachAmazonDspFailureOutcome(error, { dispatched });
  }
}

/** `classifyFailure` for `executeBulkConcurrent` rows run through {@link runOutcomeRow}. */
export function outcomeOfRowError(error: unknown): Exclude<BulkRowOutcome, "applied"> {
  return writeOutcomeOf(error)?.state === "refused" ? "refused" : "unknown";
}

/**
 * Run the body of a write tool and attach the write outcome to whatever it
 * throws: a refusal before `markDispatched()` is called, `unknown` after. The
 * body calls `markDispatched()` just before the request path of its first
 * write begins.
 */
export async function withAmazonDspFailureOutcome<T>(
  run: (markDispatched: () => void) => Promise<T>
): Promise<T> {
  let dispatched = false;
  try {
    return await run(() => {
      dispatched = true;
    });
  } catch (error) {
    throw attachAmazonDspFailureOutcome(error, { dispatched });
  }
}

/**
 * The outcome of a create whose multi-status answer named the item. Amazon's
 * answer confirms the create only if the created entity carries its own id
 * (`idField`, e.g. `campaignId`): an item without one does not say what was
 * created, so it is `unknown`.
 */
export function createdEntityOutcome(entity: unknown, idField: string): WriteOutcome {
  const id = (entity as Record<string, unknown> | undefined)?.[idField];
  return typeof id === "string" && id !== ""
    ? writeOutcomeApplied()
    : writeOutcomeUnknown(
        `Amazon answered 2xx with an item that carries no ${idField}, so the create is not confirmed`
      );
}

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
 * - `amazon_dsp.unified_entity_api` (the fact describing the write surface's
 *   answers) is `unverified` in platform-facts.json, and no 4xx on a write
 *   has been observed live (Amazon refuses a bad item with a 207, below);
 * - the client re-sends nothing after a 429 (`isAmazonDspRetryable` is 5xx
 *   only), so its retry logic names no code as safe;
 * - the vendor's OpenAPI specs declare only 429 (platform-facts
 *   `amazon_dsp.rate_limit_default`, unverified).
 * With `definitiveRejection` absent, `classifyUpstreamWriteError` reads every
 * upstream 4xx as `unknown`. A check that ran before any request left is
 * `refused` (`pre_dispatch`).
 *
 * The one upstream refusal is a 207 multi-status whose only entry for the item
 * is in `error[]` with Amazon's code (`DSP<Entity>MultiStatusResponse`,
 * unified-api-dsp.json; live 2026-12-11 every line-item create Amazon answered
 * that way created nothing, and a read-back found no new entity;
 * `amazon_dsp.ad_group_create_live_requirements`):
 * `upstream_envelope_rejection` evidence with the 207 and Amazon's code.
 * Except when any of the item's codes is one Amazon documents as a condition
 * on its side rather than a verdict on the item ({@link AMAZON_AMBIGUOUS_ITEM_ERROR_CODES}):
 * that answer does not show the item was not applied, so it stays `unknown`.
 *
 * Amazon states no request id the repo cites (no `x-amzn-requestid` or similar
 * header is named anywhere in the package), so no outcome carries an
 * `operationId` from a write's own answer.
 */
export const AMAZON_DSP_WRITE_OUTCOME: UpstreamWriteErrorOptions = {
  envelopeRejection: (data) => data[AMAZON_MULTI_STATUS_KEY] === "item_error",
  ambiguous: (data) => itemErrorCodes(data).some((c) => AMAZON_AMBIGUOUS_ITEM_ERROR_CODES.has(c)),
  platformCode: (data) =>
    typeof data[AMAZON_ITEM_ERROR_CODE_KEY] === "string" && data[AMAZON_ITEM_ERROR_CODE_KEY] !== ""
      ? (data[AMAZON_ITEM_ERROR_CODE_KEY] as string)
      : undefined,
};

/**
 * `McpError.data` key marking an error raised from a 2xx multi-status answer
 * (207) whose body did not confirm the item. `item_error`: the item's only
 * entry is in `error[]` (no success entry for it); the error carries
 * `httpStatus: 207` and Amazon's first error code under
 * {@link AMAZON_ITEM_ERROR_CODE_KEY}, and reads as a refusal. `unexpected_shape`:
 * anything else (no entry for the item, or both a success and an error); the
 * write is not confirmed, so it is `unknown`.
 */
export const AMAZON_MULTI_STATUS_KEY = "amazonMultiStatus";

/** `McpError.data` key holding Amazon's first error code from an `item_error` entry. */
export const AMAZON_ITEM_ERROR_CODE_KEY = "amazonErrorCode";

/** `McpError.data` key holding every error code of an `item_error` entry. */
export const AMAZON_ITEM_ERROR_CODES_KEY = "amazonErrorCodes";

/**
 * Amazon `ErrorCode`s that describe a condition on Amazon's side, not a
 * verdict on the item, so a 207 carrying one does not show the item was left
 * unapplied: `INTERNAL_ERROR` ("an unexpected condition"), `CONFLICT` ("could
 * not be completed due to a conflict. Please retry") and `TOO_MANY_REQUESTS`.
 * basis: the `ErrorCode` table of the Amazon Ads API v1 spec
 * (src/generated/v1/types.ts). A write answered with one is `unknown`.
 */
export const AMAZON_AMBIGUOUS_ITEM_ERROR_CODES: ReadonlySet<string> = new Set([
  "INTERNAL_ERROR",
  "CONFLICT",
  "TOO_MANY_REQUESTS",
]);

function itemErrorCodes(data: Record<string, unknown>): string[] {
  const all = data[AMAZON_ITEM_ERROR_CODES_KEY];
  const codes = Array.isArray(all) ? all.filter((c): c is string => typeof c === "string") : [];
  const first = data[AMAZON_ITEM_ERROR_CODE_KEY];
  return typeof first === "string" ? [first, ...codes] : codes;
}

export type AmazonMultiStatusKind = "item_error" | "unexpected_shape";

/**
 * Attach the outcome of a failed write to `error` and return it, for a tool's
 * `catch` block. Before dispatch (`dispatched: false`) the failure is a
 * `pre_dispatch` refusal; from it on the shared classifier decides, which
 * finds only a 207 `item_error` with Amazon's code, none of them ambiguous, a
 * refusal (see above).
 */
export function attachAmazonDspFailureOutcome<E>(error: E, state: { dispatched: boolean }): E {
  if (state.dispatched && multiStatusKindOf(error) === "unexpected_shape") {
    return attachWriteOutcome(
      error,
      writeOutcomeUnknown(
        "Amazon answered 2xx (multi-status) without a single success or error entry for the item, so the write is not confirmed"
      )
    );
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
  if (dispatched && multiStatusKindOf(error) === "unexpected_shape") return "unknown";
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

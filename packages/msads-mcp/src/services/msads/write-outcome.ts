// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  ConfirmationRequired,
  JsonRpcErrorCode,
  McpError,
  attachWriteOutcome,
  classifyUpstreamWriteError,
  getRecordedUpstreamRequests,
  markUpstreamRecords,
  refusedBeforeDispatch,
  sanitizeOperationId,
  writeOutcomeApplied,
  writeOutcomeUnknown,
} from "@cesteral/shared";
import type { BulkRowOutcome, UpstreamWriteErrorOptions, WriteOutcome } from "@cesteral/shared";
import { MSADS_THROTTLE_WAITS } from "./msads-http-client.js";
import { mapMsAdsItemOutcomes } from "./partial-errors.js";

/**
 * How a Microsoft Advertising write reads for the write outcome (#422, #444),
 * shared by every msads write tool that declares `writeOutcomeVersion`. The
 * rules, and where each comes from, are in `docs/write-outcome.md`.
 *
 * The definitive set (a 4xx that shows the call was refused, not applied):
 *
 * basis: the client's own throttle table (`MSADS_THROTTLE_WAITS`), which cites
 * MicrosoftDocs/Advertising guides/services-protocol.md "Handle Throttling" and
 * handle-service-errors-exceptions.md: error 117 CallRateExceeded and 4204
 * BulkServiceNoMoreCallsPermittedForTheTimePeriod are answers the platform gives
 * INSTEAD of running the call ("resubmit the request ... after waiting"). The
 * client re-sends such a write only on a 429 (which the shared retry guard treats
 * as "not processed") and never on a 5xx POST. No other Microsoft Advertising
 * code is grounded anywhere in this repo, so no other code is definitive: an
 * authentication error, an invalid-argument error or any other code stays
 * `unknown`.
 */
const DEFINITIVE_CODES: ReadonlySet<string | number> = new Set(
  MSADS_THROTTLE_WAITS.flatMap(({ code, symbol }) => [code, String(code), symbol])
);

export function isMsAdsDefinitiveRejectionCode(code: unknown): boolean {
  return (typeof code === "string" || typeof code === "number") && DEFINITIVE_CODES.has(code);
}

/**
 * The platform's fields for `classifyUpstreamWriteError`. `McpError.data` carries
 * `msadsPlatformFormat`, `msadsCodes` and `msadsTrackingId` from the whole error
 * body (`msadsErrorFacts`, set by the HTTP client). The request id is the body's
 * `TrackingId`, else the `TrackingId` header of the write's own answer.
 */
export function msadsWriteOutcomeOptions(sinceRecord?: number): UpstreamWriteErrorOptions {
  const codes = (data: Record<string, unknown>): Array<string | number> =>
    Array.isArray(data.msadsCodes) ? (data.msadsCodes as Array<string | number>) : [];
  return {
    definitiveRejection: (data) =>
      data.msadsPlatformFormat === true && codes(data).some(isMsAdsDefinitiveRejectionCode),
    platformCode: (data) => codes(data).find(isMsAdsDefinitiveRejectionCode) ?? codes(data)[0],
    operationId: (data) =>
      typeof data.msadsTrackingId === "string" ? data.msadsTrackingId : undefined,
    ...(sinceRecord !== undefined ? { operationIdHeader: "TrackingId", sinceRecord } : {}),
  };
}

// Side tables, like the outcome's own: they leave the error's message, code and
// data as they were.
const writeNotSent = new WeakSet<object>();
const earlierWritesSent = new WeakSet<object>();

/**
 * Mark a failure that happened after the tool started but before any WRITE
 * request left (the read-before-write of a duplicate or a bid adjustment
 * failed): nothing was written, so it is a refusal with `pre_dispatch` evidence.
 */
export function markWriteNotSent<E>(error: E): E {
  if (typeof error === "object" && error !== null) writeNotSent.add(error);
  return error;
}

/**
 * Mark a failure of a LATER request of a write sent in several requests (a
 * delete or bulk write chunked at the batch limit): the earlier requests were
 * answered and may have applied, so the failure never reads as "nothing changed".
 */
export function markEarlierWritesSent<E>(error: E): E {
  if (typeof error === "object" && error !== null) earlierWritesSent.add(error);
  return error;
}

function httpStatusOf(error: unknown): number | undefined {
  const data =
    error instanceof McpError && error.data ? (error.data as Record<string, unknown>) : {};
  return typeof data.httpStatus === "number" ? data.httpStatus : undefined;
}

/**
 * A local check of this package that refused before it sent anything: an
 * `InvalidParams` McpError with no HTTP answer (a missing parent id, an unknown
 * source entity). The HTTP client never produces `InvalidParams` for an answer.
 */
function isLocalValidationFailure(error: unknown): boolean {
  return (
    error instanceof McpError &&
    error.code === JsonRpcErrorCode.InvalidParams &&
    httpStatusOf(error) === undefined
  );
}

/** `assertMsAdsWriteSucceeded`'s error: the platform answered 200 and rejected an item. */
function isPartialFailure(error: unknown): boolean {
  if (!(error instanceof McpError) || httpStatusOf(error) !== undefined) return false;
  const data = error.data as Record<string, unknown> | undefined;
  return Array.isArray(data?.partialErrors);
}

/**
 * The outcome of a write that threw.
 *
 * - Before the request: a check that refused, `refused` (`pre_dispatch`).
 * - After a read-before-write failed (`markWriteNotSent`): `refused`.
 * - A later request of a chunked write after earlier ones were sent: `unknown`.
 * - A 200 whose `PartialErrors` rejected an item: `unknown`. No per-item error
 *   code is grounded as definitive, and an item error does not show the rest of
 *   the batch did not apply.
 * - Otherwise the shared classification with this platform's definitive set.
 */
export function classifyMsAdsWriteFailure(
  error: unknown,
  state: { dispatched: boolean; sinceRecord?: number }
): WriteOutcome {
  const dispatched =
    state.dispatched &&
    !isLocalValidationFailure(error) &&
    !(typeof error === "object" && error !== null && writeNotSent.has(error));
  if (!dispatched) return refusedBeforeDispatch(error);
  if (typeof error === "object" && error !== null && earlierWritesSent.has(error)) {
    return writeOutcomeUnknown(
      "An earlier request of this write was answered and may have been applied, so a later failure does not show that nothing changed"
    );
  }
  if (isPartialFailure(error)) {
    return writeOutcomeUnknown(
      "Microsoft Ads answered 200 and listed the item(s) in PartialErrors. No per-item error code is grounded as showing that an item was not applied, so the write is not shown to have failed",
      sanitizeOperationId(recordedTrackingId(state.sinceRecord))
    );
  }
  return classifyUpstreamWriteError(error, msadsWriteOutcomeOptions(state.sinceRecord));
}

/**
 * Attach the outcome of a failed write to `error` and return it, for a tool's
 * `catch` block: `throw attachMsAdsWriteFailureOutcome(error, { dispatched, since })`.
 * A `ConfirmationRequired` is the factory's question to the client, not a failure.
 */
export function attachMsAdsWriteFailureOutcome<E>(
  error: E,
  state: { dispatched: boolean; sinceRecord?: number }
): E {
  if (error instanceof ConfirmationRequired) return error;
  return attachWriteOutcome(error, classifyMsAdsWriteFailure(error, state));
}

/**
 * The outcome of one failed row of a write whose rows run concurrently, so no row
 * takes a request id from the shared recorder.
 */
export function msadsRowFailureOutcome(error: unknown): Exclude<BulkRowOutcome, "applied"> {
  return classifyMsAdsWriteFailure(error, { dispatched: true }).state === "refused"
    ? "refused"
    : "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordedTrackingId(since: number | undefined): string | undefined {
  if (since === undefined) return undefined;
  const records = getRecordedUpstreamRequests();
  if (records.length <= since) return undefined;
  const headers = records[records.length - 1]?.responseHeadersRedacted ?? {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "trackingid" && value) return value;
  }
  return undefined;
}

/**
 * The platform's request id for a write that was ONE request: the `TrackingId`
 * header of its answer. A call that sent several requests (a chunked delete, a
 * bulk write) names no single id, and a retried attempt's id is the last
 * attempt's, which decided the write.
 */
export function singleRequestTrackingId(sinceRecord: number): string | undefined {
  const sent = getRecordedUpstreamRequests()
    .slice(sinceRecord)
    .filter((r) => (r.attempt ?? 0) === 0);
  return sent.length === 1 ? sanitizeOperationId(recordedTrackingId(sinceRecord)) : undefined;
}

export { markUpstreamRecords };

/**
 * Whether the answer of an Add confirms the write: a JSON object whose id list
 * (`CampaignIds`, ...) has an id for every submitted item. A 2xx that carries no
 * id list, or a null id, does not confirm it. `PartialErrors` are checked by the
 * caller's own `assertMsAdsWriteSucceeded` / `mapMsAdsItemOutcomes`.
 */
export function addAnswerConfirmsWrite(
  result: unknown,
  params: { idsField: string; requested: number }
): boolean {
  if (!isRecord(result)) return false;
  const ids = result[params.idsField];
  return (
    Array.isArray(ids) &&
    ids.length >= params.requested &&
    ids.slice(0, params.requested).every((id) => id !== null && id !== undefined)
  );
}

/** Whether the answer of an Update or Delete confirms the write: a JSON object with no item error. */
export function updateAnswerConfirmsWrite(result: unknown, requested: number): boolean {
  return isRecord(result) && mapMsAdsItemOutcomes(result, requested).every((o) => o.success);
}

/**
 * `applied` when the answer confirms the write, `unknown` with `reason` when a
 * 2xx answer does not.
 */
export function outcomeOfConfirmedAnswer(
  confirmed: boolean,
  reason: string,
  sinceRecord: number
): WriteOutcome {
  const operationId = singleRequestTrackingId(sinceRecord);
  return confirmed ? writeOutcomeApplied(operationId) : writeOutcomeUnknown(reason, operationId);
}

/**
 * Run the body of a write tool and attach the write outcome to whatever it
 * throws. The body calls `markDispatched()` just before its first write request
 * (it returns the recorder position); a failure before that is a refusal. Only
 * for a body that ends at the write: a step after the write (a re-read) must not
 * be classified as if it were the write.
 */
export async function withMsAdsWriteOutcome<T>(
  run: (markDispatched: () => number) => Promise<T>
): Promise<T> {
  let dispatched = false;
  let sinceRecord = 0;
  try {
    return await run(() => {
      dispatched = true;
      sinceRecord = markUpstreamRecords();
      return sinceRecord;
    });
  } catch (error) {
    throw attachMsAdsWriteFailureOutcome(error, { dispatched, sinceRecord });
  }
}

/**
 * Run the checks a write tool makes before it can send anything (the account
 * scope, the session lookup) and mark a failure as a refusal with `pre_dispatch`
 * evidence. A dry run states no outcome, so its failure is left as it is.
 */
export function guardBeforeWrite<T>(dryRun: boolean | undefined, check: () => T): T {
  try {
    return check();
  } catch (error) {
    if (dryRun === true || error instanceof ConfirmationRequired) throw error;
    throw attachWriteOutcome(error, refusedBeforeDispatch(error));
  }
}

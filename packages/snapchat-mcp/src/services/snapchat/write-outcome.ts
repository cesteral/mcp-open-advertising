// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  McpError,
  JsonRpcErrorCode,
  attachWriteFailureOutcome,
  attachWriteOutcome,
  bulkRowOutcomeOfFailure,
  markUpstreamRecords,
  sanitizeOperationId,
  writeOutcomeOf,
  writeOutcomeUnknown,
} from "@cesteral/shared";
import type { BulkRowOutcome, UpstreamWriteErrorOptions } from "@cesteral/shared";

/**
 * How a Snapchat write reads for the write outcome (#422, #444). The rules are
 * written out in `docs/write-outcome.md`.
 *
 * There is NO definitive-rejection set. A 4xx is `refused` only when the
 * platform's own error format and a code in a cited set show the write did not
 * happen, and this repo pins neither: Snap publishes no Ads API spec, so the
 * error body is never parsed here and `platform-facts.json` records no error
 * codes (only `snapchat.rate_limit_default`, which is corroboration, not a
 * primary source). So every upstream 4xx is `unknown`, and the only refusals
 * are checks that ran before any request left (`refusedBeforeDispatch`).
 */

/**
 * `McpError.data` marker for an answer that arrived (HTTP 2xx) but does not
 * confirm the write: a failed envelope (`request_status` FAILED or ERROR), a
 * sub-request that is not SUCCESS with its entity, or a body without the id the
 * write should have returned. Always `unknown`, never a refusal.
 */
export const UNCONFIRMED_ANSWER = "snapchatUnconfirmedAnswer";

/** Snapchat's `request_id`, carried on an error so the outcome can name it. */
export const SNAPCHAT_REQUEST_ID = "snapchatRequestId";

/**
 * Callbacks a service write method fires. `onSend` runs after the checks and
 * reads that cannot change anything upstream and before the write's first
 * request leaves (before the rate limiter and the token fetch, which stay
 * `unknown`: they are raised locally after the tool started, as for Meta).
 */
export interface SnapchatWriteHooks {
  onSend?: () => void;
}

/** A 2xx answer that does not confirm the write. */
export function unconfirmedAnswerError(
  message: string,
  requestId?: unknown,
  extra: Record<string, unknown> = {},
  code: JsonRpcErrorCode = JsonRpcErrorCode.InvalidRequest
): McpError {
  const id = sanitizeOperationId(requestId);
  return new McpError(code, message, {
    ...extra,
    [UNCONFIRMED_ANSWER]: true,
    ...(id ? { [SNAPCHAT_REQUEST_ID]: id } : {}),
  });
}

function errorData(error: unknown): Record<string, unknown> | undefined {
  return error instanceof McpError && error.data && typeof error.data === "object"
    ? (error.data as Record<string, unknown>)
    : undefined;
}

/** `request_id` of a JSON error body, if it is Snapchat's own envelope. */
function requestIdOfErrorBody(errorBody: unknown): string | undefined {
  if (typeof errorBody !== "string") return undefined;
  try {
    const parsed = JSON.parse(errorBody) as { request_id?: unknown } | null;
    return typeof parsed?.request_id === "string" ? parsed.request_id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `UpstreamWriteErrorOptions` for a Snapchat write whose request left after
 * `sinceRecord`. No `definitiveRejection`, so no 4xx is a refusal (see above).
 * Snap names its operation in the envelope's `request_id`; the response carries
 * no id header.
 */
export function snapchatWriteOutcomeOptions(sinceRecord = 0): UpstreamWriteErrorOptions {
  return {
    operationId: (data) =>
      typeof data[SNAPCHAT_REQUEST_ID] === "string"
        ? (data[SNAPCHAT_REQUEST_ID] as string)
        : requestIdOfErrorBody(data.errorBody),
    sinceRecord,
  };
}

/**
 * Attach the outcome of a failed write to `error` and return it, for a tool's
 * `catch` block. Same rules as `attachWriteFailureOutcome`, plus the 2xx answers
 * that do not confirm the write, which are named as such rather than as "no
 * upstream answer".
 */
export function attachSnapchatWriteFailure<E>(
  error: E,
  state: { dispatched: boolean; sinceRecord?: number }
): E {
  // A tool that already stated the outcome (an upload whose media was created
  // and then failed processing) keeps it.
  if (writeOutcomeOf(error) !== undefined) return error;
  const data = errorData(error);
  if (state.dispatched && data?.[UNCONFIRMED_ANSWER] === true) {
    const message = error instanceof Error ? error.message : "";
    return attachWriteOutcome(
      error,
      writeOutcomeUnknown(
        `Snapchat answered 2xx without confirming the write${message ? `: ${message}` : ""}`.slice(
          0,
          500
        ),
        sanitizeOperationId(data[SNAPCHAT_REQUEST_ID])
      )
    );
  }
  return attachWriteFailureOutcome(error, {
    dispatched: state.dispatched,
    upstream: snapchatWriteOutcomeOptions(state.sinceRecord ?? 0),
  });
}

/**
 * Run the body of a write tool and attach the write outcome to whatever it
 * throws: a refusal before `markDispatched()` is called, a classified failure
 * after. The body calls `markDispatched()` just before its first upstream write
 * request; it returns the recorder position.
 */
export async function withSnapchatWriteOutcome<T>(
  run: (markDispatched: () => number) => Promise<T>
): Promise<T> {
  let dispatched = false;
  let since = 0;
  try {
    return await run(() => {
      dispatched = true;
      since = markUpstreamRecords();
      return since;
    });
  } catch (error) {
    throw attachSnapchatWriteFailure(error, { dispatched, sinceRecord: since });
  }
}

/**
 * The outcome of one failed row of a bulk write whose request was dispatched
 * (`dispatched: false`: nothing was sent, so the row is refused). Rows run
 * concurrently, so none claims an id from the shared request recorder.
 */
export function snapchatRowFailureOutcome(
  error: unknown,
  dispatched = true
): Exclude<BulkRowOutcome, "applied"> {
  if (dispatched && errorData(error)?.[UNCONFIRMED_ANSWER] === true) return "unknown";
  return bulkRowOutcomeOfFailure(error, {
    dispatched,
    upstream: snapchatWriteOutcomeOptions(0),
  });
}

// ─── Confirmed writes ────────────────────────────────────────────────

/**
 * The `request_id` of the answer that confirmed a written entity. The service
 * returns the entity itself, so the request id rides on a side table keyed by
 * the entity object (never on the entity, which is echoed to the caller).
 */
const requestIdOfConfirmedEntity = new WeakMap<object, string>();

export function rememberConfirmedWrite(entity: object, requestId: unknown): void {
  const id = sanitizeOperationId(requestId);
  if (id) requestIdOfConfirmedEntity.set(entity, id);
}

/** The `request_id` of the answer that confirmed `entity`, if Snapchat sent one. */
export function confirmedWriteRequestId(entity: unknown): string | undefined {
  return typeof entity === "object" && entity !== null
    ? requestIdOfConfirmedEntity.get(entity)
    : undefined;
}

/** The `request_id` of a Snapchat envelope. */
export function envelopeRequestId(response: unknown): string | undefined {
  const id = (response as { request_id?: unknown } | null | undefined)?.request_id;
  return sanitizeOperationId(id);
}

/** Whether an envelope states `request_status: "SUCCESS"`: the documented success shape of a write. */
export function envelopeIsSuccess(response: unknown): boolean {
  const status = (response as { request_status?: unknown } | null | undefined)?.request_status;
  return typeof status === "string" && status.toUpperCase() === "SUCCESS";
}

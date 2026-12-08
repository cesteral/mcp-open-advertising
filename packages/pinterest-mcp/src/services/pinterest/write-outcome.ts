// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  McpError,
  JsonRpcErrorCode,
  attachWriteFailureOutcome,
  attachWriteOutcome,
  bulkRowOutcomeOfFailure,
  markUpstreamRecords,
  writeOutcomeOf,
  writeOutcomeUnknown,
} from "@cesteral/shared";
import type { BulkRowOutcome, UpstreamWriteErrorOptions } from "@cesteral/shared";

/**
 * How a Pinterest write reads for the write outcome (#422, #444). The rules are
 * written out in `docs/write-outcome.md`.
 *
 * There is NO definitive-rejection set. A 4xx is `refused` only when the
 * platform's own error format and a code in a cited set show the write did not
 * happen, and this repo pins neither: `platform-facts.json` records no
 * Pinterest error code (its Pinterest entries are the API base, the media
 * endpoint, the rate-limit default and the account currency), and the client
 * never parses an error body. So every upstream 4xx is `unknown`, and the only
 * refusals are checks that ran before any request left (`refusedBeforeDispatch`).
 */

/**
 * `McpError.data` marker for an answer that arrived (HTTP 2xx) but does not
 * confirm the write: a batch item with an exception, no item, an item with no
 * data, or a body without the id the write should have returned. Always
 * `unknown`, never a refusal.
 */
export const UNCONFIRMED_ANSWER = "pinterestUnconfirmedAnswer";

/**
 * Callbacks a service write method fires. `onSend` runs after the checks and
 * reads that cannot change anything upstream and before the write's first
 * request leaves (before the rate limiter and the token fetch, which stay
 * `unknown`: they are raised locally after the tool started, as for Meta).
 */
export interface PinterestWriteHooks {
  onSend?: () => void;
}

/** A 2xx answer that does not confirm the write. */
export function unconfirmedAnswerError(
  message: string,
  extra: Record<string, unknown> = {},
  code: JsonRpcErrorCode = JsonRpcErrorCode.InternalError
): McpError {
  return new McpError(code, message, { ...extra, [UNCONFIRMED_ANSWER]: true });
}

function errorData(error: unknown): Record<string, unknown> | undefined {
  return error instanceof McpError && error.data && typeof error.data === "object"
    ? (error.data as Record<string, unknown>)
    : undefined;
}

/**
 * `UpstreamWriteErrorOptions` for a Pinterest write whose request left after
 * `sinceRecord`. No `definitiveRejection`, so no 4xx is a refusal (see above).
 * No operation id: nothing the repo cites names a Pinterest request-id header.
 */
export function pinterestWriteOutcomeOptions(sinceRecord = 0): UpstreamWriteErrorOptions {
  return { sinceRecord };
}

/**
 * Attach the outcome of a failed write to `error` and return it, for a tool's
 * `catch` block. Same rules as `attachWriteFailureOutcome`, plus the 2xx answers
 * that do not confirm the write, which are named as such rather than as "no
 * upstream answer".
 */
export function attachPinterestWriteFailure<E>(
  error: E,
  state: { dispatched: boolean; sinceRecord?: number }
): E {
  // A tool that already stated the outcome (an upload whose media was created
  // and then failed processing) keeps it.
  if (writeOutcomeOf(error) !== undefined) return error;
  if (state.dispatched && errorData(error)?.[UNCONFIRMED_ANSWER] === true) {
    // Fixed text only: the error message can quote the platform's own words.
    return attachWriteOutcome(
      error,
      writeOutcomeUnknown(
        "Pinterest answered 2xx without confirming the write (no item, an item with an exception, or no data)"
      )
    );
  }
  return attachWriteFailureOutcome(error, {
    dispatched: state.dispatched,
    upstream: pinterestWriteOutcomeOptions(state.sinceRecord ?? 0),
  });
}

/**
 * Run the body of a write tool and attach the write outcome to whatever it
 * throws: a refusal before `markDispatched()` is called, a classified failure
 * after. The body calls `markDispatched()` just before its first upstream write
 * request; it returns the recorder position.
 */
export async function withPinterestWriteOutcome<T>(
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
    throw attachPinterestWriteFailure(error, { dispatched, sinceRecord: since });
  }
}

/**
 * The outcome of one failed row of a bulk write whose request was dispatched
 * (`dispatched: false`: nothing was sent, so the row is refused). Rows run
 * concurrently, so none claims an id from the shared request recorder.
 */
export function pinterestRowFailureOutcome(
  error: unknown,
  dispatched = true
): Exclude<BulkRowOutcome, "applied"> {
  if (dispatched && errorData(error)?.[UNCONFIRMED_ANSWER] === true) return "unknown";
  return bulkRowOutcomeOfFailure(error, {
    dispatched,
    upstream: pinterestWriteOutcomeOptions(0),
  });
}

/** An id the platform returned: a non-empty string or a finite number. */
export function hasReturnedId(entity: unknown, idField = "id"): boolean {
  if (typeof entity !== "object" || entity === null || Array.isArray(entity)) return false;
  const id = (entity as Record<string, unknown>)[idField];
  return (typeof id === "string" && id !== "") || (typeof id === "number" && Number.isFinite(id));
}

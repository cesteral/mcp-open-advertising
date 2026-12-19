// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Building and carrying the first-party write outcome
 * (`@cesteral/contract-schema`'s `write-outcome.ts`; mcp-open-advertising#422).
 *
 * A write tool that declares `writeOutcomeVersion` states what its write did.
 * The tool's logic builds the outcome; this module owns the rules that keep it
 * honest:
 *
 * - a refusal needs evidence, so the only refusals are a check that ran before
 *   any upstream request ({@link refusedBeforeDispatch}), an upstream 4xx, and a
 *   2xx carrying a platform error code the platform documents as a rejection
 *   ({@link classifyUpstreamWriteError});
 * - everything else, a timeout, a network error, a 5xx, a failure of this code
 *   after the request left, is `unknown`.
 *
 * On a success the logic returns the outcome in its result. On an error it
 * attaches the outcome to the thrown error with {@link attachWriteOutcome};
 * the tool handler factory reads it with {@link writeOutcomeOf} and puts it on
 * the error answer. The side table leaves the error's message, code and data
 * as they were.
 */

import {
  WRITE_OUTCOME_VERSION,
  bulkRowOutcomeSchema,
  writeOutcomeReaderSchema,
  writeOutcomeSchema,
} from "@cesteral/contract-schema";
import type { BulkRowOutcome, WriteOutcome } from "@cesteral/contract-schema";
import { McpError } from "../mcp-errors.js";
import { ConfirmationRequired } from "./confirmation-rounds.js";
import { EARLIER_ATTEMPT_MAY_HAVE_APPLIED } from "../http/retryable-fetch.js";
import {
  MAX_RECORDED_UPSTREAM_REQUESTS,
  getRecordedUpstreamRequests,
} from "../observability/http-request-recorder.js";

/**
 * `McpError.data` marker: this error was raised by a check in the connector
 * itself (a local rate limiter, a quota hold) before the request it guards was
 * sent, so that request never left (#503). {@link classifyUpstreamWriteError}
 * reads it as `refused` (`pre_dispatch`) only when it can also see that no
 * request that could write was sent since the write began: a marker on a read
 * made AFTER the write (a re-read, a currency lookup) says nothing about the
 * write, which stays `unknown`. Set it only where the throw site is before the
 * guarded request's first byte.
 */
export const NOT_DISPATCHED = "notDispatched";
import {
  DEADLINE_AFTER_DISPATCH,
  DEADLINE_BEFORE_DISPATCH,
  isTimeBudgetStop,
} from "../http/time-budget.js";

export {
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeReaderSchema,
  bulkRowOutcomeSchema,
};
export type { WriteOutcome, BulkRowOutcome };

export function writeOutcomeApplied(operationId?: string): WriteOutcome {
  return {
    version: WRITE_OUTCOME_VERSION,
    state: "applied",
    ...(operationId ? { operationId } : {}),
  };
}

export function writeOutcomeUnknown(reason: string, operationId?: string): WriteOutcome {
  return {
    version: WRITE_OUTCOME_VERSION,
    state: "unknown",
    reason,
    ...(operationId ? { operationId } : {}),
  };
}

/**
 * The write was refused by a check that ran before any upstream request was
 * issued. Only call this for a failure raised before the request could leave.
 */
export function refusedBeforeDispatch(error: unknown): WriteOutcome {
  const message = error instanceof Error && error.message ? error.message : String(error);
  return {
    version: WRITE_OUTCOME_VERSION,
    state: "refused",
    evidence: { kind: "pre_dispatch", message: message || "refused before any upstream request" },
  };
}

/** Options naming the platform's own fields in an upstream error. */
export interface UpstreamWriteErrorOptions {
  /**
   * Whether this error is a definitive rejection by the platform: a response the
   * platform itself produced, in its own error format (for Meta, a Graph error
   * object with a code). Required for `refused`: a 4xx with anything else in it
   * (a proxy's plain-text 400, an HTML error page, a truncated body) does not
   * show the platform processed and rejected the write, so it is `unknown`.
   * Absent means no 4xx is recognized.
   */
  definitiveRejection?: (data: Record<string, unknown>) => boolean;
  /**
   * Whether a 2xx answer is the platform's own error envelope carrying a code
   * the platform documents as rejecting the request (TikTok answers most errors
   * as HTTP 200 with a non-zero `code`, and its docs make that code, not the
   * HTTP status, decide whether the call succeeded). Such an answer is
   * `refused` with `upstream_envelope_rejection` evidence, and only when
   * `platformCode` names the code. Absent means no 2xx is a rejection: a 2xx
   * error stays `unknown`. A package sets it only for codes it cites a vendor
   * basis for.
   */
  envelopeRejection?: (data: Record<string, unknown>) => boolean;
  /**
   * Platform error codes that can answer a request which was nevertheless
   * applied (a generic "unknown error" the platform documents as ambiguous).
   * An answer carrying one is `unknown` whatever its HTTP status.
   */
  ambiguous?: (data: Record<string, unknown>) => boolean;
  /** The platform's own error code in `data`, kept as evidence. */
  platformCode?: (data: Record<string, unknown>) => string | number | undefined;
  /** The platform's request or trace id in `data`. */
  operationId?: (data: Record<string, unknown>) => string | undefined;
  /** Name of the response header that carries the platform's request id. */
  operationIdHeader?: string;
  /**
   * Only upstream records after this position (from {@link markUpstreamRecords},
   * taken just before the write's request) count as the write's own. Without it
   * a read made earlier in the same call, such as a before-snapshot, lends its
   * request id to a write that returned none.
   */
  sinceRecord?: number;
  /**
   * The failing request is the write's only request, or its last (a bulk row,
   * whose rows run concurrently, so the recorder cannot tell one row's requests
   * from another's): a {@link NOT_DISPATCHED} marker is trusted without checking
   * the recorder. Leave it unset where anything is sent after the write.
   */
  trustNotDispatched?: boolean;
}

/** The recorder's position now. Take it just before the write's upstream call. */
export function markUpstreamRecords(): number {
  return getRecordedUpstreamRequests().length;
}

/**
 * A platform's request id is echoed to the caller, so it must look like an id:
 * a bounded token with no whitespace, markup or prose. Anything else is dropped
 * rather than carried in the outcome.
 */
const OPERATION_ID_PATTERN = /^[A-Za-z0-9._:~-]{1,128}$/;

export function sanitizeOperationId(value: unknown): string | undefined {
  return typeof value === "string" && OPERATION_ID_PATTERN.test(value) ? value : undefined;
}

/**
 * Classify an error thrown by the upstream request of a write that was
 * dispatched.
 *
 * - The call's time budget ran out (`DeadlineExceeded`, `time-budget.ts`) and
 *   the connector stopped before any request that could change anything had
 *   left (`deadline_before_dispatch`): `refused`, with `pre_dispatch` evidence.
 *   After one had (`deadline_after_dispatch`: a stop before a re-send, a poll):
 *   `unknown`. Read from the error's own `data.reason`, which the stop sets from
 *   what this call actually sent, so it never overrides an upstream answer.
 * - The platform answered with a 4xx in its own error format
 *   (`definitiveRejection`): it processed the request and rejected it (429
 *   included: the platform did not process it). `refused`, with the
 *   status, the platform's code and its (already redacted, bounded) error body
 *   as evidence.
 * - An earlier attempt of the same write was answered ambiguously (a 5xx) and
 *   the call re-sent it (`earlierAttemptMayHaveApplied` on the error): `unknown`
 *   whatever the final status, since a 404 or 409 may be the first attempt's
 *   effect.
 * - No answer (a timeout or network error, which `executeWithRetry` rethrows as
 *   a plain `Error`), a 5xx, a 408, an `ambiguous` platform code, or a 4xx that
 *   is not a recognized `definitiveRejection` (a proxy's plain-text 400, an HTML
 *   page): the request may have been applied. `unknown`.
 * - A 2xx whose body is the platform's error envelope (`envelopeRejection`)
 *   with a code it documents as a rejection: `refused`, with
 *   `upstream_envelope_rejection` evidence (contract-schema 2.8.0). Any other
 *   2xx that ended in an error did not confirm the write: `unknown`.
 */
export function classifyUpstreamWriteError(
  error: unknown,
  options: UpstreamWriteErrorOptions = {}
): WriteOutcome {
  const data =
    error instanceof McpError && error.data && typeof error.data === "object"
      ? (error.data as Record<string, unknown>)
      : undefined;
  // Each source is validated before the next is tried, so a malformed id in
  // the error body does not hide a valid one in the header of the same answer.
  const operationId =
    sanitizeOperationId(data ? options.operationId?.(data) : undefined) ??
    sanitizeOperationId(
      options.operationIdHeader
        ? recordedUpstreamTraceId(options.operationIdHeader, options.sinceRecord)
        : undefined
    );
  const httpStatus = typeof data?.httpStatus === "number" ? data.httpStatus : undefined;

  if (isTimeBudgetStop(error) && data) {
    if (data.reason === DEADLINE_BEFORE_DISPATCH) {
      // Nothing that could change anything upstream had been sent: the refusal's
      // evidence is the stop itself. Its message starts with the reason.
      return refusedBeforeDispatch(error);
    }
    if (data.reason === DEADLINE_AFTER_DISPATCH) {
      return writeOutcomeUnknown(
        `The call's time budget ran out after a write request may have left (${String(data.stage)}): the write may have been applied`,
        operationId
      );
    }
  }

  if (
    data?.[NOT_DISPATCHED] === true &&
    (options.trustNotDispatched === true || !writeRequestRecordedSince(options.sinceRecord ?? 0))
  ) {
    return refusedBeforeDispatch(error);
  }
  if (httpStatus === undefined) {
    return writeOutcomeUnknown(
      "No upstream answer: the request may have been applied (timeout, network error, or a failure before the answer was read)",
      operationId
    );
  }
  if (data?.[EARLIER_ATTEMPT_MAY_HAVE_APPLIED] === true) {
    // An earlier attempt of this write was answered ambiguously and the call
    // re-sent it; this answer (a 404 on a re-sent DELETE, say) describes the
    // state after that attempt, so it does not show the write did not happen.
    return writeOutcomeUnknown(
      `Upstream answered ${httpStatus} to a re-sent request after an earlier attempt answered ${String(data.earlierAttemptStatus ?? "ambiguously")}: the earlier attempt may have been applied`,
      operationId
    );
  }
  if (httpStatus >= 500 || httpStatus === 408 || data === undefined) {
    return writeOutcomeUnknown(
      `Upstream answered ${httpStatus}: the request may have been applied`,
      operationId
    );
  }
  if (httpStatus >= 200 && httpStatus < 300 && options.envelopeRejection?.(data)) {
    const envelopeCode = options.platformCode?.(data);
    if (envelopeCode !== undefined && envelopeCode !== "" && !options.ambiguous?.(data)) {
      const body =
        typeof data.errorBody === "string" && data.errorBody ? data.errorBody : undefined;
      return {
        version: WRITE_OUTCOME_VERSION,
        state: "refused",
        evidence: {
          kind: "upstream_envelope_rejection",
          httpStatus,
          platformCode: envelopeCode,
          message:
            error instanceof Error && error.message
              ? error.message
              : `Upstream answered ${httpStatus} with error code ${String(envelopeCode)}`,
          ...(body ? { body } : {}),
        },
        ...(operationId ? { operationId } : {}),
      };
    }
  }
  if (httpStatus < 400) {
    return writeOutcomeUnknown(
      `Upstream answered ${httpStatus} without confirming the write`,
      operationId
    );
  }
  if (options.ambiguous?.(data)) {
    return writeOutcomeUnknown(
      `Upstream answered ${httpStatus} with an error code that does not settle whether the write applied`,
      operationId
    );
  }
  if (!options.definitiveRejection?.(data)) {
    return writeOutcomeUnknown(
      `Upstream answered ${httpStatus}, but not in the platform's own error format, so the rejection is not shown to come from the platform`,
      operationId
    );
  }
  const platformCode = options.platformCode?.(data);
  const body = typeof data.errorBody === "string" && data.errorBody ? data.errorBody : undefined;
  return {
    version: WRITE_OUTCOME_VERSION,
    state: "refused",
    evidence: {
      kind: "upstream_rejection",
      httpStatus,
      message:
        error instanceof Error && error.message ? error.message : `Upstream answered ${httpStatus}`,
      ...(body ? { body } : {}),
      ...(platformCode !== undefined ? { platformCode } : {}),
    },
    ...(operationId ? { operationId } : {}),
  };
}

/**
 * Whether this tool call recorded, at or after position `since`, a request that
 * could have written: any method but GET and HEAD (a POST that only reads counts
 * too, which errs toward `unknown`). Outside a tool call nothing is recorded.
 */
function writeRequestRecordedSince(since: number): boolean {
  const records = getRecordedUpstreamRequests();
  // A full recorder has dropped its oldest entries, so positions have moved and
  // a write may be among the dropped: assume one was sent.
  if (records.length >= MAX_RECORDED_UPSTREAM_REQUESTS) return true;
  return records
    .slice(since)
    .some((record) => !["GET", "HEAD"].includes(record.method.toUpperCase()));
}

/**
 * The value of `header` on the LAST upstream answer this tool call recorded at
 * or after position `since`, if that answer has one. The last attempt is the one
 * that determined the outcome: an earlier attempt's id (a retried 429's, say)
 * must not name a write that a later attempt decided, and an attempt that sent
 * no id leaves none. Reads the per-request recorder, so it sees nothing outside
 * a tool call.
 */
export function recordedUpstreamTraceId(header: string, since = 0): string | undefined {
  const wanted = header.toLowerCase();
  const records = getRecordedUpstreamRequests();
  if (records.length <= since) return undefined;
  const headers = records[records.length - 1]?.responseHeadersRedacted;
  if (!headers) return undefined;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === wanted && value) return value;
  }
  return undefined;
}

const outcomeByError = new WeakMap<object, WriteOutcome>();

/** Record the outcome of the write that made `error` happen. Returns `error`. */
export function attachWriteOutcome<E>(error: E, outcome: WriteOutcome): E {
  if (typeof error === "object" && error !== null) outcomeByError.set(error, outcome);
  return error;
}

/** The outcome attached to `error`, if it is a well-formed one this version reads. */
export function writeOutcomeOf(error: unknown): WriteOutcome | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const attached = outcomeByError.get(error);
  if (attached === undefined) return undefined;
  const parsed = writeOutcomeReaderSchema.safeParse(attached);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The outcome on the answer of a declared tool whose logic produced none. A
 * failure before the logic started is a refusal (nothing was dispatched); a
 * failure after is unknown.
 */
export function fallbackWriteOutcome(error: unknown, logicStarted: boolean): WriteOutcome {
  return logicStarted
    ? writeOutcomeUnknown("The tool failed without stating what its write did")
    : refusedBeforeDispatch(error);
}

/**
 * Attach the outcome of a failed write to `error` and return it, for a tool's
 * `catch` block: `throw attachWriteFailureOutcome(error, { dispatched, upstream })`.
 *
 * `dispatched` is whether the logic had reached the upstream call. Before it, the
 * failure is a refusal (nothing was sent); from it on, the failure is classified
 * by {@link classifyUpstreamWriteError}. A {@link ConfirmationRequired} is not a
 * failure: it is the factory's signal to ask the client a question, so it is
 * returned untouched.
 */
export function attachWriteFailureOutcome<E>(
  error: E,
  state: { dispatched: boolean; upstream?: UpstreamWriteErrorOptions }
): E {
  if (error instanceof ConfirmationRequired) return error;
  return attachWriteOutcome(
    error,
    state.dispatched
      ? classifyUpstreamWriteError(error, state.upstream)
      : refusedBeforeDispatch(error)
  );
}

/**
 * The outcome of one bulk row that failed, for its `results[]` entry. Same rules
 * as a whole write: `refused` only for a check that ran before the row's
 * request left (`dispatched: false`) or the platform's definitive rejection of
 * it ({@link classifyUpstreamWriteError}); anything else, including a row whose
 * request never got an answer, is `unknown`. A succeeded row is `applied`:
 * {@link bulkRowApplied}.
 */
export function bulkRowOutcomeOfFailure(
  error: unknown,
  state: { dispatched: boolean; upstream?: UpstreamWriteErrorOptions }
): Exclude<BulkRowOutcome, "applied"> {
  const outcome = state.dispatched
    ? classifyUpstreamWriteError(error, state.upstream)
    : refusedBeforeDispatch(error);
  return outcome.state === "refused" ? "refused" : "unknown";
}

/**
 * The outcome of a whole bulk write from its rows. Every row applied is
 * `applied`. Anything else is `unknown`: the batch holds a mix, or only rows
 * that did not apply, and each row's own `outcome` says which. Fails closed: a
 * batch with a row that may have landed never reads as "nothing changed".
 */
export function bulkWriteOutcome(rows: ReadonlyArray<{ outcome?: BulkRowOutcome }>): WriteOutcome {
  const total = rows.length;
  const applied = rows.filter((r) => r.outcome === "applied").length;
  if (total > 0 && applied === total) return writeOutcomeApplied();
  const refused = rows.filter((r) => r.outcome === "refused").length;
  return writeOutcomeUnknown(
    `${total - applied} of ${total} rows did not apply (${refused} refused, ${total - applied - refused} unknown); each row's outcome says which`
  );
}

/**
 * Run the body of a write tool and attach the write outcome to whatever it
 * throws: a refusal before `markDispatched()` is called, a classified upstream
 * failure after. The body calls `markDispatched()` just before its first
 * upstream request; it returns the recorder position to pass to
 * `recordedUpstreamTraceId`. For the tools that are not a single upstream call this is
 * the whole `try`/`catch (error)` of docs/architecture/write-outcome.md.
 */
export async function withWriteFailureOutcome<T>(
  upstream: UpstreamWriteErrorOptions | ((dispatchedAt: number) => UpstreamWriteErrorOptions),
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
    throw attachWriteFailureOutcome(error, {
      dispatched,
      upstream: typeof upstream === "function" ? upstream(since) : upstream,
    });
  }
}

export const bulkRowApplied = "applied" as const satisfies BulkRowOutcome;

// ---------------------------------------------------------------------------
// Backstop for failures the factory's callback never sees
// ---------------------------------------------------------------------------

const BACKSTOP_MARK = "__cesteralWriteOutcomeBackstop";

interface ProtocolLike {
  _requestHandlers?: Map<string, (request: unknown, extra: unknown) => unknown>;
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type?: string; text?: string }[] } | undefined)?.content;
  return content?.find((c) => c?.type === "text" && typeof c.text === "string")?.text ?? "";
}

/**
 * The SDK validates a call's arguments against the tool's input schema BEFORE
 * it runs the factory's callback, so a missing or mistyped required argument
 * fails with an error result the factory never builds, and therefore with no
 * `writeOutcome`. This wraps `tools/call` and adds one to such a result for a
 * tool in `declared`:
 *
 * - the SDK's input-validation error: `refused` (`pre_dispatch`), because the
 *   callback, and so any upstream request, never ran;
 * - any other error result that carries no outcome: `unknown`, because it did not
 *   come from a place that can show nothing was sent.
 *
 * A dry run states no outcome. Returns false when the handler is not found.
 */
export function installWriteOutcomeBackstop(
  protocol: unknown,
  declared: ReadonlySet<string>
): boolean {
  const handlers = (protocol as ProtocolLike | undefined)?._requestHandlers;
  if (!(handlers instanceof Map)) return false;
  const original = handlers.get("tools/call");
  if (typeof original !== "function") return false;
  if ((original as unknown as Record<string, unknown>)[BACKSTOP_MARK]) return true;

  const wrapped = async (request: unknown, extra: unknown): Promise<unknown> => {
    const result = await original(request, extra);
    const params = (request as { params?: { name?: unknown; arguments?: unknown } } | undefined)
      ?.params;
    const name = typeof params?.name === "string" ? params.name : "";
    const r = result as
      | { isError?: boolean; structuredContent?: Record<string, unknown>; _meta?: unknown }
      | undefined;
    if (!r || r.isError !== true || !declared.has(name)) return result;
    if ((params?.arguments as Record<string, unknown> | undefined)?.dry_run === true) return result;
    if (writeOutcomeReaderSchema.safeParse(r.structuredContent?.writeOutcome).success)
      return result;

    const text = textOf(result);
    const writeOutcome = /^input validation error/i.test(text)
      ? refusedBeforeDispatch(text)
      : writeOutcomeUnknown("The tool answered an error that states no outcome");
    return { ...r, structuredContent: { ...r.structuredContent, writeOutcome } };
  };
  (wrapped as unknown as Record<string, unknown>)[BACKSTOP_MARK] = true;
  handlers.set("tools/call", wrapped);
  return true;
}

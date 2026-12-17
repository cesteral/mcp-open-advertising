// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  McpError,
  attachWriteOutcome,
  bulkRowOutcomeOfFailure,
  refusedBeforeDispatch,
  writeOutcomeApplied,
  writeOutcomeOf,
  writeOutcomeUnknown,
} from "@cesteral/shared";
import type { BulkRowOutcome, UpstreamWriteErrorOptions, WriteOutcome } from "@cesteral/shared";

/**
 * How a failed TTD write reads for the write outcome (#422, #444, #493), shared by
 * every TTD write tool that declares `writeOutcomeVersion`.
 * See `docs/write-outcome.md`.
 *
 * The definitive-rejection set is ONE answer: HTTP 429 from TTD's own API host.
 *
 * basis: TTD "GraphQL API rate limits"
 * (https://open.thetradedesk.com/advertiser/docsApp/Foundations/resources/doc/GqlApiRateLimits#error,
 * read 2026-12-10), "429 error code": "When your API usage rate limit is
 * exceeded, the response returns an HTTP 429 error code and the API blocks
 * further execution of the request." Its FAQ: "API rate limits are enforced in
 * the same manner for GraphQL and REST". "GraphQL API errors and complexity
 * limits" (…/doc/GqlApiErrors): "All errors are returned with an HTTP 200 status
 * code", except API gateway errors, where "you receive a 429 status code with a
 * message describing the cause".
 *
 * TTD documents no body for the 429, only the status and a message, so the
 * envelope matched is the status plus where the answer came from: the response
 * must not have been redirected, and its final URL's origin must be one of the
 * {@link TTD_API_ORIGINS} (#493 review: the client follows redirects, so the
 * request URL alone does not show who answered). Everything else stays
 * `unknown`: every other 4xx (TTD's docs state no "not executed" for them), a
 * GraphQL error on HTTP 200 (`RESOURCE_LIMIT_EXCEEDED` included; it is not a
 * 4xx), a redirected answer, an answer from any other origin, a 429 on a
 * re-sent request (`earlierAttemptMayHaveApplied`; the retry loop marks a
 * re-send after any 429 that {@link isTtdRejectedWithoutProcessing} does not
 * confirm), and a 429 on a later step of a video upload (marked with
 * {@link markLaterUploadStep}, because the earlier steps already ran).
 *
 * TTD answers no request or trace id this client reads, so no outcome carries an
 * `operationId`.
 */
export const TTD_DEFINITIVE_REJECTION_STATUSES: ReadonlySet<number> = new Set([429]);

/**
 * The TTD API origins whose 429 is TTD's documented refusal: production REST
 * (`ttdApiBaseUrl`), production GraphQL (`ttdGraphqlUrl`), and the sandbox, which
 * serves both REST and GraphQL (`TTD_USE_SANDBOX`, src/config/index.ts). The one
 * place this list lives; an origin not on it is never a refusal.
 */
export const TTD_API_ORIGINS: ReadonlySet<string> = new Set([
  "https://api.thetradedesk.com",
  "https://desk.thetradedesk.com",
  "https://ext-api.sb.thetradedesk.com",
]);

/** `McpError.data` marker: this failure came after an earlier request of the same upload ran. */
export const TTD_LATER_UPLOAD_STEP = "ttdLaterUploadStep";

/** True when `url` is on one of the {@link TTD_API_ORIGINS}. */
export function isTtdApiOrigin(url: unknown): boolean {
  if (typeof url !== "string" || url === "") return false;
  try {
    return TTD_API_ORIGINS.has(new URL(url).origin);
  } catch {
    return false;
  }
}

/**
 * The retry loop's hook (`isRejectedWithoutProcessing`): a 429 that was not
 * redirected and came from a TTD API origin. Only such a 429 leaves a re-sent
 * write unmarked.
 */
export function isTtdRejectedWithoutProcessing(
  status: number,
  _errorBody: string,
  response: Response
): boolean {
  return (
    TTD_DEFINITIVE_REJECTION_STATUSES.has(status) &&
    response.redirected !== true &&
    isTtdApiOrigin(response.url)
  );
}

/**
 * The rule of {@link TTD_DEFINITIVE_REJECTION_STATUSES}, on an upstream error's
 * data: the status, no redirect, and the final response's origin
 * (`responseOrigin`, not the request's `url`) on a TTD API origin.
 */
export function isTtdDefinitiveRejection(data: Record<string, unknown>): boolean {
  return (
    typeof data.httpStatus === "number" &&
    TTD_DEFINITIVE_REJECTION_STATUSES.has(data.httpStatus) &&
    data.responseRedirected !== true &&
    typeof data.responseOrigin === "string" &&
    TTD_API_ORIGINS.has(data.responseOrigin) &&
    data[TTD_LATER_UPLOAD_STEP] !== true
  );
}

export const ttdWriteOutcomeOptions: UpstreamWriteErrorOptions = {
  definitiveRejection: isTtdDefinitiveRejection,
};

/**
 * Mark a failure of a later step of a multi-step upload: an earlier request of
 * the same upload already ran, so nothing this step answers shows the upload did
 * not happen. The marker makes the classifier read it as `unknown`.
 */
export function markLaterUploadStep<E>(error: E): E {
  if (error instanceof McpError && error.data && typeof error.data === "object") {
    Object.assign(error.data as Record<string, unknown>, { [TTD_LATER_UPLOAD_STEP]: true });
  }
  // No data means no HTTP status to classify, so the failure is already unknown.
  return error;
}

function isPresentId(value: unknown): boolean {
  return (typeof value === "string" && value.trim() !== "") || typeof value === "number";
}

/**
 * The outcome of a TTD REST create or update (`POST` / `PUT` on the entity's own
 * path) that answered 2xx. TTD answers the written entity, carrying its own id
 * field (Foundations §8: a PUT "returns the updated object"). Only an object with
 * that id, and for an update the id that was asked for, confirms the write; any
 * other 2xx (an empty body, a bare string, another entity's id) is `unknown`.
 */
export function outcomeOfEntityAnswer(
  answer: unknown,
  idField: string,
  expectedId?: string
): WriteOutcome {
  const entity =
    answer && typeof answer === "object" && !Array.isArray(answer)
      ? (answer as Record<string, unknown>)
      : undefined;
  const id = entity?.[idField];
  if (!isPresentId(id)) {
    return writeOutcomeUnknown(
      `TTD answered 2xx but the answer does not carry ${idField}, so it does not confirm the write`
    );
  }
  if (expectedId !== undefined && String(id) !== String(expectedId)) {
    return writeOutcomeUnknown(
      `TTD answered 2xx with a different ${idField} than the one written, so it does not confirm the write`
    );
  }
  return writeOutcomeApplied();
}

/**
 * The outcome of a bulk row (or batch item) that failed. A failure carrying an
 * outcome the row attached itself (a check before its request: `refused`) keeps
 * it; anything else was a request that may have been applied, classified by the
 * same rules as a whole write (a TTD 429 is `refused`, anything else `unknown`).
 */
export function ttdRowFailureOutcome(error: unknown): Exclude<BulkRowOutcome, "applied"> {
  const attached = writeOutcomeOf(error);
  if (attached) return attached.state === "refused" ? "refused" : "unknown";
  return bulkRowOutcomeOfFailure(error, { dispatched: true, upstream: ttdWriteOutcomeOptions });
}

/** Mark `error` as a failure of a check that ran before this row's request. */
export function refusedRow<E>(error: E): E {
  return attachWriteOutcome(error, refusedBeforeDispatch(error));
}

/**
 * Throw, with an `unknown` outcome attached, unless a bulk row's answer confirms
 * its write. A row whose request got a 2xx that does not confirm it must not read
 * `applied`.
 */
export function assertRowConfirmed<T>(answer: T, idField: string, expectedId?: string): T {
  const outcome = outcomeOfEntityAnswer(answer, idField, expectedId);
  if (outcome.state !== "applied") {
    throw attachWriteOutcome(
      new Error(
        `TTD did not confirm this write (${outcome.state === "unknown" ? outcome.reason : "unconfirmed"}); it may have been applied`
      ),
      outcome
    );
  }
  return answer;
}

/**
 * The outcome of a bid-list GraphQL mutation that `assertBidListMutationSucceeded`
 * let through (HTTP 200, no `errors`, no `userErrors`). TTD answers the written
 * list in `data.<mutation>.data`; a delete answers `wasDeleted: true`. A payload
 * without that object does not confirm the write: `unknown`.
 */
export function outcomeOfBidListMutation(raw: unknown, mutationName: string): WriteOutcome {
  const payload = (raw as { data?: Record<string, unknown> | null } | undefined)?.data?.[
    mutationName
  ] as { data?: unknown } | null | undefined;
  const written = payload?.data;
  if (written && typeof written === "object" && !Array.isArray(written)) {
    return mutationName === "bidListDelete" &&
      (written as Record<string, unknown>).wasDeleted !== true
      ? writeOutcomeUnknown("TTD did not confirm the bid list deletion (wasDeleted is not true)")
      : writeOutcomeApplied();
  }
  return writeOutcomeUnknown(
    `TTD answered ${mutationName} without the written bid list, so the answer does not confirm the write`
  );
}

/**
 * The outcome of a free-form GraphQL mutation that answered 200. Applied only
 * when the answer has no top-level `errors`, a non-null `data`, and every
 * top-level mutation field is an object with no non-empty `errors` or
 * `userErrors` and, if it has a `data` key, a non-null one. Anything else (errors
 * beside partial data, a null payload) is `unknown`: a 200 with errors does not
 * show whether the write applied.
 */
export function outcomeOfGraphqlMutationAnswer(answer: unknown): WriteOutcome {
  const body = answer as { data?: unknown; errors?: unknown } | null | undefined;
  if (Array.isArray(body?.errors) && body.errors.length > 0) {
    return writeOutcomeUnknown(
      "TTD answered 200 with GraphQL errors, which does not show whether the mutation applied"
    );
  }
  const data = body?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return writeOutcomeUnknown(
      "TTD answered 200 without mutation data, so the write is not confirmed"
    );
  }
  const fields = Object.values(data as Record<string, unknown>);
  if (fields.length === 0) {
    return writeOutcomeUnknown(
      "TTD answered 200 with empty mutation data, so the write is not confirmed"
    );
  }
  for (const field of fields) {
    if (!field || typeof field !== "object" || Array.isArray(field)) {
      return writeOutcomeUnknown(
        "TTD answered 200 with a mutation payload that does not confirm the write"
      );
    }
    const payload = field as Record<string, unknown>;
    for (const key of ["errors", "userErrors"]) {
      const list = payload[key];
      if (list !== undefined && list !== null && !(Array.isArray(list) && list.length === 0)) {
        return writeOutcomeUnknown(
          "TTD answered 200 with mutation errors, so the write is not confirmed"
        );
      }
    }
    if ("data" in payload && (payload.data === null || payload.data === undefined)) {
      return writeOutcomeUnknown(
        "TTD answered 200 with a null mutation result, so the write is not confirmed"
      );
    }
  }
  return writeOutcomeApplied();
}

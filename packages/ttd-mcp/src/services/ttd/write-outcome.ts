// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  attachWriteOutcome,
  bulkRowOutcomeOfFailure,
  refusedBeforeDispatch,
  writeOutcomeApplied,
  writeOutcomeOf,
  writeOutcomeUnknown,
} from "@cesteral/shared";
import type { BulkRowOutcome, UpstreamWriteErrorOptions, WriteOutcome } from "@cesteral/shared";

/**
 * How a failed TTD write reads for the write outcome (#422, #444), shared by
 * every TTD write tool that declares `writeOutcomeVersion`.
 * See `docs/write-outcome.md`.
 *
 * There is NO definitive-rejection set. A 4xx is `refused` only when it is in the
 * platform's own error format with a code in a set grounded in the client's
 * retry logic, `platform-facts.json` or a cited vendor doc, and none of those
 * names TTD's REST or GraphQL error codes: the client's only status logic is the
 * shared generic one (429 and 5xx are transient), `platform-facts.json` holds no
 * TTD error-code fact, and the repo cites no TTD error-format doc. So every
 * upstream 4xx is `unknown`, and the only refusals are the checks that ran before
 * any request left (`pre_dispatch`).
 *
 * TTD answers no request or trace id this client reads, so no outcome carries an
 * `operationId`.
 */
export const ttdWriteOutcomeOptions: UpstreamWriteErrorOptions = {
  definitiveRejection: () => false,
};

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
 * same rules as a whole write (an empty definitive set: `unknown`).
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

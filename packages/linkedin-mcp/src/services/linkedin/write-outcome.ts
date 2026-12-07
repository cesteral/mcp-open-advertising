// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  bulkRowOutcomeOfFailure,
  writeOutcomeApplied,
  writeOutcomeUnknown,
} from "@cesteral/shared";
import type { BulkRowOutcome, UpstreamWriteErrorOptions, WriteOutcome } from "@cesteral/shared";
import { McpError } from "@cesteral/shared";

/**
 * How a failed LinkedIn write reads for the write outcome (#422, #444). The rules
 * are written out in `docs/write-outcome.md`.
 *
 * The definitive set is one code: a 429 whose body is LinkedIn's own error
 * object with `code: "QUOTA_EXCEEDED"`.
 *
 * basis: the client re-sends a write after a 429 and after nothing else
 * (`linkedin-http-client.ts` uses the shared retry policy, which re-sends a POST
 * only on a 429, because the platform answered a 429 without running the call),
 * and platform-facts `linkedin.rate_limit_default` records that throttling
 * returns 429 QUOTA_EXCEEDED, "shape confirmed by the official
 * linkedin-api-js-client test fixture". Not in the set, so `unknown`: every other
 * 4xx (400 validation, 401, 403, 404, 409, 422), a 429 with any other body, and
 * every 5xx. Nothing the repo cites says LinkedIn decides those before running
 * any part of a request, and the client's retry logic does not treat them as
 * "not processed".
 */
export const LINKEDIN_DEFINITIVE_REJECTION_CODES: ReadonlySet<string> = new Set(["QUOTA_EXCEEDED"]);

/** `McpError.data` marker: this failure came after an earlier request of the same upload left. */
export const LINKEDIN_LATER_UPLOAD_STEP = "linkedinLaterUploadStep";

function isLinkedInDefinitiveRejection(data: Record<string, unknown>): boolean {
  return (
    data.httpStatus === 429 &&
    typeof data.linkedinCode === "string" &&
    LINKEDIN_DEFINITIVE_REJECTION_CODES.has(data.linkedinCode) &&
    data[LINKEDIN_LATER_UPLOAD_STEP] !== true
  );
}

/**
 * `UpstreamWriteErrorOptions` for a LinkedIn write. No `operationId`: the only
 * id the repo reads from an answer is `x-restli-id`, the key of the entity a
 * create made, which is not an id of the operation, and `x-li-uuid` is not read.
 */
export function linkedinWriteOutcomeOptions(): UpstreamWriteErrorOptions {
  return {
    definitiveRejection: isLinkedInDefinitiveRejection,
    platformCode: (data) => (typeof data.linkedinCode === "string" ? data.linkedinCode : undefined),
  };
}

/** The outcome of one failed row of a bulk write whose request was dispatched. */
export function linkedinRowFailureOutcome(
  error: unknown,
  dispatched = true
): Exclude<BulkRowOutcome, "applied"> {
  return bulkRowOutcomeOfFailure(error, { dispatched, upstream: linkedinWriteOutcomeOptions() });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The outcome of a PARTIAL_UPDATE or DELETE LinkedIn answered 2xx. The client
 * reads an empty body (204) as `{}` and a JSON body as itself, and treats both as
 * success; a body that is JSON but not an object (`null`, a scalar, an array) is
 * not a shape either endpoint documents, so the write is not confirmed.
 */
export function outcomeOfWriteAnswer(answer: unknown, what: string): WriteOutcome {
  return isRecord(answer)
    ? writeOutcomeApplied()
    : writeOutcomeUnknown(
        `LinkedIn answered 2xx with an unexpected body, so ${what} is not confirmed`
      );
}

/** The key LinkedIn names for something it created (`id`, from `x-restli-id` or the body). */
export function createdKey(answer: unknown): string | undefined {
  if (!isRecord(answer)) return undefined;
  const id = answer.id;
  if ((typeof id === "string" && id !== "") || typeof id === "number") return String(id);
  const urn = answer.urn;
  return typeof urn === "string" && urn !== "" ? urn : undefined;
}

/** The outcome of a create answered 2xx: confirmed only when LinkedIn names what it created. */
export function outcomeOfCreateAnswer(answer: unknown, what: string): WriteOutcome {
  return createdKey(answer) !== undefined
    ? writeOutcomeApplied()
    : writeOutcomeUnknown(
        `LinkedIn answered 2xx but named no created key (no x-restli-id and no id in the body), so ${what} is not confirmed`
      );
}

/**
 * Mark a failure of a later step of a multi-step upload: an earlier request of
 * the same upload already left and created the asset, so nothing this step
 * answers shows the upload did not happen. The marker makes the classifier read
 * it as `unknown` whatever LinkedIn said.
 */
export function markLaterUploadStep<E>(error: E): E {
  if (error instanceof McpError && error.data && typeof error.data === "object") {
    Object.assign(error.data as Record<string, unknown>, { [LINKEDIN_LATER_UPLOAD_STEP]: true });
  }
  // No data means no HTTP status to classify, so the failure is already unknown.
  return error;
}

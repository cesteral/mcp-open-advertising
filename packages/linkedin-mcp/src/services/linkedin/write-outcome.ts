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
 * The definitive-rejection set is EMPTY: no upstream 4xx is `refused`, so the
 * only refusals are `pre_dispatch` ones. Every 4xx, including a 429, is
 * `unknown`. The one candidate is a 429 with `code: "QUOTA_EXCEEDED"`:
 * platform-facts `linkedin.rate_limit_default` records it, but the ledger marks
 * that fact `unverified`, and the client's 429 re-send is the shared generic
 * retry policy, not LinkedIn-specific evidence. Once `linkedin.rate_limit_default`
 * is verified it can ground 429 `QUOTA_EXCEEDED` here (`linkedinCode` is already
 * kept on the error data by `linkedin-http-client.ts`). A wrong `refused` would
 * release a hold, so nothing is added without a cited basis.
 *
 * Checked for #493 (2026-12-10): LinkedIn's "Rate Limiting" and "Error Handling"
 * pages (learn.microsoft.com/en-us/linkedin/shared/api-guide/concepts/) document
 * a 429 with the message "Resource level throttle limit for calls to this
 * resource is reached." Neither names `QUOTA_EXCEEDED`, and neither says the
 * request was not processed. "Rate Limiting" adds that LinkedIn may "return a
 * 429 response as part of infrastructure protection". The set stays empty.
 */
export const LINKEDIN_DEFINITIVE_REJECTION_CODES: ReadonlySet<string> = new Set();

/** `McpError.data` marker: this failure came after an earlier request of the same upload left. */
export const LINKEDIN_LATER_UPLOAD_STEP = "linkedinLaterUploadStep";

/**
 * A rejection is definitive only for a code in the (empty) set, and never on a
 * later step of an upload, whose asset already exists upstream.
 */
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

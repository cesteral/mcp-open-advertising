// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  JsonRpcErrorCode,
  McpError,
  attachWriteOutcome,
  bulkRowOutcomeOfFailure,
  writeOutcomeOf,
  writeOutcomeUnknown,
} from "@cesteral/shared";
import type { BulkRowOutcome, UpstreamWriteErrorOptions } from "@cesteral/shared";

/**
 * How a failed CM360 write reads for the write outcome (#422, #444, #493),
 * shared by every CM360 write tool that declares `writeOutcomeVersion`. The
 * rules are in docs/write-outcome.md.
 *
 * dfareporting answers errors in the Google JSON error envelope that CM360's
 * own error reference documents:
 * `{ "error": { "errors": [{ "domain", "reason", "message", … }], "code": <http status>, "message" } }`.
 * Only an envelope whose `error.code` is the HTTP status and every one of whose
 * `errors[]` entries has `domain: "global"` and a `reason` in
 * {@link CM360_DEFINITIVE_REJECTION_REASONS} for that status is a refusal; every other 4xx (a proxy's plain text, an HTML
 * page, a reason outside the set, a truncated body) is `unknown`.
 *
 * dfareporting returns no request or trace id header that this package reads,
 * so no `operationId` is stated.
 */

/**
 * The (HTTP status, reason) pairs that mean CM360 examined the request and
 * rejected it, keyed `"<status>:<reason>"`.
 *
 * basis: Campaign Manager 360 API, "Standard Error Responses"
 * (https://developers.google.com/doubleclick-advertisers/core_errors). Only the
 * rows whose own description says the request failed or cannot be completed:
 * 400 `invalid` ("The request failed because it contained an invalid value"),
 * 400 `invalidParameter` ("The request failed because it contained an invalid
 * parameter"), 403 `forbidden` ("forbidden and cannot be completed"), 403
 * `userRateLimitExceeded` ("The request failed because a per-user rate limit
 * has been reached"), 404 `notFound` ("The requested operation failed because a
 * resource associated with the request could not be found"), 409 `conflict`
 * ("cannot be completed because the requested operation would have
 * conflicted") and 409 `duplicate` ("failed because it tried to create a
 * resource that already exists"). Every CM360 write is one request for one
 * resource (an insert, update, patch or delete), so a failed request applied
 * nothing.
 *
 * The page defines these reasons in the `global` error domain, so a reason
 * counts only on an entry whose `domain` is `"global"`. The same reason with
 * no domain or another domain, or a mix of domains, is not the cited row, and
 * stays `unknown` ({@link CM360_ERROR_DOMAIN}).
 *
 * Deliberately NOT in the set, so they stay `unknown`: rows whose description
 * states a condition without saying the request failed (400 `badRequest`,
 * `required`, `parseError`; 401 `authError`, `unauthorized`, `expired`,
 * `required`; 403 `insufficientPermissions`, `rateLimitExceeded`,
 * `quotaExceeded`, `dailyLimitExceeded`; 429 `rateLimitExceeded`), every 5xx
 * (`internalError`, `backendError`), and any reason this list does not name. A
 * 401 or 403 credential error is almost certainly a rejection too, but the page
 * does not say so; adding one needs a vendor statement, not an inference.
 */
export const CM360_DEFINITIVE_REJECTION_REASONS: ReadonlySet<string> = new Set([
  "400:invalid",
  "400:invalidParameter",
  "403:forbidden",
  "403:userRateLimitExceeded",
  "404:notFound",
  "409:conflict",
  "409:duplicate",
]);

/** The error domain core_errors defines the cited reasons in. */
export const CM360_ERROR_DOMAIN = "global";

/**
 * The CM360 error envelope's own fields in a raw error body, for
 * `McpError.data` (the client's `buildErrorData`). Empty unless the body is a
 * Google error object whose `error.code` is the HTTP status and whose
 * `error.errors` is a non-empty list of objects with a string `reason`. Parsed
 * from the whole body: `data.errorBody` is cut at 500 characters.
 */
export function cm360ErrorFields(
  httpStatus: number,
  rawBody: string
): { cm360Reasons?: string[]; cm360Domains?: Array<string | null>; googleCode?: number } {
  try {
    const parsed = JSON.parse(rawBody) as { error?: { code?: unknown; errors?: unknown } } | null;
    const error = parsed?.error;
    if (
      !error ||
      typeof error !== "object" ||
      error.code !== httpStatus ||
      !Array.isArray(error.errors) ||
      error.errors.length === 0
    ) {
      return {};
    }
    const reasons: string[] = [];
    // One domain per entry, `null` where it has none, so a missing domain is
    // seen rather than skipped.
    const domains: Array<string | null> = [];
    for (const entry of error.errors) {
      const fields =
        typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
      const reason = fields.reason;
      if (typeof reason !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(reason)) return {};
      reasons.push(reason);
      domains.push(typeof fields.domain === "string" ? fields.domain.slice(0, 64) : null);
    }
    return { cm360Reasons: reasons, cm360Domains: domains, googleCode: error.code };
  } catch {
    // not JSON: not the platform's envelope
  }
  return {};
}

/** Whether `data` (an upstream error's fields) is a CM360 definitive rejection. */
export function isCm360DefinitiveRejection(data: Record<string, unknown>): boolean {
  const reasons = data.cm360Reasons;
  const domains = data.cm360Domains;
  const status = data.httpStatus;
  return (
    typeof status === "number" &&
    Array.isArray(reasons) &&
    Array.isArray(domains) &&
    reasons.length > 0 &&
    domains.length === reasons.length &&
    // Every entry is the cited row: the `global` domain and a reason in the set.
    domains.every((domain) => domain === CM360_ERROR_DOMAIN) &&
    reasons.every((reason) => CM360_DEFINITIVE_REJECTION_REASONS.has(`${status}:${String(reason)}`))
  );
}

export const cm360WriteOutcomeOptions: UpstreamWriteErrorOptions = {
  definitiveRejection: isCm360DefinitiveRejection,
  platformCode: (data) =>
    Array.isArray(data.cm360Reasons) && typeof data.cm360Reasons[0] === "string"
      ? data.cm360Reasons[0]
      : undefined,
};

/**
 * The options once a multi-request write has written something (the report of
 * `cm360_submit_report` exists): no answer after that is a refusal, because
 * the write as a whole has partly happened.
 */
export const cm360AfterFirstWriteOptions: UpstreamWriteErrorOptions = {
  platformCode: cm360WriteOutcomeOptions.platformCode,
};

/** The outcome of one failed row of a bulk write, whose request was dispatched. */
export function cm360RowFailureOutcome(
  error: unknown,
  dispatched = true
): Exclude<BulkRowOutcome, "applied"> {
  return bulkRowOutcomeOfFailure(error, { dispatched, upstream: cm360WriteOutcomeOptions });
}

/** `classifyFailure` for `executeBulkConcurrent`: the outcome the row's error carries. */
export function cm360ClassifyRowFailure(error: unknown): Exclude<BulkRowOutcome, "applied"> {
  return writeOutcomeOf(error)?.state === "refused" ? "refused" : "unknown";
}

/**
 * Whether a 2xx body is the documented success of an insert, update or patch:
 * the written resource, which carries its `id`. Anything else (an empty object,
 * a bare string, an array) does not confirm the write.
 */
export function hasEntityId(entity: unknown): boolean {
  if (typeof entity !== "object" || entity === null || Array.isArray(entity)) return false;
  const id = (entity as Record<string, unknown>).id;
  return (typeof id === "string" && id.length > 0) || (typeof id === "number" && id !== 0);
}

/**
 * The error of a bulk row whose request got a 2xx that does not confirm the
 * write. It carries an `unknown` outcome so the row reads `unknown`, never
 * `applied`.
 */
export function unconfirmedRowError(what: string): McpError {
  return attachWriteOutcome(
    new McpError(
      JsonRpcErrorCode.InternalError,
      `CM360 answered 2xx without the ${what} id: the write is not confirmed`
    ),
    writeOutcomeUnknown(`CM360 answered 2xx without the ${what} id, so the write is not confirmed`)
  );
}

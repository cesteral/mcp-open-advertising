// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { sanitizeOperationId, writeOutcomeApplied, writeOutcomeUnknown } from "@cesteral/shared";
import type { UpstreamWriteErrorOptions, WriteOutcome } from "@cesteral/shared";

/**
 * How an SA360 write reads for the write outcome (#422, #444). The rules and
 * their sources are in packages/sa360-mcp/docs/write-outcome.md.
 *
 * SA360 has NO definitive-rejection set. The package carries no platform-facts
 * entry, `// basis:` comment or client logic that grounds an error code as "the
 * write did not happen" (`platform-facts.json` has `sa360.legacy_api_version`
 * and `sa360.reporting_api_is_read_only`, neither of which says anything about
 * errors), and nothing in the repo or its citations says the v2 conversion
 * endpoints are atomic: the conversion tools' own reconciliation
 * (`summarizeConversionOutcome`) was written for an HTTP 200 that rejects
 * individual rows. So every upstream 4xx is `unknown`, and the only refusals are
 * checks that ran before any request left (`pre_dispatch`). Do not add a
 * `definitiveRejection` without a citable basis next to it (owner rule 2,
 * 7 Dec 2026).
 *
 * The legacy v2 API documents no request-id response header in this repo, so an
 * outcome carries no `operationId` except a report's own id.
 */
export const SA360_WRITE_OUTCOME_OPTIONS: UpstreamWriteErrorOptions = {};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A returned conversion row counts as acknowledged unless it carries an explicit
 * failure signal: a row-level `errors` array, or a `status` other than `SUCCESS`
 * (the same reading as `summarizeConversionOutcome`).
 */
function isRowAcknowledged(row: Record<string, unknown>): boolean {
  if (Array.isArray(row.errors) && row.errors.length > 0) return false;
  const status = row.status;
  if (typeof status === "string" && status.toUpperCase() !== "SUCCESS") return false;
  return true;
}

/**
 * The outcome of a 2xx answer to a v2 `/conversion` insert or update of
 * `requested` rows. `applied` only when the answer echoes a `conversion` array
 * with one row for every row sent and no row carries an error or a non-SUCCESS
 * status. Anything else does not confirm every row: an unreadable or empty
 * body, no `conversion` array, fewer rows echoed than sent, a rejected row. A
 * rejected row inside a 2xx is not a refusal (neither a pre-dispatch check nor
 * an upstream 4xx), so it is `unknown`.
 */
export function conversionAnswerOutcome(result: unknown, requested: number): WriteOutcome {
  if (!isObject(result)) {
    return writeOutcomeUnknown("SA360 answered 2xx with no readable result");
  }
  if (!Array.isArray(result.conversion)) {
    return writeOutcomeUnknown(
      "SA360 answered 2xx without a conversion list, so the write is not confirmed"
    );
  }
  const rows = result.conversion;
  if (rows.length !== requested) {
    return writeOutcomeUnknown(
      `SA360 answered 2xx with ${rows.length} conversion row(s) for ${requested} sent, so the write is not confirmed`
    );
  }
  const unacknowledged = rows.filter((r) => !isObject(r) || !isRowAcknowledged(r)).length;
  if (unacknowledged > 0) {
    return writeOutcomeUnknown(
      `SA360 answered 2xx but ${unacknowledged} of ${requested} conversion row(s) carry an error or a status other than SUCCESS, so the write is not confirmed`
    );
  }
  return writeOutcomeApplied();
}

/**
 * The outcome of a 2xx answer to a report submission: `applied` only when the
 * answer carries the new report's id, the documented `{ id }` shape.
 */
export function reportAnswerOutcome(reportId: unknown): WriteOutcome {
  if (typeof reportId !== "string" || reportId.length === 0) {
    return writeOutcomeUnknown(
      "SA360 answered 2xx without a report id, so the submission is not confirmed"
    );
  }
  return writeOutcomeApplied(sanitizeOperationId(reportId));
}

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { bulkRowOutcomeOfFailure } from "@cesteral/shared";
import type { BulkRowOutcome } from "@cesteral/shared";
import type { UpstreamWriteErrorOptions } from "@cesteral/shared";
import { isMetaDefinitiveRejectionCode } from "./meta-graph-api-client.js";

/**
 * How a failed Graph write reads for the write outcome (#422), shared by every
 * Meta write tool that declares `writeOutcomeVersion`.
 *
 * - Only a Graph error object with a code in the documented definitive set
 *   (`isMetaDefinitiveRejectionCode`, the same set the client's retry guard
 *   uses) is a refusal. A 4xx with anything else in it is unknown: a proxy's
 *   plain-text 400, a generic code (1, 2), a code Meta documents as possible
 *   downtime (341), or one the set does not list.
 * - The Graph `fbtrace_id` of an error, or the `x-fb-trace-id` header of the
 *   write's own answer, is the operation id.
 */
export function metaWriteOutcomeOptions(sinceRecord: number): UpstreamWriteErrorOptions {
  return {
    definitiveRejection: (data) =>
      typeof data.metaCode === "number" && isMetaDefinitiveRejectionCode(data.metaCode),
    platformCode: (data) => (typeof data.metaCode === "number" ? data.metaCode : undefined),
    operationId: (data) => (typeof data.fbtraceId === "string" ? data.fbtraceId : undefined),
    operationIdHeader: "x-fb-trace-id",
    sinceRecord,
  };
}

/**
 * The outcome of one failed row of a bulk write, whose request was dispatched.
 * Rows run concurrently, so no row claims a trace-id header from the shared
 * request recorder: only the Graph error body's own id could name it, and rows
 * do not carry operation ids.
 */
export function metaRowFailureOutcome(
  error: unknown,
  dispatched = true
): Exclude<BulkRowOutcome, "applied"> {
  const {
    operationIdHeader: _header,
    sinceRecord: _since,
    ...options
  } = metaWriteOutcomeOptions(0);
  return bulkRowOutcomeOfFailure(error, { dispatched, upstream: options });
}

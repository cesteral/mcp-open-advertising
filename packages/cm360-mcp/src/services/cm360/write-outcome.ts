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
 * How a failed CM360 write reads for the write outcome (#422, #444), shared by
 * every CM360 write tool that declares `writeOutcomeVersion`. The rules are in
 * docs/write-outcome.md.
 *
 * There is NO definitive-rejection set. dfareporting answers errors in the
 * Google error envelope, but nothing in this package cites Google's error model
 * or a platform-facts entry that grounds a code as "the platform rejected the
 * write without applying it" (the one cm360 entry on quotas is `unverified`,
 * and the client's retry-after-429 policy is the shared generic one). Without
 * a grounded set `definitiveRejection` is absent, so every upstream 4xx is
 * `unknown`, and the only refusals are the checks that ran before any request
 * left (`pre_dispatch`). Add a set here only with a citation next to it.
 *
 * dfareporting returns no request or trace id header that this package reads,
 * so no `operationId` is stated.
 */
export const cm360WriteOutcomeOptions: UpstreamWriteErrorOptions = {};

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

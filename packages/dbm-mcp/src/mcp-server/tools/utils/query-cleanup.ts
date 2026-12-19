// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import type { McpTextContent } from "@cesteral/shared";
import type { QueryCleanup } from "../../../services/bid-manager/BidManagerService.js";

/**
 * The delete of the saved query a report-running tool created, as the tool
 * answers it. Absent when no query was created. A report is read, then its
 * query is deleted; when the delete fails the data is still returned, and this
 * says which query is still in the account.
 */
export const QueryCleanupSchema = z
  .object({
    queryId: z.string().describe("The saved query this call created"),
    deleted: z
      .boolean()
      .describe("false when the query could not be deleted and is still in the account"),
    error: z.string().optional().describe("Why the delete failed, when it did"),
  })
  .describe("Whether the saved query this call created was deleted after its report was read");

/**
 * Options for a report-running service call that capture the delete outcome.
 * `get()` is the outcome after the call, or undefined if no query was created.
 */
export function captureQueryCleanup(): {
  options: { onCleanup: (cleanup: QueryCleanup) => void };
  get: () => QueryCleanup | undefined;
} {
  let captured: QueryCleanup | undefined;
  return {
    options: {
      onCleanup: (cleanup) => {
        captured = cleanup;
      },
    },
    get: () => captured,
  };
}

/** A line for the text answer when a query was left behind; empty when it was deleted. */
export function queryCleanupNotice(cleanup: QueryCleanup | undefined): string {
  return !cleanup || cleanup.deleted
    ? ""
    : `\n\nWARNING: the saved query ${cleanup.queryId} was created for this call and could not be deleted, so it is still in the Bid Manager account (${cleanup.error ?? "unknown error"}).`;
}

/** Wrap a response formatter so a failed query delete is shown in the text answer. */
export function withQueryCleanupNotice<TResult extends { cleanup?: QueryCleanup }, TInput>(
  formatter: (result: TResult, input: TInput) => McpTextContent[]
): (result: TResult, input: TInput) => McpTextContent[] {
  return (result, input) => {
    const blocks = formatter(result, input);
    const notice = queryCleanupNotice(result.cleanup);
    if (!notice) return blocks;
    return [...blocks, { type: "text" as const, text: notice.trim() }];
  };
}

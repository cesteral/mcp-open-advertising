// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  bulkRowOutcomeOfFailure,
  writeOutcomeApplied,
  writeOutcomeUnknown,
} from "@cesteral/shared";
import type { BulkRowOutcome, UpstreamWriteErrorOptions, WriteOutcome } from "@cesteral/shared";

/**
 * How a failed TikTok write reads for the write outcome (#422, #444). The rules
 * are written out in `docs/write-outcome.md`.
 *
 * TikTok answers most errors as HTTP 200 with a non-zero `code` in its
 * `{ code, message, data, request_id }` envelope. The write outcome schema
 * states a refusal's upstream evidence as a 4xx (`httpStatus` 400-499), and the
 * shared classifier reads an answer below 400 as "did not confirm the write", so
 * every envelope error answered with HTTP 200 is `unknown`. Only an answer with a
 * real 4xx status, whose body is TikTok's own envelope (the client copies its
 * `code` to `tiktokCode`), can be a refusal, and only for a code in this set.
 */

/**
 * The codes that settle that TikTok did not process the request. Each is named in
 * the vendor's own table (the official SDK's `tiktok_code.py`
 * `NumericErrorCodes`), which the client already cites for its error mapping
 * (`tiktok-http-client.ts`):
 *
 * - 40100 REQUEST_TOO_FREQUENT and 40132 REQUEST_FREQUENCY_LIMITED: throttling.
 *   The client's own retry logic re-sends a write after them (RATE_LIMIT_CODES),
 *   which is only safe because the platform rejected the call without running
 *   it, and platform-facts `tiktok.rate_limit_default` names them as the
 *   throttle codes.
 * - 40102 ACCESS_TOKEN_EXPIRE, 40104 EMPTY_ACCESS_TOKEN and 40105
 *   INVALID_ACCESS_TOKEN: the request carried no usable credential, so it was not
 *   authenticated and cannot have run (the client's AUTH_ERROR_CODES).
 *
 * basis: the codes above, as the client already groups them. Not in the set, so
 * `unknown`: the invalid-parameter codes (40000, 40002), the permission codes
 * (40001, 40003, 40130) and the advertiser codes (40013, 40300, 40301). Their
 * names say the request was invalid or not allowed, but nothing the repo cites
 * says TikTok decides that before it runs any part of a multi-entity request.
 */
export const TIKTOK_DEFINITIVE_REJECTION_CODES: ReadonlySet<number> = new Set([
  40100, 40132, 40102, 40104, 40105,
]);

export function isTikTokDefinitiveRejectionCode(code: unknown): boolean {
  return typeof code === "number" && TIKTOK_DEFINITIVE_REJECTION_CODES.has(code);
}

/** `UpstreamWriteErrorOptions` for a TikTok write whose request left after `sinceRecord`. */
export function tiktokWriteOutcomeOptions(sinceRecord = 0): UpstreamWriteErrorOptions {
  return {
    definitiveRejection: (data) => isTikTokDefinitiveRejectionCode(data.tiktokCode),
    platformCode: (data) => (typeof data.tiktokCode === "number" ? data.tiktokCode : undefined),
    operationId: (data) =>
      typeof data.tiktokRequestId === "string" ? data.tiktokRequestId : undefined,
    sinceRecord,
  };
}

/**
 * The outcome of one failed row of a bulk write whose request was dispatched
 * (`dispatched: false`: nothing was sent, so the row is refused).
 */
export function tiktokRowFailureOutcome(
  error: unknown,
  dispatched = true
): Exclude<BulkRowOutcome, "applied"> {
  return bulkRowOutcomeOfFailure(error, { dispatched, upstream: tiktokWriteOutcomeOptions(0) });
}

/** The id TikTok names for something it created, in any of the shapes its create endpoints use. */
export function createdEntityId(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const record = data as Record<string, unknown>;
  for (const key of [
    "campaign_id",
    "adgroup_id",
    "ad_id",
    "smart_plus_ad_id",
    "creative_id",
    "id",
  ]) {
    const value = record[key];
    if ((typeof value === "string" && value !== "") || typeof value === "number") {
      return String(value);
    }
  }
  for (const key of ["ad_ids", "smart_plus_ad_ids", "creative_ids"]) {
    const value = record[key];
    if (Array.isArray(value) && value.length > 0 && value[0] !== null && value[0] !== "") {
      return String(value[0]);
    }
  }
  return undefined;
}

/**
 * The outcome of a write TikTok answered with the success envelope (`code: 0`),
 * for an endpoint that returns no id of what it wrote (an update, a status
 * change, a report task). The client treats `code: 0` as success and unwraps
 * `data`; the answer confirms the write only when `data` is an object. Anything
 * else (no `data`, `null`, a scalar) is a 2xx that does not show the write, so
 * `unknown`. `operationId` is not on a success: the client drops the envelope's
 * `request_id` when it unwraps `data`.
 */
export function outcomeOfSuccessData(data: unknown, what: string): WriteOutcome {
  return typeof data === "object" && data !== null
    ? writeOutcomeApplied()
    : writeOutcomeUnknown(
        `TikTok answered code 0 without a data object, so ${what} is not confirmed`
      );
}

/**
 * The outcome of a create answered with the success envelope: it confirms the
 * write only when `data` names what it created (`createdEntityId`).
 */
export function outcomeOfCreateData(data: unknown, what: string): WriteOutcome {
  return createdEntityId(data) !== undefined
    ? writeOutcomeApplied()
    : writeOutcomeUnknown(
        `TikTok answered code 0 but named no created id, so ${what} is not confirmed`
      );
}

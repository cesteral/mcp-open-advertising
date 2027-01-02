// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  bulkRowOutcomeOfFailure,
  writeOutcomeApplied,
  writeOutcomeUnknown,
} from "@cesteral/shared";
import type { BulkRowOutcome, UpstreamWriteErrorOptions, WriteOutcome } from "@cesteral/shared";

/**
 * How a failed TikTok write reads for the write outcome (#422, #444, #493). The
 * rules are written out in `docs/write-outcome.md`.
 *
 * TikTok answers most errors as HTTP 200 with a non-zero `code` in its
 * `{ code, message, data, request_id }` envelope; the client copies the code to
 * `tiktokCode`. TikTok's "Return codes" appendix says the return code, not the
 * HTTP status, decides whether a call succeeded ("a response with an HTTP status
 * code of 200 along with the return code 40002 indicates an unsuccessful call").
 * A real 4xx whose code is in TIKTOK_DEFINITIVE_REJECTION_CODES is a refusal
 * with `upstream_rejection` evidence. A 200 envelope is a refusal, with
 * `upstream_envelope_rejection` evidence (contract-schema 2.8.0), only for the
 * narrower TIKTOK_ENVELOPE_REJECTION_CODES: the four documented throttle codes.
 * Any other code stays `unknown`.
 */

/**
 * The codes that settle that TikTok did not process the request. Each is named in
 * the vendor's own table (the official SDK's `tiktok_code.py`
 * `NumericErrorCodes`), which the client already cites for its error mapping
 * (`tiktok-http-client.ts`), and described in TikTok's "Return codes" appendix
 * under "Return codes for unsuccessful calls".
 *
 * basis: TikTok API for Business, "Return codes" (Marketing API v1.3 appendix,
 * https://business-api.tiktok.com/portal/docs?id=1737172488964097) and "Rate
 * limits" (https://business-api.tiktok.com/portal/docs?id=1740029171730433),
 * read 2026-12-10, re-read 2026-12-17 (#506):
 *
 * - 40100 REQUEST_TOO_FREQUENT ("Rate limit or quota related"): "your request is
 *   throttled"; the Rate limits page: the server returns 40100, "which means your
 *   request was throttled".
 * - 40016 BIZ_FC_ERROR ("Rate limit or quota related"): the same text as 40100,
 *   the app-level endpoint limit was reached, "thus your request is throttled".
 * - 40133 ("Rate limit or quota related"): the advertiser-level endpoint limit was
 *   reached, "thus your request is throttled"; its example message says the
 *   "request is temporarily restricted". Named in the appendix only, not in the
 *   SDK's table.
 * - 40132 REQUEST_FREQUENCY_LIMITED ("Rate limit or quota related"): the request
 *   "has been denied" under a QPS limit on a field value.
 * - 40102 ACCESS_TOKEN_EXPIRE, 40104 EMPTY_ACCESS_TOKEN, 40105
 *   INVALID_ACCESS_TOKEN ("Authentication related"): the access token has
 *   expired, is empty, or is invalid; "use a valid access token and try again".
 *   The call carried no usable credential, so it was not authenticated and had
 *   no account to act on (the client's AUTH_ERROR_CODES).
 *
 * Not in the set, so
 * `unknown`: the invalid-parameter codes (40000, 40002), the permission codes
 * (40001, 40003, 40130) and the advertiser codes (40013, 40300, 40301). Their
 * names say the request was invalid or not allowed, but nothing the repo cites
 * says TikTok decides that before it runs any part of a multi-entity request.
 */
export const TIKTOK_DEFINITIVE_REJECTION_CODES: ReadonlySet<number> = new Set([
  40016, 40100, 40132, 40133, 40102, 40104, 40105,
]);

export function isTikTokDefinitiveRejectionCode(code: unknown): boolean {
  return typeof code === "number" && TIKTOK_DEFINITIVE_REJECTION_CODES.has(code);
}

/**
 * The codes refused when TikTok answers them as HTTP 200 (#493, #506): only the
 * documented throttle codes, 40016, 40100, 40132 and 40133 (basis above:
 * TikTok's "Rate limits" page and the "Rate limit or quota related" return codes
 * say the request was throttled or denied, i.e. not served). They are the
 * client's TIKTOK_RATE_LIMIT_CODES, which must stay in step (`write-outcome.test.ts`).
 *
 * The access-token codes 40102, 40104 and 40105 are deliberately NOT here, so a
 * 200 envelope carrying one is `unknown`. The docs class them as unsuccessful
 * calls but do not show that the endpoint rejected the whole write; they stay
 * `unknown` on this path until there is evidence that it did (owner decision on
 * #508). On a real 4xx they keep the #444 basis above.
 */
export const TIKTOK_ENVELOPE_REJECTION_CODES: ReadonlySet<number> = new Set([
  40016, 40100, 40132, 40133,
]);

export function isTikTokEnvelopeRejectionCode(code: unknown): boolean {
  return typeof code === "number" && TIKTOK_ENVELOPE_REJECTION_CODES.has(code);
}

/** `UpstreamWriteErrorOptions` for a TikTok write whose request left after `sinceRecord`. */
export function tiktokWriteOutcomeOptions(sinceRecord = 0): UpstreamWriteErrorOptions {
  return {
    definitiveRejection: (data) => isTikTokDefinitiveRejectionCode(data.tiktokCode),
    // The client sets `tiktokCode` only from TikTok's own envelope, so a 2xx with
    // one of these codes is TikTok's rejection, not a proxy's. Throttle codes only.
    envelopeRejection: (data) => isTikTokEnvelopeRejectionCode(data.tiktokCode),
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
  // A row's failing request is its write or a read before it, never one after,
  // so a local refusal's `notDispatched` marker is the row's own (#503).
  return bulkRowOutcomeOfFailure(error, {
    dispatched,
    upstream: { ...tiktokWriteOutcomeOptions(0), trustNotDispatched: true },
  });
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
 * The entities a `code: 0` answer names in `data.error_list`, with what TikTok
 * says of each. The Smart+ campaign and ad group status endpoints answer this
 * way (`yml_files/smart_plus_{campaign,adgroup}_status_update.yml`).
 */
export function namedErrors(data: unknown): Map<string, string> {
  const list = (data as { error_list?: unknown } | null | undefined)?.error_list;
  const named = new Map<string, string>();
  for (const entry of Array.isArray(list) ? list : []) {
    const { campaign_id, adgroup_id, error_message } = (entry ?? {}) as Record<string, unknown>;
    named.set(String(campaign_id ?? adgroup_id ?? ""), String(error_message ?? "no reason given"));
  }
  return named;
}

/**
 * The outcome of a write TikTok answered with the success envelope (`code: 0`),
 * for an endpoint that returns no id of what it wrote (an update, a status
 * change, a report task). The client treats `code: 0` as success and unwraps
 * `data`; the answer confirms the write only when `data` is an object. Anything
 * else (no `data`, `null`, a scalar) is a 2xx that does not show the write, so
 * `unknown`, and so is an object that lists an error (`namedErrors`): nothing
 * published says the entity was left as it was. `operationId` is not on a success: the client drops the envelope's
 * `request_id` when it unwraps `data`.
 */
export function outcomeOfSuccessData(data: unknown, what: string): WriteOutcome {
  const [error] = namedErrors(data).values();
  if (error !== undefined) {
    return writeOutcomeUnknown(`TikTok answered code 0 with an error for ${what}: ${error}`);
  }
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

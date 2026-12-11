// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
import type { McpErrorData } from "@cesteral/shared";

/**
 * Typed errors for the two ways TikTok refuses a caller who holds a valid
 * access token but may not make the call (#502). A TikTok token acts as the
 * user who authorized it, so the fix is never in the request: a person has to
 * change a role or an app's permissions. Neither is retried.
 *
 * basis: TikTok API for Business, "Marketing API Authorization FAQs", "Common
 * error messages" (https://business-api.tiktok.com/portal/docs/marketing-api-authorization-faqs/v1.3),
 * read 2026-12-10:
 *
 * - "You don't have permission to operate advertiser xxxx" / "Insufficient
 *   advertiser permission: Please ask the BC admin with resource permission to
 *   grant access to the advertisers (adv_id:xxxx)." Cause: the user who
 *   authorized the access token does not have access to the ad account in
 *   Business Center. Solution: the BC admin adds the permission, or a user who
 *   has access authorizes instead. TikTok answers it with code 40001
 *   PERMISSION_ERROR; a live test on 2026-12-09 saw 40001 "No permission to
 *   operate advertiser" for a user with the Analyst role on write-path calls
 *   that succeeded for a user with a higher role.
 * - "Advertiser does not grant you the permission for xxx", where xxx is an
 *   endpoint. Cause: when the advertiser authorized the app, the app did not
 *   hold the permission (scope) for that endpoint. Solution: select the
 *   permission for the app and get the advertiser's authorization again.
 *
 * Codes: the official SDK's table (`tiktok_code.py`, `NumericErrorCodes`) names
 * 40001 PERMISSION_ERROR and 40130 SCOPE_NOT_AUTHORIZED. TikTok's "Return
 * codes" appendix (https://business-api.tiktok.com/portal/docs?id=1737172488964097)
 * describes 40001 as "No permission to perform the related operation", which
 * also covers other permissions (its example is a catalog), and does not list
 * 40130. So 40001 is typed only when its message is one of the FAQ's, and
 * 40130 is always the scope error.
 */

export const TIKTOK_AUTHORIZATION_FAQ_URL =
  "https://business-api.tiktok.com/portal/docs/marketing-api-authorization-faqs/v1.3";

/** 40001 PERMISSION_ERROR. */
const PERMISSION_ERROR_CODE = 40001;
/** 40130 SCOPE_NOT_AUTHORIZED. */
const SCOPE_NOT_AUTHORIZED_CODE = 40130;

/** The FAQ's messages for a user who may not operate the advertiser. */
const ADVERTISER_ROLE_MESSAGE =
  /permission to operate advertiser|insufficient advertiser permission/i;
/** The FAQ's message for an endpoint the app's scope does not cover. */
const APP_SCOPE_MESSAGE = /does not grant you the permission/i;

export type TikTokAccessErrorType = "advertiser_role_insufficient" | "app_scope_not_granted";

/**
 * Which access error a TikTok code and message are, or `undefined` for any
 * other error. The message decides only within 40001, which TikTok also uses
 * for permissions that have nothing to do with the advertiser.
 */
export function classifyTikTokAccessError(
  code: unknown,
  message: unknown
): TikTokAccessErrorType | undefined {
  if (code === SCOPE_NOT_AUTHORIZED_CODE) return "app_scope_not_granted";
  if (code !== PERMISSION_ERROR_CODE || typeof message !== "string") return undefined;
  if (APP_SCOPE_MESSAGE.test(message)) return "app_scope_not_granted";
  if (ADVERTISER_ROLE_MESSAGE.test(message)) return "advertiser_role_insufficient";
  return undefined;
}

const NOT_RETRIED = "Retrying the same call will not help.";

/** What the caller does about each access error, in plain words. */
export const TIKTOK_ACCESS_ERROR_NEXT_ACTION: Readonly<Record<TikTokAccessErrorType, string>> = {
  advertiser_role_insufficient:
    "The user who authorized this TikTok access token does not have a high enough role on this advertiser. " +
    "Ask a TikTok Business Center admin to give that user a role that may manage the ad account, " +
    "or have the advertiser authorized again by a user who already has that role. " +
    `${NOT_RETRIED} If the advertiser_id itself may be wrong, check it with tiktok_list_advertisers. ` +
    `See TikTok's authorization FAQ: ${TIKTOK_AUTHORIZATION_FAQ_URL}`,
  app_scope_not_granted:
    "The TikTok app was not granted the permission (scope) this endpoint needs when the advertiser authorized it. " +
    "Add that permission to the app's scopes in TikTok's developer portal, then have the advertiser authorize the app again, " +
    `so the new access token carries it. ${NOT_RETRIED} ` +
    `See TikTok's authorization FAQ: ${TIKTOK_AUTHORIZATION_FAQ_URL}`,
};

const SUMMARY: Readonly<Record<TikTokAccessErrorType, string>> = {
  advertiser_role_insufficient:
    "TikTok refused the call: the authorizing user's role on this advertiser is too low",
  app_scope_not_granted:
    "TikTok refused the call: the app's scope does not cover this endpoint; re-authorize with that scope",
};

/** The data every access error carries, beside the envelope's own fields. */
export function tiktokAccessErrorData(type: TikTokAccessErrorType): McpErrorData {
  return {
    tiktokErrorType: type,
    retryable: false,
    nextAction: TIKTOK_ACCESS_ERROR_NEXT_ACTION[type],
    docsUrl: TIKTOK_AUTHORIZATION_FAQ_URL,
  };
}

/**
 * The message of an access error: the plain cause, then TikTok's own message
 * and code. TikTok's message names only what the caller sent (the advertiser
 * id, or the endpoint).
 */
export function tiktokAccessErrorMessage(
  type: TikTokAccessErrorType,
  code: number,
  tiktokMessage: string | undefined
): string {
  const upstream = tiktokMessage ? `: "${tiktokMessage}"` : "";
  return `${SUMMARY[type]} (TikTok code ${code}${upstream})`;
}

/** Base of the typed access errors: always Forbidden, never retried. */
export abstract class TikTokAccessError extends McpError {
  abstract readonly tiktokErrorType: TikTokAccessErrorType;
}

/** 40001 "No permission to operate advertiser": the authorizing user's role is too low. */
export class TikTokAdvertiserRoleError extends TikTokAccessError {
  readonly tiktokErrorType = "advertiser_role_insufficient" as const;

  constructor(message: string, data: McpErrorData) {
    super(JsonRpcErrorCode.Forbidden, message, data);
    this.name = "TikTokAdvertiserRoleError";
  }
}

/** 40130, or 40001 "Advertiser does not grant you the permission for …": the app lacks the scope. */
export class TikTokAppScopeError extends TikTokAccessError {
  readonly tiktokErrorType = "app_scope_not_granted" as const;

  constructor(message: string, data: McpErrorData) {
    super(JsonRpcErrorCode.Forbidden, message, data);
    this.name = "TikTokAppScopeError";
  }
}

/**
 * The typed error for a TikTok envelope `{ code, message, request_id }`, or
 * `undefined` when it is not an access error. `envelopeData` is the client's
 * own envelope fields (`httpStatus`, `tiktokCode`, `tiktokRequestId`).
 */
export function tiktokAccessErrorFromEnvelope(
  code: number,
  message: string | undefined,
  envelopeData: McpErrorData
): TikTokAccessError | undefined {
  const type = classifyTikTokAccessError(code, message);
  if (type === undefined) return undefined;
  const text = tiktokAccessErrorMessage(type, code, message);
  const data = { ...envelopeData, ...tiktokAccessErrorData(type) };
  return type === "advertiser_role_insufficient"
    ? new TikTokAdvertiserRoleError(text, data)
    : new TikTokAppScopeError(text, data);
}

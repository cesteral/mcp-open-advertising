// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Microsoft Ads pins one account per session: the `CustomerAccountId` header is
 * sent on every upstream request. A tool's own `accountId` argument (or an
 * `AccountId` in a free-form payload) is sent in the request body and would
 * otherwise name a different account than the header, so the two are compared
 * before anything is sent. A mismatch is refused as `InvalidParams` (a refusal:
 * nothing was sent).
 */

import { assertAccountScope } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";
import { resolveSessionServices } from "./resolve-session.js";

/** Refuse a tool's `accountId` argument that differs from the session's account. */
export function assertMsAdsAccountScope(
  sdkContext: SdkContext | undefined,
  declared: string | undefined,
  paramName = "accountId"
): void {
  const { boundAccountId } = resolveSessionServices(sdkContext);
  assertAccountScope(
    declared === undefined ? undefined : String(declared),
    boundAccountId,
    paramName
  );
}

/**
 * Refuse an account id carried in a free-form payload (`data`,
 * `additionalParams`): a top-level `AccountId` / `accountId`, and the same key
 * on each item of a one-level array of items.
 */
export function assertMsAdsPayloadAccountScope(
  sdkContext: SdkContext | undefined,
  payload: Record<string, unknown> | undefined,
  paramName: string
): void {
  // Always resolve, so the allowlist and a missing session apply to every call.
  assertMsAdsAccountScope(sdkContext, undefined, paramName);
  if (!payload) return;
  const visit = (obj: Record<string, unknown>, path: string): void => {
    for (const key of ["AccountId", "accountId"]) {
      const value = obj[key];
      if (value !== undefined && value !== null) {
        assertMsAdsAccountScope(sdkContext, String(value), `${path}.${key}`);
      }
    }
  };
  visit(payload, paramName);
  for (const [key, value] of Object.entries(payload)) {
    if (!Array.isArray(value)) continue;
    value.forEach((item, i) => {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        visit(item as Record<string, unknown>, `${paramName}.${key}[${i}]`);
      }
    });
  }
}

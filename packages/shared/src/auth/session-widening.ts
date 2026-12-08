// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Which changed token a held session may take (#246, SEP-2350 step-up).
 *
 * A client answered 403 `insufficient_scope` re-authorizes and retries on the
 * same session, with a token whose credential fingerprint differs because its
 * scopes do. That one change is accepted: the same principal, and nothing taken
 * away. Anything that removes a permission still fails reuse, so a narrowed
 * token cannot keep riding the broader permissions the session holds (security
 * review H-4).
 */

import type { AuthInfo, AuthResult, SessionAuthContext } from "./auth-strategy.js";
import { scopeEnforcementApplies, scopeSatisfies } from "./tool-scopes.js";

/** The modes whose scopes and advertiser claims this server interprets. */
const WIDENABLE_AUTH_TYPES: ReadonlySet<string> = new Set(["jwt", "oauth"]);

function keepsScopes(previous: AuthInfo, next: AuthInfo): boolean {
  // Unrestricted (a `jwt` token with no scope claim) holds everything, so only
  // another unrestricted token keeps it.
  if (!scopeEnforcementApplies(next)) return true;
  if (!scopeEnforcementApplies(previous)) return false;
  const granted = next.scopes ?? [];
  return (previous.scopes ?? []).every((scope) => scopeSatisfies(granted, scope));
}

/** Undefined means unrestricted; anything else that is not a list is refused. */
function keepsAdvertisers(previous: unknown, next: unknown): boolean {
  if (next === undefined) return true;
  if (!Array.isArray(previous) || !Array.isArray(next)) return false;
  return previous.every((id) => next.includes(id));
}

/**
 * True when `next`, a fully verified credential, belongs to the principal that
 * `previous` describes and grants every permission `previous` grants. The issuer
 * needs no comparison here: each verifier accepts exactly one configured issuer.
 */
export function keepsSessionAuthorization(previous: SessionAuthContext, next: AuthResult): boolean {
  const before = previous.authInfo;
  const after = next.authInfo;
  return (
    WIDENABLE_AUTH_TYPES.has(before.authType) &&
    after.authType === before.authType &&
    before.subject !== undefined &&
    after.subject === before.subject &&
    after.clientId === before.clientId &&
    keepsScopes(before, after) &&
    keepsAdvertisers(previous.allowedAdvertisers, next.allowedAdvertisers) &&
    // A session's services were built for its account, or for none (#447):
    // gaining or losing one is a new session, never a rebind.
    Boolean(previous.accountUnbound) === Boolean(next.accountUnbound)
  );
}

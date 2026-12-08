// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { createHash } from "crypto";

/**
 * Build a 32-char hex fingerprint from one or more credential parts.
 *
 * Each part is trimmed before hashing and joined with `:` so a single string
 * and a multi-part credential never collide. Used by every auth adapter for
 * session-binding fingerprints — keep the implementation in one place so any
 * change (algorithm, length, separator) lands everywhere at once.
 */
export function fingerprintCredentials(...parts: string[]): string {
  return createHash("sha256")
    .update(parts.map((p) => p.trim()).join(":"))
    .digest("hex")
    .substring(0, 32);
}

/** The secret-bearing parts of an app-credential (refresh or token-exchange) flow. */
export interface AppCredentialParts {
  /** Public app / client id. Not a secret: it appears in OAuth URLs. */
  appId: string;
  /** App / client secret. */
  appSecret: string;
  /** The user's grant: a refresh token, or Meta's user token for the exchange. */
  userGrant: string;
}

/**
 * Fingerprint an app-credential flow for session and principal binding.
 *
 * The fingerprint is the only thing that keys a 2026-07-28 principal, and
 * between full verifications (the five-minute revalidation age) it is the only
 * check a reused principal gets. It must therefore cover every secret the
 * caller presents, never just the public app id: an id-only fingerprint lets
 * any caller who knows the app id (and the account) ride the services of the
 * user who last authenticated through that app. Same rule as
 * `getCredentialFingerprint` for Google OAuth2 credentials.
 *
 * The `app-credentials` tag keeps it apart from a static-token fingerprint
 * built from the same strings.
 */
export function fingerprintAppCredentials(
  credentials: AppCredentialParts,
  ...scope: string[]
): string {
  return fingerprintCredentials(
    "app-credentials",
    credentials.appId,
    credentials.appSecret,
    credentials.userGrant,
    ...scope
  );
}

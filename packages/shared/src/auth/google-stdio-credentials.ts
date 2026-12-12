// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { OAuth2RefreshCredentials } from "./google-auth.js";

/** Env-var names a Google server reads its stdio credentials from. Used only to word errors. */
export interface GoogleStdioCredentialVars {
  /** Product label used in error text, e.g. "DV360". */
  label: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  serviceAccountFile: string;
  serviceAccountJson: string;
}

/** The values read from those variables. */
export interface GoogleStdioCredentialValues {
  clientId?: string | undefined;
  clientSecret?: string | undefined;
  refreshToken?: string | undefined;
  serviceAccountFile?: string | undefined;
  serviceAccountJson?: string | undefined;
}

export type GoogleStdioCredentialSelection =
  | { kind: "none" }
  | { kind: "oauth2"; credentials: OAuth2RefreshCredentials }
  | { kind: "service_account"; source: "file"; file: string }
  | { kind: "service_account"; source: "json"; base64Json: string };

/**
 * Choose the stdio credential kind for a Google server. Pure: reads no files
 * and never puts a secret value in an error.
 *
 * - all three OAuth values set: OAuth2 user credentials
 * - some of them set: throws, naming the missing variables
 * - none set: the service account (file first, then base64 JSON), or "none"
 * - OAuth and service account both set: throws (no silent precedence)
 */
export function selectGoogleStdioCredentials(
  vars: GoogleStdioCredentialVars,
  values: GoogleStdioCredentialValues
): GoogleStdioCredentialSelection {
  const oauth = [
    [vars.clientId, values.clientId],
    [vars.clientSecret, values.clientSecret],
    [vars.refreshToken, values.refreshToken],
  ] as const;
  const missing = oauth.filter(([, v]) => !v).map(([name]) => name);
  const hasServiceAccount = Boolean(values.serviceAccountFile || values.serviceAccountJson);
  const oauthNames = `${vars.clientId}, ${vars.clientSecret}, ${vars.refreshToken}`;

  if (missing.length > 0 && missing.length < oauth.length) {
    throw new Error(
      `Incomplete ${vars.label} OAuth credentials: set all of ${vars.clientId}, ${vars.clientSecret} and ${vars.refreshToken}, or none. Missing: ${missing.join(", ")}`
    );
  }

  if (missing.length === 0) {
    if (hasServiceAccount) {
      throw new Error(
        `Both ${vars.label} OAuth credentials (${oauthNames}) and a service account (${vars.serviceAccountFile} or ${vars.serviceAccountJson}) are set. Set one kind only.`
      );
    }
    return {
      kind: "oauth2",
      credentials: {
        type: "oauth2",
        clientId: values.clientId!,
        clientSecret: values.clientSecret!,
        refreshToken: values.refreshToken!,
      },
    };
  }

  if (values.serviceAccountFile) {
    return { kind: "service_account", source: "file", file: values.serviceAccountFile };
  }
  if (values.serviceAccountJson) {
    return { kind: "service_account", source: "json", base64Json: values.serviceAccountJson };
  }
  return { kind: "none" };
}

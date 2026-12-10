// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { OAuth2RefreshCredentials } from "@cesteral/shared";

export const DV360_SCOPE = "https://www.googleapis.com/auth/display-video";

export interface StdioCredentialConfig {
  dv360ServiceAccountFile?: string | undefined;
  dv360ServiceAccountJson?: string | undefined;
  dv360ClientId?: string | undefined;
  dv360ClientSecret?: string | undefined;
  dv360RefreshToken?: string | undefined;
}

export type StdioCredentialSelection =
  | { kind: "none" }
  | { kind: "oauth2"; credentials: OAuth2RefreshCredentials }
  | { kind: "service_account"; source: "file"; file: string }
  | { kind: "service_account"; source: "json"; base64Json: string };

/**
 * Choose the stdio credential kind from config. Pure: reads no files and
 * never includes a secret value in an error.
 *
 * - all three OAuth vars set: OAuth2 user credentials
 * - some of them set: throws, naming the missing variables
 * - none set: the service account (file first, then base64 JSON), or "none"
 * - OAuth and service account both set: throws (no silent precedence)
 */
export function selectStdioCredentials(config: StdioCredentialConfig): StdioCredentialSelection {
  const oauth = [
    ["DV360_CLIENT_ID", config.dv360ClientId],
    ["DV360_CLIENT_SECRET", config.dv360ClientSecret],
    ["DV360_REFRESH_TOKEN", config.dv360RefreshToken],
  ] as const;
  const missing = oauth.filter(([, v]) => !v).map(([name]) => name);
  const hasServiceAccount = Boolean(
    config.dv360ServiceAccountFile || config.dv360ServiceAccountJson
  );

  if (missing.length > 0 && missing.length < oauth.length) {
    throw new Error(
      `Incomplete DV360 OAuth credentials: set all of DV360_CLIENT_ID, DV360_CLIENT_SECRET and DV360_REFRESH_TOKEN, or none. Missing: ${missing.join(", ")}`
    );
  }

  if (missing.length === 0) {
    if (hasServiceAccount) {
      throw new Error(
        "Both DV360 OAuth credentials (DV360_CLIENT_ID, DV360_CLIENT_SECRET, DV360_REFRESH_TOKEN) and a service account (DV360_SERVICE_ACCOUNT_FILE or DV360_SERVICE_ACCOUNT_JSON) are set. Set one kind only."
      );
    }
    return {
      kind: "oauth2",
      credentials: {
        type: "oauth2",
        clientId: config.dv360ClientId!,
        clientSecret: config.dv360ClientSecret!,
        refreshToken: config.dv360RefreshToken!,
      },
    };
  }

  if (config.dv360ServiceAccountFile) {
    return { kind: "service_account", source: "file", file: config.dv360ServiceAccountFile };
  }
  if (config.dv360ServiceAccountJson) {
    return { kind: "service_account", source: "json", base64Json: config.dv360ServiceAccountJson };
  }
  return { kind: "none" };
}

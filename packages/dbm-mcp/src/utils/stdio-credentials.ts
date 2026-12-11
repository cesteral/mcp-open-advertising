// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { OAuth2RefreshCredentials } from "@cesteral/shared";

export const DBM_SCOPE = "https://www.googleapis.com/auth/doubleclickbidmanager";

/** DV360 API scope, used only to list partners and advertisers (dbm_list_partners, dbm_list_advertisers). */
export const DISPLAY_VIDEO_SCOPE = "https://www.googleapis.com/auth/display-video";

/**
 * Every scope dbm-mcp asks for. A refresh token issued for Bid Manager alone
 * still works for every report tool (the refresh request names no scope); only
 * the two listing tools then refuse, with a hint to re-authorize.
 */
export const DBM_SCOPES: readonly string[] = [DBM_SCOPE, DISPLAY_VIDEO_SCOPE];

export interface StdioCredentialConfig {
  serviceAccountFile?: string | undefined;
  serviceAccountJson?: string | undefined;
  dbmClientId?: string | undefined;
  dbmClientSecret?: string | undefined;
  dbmRefreshToken?: string | undefined;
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
    ["DBM_CLIENT_ID", config.dbmClientId],
    ["DBM_CLIENT_SECRET", config.dbmClientSecret],
    ["DBM_REFRESH_TOKEN", config.dbmRefreshToken],
  ] as const;
  const missing = oauth.filter(([, v]) => !v).map(([name]) => name);
  const hasServiceAccount = Boolean(config.serviceAccountFile || config.serviceAccountJson);

  if (missing.length > 0 && missing.length < oauth.length) {
    throw new Error(
      `Incomplete DBM OAuth credentials: set all of DBM_CLIENT_ID, DBM_CLIENT_SECRET and DBM_REFRESH_TOKEN, or none. Missing: ${missing.join(", ")}`
    );
  }

  if (missing.length === 0) {
    if (hasServiceAccount) {
      throw new Error(
        "Both DBM OAuth credentials (DBM_CLIENT_ID, DBM_CLIENT_SECRET, DBM_REFRESH_TOKEN) and a service account (SERVICE_ACCOUNT_FILE or SERVICE_ACCOUNT_JSON) are set. Set one kind only."
      );
    }
    return {
      kind: "oauth2",
      credentials: {
        type: "oauth2",
        clientId: config.dbmClientId!,
        clientSecret: config.dbmClientSecret!,
        refreshToken: config.dbmRefreshToken!,
      },
    };
  }

  if (config.serviceAccountFile) {
    return { kind: "service_account", source: "file", file: config.serviceAccountFile };
  }
  if (config.serviceAccountJson) {
    return { kind: "service_account", source: "json", base64Json: config.serviceAccountJson };
  }
  return { kind: "none" };
}

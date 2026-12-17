// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  selectGoogleStdioCredentials,
  type GoogleStdioCredentialSelection,
} from "@cesteral/shared";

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

export type StdioCredentialSelection = GoogleStdioCredentialSelection;

/** Choose the stdio credential kind from config; see `selectGoogleStdioCredentials` for the rules. */
export function selectStdioCredentials(config: StdioCredentialConfig): StdioCredentialSelection {
  return selectGoogleStdioCredentials(
    {
      label: "DBM",
      clientId: "DBM_CLIENT_ID",
      clientSecret: "DBM_CLIENT_SECRET",
      refreshToken: "DBM_REFRESH_TOKEN",
      serviceAccountFile: "SERVICE_ACCOUNT_FILE",
      serviceAccountJson: "SERVICE_ACCOUNT_JSON",
    },
    {
      clientId: config.dbmClientId,
      clientSecret: config.dbmClientSecret,
      refreshToken: config.dbmRefreshToken,
      serviceAccountFile: config.serviceAccountFile,
      serviceAccountJson: config.serviceAccountJson,
    }
  );
}

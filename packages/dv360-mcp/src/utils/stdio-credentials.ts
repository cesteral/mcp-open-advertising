// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  selectGoogleStdioCredentials,
  type GoogleStdioCredentialSelection,
} from "@cesteral/shared";

export const DV360_SCOPE = "https://www.googleapis.com/auth/display-video";

export interface StdioCredentialConfig {
  dv360ServiceAccountFile?: string | undefined;
  dv360ServiceAccountJson?: string | undefined;
  dv360ClientId?: string | undefined;
  dv360ClientSecret?: string | undefined;
  dv360RefreshToken?: string | undefined;
}

export type StdioCredentialSelection = GoogleStdioCredentialSelection;

/** Choose the stdio credential kind from config; see `selectGoogleStdioCredentials` for the rules. */
export function selectStdioCredentials(config: StdioCredentialConfig): StdioCredentialSelection {
  return selectGoogleStdioCredentials(
    {
      label: "DV360",
      clientId: "DV360_CLIENT_ID",
      clientSecret: "DV360_CLIENT_SECRET",
      refreshToken: "DV360_REFRESH_TOKEN",
      serviceAccountFile: "DV360_SERVICE_ACCOUNT_FILE",
      serviceAccountJson: "DV360_SERVICE_ACCOUNT_JSON",
    },
    {
      clientId: config.dv360ClientId,
      clientSecret: config.dv360ClientSecret,
      refreshToken: config.dv360RefreshToken,
      serviceAccountFile: config.dv360ServiceAccountFile,
      serviceAccountJson: config.dv360ServiceAccountJson,
    }
  );
}

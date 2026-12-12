// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { readFileSync } from "fs";
import type { Logger } from "pino";
import {
  createGoogleAuthAdapter,
  getCredentialFingerprint,
  selectGoogleStdioCredentials,
  type GoogleAuthAdapter,
  type GoogleStdioCredentialSelection,
  type ServiceAccountCredentials,
} from "@cesteral/shared";

/** Scopes cm360-mcp asks for: reporting, and trafficking for entity writes. */
export const CM360_SCOPES: readonly string[] = [
  "https://www.googleapis.com/auth/dfareporting",
  "https://www.googleapis.com/auth/dfatrafficking",
];

export interface StdioCredentialConfig {
  cm360ServiceAccountFile?: string | undefined;
  cm360ServiceAccountJson?: string | undefined;
  cm360ClientId?: string | undefined;
  cm360ClientSecret?: string | undefined;
  cm360RefreshToken?: string | undefined;
}

export type StdioCredentialSelection = GoogleStdioCredentialSelection;

/** Choose the stdio credential kind from config; see `selectGoogleStdioCredentials` for the rules. */
export function selectStdioCredentials(config: StdioCredentialConfig): StdioCredentialSelection {
  return selectGoogleStdioCredentials(
    {
      label: "CM360",
      clientId: "CM360_CLIENT_ID",
      clientSecret: "CM360_CLIENT_SECRET",
      refreshToken: "CM360_REFRESH_TOKEN",
      serviceAccountFile: "CM360_SERVICE_ACCOUNT_FILE",
      serviceAccountJson: "CM360_SERVICE_ACCOUNT_JSON",
    },
    {
      clientId: config.cm360ClientId,
      clientSecret: config.cm360ClientSecret,
      refreshToken: config.cm360RefreshToken,
      serviceAccountFile: config.cm360ServiceAccountFile,
      serviceAccountJson: config.cm360ServiceAccountJson,
    }
  );
}

/**
 * Build the stdio auth adapter from env config, or undefined when no
 * credentials are set. Throws on a partial or conflicting set. The fingerprint
 * keys the session's per-user CM360 rate limit. Logs only the source of the
 * credentials, never a secret value.
 */
export function buildStdioAdapter(
  config: StdioCredentialConfig,
  logger: Pick<Logger, "info">
): { adapter: GoogleAuthAdapter; fingerprint: string } | undefined {
  const selection = selectStdioCredentials(config);

  if (selection.kind === "none") return undefined;

  if (selection.kind === "oauth2") {
    logger.info("Using OAuth2 user refresh token credentials (stdio mode)");
    return {
      adapter: createGoogleAuthAdapter(selection.credentials, [...CM360_SCOPES]),
      fingerprint: getCredentialFingerprint(selection.credentials),
    };
  }

  let credentialsJson: string;
  if (selection.source === "file") {
    logger.info({ file: selection.file }, "Loading service account from file (stdio mode)");
    credentialsJson = readFileSync(selection.file, "utf-8");
  } else {
    credentialsJson = Buffer.from(selection.base64Json, "base64").toString();
  }

  const credentials = JSON.parse(credentialsJson) as ServiceAccountCredentials;
  return {
    adapter: createGoogleAuthAdapter(credentials, [...CM360_SCOPES]),
    fingerprint: getCredentialFingerprint(credentials),
  };
}

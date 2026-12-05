// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * A missing or malformed NON-SECRET connection setting (advertiser id,
 * customer id, developer token, account scope) found while verifying a
 * request's headers.
 *
 * It is a configuration problem, not a rejected credential: the transport
 * answers it with HTTP 400 (JSON-RPC InvalidRequest, -32600) instead of 401,
 * so a caller cannot mistake "this connection lacks a setting" for "the
 * credential is dead" and start a refresh. Secrets (bearer token, client
 * secret, refresh token) keep failing with 401: throw a plain Error or an
 * Unauthorized McpError for those.
 */
export class AuthConfigError extends Error {
  /** The header that is missing or malformed, e.g. "X-TikTok-Advertiser-Id". */
  public readonly header: string;

  constructor(header: string, message?: string) {
    super(message ?? `Missing required ${header} header`);
    this.name = "AuthConfigError";
    this.header = header;
  }
}

export function isAuthConfigError(error: unknown): error is AuthConfigError {
  return error instanceof AuthConfigError;
}

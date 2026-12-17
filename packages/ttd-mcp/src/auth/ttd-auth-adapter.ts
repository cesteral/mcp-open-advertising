// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * TTD Auth Adapter
 *
 * Handles direct The Trade Desk API token authentication via the `TTD-Auth`
 * header or `TTD_API_TOKEN` environment variable.
 */

import {
  extractHeader,
  fetchWithTimeout,
  fingerprintCredentials,
  JsonRpcErrorCode,
  McpError,
  readErrorBody,
  isTimeBudgetStop,
} from "@cesteral/shared";
import { AUTH_ERROR_CODES } from "../mcp-server/tools/utils/graphql-errors.js";

const DEFAULT_TTD_GRAPHQL_URL = "https://desk.thetradedesk.com/graphql";

export interface TtdDirectTokenCredentials {
  token: string;
}

export interface TtdAuthAdapter {
  getAccessToken(): Promise<string>;
  validate(): Promise<void>;
  /**
   * The rate-limit identity of this credential — see {@link ttdQuotaClient}.
   * A one-way hash, never the token.
   */
  readonly quotaClient: string;
}

/**
 * The rate-limit identity of a TTD API token: the client TTD counts calls
 * against (Foundations §12 limits "calls a client can make"; the `TTD-Auth`
 * token is how TTD knows the client). Keys `ttd:client:{quotaClient}` — see
 * `services/ttd/rate-limit-keys.ts`.
 *
 * Rate-limit errors echo the key, so it must not carry the secret. This is a
 * domain-separated SHA-256 of the token, truncated to 64 bits: one-way, stable
 * for the token's lifetime, and distinct from the session-binding fingerprint
 * (`getTtdDirectTokenFingerprint`), so neither value can be read off the other.
 * It is derived from the token actually sent upstream rather than from the MCP
 * caller's credential, so JWT users sharing the server's env token share one
 * bucket — as they share one TTD client.
 */
export function ttdQuotaClient(token: string): string {
  return fingerprintCredentials("ttd-quota-client", token).slice(0, 16);
}

/**
 * Direct token adapter — accepts a pre-existing TTD API token and returns it
 * as-is without performing any token exchange.
 *
 * Validates the token when requested by issuing a minimal GraphQL query
 * (`{ __typename }`) so invalid tokens fail fast at session creation rather
 * than on first tool call. The shared transport bounds revalidation age.
 */
export class TtdDirectTokenAuthAdapter implements TtdAuthAdapter {
  readonly quotaClient: string;

  constructor(
    private readonly token: string,
    private readonly graphqlUrl: string = DEFAULT_TTD_GRAPHQL_URL
  ) {
    this.quotaClient = ttdQuotaClient(token);
  }

  async getAccessToken(): Promise<string> {
    return this.token;
  }

  async validate(): Promise<void> {
    // Fast-path structural checks before the network call.
    if (!this.token || this.token.length === 0) {
      throw new McpError(
        JsonRpcErrorCode.Unauthorized,
        "TTD token validation failed: token is empty"
      );
    }
    if (/\s/.test(this.token)) {
      throw new McpError(
        JsonRpcErrorCode.Unauthorized,
        "TTD token validation failed: token contains whitespace"
      );
    }

    const response = await fetchWithTimeout(this.graphqlUrl, 10_000, undefined, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "TTD-Auth": this.token,
      },
      body: JSON.stringify({ query: "{ __typename }" }),
    });

    if (response.status === 401 || response.status === 403) {
      const errorBody = await readErrorBody(response);
      throw new McpError(
        JsonRpcErrorCode.Unauthorized,
        `TTD token validation failed: ${response.status} ${response.statusText}. ${errorBody.substring(0, 200)}`
      );
    }

    if (!response.ok) {
      const errorBody = await readErrorBody(response);
      throw new McpError(
        JsonRpcErrorCode.InternalError,
        `TTD token validation failed: ${response.status} ${response.statusText}. ${errorBody.substring(0, 200)}`
      );
    }

    // GraphQL endpoints return 200 even for auth errors — inspect the body.
    const data = (await response.json().catch((error: unknown) => {
      // A stop at the call's time budget is the call's answer, not an unreadable body.
      if (isTimeBudgetStop(error)) throw error;
      return null;
    })) as {
      data?: unknown;
      errors?: Array<{ message?: string; extensions?: { code?: string } }>;
    } | null;

    if (data?.errors && data.errors.length > 0) {
      const first = data.errors[0];
      const code = first?.extensions?.code;
      const message = first?.message ?? "unknown GraphQL error";
      // TTD's documented auth code is AUTHENTICATION_FAILURE (TTD GraphQL
      // API docs, "Errors and Complexity Limits" > "Error Codes"); the
      // Apollo-style UNAUTHENTICATED/FORBIDDEN are kept as a fallback, as is
      // the message match. An unmatched code became an InternalError (HTTP 500
      // at session establishment) instead of a 401.
      if (
        (code !== undefined && AUTH_ERROR_CODES.has(code)) ||
        code === "UNAUTHENTICATED" ||
        code === "FORBIDDEN" ||
        /auth|token|unauthor/i.test(message)
      ) {
        throw new McpError(
          JsonRpcErrorCode.Unauthorized,
          `TTD token validation failed: ${message}`
        );
      }
      throw new McpError(JsonRpcErrorCode.InternalError, `TTD token validation failed: ${message}`);
    }
  }
}

/**
 * Parse a direct API token from HTTP headers.
 * Expects the token in the TTD-Auth header.
 */
export function parseTtdDirectTokenFromHeaders(
  headers: Record<string, string | string[] | undefined>
): TtdDirectTokenCredentials {
  const token = extractHeader(headers, "ttd-auth");

  if (!token) {
    throw new Error("Missing required header: TTD-Auth");
  }

  return { token };
}

/**
 * Generate a fingerprint for direct TTD API tokens (for session binding).
 */
export function getTtdDirectTokenFingerprint(credentials: TtdDirectTokenCredentials): string {
  return fingerprintCredentials(credentials.token);
}

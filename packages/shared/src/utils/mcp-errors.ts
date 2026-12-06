// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * MCP Error System — shared across all Cesteral MCP servers
 *
 * Provides JSON-RPC 2.0 error codes, a structured McpError class,
 * and a central ErrorHandler for consistent error processing.
 */

import type { Logger } from "pino";
import { redactSecretsInText } from "./observability/secret-redaction.js";

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Error Codes
// ---------------------------------------------------------------------------

export enum JsonRpcErrorCode {
  // Standard JSON-RPC 2.0 errors
  ParseError = -32700,
  InvalidRequest = -32600,
  MethodNotFound = -32601,
  InvalidParams = -32602,
  InternalError = -32603,

  // Implementation-defined errors (-32000 to -32099)
  ServiceUnavailable = -32000,
  NotFound = -32001,
  Conflict = -32002,
  RateLimited = -32003,
  Timeout = -32004,
  Forbidden = -32005,
  Unauthorized = -32006,
  ValidationError = -32007,
}

/**
 * Map error code to HTTP status code
 */
export function mapErrorCodeToHttpStatus(code: JsonRpcErrorCode): number {
  switch (code) {
    case JsonRpcErrorCode.ParseError:
    case JsonRpcErrorCode.InvalidRequest:
    case JsonRpcErrorCode.InvalidParams:
    case JsonRpcErrorCode.ValidationError:
      return 400;

    case JsonRpcErrorCode.Unauthorized:
      return 401;

    case JsonRpcErrorCode.Forbidden:
      return 403;

    case JsonRpcErrorCode.NotFound:
    case JsonRpcErrorCode.MethodNotFound:
      return 404;

    case JsonRpcErrorCode.Conflict:
      return 409;

    case JsonRpcErrorCode.RateLimited:
      return 429;

    case JsonRpcErrorCode.InternalError:
      return 500;

    case JsonRpcErrorCode.ServiceUnavailable:
      return 503;

    case JsonRpcErrorCode.Timeout:
      return 504;

    default:
      return 500;
  }
}

// ---------------------------------------------------------------------------
// McpErrorData — well-known data fields
// ---------------------------------------------------------------------------

/**
 * Well-known optional fields on `McpError.data`. Defining them here gives
 * clients a stable shape they can rely on across every server, while keeping
 * the data bag open via the index signature for platform-specific extras.
 *
 * The two fields that matter most for an LLM caller:
 *   - `suggestedValues` — when an enum/oneOf field rejected: the legal values.
 *   - `nextAction` — single-sentence "what to do" hint (e.g. "Renew the access
 *     token at https://…", "Wait <Retry-After> seconds before retrying",
 *     "Call linkedin_list_ad_accounts to discover valid adAccountUrn values").
 *
 * Both are optional. Producers populate them when there's something useful to
 * say; consumers (formatters, error UIs) MAY surface them verbatim.
 */
export interface McpErrorData {
  /** Correlation ID, when known. */
  requestId?: string;
  /** Upstream HTTP status when the error came from a downstream API call. */
  httpStatus?: number;
  /** URL that produced the error (no query secrets — those get redacted). */
  url?: string;
  /** HTTP method of the failing request. */
  method?: string;
  /** Truncated body of the upstream error response. */
  errorBody?: string;
  /** Attempt number (0-indexed) on which the failure occurred. */
  attempt?: number;
  /**
   * Enum/oneOf values the failing field accepts. Set when the error is caused
   * by a field whose value isn't in the allowed set, so the caller can pick
   * one of these on the next call without re-prompting blindly.
   */
  suggestedValues?: string[];
  /**
   * One-line guidance describing the next concrete action that has the best
   * chance of resolving the error. Examples:
   *   - "Wait <N> seconds and retry — Retry-After header was set"
   *   - "Renew the LinkedIn access token at https://www.linkedin.com/developers/tools/oauth/token-generator"
   *   - "Call meta_list_ad_accounts to discover valid adAccountId values"
   */
  nextAction?: string;
  /** Free-form additional context. Don't rely on the shape. */
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// buildNextAction — shared next-action hint builder
// ---------------------------------------------------------------------------

/**
 * Tagged union of recovery hints. Producers describe the kind of recovery
 * that has the best chance of resolving the error; this helper renders it as
 * a single short string suitable for the `McpErrorData.nextAction` and
 * `ValidateEntityResult.nextAction` fields.
 */
export type NextActionInput =
  | { kind: "discover-account"; tool: string; field?: string }
  | { kind: "list-entity"; tool: string; entityType?: string; field?: string }
  | { kind: "check-status"; tool: string; idField?: string; expectedStatus?: string }
  | { kind: "read-resource"; uri: string; purpose?: string }
  | { kind: "renew-token"; hint?: string }
  | { kind: "retry-after"; seconds?: number }
  | { kind: "conflict-refetch"; tool?: string }
  | { kind: "check-permission"; hint?: string };

/**
 * Render a {@link NextActionInput} as a single-line `nextAction` string.
 * Used by both error paths (McpError.data.nextAction) and validation paths
 * (ValidateEntityResult.nextAction) so wording stays consistent across servers.
 */
export function buildNextAction(input: NextActionInput): string {
  switch (input.kind) {
    case "discover-account": {
      const target = input.field ? `valid ${input.field} values` : "available accounts";
      return `Call ${input.tool} to discover ${target}.`;
    }
    case "list-entity": {
      const filter = input.entityType ? ` with entityType='${input.entityType}'` : "";
      const target = input.field ? `find a ${input.field}` : "list available entities";
      return `Call ${input.tool}${filter} to ${target}.`;
    }
    case "check-status": {
      const idHint = input.idField ? ` using the ${input.idField}` : "";
      const stop = input.expectedStatus
        ? ` until status reaches '${input.expectedStatus}'`
        : " until the job completes";
      return `Poll ${input.tool}${idHint}${stop}.`;
    }
    case "read-resource": {
      const purpose = input.purpose ? ` for ${input.purpose}` : "";
      return `Read MCP resource ${input.uri}${purpose}.`;
    }
    case "renew-token":
      return input.hint
        ? `Renew the API token. ${input.hint}`
        : "Renew the API token (current credentials were rejected).";
    case "retry-after":
      return input.seconds !== undefined
        ? `Wait ${input.seconds} seconds (Retry-After header) before retrying.`
        : "Back off and retry with exponential delay; reduce request rate.";
    case "conflict-refetch":
      return input.tool
        ? `Re-fetch the entity via ${input.tool}, reapply your changes against the latest version, and retry.`
        : "Re-fetch the entity, reapply your changes against the latest version, and retry.";
    case "check-permission":
      return input.hint
        ? `Verify the authenticated user has permission for this resource. ${input.hint}`
        : "Verify the authenticated user has permission for this resource.";
  }
}

// ---------------------------------------------------------------------------
// McpError
// ---------------------------------------------------------------------------

export class McpError extends Error {
  public readonly code: JsonRpcErrorCode;
  public readonly data?: McpErrorData;

  constructor(
    code: JsonRpcErrorCode,
    message?: string,
    data?: McpErrorData,
    options?: { cause?: unknown }
  ) {
    // Redact HERE, not at each sink (#741 H-2). `sanitizeErrorData` covers
    // `data`, and callers do apply it — but the MESSAGE is where the raw
    // upstream body actually lands: `retryable-fetch` interpolates the
    // platform's response body straight into it, and platform `parseErrorBody`
    // hooks do the same. Three sinks then emitted it unredacted (Pino via
    // `ErrorHandler.handleError`, the MCP logging notification, and the MCP
    // error response), because each would have had to remember separately.
    //
    // The constructor is the one place every McpError passes through —
    // including ones built by platform adapters this package does not own, so a
    // new adapter is covered without being told. Redacting a message that holds
    // no secret is a no-op, which is what makes this safe unconditionally.
    super(redactSecretsInText(message || "An error occurred"));
    this.name = "McpError";
    this.code = code;
    this.data = data;

    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, McpError);
    }

    if (options?.cause) {
      this.cause = options.cause;
    }
  }

  toJsonRpc(): {
    code: number;
    message: string;
    data?: McpErrorData;
  } {
    return {
      code: this.code,
      message: this.message,
      data: this.data,
    };
  }

  static fromError(
    error: unknown,
    defaultCode: JsonRpcErrorCode = JsonRpcErrorCode.InternalError
  ): McpError {
    if (error instanceof McpError) {
      return error;
    }

    if (error instanceof Error) {
      return new McpError(defaultCode, error.message, undefined, {
        cause: error,
      });
    }

    return new McpError(defaultCode, String(error), { originalError: String(error) });
  }
}

// ---------------------------------------------------------------------------
// ErrorHandler
// ---------------------------------------------------------------------------

export interface ErrorContext {
  operation: string;
  context?: Record<string, unknown>;
  input?: unknown;
  requestId?: string;
}

export class ErrorHandler {
  static handleError(error: unknown, errorContext: ErrorContext, logger?: Logger): McpError {
    // `data` is sanitized on the way to Pino as well as at the response sinks
    // (#741 H-2). It carries `errorBody` — a slice of the raw upstream response
    // — and this log call previously wrote it verbatim, so the canary reached
    // the server logs even once the client-facing payload was clean. The
    // message is already redacted by the McpError constructor.
    if (error instanceof McpError) {
      logger?.error(
        {
          error: error.message,
          code: error.code,
          data: ErrorHandler.sanitizeErrorData(error.data),
          ...errorContext,
        },
        `Error in ${errorContext.operation}`
      );
      return error;
    }

    const mcpError = this.convertToMcpError(error);

    logger?.error(
      {
        error: mcpError.message,
        code: mcpError.code,
        data: ErrorHandler.sanitizeErrorData(mcpError.data),
        // Stack traces stay server-side only and are deliberately NOT sent to
        // the client; a stack can still quote an interpolated message, so it is
        // redacted rather than trusted.
        originalError: redactSecretsInText(
          error instanceof Error ? (error.stack ?? "") : String(error)
        ),
        ...errorContext,
      },
      `Error in ${errorContext.operation}`
    );

    return mcpError;
  }

  /**
   * Map an HTTP status code to the corresponding JsonRpcErrorCode.
   * Returns undefined if the status doesn't map to a known code.
   */
  private static mapHttpStatusToCode(status: number): JsonRpcErrorCode | undefined {
    if (status === 400) return JsonRpcErrorCode.InvalidRequest;
    if (status === 401) return JsonRpcErrorCode.Unauthorized;
    if (status === 403) return JsonRpcErrorCode.Forbidden;
    if (status === 404) return JsonRpcErrorCode.NotFound;
    if (status === 409) return JsonRpcErrorCode.Conflict;
    if (status === 429) return JsonRpcErrorCode.RateLimited;
    if (status === 504) return JsonRpcErrorCode.Timeout;
    if (status >= 500) return JsonRpcErrorCode.ServiceUnavailable;
    return undefined;
  }

  private static convertToMcpError(error: unknown): McpError {
    if (error instanceof McpError) {
      return error;
    }

    if (error instanceof Error) {
      // Prefer structured HTTP status codes over message substring matching.
      // Only check .statusCode and .status — NOT .code, which Node.js uses for
      // string error codes (e.g. "ECONNREFUSED") and gRPC uses for non-HTTP numerics.
      const statusCode = getHttpStatus(error);
      if (typeof statusCode === "number" && statusCode >= 100) {
        const mapped = this.mapHttpStatusToCode(statusCode);
        if (mapped !== undefined) {
          return new McpError(mapped, error.message, undefined, { cause: error });
        }
      }

      // Fall back to message-based classification
      const errorMessage = error.message.toLowerCase();

      if (errorMessage.includes("not found")) {
        return new McpError(JsonRpcErrorCode.NotFound, error.message, undefined, { cause: error });
      }
      if (errorMessage.includes("unauthorized") || errorMessage.includes("authentication")) {
        return new McpError(JsonRpcErrorCode.Unauthorized, error.message, undefined, {
          cause: error,
        });
      }
      if (errorMessage.includes("forbidden") || errorMessage.includes("permission")) {
        return new McpError(JsonRpcErrorCode.Forbidden, error.message, undefined, { cause: error });
      }
      if (errorMessage.includes("timeout") || errorMessage.includes("timed out")) {
        return new McpError(JsonRpcErrorCode.Timeout, error.message, undefined, { cause: error });
      }
      if (errorMessage.includes("rate limit") || errorMessage.includes("too many requests")) {
        return new McpError(JsonRpcErrorCode.RateLimited, error.message, undefined, {
          cause: error,
        });
      }
      if (errorMessage.includes("validation") || errorMessage.includes("invalid")) {
        return new McpError(JsonRpcErrorCode.ValidationError, error.message, undefined, {
          cause: error,
        });
      }

      return new McpError(JsonRpcErrorCode.InternalError, error.message, undefined, {
        cause: error,
      });
    }

    return new McpError(JsonRpcErrorCode.InternalError, "An unknown error occurred", {
      originalError: String(error),
    });
  }

  /**
   * Suggest a default `nextAction` string for an HTTP status code. Returns
   * undefined when there's no obvious generic guidance — callers should
   * supply a domain-specific hint via `RetryConfig.tokenExpiryHint` or
   * `buildErrorData` instead.
   */
  static defaultNextActionForStatus(
    status: number,
    options?: { retryAfterSeconds?: number; tokenExpiryHint?: string }
  ): string | undefined {
    if (status === 401) {
      return options?.tokenExpiryHint
        ? `Renew the API token. ${options.tokenExpiryHint}`
        : "Renew the API token (401 Unauthorized).";
    }
    if (status === 403) {
      return "Verify the authenticated user has permission for this resource. Some platforms require an additional scope or partner-level access.";
    }
    if (status === 404) {
      return "Verify the entity ID with the corresponding list_* tool before retrying.";
    }
    if (status === 409) {
      return "Re-fetch the entity, reapply your changes against the latest version, and retry.";
    }
    if (status === 429) {
      return options?.retryAfterSeconds !== undefined
        ? `Wait ${options.retryAfterSeconds} seconds (Retry-After header) before retrying.`
        : "Back off and retry with exponential delay; reduce request rate.";
    }
    if (status >= 500 && status < 600) {
      return "Upstream service error — retry with exponential backoff. If it persists, the upstream API may be experiencing an outage.";
    }
    return undefined;
  }

  static sanitizeErrorData(data?: Record<string, unknown>): Record<string, unknown> | undefined {
    if (!data) return undefined;

    const sanitized: Record<string, unknown> = {};
    const sensitiveKeys = [
      "password",
      "secret",
      "token",
      "apiKey",
      "api_key",
      "accessToken",
      "access_token",
      "refreshToken",
      "refresh_token",
      "credentials",
    ];

    for (const [key, value] of Object.entries(data)) {
      const lowerKey = key.toLowerCase();
      if (sensitiveKeys.some((sensitiveKey) => lowerKey.includes(sensitiveKey))) {
        sanitized[key] = "[REDACTED]";
      } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        sanitized[key] = this.sanitizeErrorData(value as Record<string, unknown>);
      } else if (typeof value === "string") {
        // String values (e.g. `errorBody` copied from an upstream response, or
        // a `url` carrying a credential in its query string) can still embed
        // secrets even when the key itself looks benign. `redactSecretsInText`
        // is the shared, maintained pattern set — this module previously kept a
        // weaker JSON-quoted-keys-only copy that caught one of the four shapes
        // these actually see, and never touched URLs at all (sweep 2026-07-25,
        // 02-F6/F7).
        sanitized[key] = redactSecretsInText(value);
      } else {
        sanitized[key] = value;
      }
    }

    return sanitized;
  }
}

function hasStatusProperty(error: Error): error is Error & { status: number } {
  return "status" in error && typeof error.status === "number";
}

function hasStatusCodeProperty(error: Error): error is Error & { statusCode: number } {
  return "statusCode" in error && typeof error.statusCode === "number";
}

function getHttpStatus(error: Error): number | undefined {
  if (hasStatusCodeProperty(error)) return error.statusCode;
  if (hasStatusProperty(error)) return error.status;
  return undefined;
}

// ---------------------------------------------------------------------------
// Connection-setting errors in auth (#445)
// ---------------------------------------------------------------------------

/**
 * The error an auth strategy throws when a request lacks, or malforms, a
 * header that is a connection setting rather than a secret: an advertiser or
 * account id, a developer token, an OAuth client id, an auth-type selector.
 *
 * The transport answers it with HTTP 400 and JSON-RPC `InvalidRequest`, and
 * keeps 401 for a missing or rejected credential. A caller can then tell
 * "this connection is missing a setting" (fix the configuration) from "the
 * credential is dead" (refresh or reconnect). A strategy checks its secret
 * headers first, so a request with no credential at all still gets the 401.
 */
export function authSettingError(message: string): McpError {
  return new McpError(JsonRpcErrorCode.InvalidRequest, message);
}

/** True for an error from `authSettingError` (or any `InvalidRequest` McpError-like). */
export function isAuthSettingError(error: unknown): boolean {
  return (
    error instanceof Error && (error as { code?: unknown }).code === JsonRpcErrorCode.InvalidRequest
  );
}

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { redactUrl } from "../observability/secret-redaction.js";

/**
 * Fetch with timeout support
 * Prevents hanging requests by enforcing a maximum duration.
 *
 * A timeout error names the URL with its credential-bearing query params
 * redacted (`redactUrl`) unless the caller passes its own sanitizer: the
 * message reaches logs, the upstream trail and the tool error.
 */
export async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
  context?: { requestId?: string },
  options?: RequestInit,
  sanitizeUrlForErrors?: (url: string) => string
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        ...options?.headers,
        // Add request ID for tracing if context is provided
        ...(context?.requestId && { "X-Request-ID": context.requestId }),
      },
    });

    return response;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      const displayUrl = (sanitizeUrlForErrors ?? redactUrl)(url);
      throw new Error(`Request timeout after ${timeoutMs}ms: ${displayUrl}`, { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

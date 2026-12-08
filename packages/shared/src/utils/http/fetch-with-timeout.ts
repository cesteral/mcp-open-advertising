// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { redactUrl } from "../observability/secret-redaction.js";
import {
  claimAttemptMs,
  currentDispatchScope,
  getTimeBudget,
  isReadOnlyMethod,
  noteWriteDispatch,
  remainingBudgetMs,
} from "./time-budget.js";

/**
 * Fetch with timeout support
 * Prevents hanging requests by enforcing a maximum duration.
 *
 * A timeout error names the URL with its credential-bearing query params
 * redacted (`redactUrl`) unless the caller passes its own sanitizer: the
 * message reaches logs, the upstream trail and the tool error.
 *
 * When the tool call carries a time budget (`time-budget.ts`) the timeout is
 * clamped to the time left and the request is not started with too little left
 * (a `DeadlineExceeded` stop). This is the one function every upstream request
 * passes through, so token fetches and uploads are bounded too. A request whose
 * method can change something marks the budget "a write may have left" just
 * before it is sent, which is what makes a later stop `unknown`, not `refused`.
 */
export async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
  context?: { requestId?: string },
  options?: RequestInit,
  sanitizeUrlForErrors?: (url: string) => string
): Promise<Response> {
  const requestedTimeoutMs = timeoutMs;
  const budget = getTimeBudget();
  // A token fetch (scope "headers") keeps its own timeout: its result is shared
  // by every caller waiting on one single-flight refresh, so one caller's budget
  // must not abort it. `executeWithRetry` bounds that caller's WAIT instead.
  if (budget && currentDispatchScope() !== "headers") {
    const method = (options?.method ?? "GET").toUpperCase();
    const scope = currentDispatchScope();
    if (scope === "attempt") {
      // `executeWithRetry` has checked the time and recorded the dispatch; the
      // clock has moved a little since, so only the clamp is applied again.
      timeoutMs = Math.min(timeoutMs, Math.max(1, Math.floor(remainingBudgetMs(budget))));
    } else {
      const read = isReadOnlyMethod(method);
      timeoutMs = claimAttemptMs(timeoutMs, {
        stage: "fetch",
        kind: read ? "read" : "write",
        method,
        url,
      });
      if (scope === undefined && !read) noteWriteDispatch();
    }
  }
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
      const clamped =
        timeoutMs < requestedTimeoutMs
          ? ` (clamped from ${requestedTimeoutMs}ms to the call's remaining time budget)`
          : "";
      throw new Error(`Request timeout after ${timeoutMs}ms${clamped}: ${displayUrl}`, {
        cause: error,
      });
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

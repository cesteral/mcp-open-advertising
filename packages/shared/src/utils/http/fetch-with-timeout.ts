// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { redactUrl } from "../observability/secret-redaction.js";
import {
  budgetStop,
  claimAttemptMs,
  currentAttemptKind,
  currentDispatchScope,
  isTimeBudgetStop,
  getTimeBudget,
  isReadOnlyMethod,
  noteWriteDispatch,
  postWriteReserveMs,
  remainingBudgetMs,
} from "./time-budget.js";
import type { BudgetRequestKind, TimeBudget } from "./time-budget.js";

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
 *
 * The request's own timer is cleared when the headers arrive (as before), but
 * under a budget the DEADLINE stays armed until the body has been read to its
 * end: `fetch` resolves on headers, and a body that keeps arriving would
 * otherwise outlive the caller's time. A body still arriving at the deadline is
 * cancelled, and the caller's `json()` / `text()` / `arrayBuffer()` (or a raw
 * stream read) fails with a `DeadlineExceeded` stop (`body` stage), which a
 * write that was sent reads as `deadline_after_dispatch`: `unknown`.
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

    if (budget && currentDispatchScope() !== "headers") {
      const method = (options?.method ?? "GET").toUpperCase();
      return armBodyDeadline(response, budget, {
        method,
        kind: currentAttemptKind() ?? (isReadOnlyMethod(method) ? "read" : "write"),
        url,
        abort: () => controller.abort(),
      });
    }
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

/** Statuses whose `Response` cannot carry a body (the constructor rejects one). */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 103, 204, 205, 304]);

/**
 * The response with its body bounded by the call's deadline: the body is
 * re-wrapped so that a read still pending when the time runs out fails with the
 * budget stop, and the source stream is cancelled (and the request aborted).
 * The timer is cleared as soon as the body ends, errors or is cancelled. `url`
 * and `redirected` are kept, because the #493 classifiers read them.
 *
 * A read made after a write may have left (the after-write snapshot) stops
 * {@link postWriteReserveMs} before the deadline, as its request did: the
 * write's own answer still needs that time to travel back.
 */
function armBodyDeadline(
  response: Response,
  budget: TimeBudget,
  request: { method: string; kind: BudgetRequestKind; url: string; abort: () => void }
): Response {
  const source = response.body;
  if (!source || NULL_BODY_STATUSES.has(response.status)) return response;

  const reader = source.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped: Error | undefined;
  let finished = false;
  const disarm = (): void => {
    finished = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  // Fixed when the body is armed: a write that leaves later does not shorten a
  // body already being read, and this read's own reserve is the one its request had.
  const reserveMs = postWriteReserveMs(budget, request.kind);
  let failPending: ((error: Error) => void) | undefined;
  const fire = (): void => {
    if (finished) return;
    stopped = budgetStop(budget, {
      stage: "body",
      requiredMs: reserveMs,
      kind: request.kind,
      method: request.method,
      url: request.url,
    });
    disarm();
    failPending?.(stopped);
    reader.cancel(stopped).catch(() => undefined);
    request.abort();
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      failPending = (error) => controller.error(error);
      const leftMs = Math.max(0, Math.floor(remainingBudgetMs(budget) - reserveMs));
      timer = setTimeout(fire, leftMs);
      // A body nobody reads must not hold the process open until the deadline.
      (timer as { unref?: () => void }).unref?.();
    },
    async pull(controller) {
      if (stopped) {
        controller.error(stopped);
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (stopped) return; // the deadline fired while this read was pending
        if (done) {
          disarm();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        if (stopped) return;
        disarm();
        controller.error(error);
      }
    },
    cancel(reason) {
      disarm();
      return reader.cancel(reason);
    },
  });

  let bounded: Response;
  try {
    bounded = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch {
    disarm();
    reader.releaseLock();
    return response;
  }
  Object.defineProperty(bounded, "url", { value: response.url });
  Object.defineProperty(bounded, "redirected", { value: response.redirected });
  return bounded;
}

/**
 * The text of an error answer's body, for a message or evidence: `""` when it
 * cannot be read, as the callers' `.catch(() => "")` gave, except that a stop
 * at the call's time budget is thrown. Swallowing it would turn a body cut
 * short at the deadline into a plain HTTP error, which a write's outcome reads
 * by its status (a 4xx can be `refused`) instead of `deadline_after_dispatch`.
 */
export async function readErrorBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    if (isTimeBudgetStop(error)) throw error;
    return "";
  }
}

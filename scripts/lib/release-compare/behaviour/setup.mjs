// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Vitest setup file of compare-behaviour.mjs: records what a tool does when a
// test calls it. For each call: the arguments, every request it hands to
// `fetch`, every confirmation it asks for, and what it answers. The test's own
// stub still answers, so nothing leaves the machine; a request that no test
// stubbed is refused here.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { beforeEach, expect } from "vitest";

const out = process.env.BEHAVIOUR_OUT;
const calls = new AsyncLocalStorage();

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : (input.url ?? input.href ?? input));
  // Some suites start a server on this machine.
  if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return realFetch(input, init);
  throw new TypeError("fetch failed: compare-behaviour allows no network");
};

const bytes = (value) => {
  const data = Buffer.from(value);
  return `<${data.length} bytes, sha256 ${createHash("sha256").update(data).digest("hex")}>`;
};

/** Plain, comparable data; what JSON cannot hold is named instead of dropped. */
export function plain(value, depth = 0, seen = new Set()) {
  if (value === undefined) return "<undefined>";
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : `<${value}>`;
  if (typeof value === "bigint") return `<${value}n>`;
  if (typeof value === "function") return "<function>";
  if (typeof value === "symbol") return "<symbol>";
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) return bytes(value);
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value) || depth > 40) return "<repeated>";
  const inside = new Set(seen).add(value);
  if (value instanceof Error)
    return plain(
      { error: value.name, message: value.message, code: value.code, data: value.data },
      depth,
      seen
    );
  if (Array.isArray(value)) return value.map((v) => plain(v, depth + 1, inside));
  if (value instanceof Map) return { "<map>": plain([...value], depth + 1, inside) };
  if (value instanceof Set) return { "<set>": plain([...value], depth + 1, inside) };
  return Object.fromEntries(
    Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .map((k) => [k, plain(value[k], depth + 1, inside)])
  );
}

/** A request body as data. A stream is named, not read: reading it would use it up. */
async function bodyOf(body) {
  if (body instanceof globalThis.ReadableStream) return "<stream>";
  if (body instanceof globalThis.Blob)
    return {
      "<file>": body.name ?? null,
      type: body.type,
      content: bytes(await body.arrayBuffer()),
    };
  if (body instanceof globalThis.FormData)
    return Promise.all([...body.entries()].map(async ([k, v]) => [k, await bodyOf(v)]));
  if (body instanceof URLSearchParams) return String(body);
  return body;
}

/** The separator of a multipart body is made up for each request and means nothing. */
function withoutBoundary(headers, body) {
  const type = headers["content-type"] ?? "";
  const boundary = /^multipart\/.*boundary="?([^";]+)"?/i.exec(type)?.[1];
  if (!boundary) return body;
  headers["content-type"] = type.replace(boundary, "<boundary>");
  if (typeof body === "string") return body.replaceAll(boundary, "<boundary>");
  if (!(body instanceof Uint8Array || body instanceof ArrayBuffer)) return body;
  const text = Buffer.from(body).toString("latin1");
  return Buffer.from(text.replaceAll(boundary, "<boundary>"), "latin1");
}

async function requestOf(input, init) {
  const isRequest = typeof input === "object" && "headers" in input;
  const headers = Object.fromEntries(
    new globalThis.Headers(init?.headers ?? (isRequest ? input.headers : undefined)).entries()
  );
  let body = await bodyOf(init?.body);
  if (body === undefined && isRequest && input.body)
    body = await input
      .clone()
      .text()
      .catch(() => "<body already read>");
  body = withoutBoundary(headers, body);
  if (typeof body === "string") {
    try {
      body = { "<json>": JSON.parse(body) };
    } catch {
      // Kept as text.
    }
  }
  const options = Object.fromEntries(
    Object.entries(init ?? {}).filter(([k]) => !["method", "headers", "body", "signal"].includes(k))
  );
  if (isRequest) options.redirect ??= input.redirect;
  return plain({
    method: (init?.method ?? (isRequest ? input.method : "GET")).toUpperCase(),
    url: typeof input === "string" ? input : (input.url ?? input.href),
    headers,
    body,
    ...(Object.keys(options).length ? { options } : {}),
  });
}

let recording = 0;
let underlying;
function wrapFetch() {
  if (recording++ > 0) return;
  underlying = globalThis.fetch;
  const stub = underlying;
  globalThis.fetch = async (input, init) => {
    const call = calls.getStore();
    const slot = call && { pending: true };
    if (call) call.requests.push(slot);
    if (slot) Object.assign(slot, await requestOf(input, init), { pending: undefined });
    return stub(input, init);
  };
}
function unwrapFetch() {
  if (--recording === 0) globalThis.fetch = underlying;
}

function wrapPrompt(owner, call) {
  if (typeof owner?.elicitInput !== "function") return () => {};
  const original = owner.elicitInput;
  owner.elicitInput = function (...args) {
    call.prompts.push(plain(args[0]));
    return original.apply(this, args);
  };
  return () => {
    owner.elicitInput = original;
  };
}

let ordinal = 0;
beforeEach(() => {
  ordinal = 0;
});

/** Runs `fn` as a recorded call of `tool`. A tool called by a tool is part of the outer call. */
export async function record({ tool, input, contexts = [] }, fn) {
  if (calls.getStore()) return fn();
  const { currentTestName, testPath } = expect.getState();
  const call = { requests: [], prompts: [] };
  const entry = {
    file: testPath.replace(/^.*\/tests\//, ""),
    test: currentTestName ?? "<outside a test>",
    ordinal: ordinal++,
    // The published examples move Date.now() on past waits, but not new Date().
    at: [Date.now(), new Date().getTime()],
    tool,
    input: plain(input),
  };
  wrapFetch();
  const undo = contexts.map((c) => wrapPrompt(c, call));
  let failed = false;
  let result;
  try {
    result = await calls.run(call, fn);
    entry.result = plain(result);
  } catch (error) {
    failed = true;
    result = error;
    entry.error = plain(
      error instanceof Error ? error : { error: "thrown value", message: String(error) }
    );
  } finally {
    undo.forEach((u) => u());
    unwrapFetch();
    // Work the tool left running is not awaited, but what it sent so far counts.
    entry.requests = call.requests.map(({ pending: _, ...r }) => r);
    entry.prompts = call.prompts;
    appendFileSync(`${out}.${process.pid}.jsonl`, `${JSON.stringify(entry)}\n`);
  }
  if (failed) throw result;
  return result;
}

globalThis.__recordTool = (tool, logic) =>
  function (input, context, sdkContext, ...rest) {
    return record({ tool, input, contexts: [sdkContext, sdkContext?.mcpReq] }, () =>
      logic.call(this, input, context, sdkContext, ...rest)
    );
  };
globalThis.__recordCall = record;

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Ratchet: a server's card may claim `honoursTimeBudget` only if every upstream
// request it makes goes through the shared layer that stops at the caller's time
// budget (cesteral/timeBudgetMs, governance-layer#3689): `fetchWithTimeout`,
// `executeWithRetry`, the limiter and `pollUntilComplete`.
//
// What the card says is derived by the shared envelope: true unless the server
// states `unboundedReason` (no write tool) or opts out of the shared retry layer
// (`usesSharedRetryLayer: false`). This test keeps that derivation honest, from
// two sides, for every server in registry.json:
//   1. the server's transport opts out exactly when the registry says it is not
//      governed (it ships no write tool);
//   2. a server that claims it never calls the global `fetch` itself, which
//      would send a request past the budget. Static analysis of `packages/<pkg>/src`.

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./boot-server.mjs";

const registry = JSON.parse(readFileSync(join(ROOT, "registry.json"), "utf8"));

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (path.endsWith(".ts")) out.push(path);
  }
  return out;
}

/** Calls to the global `fetch` (not `x.fetch(`, not a method named `fetch`). */
export function globalFetchCalls(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const calls = [];
  for (const m of code.matchAll(/(^|[^\w.$])fetch\s*\(/g)) {
    const before = code.slice(0, m.index + m[1].length);
    const lineStart = before.lastIndexOf("\n") + 1;
    const prefix = code.slice(lineStart, m.index + m[1].length);
    // `async fetch(` / `private fetch(` / `fetch(` as a method signature.
    if (
      /^\s*(public |private |protected |async |static )*$/.test(prefix) &&
      /\)\s*(:|\{)/.test(code.slice(m.index, m.index + 400))
    ) {
      continue;
    }
    calls.push(m[0]);
  }
  return calls;
}

describe("globalFetchCalls", () => {
  it("sees a bare call and skips members and method definitions", () => {
    expect(globalFetchCalls("const r = await fetch(url);")).toHaveLength(1);
    expect(globalFetchCalls("await this.httpClient.fetch(path)")).toHaveLength(0);
    expect(
      globalFetchCalls("  async fetch(\n    path: string\n  ): Promise<unknown> {")
    ).toHaveLength(0);
    expect(globalFetchCalls("// fetch(url)\n/* fetch(x) */")).toHaveLength(0);
  });
});

describe("time budget coverage, per server", () => {
  for (const server of registry.servers) {
    const dir = join(ROOT, "packages", server.package);
    const transport = readFileSync(
      join(dir, "src", "mcp-server", "transports", "streamable-http-transport.ts"),
      "utf8"
    );
    const optsOut =
      /usesSharedRetryLayer:\s*false/.test(transport) || /unboundedReason\s*:/.test(transport);

    it(`${server.package}: the card claims the flag exactly when it ships a write tool`, () => {
      expect(optsOut, "opts out of the budget in its transport").toBe(!server.governed);
    });

    if (!server.governed) continue;

    it(`${server.package}: sends no request past the shared layer`, () => {
      const offenders = sourceFiles(join(dir, "src"))
        .filter((file) => globalFetchCalls(readFileSync(file, "utf8")).length > 0)
        .map((file) => file.slice(ROOT.length + 1));
      expect(offenders).toEqual([]);
    });
  }
});

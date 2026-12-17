// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Fleet-wide write-outcome ratchet (#444).
//
// A governed write tool that declares `writeOutcomeVersion` states what its
// write did (`applied`, `refused` with evidence, or `unknown`). One that does
// not leaves the governance layer to guess the outcome from an HTTP status and
// a `success` flag, and the guess is "nothing changed" for a write that may have
// landed. So every tool whose annotation says `kind: "write"` must declare it,
// or be in write-outcome-exceptions.json.
//
// Two-way, like the other ratchets: the exception list may only shrink. A tool
// that now declares the version, or no longer exists or writes, must be removed
// from it; a new write tool that does not declare it fails.

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./boot-server.mjs";
import { toolsOf } from "./fleet-snapshot-inject.mjs";

const exceptions = JSON.parse(
  readFileSync(join(ROOT, "scripts", "lib", "write-outcome-exceptions.json"), "utf8")
);

const packages = readdirSync(join(ROOT, "packages"))
  .filter((p) => p.endsWith("-mcp"))
  .sort();

const governedWrites = (pkg) =>
  toolsOf(pkg).filter((t) => t.annotations?.cesteral?.kind === "write");
const declares = (tool) => tool.annotations?.cesteral?.writeOutcomeVersion !== undefined;
const exemptOf = (pkg) => exceptions.exempt.filter((e) => e.package === pkg).map((e) => e.tool);

describe("every governed write tool declares writeOutcomeVersion", () => {
  it.each(packages)("%s: each write declares it or is a listed exception", (pkg) => {
    const listed = new Set(exemptOf(pkg));
    const missing = governedWrites(pkg)
      .filter((t) => !declares(t) && !listed.has(t.name))
      .map((t) => t.name);
    expect(
      missing,
      `${pkg}: governed write tools that do not state their write outcome. Declare ` +
        `writeOutcomeVersion (docs/architecture/write-outcome.md, "Adding it to another tool"). ` +
        `Do not add to scripts/lib/write-outcome-exceptions.json: it may only shrink.`
    ).toEqual([]);
  });

  it.each(packages)("%s: no stale exception", (pkg) => {
    const writes = new Map(governedWrites(pkg).map((t) => [t.name, t]));
    const stale = exemptOf(pkg).filter((name) => !writes.has(name) || declares(writes.get(name)));
    expect(
      stale,
      `${pkg}: write-outcome-exceptions.json entries that declare it now, or are gone or no longer write: remove them`
    ).toEqual([]);
  });

  it("lists each exception once, sorted, and names no unknown package", () => {
    const keys = exceptions.exempt.map((e) => `${e.package}:${e.tool}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual([...keys].sort());
    for (const e of exceptions.exempt) expect(packages).toContain(e.package);
  });
});

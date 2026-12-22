// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Fleet-wide payload-target ratchet.
//
// Governance approves, previews and pauses a write by the ids in its arguments.
// A tool that also forwards a free-form payload must refuse one that names
// another entity, parent or account, or the platform may act on something the
// approval never covered. Each such tool is a case of `describePayloadTargets`
// (@cesteral/shared/testkit) in its package's `*payload-targets-wire.test.ts`,
// or is listed below with the reason it has no target to contradict. Two-way: a
// tool that gains a case, loses its open payload or goes away must leave the list.

import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./boot-server.mjs";
import { fleetPackages } from "./fleet-snapshot.mjs";
import { toolsOf } from "./fleet-snapshot-inject.mjs";
import { hasOpenObject } from "./payload-targets.mjs";
import { referencesIn } from "./wire-request-coverage.mjs";

/** Write tools whose payload has no named target to contradict, with the reason. */
const EXEMPT = {
  amazon_dsp_create_commitment:
    "creates: no id argument but profileId, which is a header and not a body field",
  amazon_dsp_update_commitment: "its input schema already forbids data.commitmentId",
  dv360_create_assigned_targeting:
    "every id is in the request path; the payload is only the targeting option",
  msads_create_entity: "the payload is the only place that names the parent",
  msads_import_from_google: "the payload is the only place that names the import's scope",
  msads_manage_ad_extensions: "the payload is the only place that names the extensions",
  msads_manage_criterions: "the payload is the only place that names the parent",
  ttd_graphql_mutation_bulk: "raw GraphQL: the variables are the only place that names a target",
  ttd_graphql_query: "raw GraphQL: the variables are the only place that names a target",
  ttd_graphql_query_bulk: "raw GraphQL: the variables are the only place that names a target",
};

const packages = fleetPackages();

/** Tool names the package's payload-target suites hold as string literals. */
function testedNames(pkg) {
  const dir = join(ROOT, "packages", pkg, "tests", "tools");
  if (!existsSync(dir)) return new Set();
  return new Set(
    readdirSync(dir)
      .filter((f) => f.endsWith("payload-targets-wire.test.ts"))
      .flatMap((f) => [...referencesIn(readFileSync(join(dir, f), "utf8")).strings])
  );
}

const openWritesOf = (pkg) =>
  toolsOf(pkg)
    .filter((t) => t.annotations?.readOnlyHint === false && hasOpenObject(t.inputSchema))
    .map((t) => t.name);

describe("a write's payload cannot name another target than its arguments", () => {
  it.each(packages)("%s: every write tool with a free-form payload is tested", (pkg) => {
    const tested = testedNames(pkg);
    const missing = openWritesOf(pkg).filter((name) => !tested.has(name) && !EXEMPT[name]);
    expect(
      missing,
      `${pkg}: refuse a conflicting id in the payload (payloadTargetConflicts, ` +
        `@cesteral/shared) and add the tool to this package's describePayloadTargets suite, ` +
        `or list it in EXEMPT with a reason.`
    ).toEqual([]);
  });

  it("every exemption is still needed", () => {
    const open = new Map(packages.flatMap((pkg) => openWritesOf(pkg).map((name) => [name, pkg])));
    const stale = Object.keys(EXEMPT).filter(
      (name) => !open.has(name) || testedNames(open.get(name)).has(name)
    );
    expect(stale).toEqual([]);
  });
});

describe("hasOpenObject", () => {
  it("finds a free-form record at any depth, and only that", () => {
    const record = { type: "object", propertyNames: { type: "string" }, additionalProperties: {} };
    const closed = { type: "object", properties: { id: { type: "string" } } };
    expect(hasOpenObject({ type: "object", properties: { data: record } })).toBe(true);
    expect(
      hasOpenObject({ type: "object", properties: { items: { type: "array", items: record } } })
    ).toBe(true);
    expect(hasOpenObject({ anyOf: [closed, record] })).toBe(true);
    expect(hasOpenObject({ ...closed, additionalProperties: false })).toBe(false);
    expect(hasOpenObject(closed)).toBe(false);
  });
});

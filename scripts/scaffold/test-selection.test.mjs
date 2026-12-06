// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// The scaffold smoke runs only the package tests test-selection.mjs picks.
// These run on the unscaffolded tree (build-and-test), against what a reporting
// scaffold writes, so a change that would make the smoke skip a reader, or fall
// back to running everything, fails here first.

import { describe, expect, it } from "vitest";
import { join } from "node:path";
import {
  registryChangeProblems,
  selectTests,
  stripComments,
  unkeyedRegistryDataReads,
  valueExports,
} from "./test-selection.mjs";

const ROOT = join(import.meta.dirname, "../..");

// What `new:server --type reporting_conversions`, `--add-write-stubs` and
// `promote:server` write outside the new package (measured with git status).
const WRITTEN = [
  ".github/ISSUE_TEMPLATE/bug_report.yml",
  "README.md",
  "CLAUDE.md",
  "cloudbuild.yaml",
  "cloudbuild-manual.yaml",
  "docs/CROSS_SERVER_CONTRACT.md",
  "examples/clients/claude-code.mcp.json",
  "examples/clients/codex.config.toml",
  "packages/shared/src/schemas/report-schedule.ts",
  "packages/shared/src/utils/mcp/assert-account-scope.ts",
  "packages/shared/src/utils/reporting/report-errors.ts",
  "packages/shared/src/utils/transport/registry-data.generated.ts",
  "platform-facts.json",
  "pnpm-lock.yaml",
  "registry.json",
  "scripts/lib/tool-definition-hashes.snapshot.json",
  "scripts/lib/untrusted-declarations.snapshot.json",
  "terraform/main.tf",
  "terraform/variables.tf",
];
// The ReportingPlatform union is a type: its edit emits no JavaScript.
const runtimeChanged = (f) => !f.endsWith("report-errors.ts");

describe("scaffold smoke test selection", () => {
  // The repo has no zzscaffold package; any existing one stands in for it.
  const selection = selectTests(ROOT, WRITTEN, "dbm-mcp", runtimeChanged);

  it("runs shared and every report-schedule consumer in full", () => {
    expect(selection.full).toEqual(
      expect.arrayContaining([
        "@cesteral/shared",
        "@cesteral/ttd-mcp",
        "@cesteral/cm360-mcp",
        "@cesteral/msads-mcp",
      ])
    );
    expect(selection.ids).toContain("ReportScheduleSummarySchema");
  });

  it("selects every known reader of a scaffold-written file elsewhere", () => {
    const has = (pkg, file) => expect(selection.files[`packages/${pkg}`]).toContain(file);
    for (const pkg of ["meta-mcp", "gads-mcp", "linkedin-mcp", "tiktok-mcp", "pinterest-mcp"]) {
      // describeServerCard (shared testkit) reads registry.json.
      has(pkg, "tests/integration/server-card.test.ts");
      has(pkg, `tests/tools/${pkg.replace("-mcp", "")}-terminal-confirmation-wire.test.ts`);
    }
    has("dv360-mcp", "tests/tools/dv360-terminal-confirmation-wire.test.ts");
    has("amazon-dsp-mcp", "tests/auth/client-config-credentials.test.ts");
  });

  it("leaves out tests that read none of them", () => {
    expect(selection.files["packages/meta-mcp"]).not.toContain(
      "tests/tools/meta-wire-requests.test.ts"
    );
  });

  it("finds REGISTRY_DATA read only by key, so the smoke does not fall back to every test", () => {
    // A failure here means some code reads REGISTRY_DATA other than through
    // `.servers.find(` or a top-level field: the scaffold's new entry could
    // then change an existing package's result, and the smoke runs every
    // test. Make the read keyed, or extend the proof in test-selection.mjs.
    expect(unkeyedRegistryDataReads(ROOT)).toEqual([]);
  });
});

describe("test-selection helpers", () => {
  it("valueExports names runtime exports only", () => {
    const src = `export const A = 1;\nexport function b() {}\nexport type C = 1;\nexport interface D {}\nexport class E {}`;
    expect([...valueExports(src)].sort()).toEqual(["A", "E", "b"]);
  });

  it("stripComments drops comments but keeps URLs and strings", () => {
    expect(stripComments(`// registry.json\nconst u = "https://x"; /* README.md */`)).toBe(
      `\nconst u = "https://x"; `
    );
  });

  it("registryChangeProblems accepts an appended entry and rejects an edited one", () => {
    const before = { v: 1, servers: [{ package: "a" }] };
    expect(
      registryChangeProblems(before, { v: 1, servers: [{ package: "a" }, { package: "z" }] })
    ).toEqual([]);
    expect(
      registryChangeProblems(before, { v: 1, servers: [{ package: "z" }, { package: "a" }] })
    ).toHaveLength(1);
    expect(registryChangeProblems(before, { v: 2, servers: [{ package: "a" }] })).toHaveLength(1);
  });
});

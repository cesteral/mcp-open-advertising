import { describe, it, expect } from "vitest";
import {
  buildHashDiff,
  collectRefData,
  markdownTable,
  renderHashDiffReport,
} from "../lib/hash-diff-report.mjs";

/**
 * #507: the release hash-diff report (docs/reviews/*-hash-diff.md) was built by
 * hand. These drive the generator's pure half with in-memory refs; the CLI
 * (scripts/generate/generate-hash-diff-report.mjs) only adds git and the
 * governed set from a booted build.
 */

const H = (c) => c.repeat(64);

/** A fake ref: `files` maps path → object (JSON-encoded on read). */
function ref(files) {
  return collectRefData((path) => (path in files ? JSON.stringify(files[path]) : null));
}

const registry = {
  servers: [
    { package: "alpha-mcp", status: "stable" },
    { package: "beta-mcp", status: "stable" },
    { package: "lab-mcp", status: "experimental" },
  ],
};

const libs = (shared, schema = "2.0.0") => ({
  "packages/contract-hash/package.json": { version: "2.1.0" },
  "packages/contract-schema/package.json": { version: schema },
  "packages/shared/package.json": { version: shared },
});

const live = (hash) => ({
  status: "live-verified",
  verifiedDefinitionHash: hash,
  verifiedAt: "2026-12-01",
  evidence: "fixture run",
});

const FROM = ref({
  "scripts/lib/tool-definition-hashes.snapshot.json": {
    "alpha-mcp": { alpha_read: H("a"), alpha_write: H("b"), alpha_gone: H("c") },
    "beta-mcp": { beta_write: H("d"), beta_stale: H("e") },
  },
  "registry.json": registry,
  ...libs("5.0.0"),
  "packages/alpha-mcp/package.json": { version: "1.0.0" },
  "packages/beta-mcp/package.json": { version: "3.0.0" },
  "packages/lab-mcp/package.json": { version: "0.1.0" },
  // alpha_write ships live-verified at the old ref
  "packages/alpha-mcp/verification.json": { tools: { alpha_write: live(H("b")) } },
});

const TO = ref({
  "scripts/lib/tool-definition-hashes.snapshot.json": {
    "alpha-mcp": { alpha_read: H("1"), alpha_write: H("2"), alpha_new: H("3") },
    "beta-mcp": { beta_write: H("4"), beta_stale: H("e") },
  },
  "registry.json": registry,
  ...libs("5.1.0"),
  "packages/alpha-mcp/package.json": { version: "1.1.0" },
  "packages/beta-mcp/package.json": { version: "3.0.0" },
  "packages/lab-mcp/package.json": { version: "0.2.0" },
  // alpha_write's claim is bound to the old hash, so it demotes; alpha_read is
  // newly verified; beta gets its first ledger, and a claim recorded against a
  // hash that never shipped.
  "packages/alpha-mcp/verification.json": {
    tools: { alpha_write: live(H("b")), alpha_read: live(H("1")) },
  },
  "packages/beta-mcp/verification.json": {
    tools: { beta_write: live(H("4")), beta_stale: live(H("f")) },
  },
});

const GOVERNED = new Set([
  "alpha-mcp/alpha_write",
  "alpha-mcp/alpha_new",
  "beta-mcp/beta_write",
  "beta-mcp/beta_stale",
]);

describe("buildHashDiff", () => {
  const diff = buildHashDiff(FROM, TO, GOVERNED);

  it("splits moved hashes into governed and ungoverned, and lists added and removed tools", () => {
    expect(diff.total).toBe(5);
    expect(diff.moved.map((r) => [r.pkg, r.tool, r.governed])).toEqual([
      ["alpha-mcp", "alpha_read", false],
      ["alpha-mcp", "alpha_write", true],
      ["beta-mcp", "beta_write", true],
    ]);
    expect(diff.added).toEqual([
      { pkg: "alpha-mcp", tool: "alpha_new", newHash: H("3"), governed: true },
    ]);
    expect(diff.removed).toEqual([{ pkg: "alpha-mcp", tool: "alpha_gone", oldHash: H("c") }]);
  });

  it("lists a governed tool that ships live-verified at the old ref and not at the new one (#494)", () => {
    expect(diff.verification.publishedDemotions.map((r) => r.tool)).toEqual(["alpha_write"]);
  });

  it("separates a claim that went stale without ever shipping, and tracks new verification", () => {
    expect(diff.verification.staleNeverPublished.map((r) => r.tool)).toEqual(["beta_stale"]);
    expect(diff.verification.newlyLive.map((r) => r.tool)).toEqual(["alpha_read", "beta_write"]);
    expect(diff.verification.ledgerAdded).toEqual(["beta-mcp"]);
    expect(diff.verification.liveByPackage).toEqual({ "beta-mcp": 1 });
    expect(diff.verification.governedByPackage).toEqual({ "alpha-mcp": 2, "beta-mcp": 2 });
  });

  it("does not report a claim again that was already stale at the old ref", () => {
    const next = buildHashDiff(TO, TO, GOVERNED);
    expect(next.verification.staleNeverPublished).toEqual([]);
    expect(next.verification.staleCarried.map((r) => r.tool)).toEqual([
      "alpha_write",
      "beta_stale",
    ]);
    expect(next.verification.publishedDemotions).toEqual([]);
  });

  it("compares the libraries and the published servers' versions, never an experimental server", () => {
    expect(diff.versionChanges).toEqual([
      { pkg: "shared", from: "5.0.0", to: "5.1.0" },
      { pkg: "alpha-mcp", from: "1.0.0", to: "1.1.0" },
    ]);
    expect(diff.versionsUnchanged.map((u) => u.pkg)).toEqual([
      "contract-hash",
      "contract-schema",
      "beta-mcp",
    ]);
  });
});

describe("renderHashDiffReport", () => {
  const report = renderHashDiffReport(buildHashDiff(FROM, TO, GOVERNED), {
    release: "v9.1.0",
    fromRef: "v9.0.0",
    toRef: "main",
    fromSha: "aaaa1111",
    toSha: "bbbb2222",
  });

  it("states the totals the way the committed reports do", () => {
    expect(report).toContain(
      "3 of 5 hashes moved: **2 governed** (1 alpha-mcp, 1 beta-mcp) and 1 ungoverned (1 alpha-mcp). 1 tool was added and 1 removed."
    );
    expect(report).toContain("Old = `v9.0.0` (`aaaa1111`), new = `main` (`bbbb2222`).");
    expect(report).toContain("The governance repo must admit the 2 governed new hashes");
  });

  it("names each published demotion", () => {
    expect(report).toContain("**1 published demotion.**");
    expect(report).toContain("- alpha-mcp: `alpha_write`");
  });

  it("prints full old and new hashes in the governed table", () => {
    expect(report).toContain(`| alpha-mcp | \`alpha_write\` | \`${H("b")}\` | \`${H("2")}\` |`);
    expect(report).toContain("## Ungoverned tools");
    expect(report).toContain("## Added tools");
    expect(report).toContain("## Removed tools");
  });

  it("leaves the hand-written parts as TODO comments and lists the unchanged versions", () => {
    expect(report).toContain("| @cesteral/shared | 5.0.0 → 5.1.0 | <!-- TODO --> |");
    expect(report).toContain(
      "Unchanged and not re-published: `@cesteral/contract-hash` 2.1.0, `@cesteral/contract-schema` 2.0.0, beta-mcp 3.0.0."
    );
    expect(report).toMatch(/## What changed since v9\.0\.0\n\n<!-- TODO/);
  });

  it("says so when nothing moved and nothing demoted", () => {
    const quiet = renderHashDiffReport(buildHashDiff(TO, TO, GOVERNED), {
      release: "v9.1.1",
      fromRef: "v9.1.0",
      toRef: "v9.1.1",
      fromSha: "1",
      toSha: "2",
    });
    expect(quiet).toContain("No hash moved (5 tools). No tool was added or removed.");
    expect(quiet).toContain("**No published demotion.**");
    expect(quiet).not.toContain("## Governed tools");
    expect(quiet).not.toContain("must admit");
  });
});

describe("markdownTable", () => {
  it("pads columns the way prettier formats a table", () => {
    expect(
      markdownTable(
        ["Package", "N"],
        [
          ["a", "10"],
          ["long-name", "2"],
        ]
      )
    ).toBe(
      [
        "| Package   | N   |",
        "| --------- | --- |",
        "| a         | 10  |",
        "| long-name | 2   |",
      ].join("\n")
    );
  });
});

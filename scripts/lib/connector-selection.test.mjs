// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// The connector selection deploy.sh reads from tfvars must agree with what
// Terraform's `connector_selection` plans (terraform/tests/connector_selection.tftest.hcl).

import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "./boot-server.mjs";
import { parseConnectorSelection, selectedConnectors } from "./connector-selection.mjs";

const STABLE = ["a-mcp", "b-mcp", "c-mcp"];

describe("parseConnectorSelection", () => {
  it("reads a single-line and a multi-line list, ignoring comments", () => {
    expect(parseConnectorSelection('connector_selection = ["a-mcp", "c-mcp"]')).toEqual({
      kind: "list",
      names: ["a-mcp", "c-mcp"],
    });
    const text = `# connector_selection = ["b-mcp"]\nconnector_selection = [\n  "a-mcp", # a partner\n  "b-mcp",\n]\n`;
    expect(parseConnectorSelection(text)).toEqual({ kind: "list", names: ["a-mcp", "b-mcp"] });
  });
  it("ignores a block comment that holds an assignment", () => {
    const text = '/* connector_selection = ["a-mcp"] */\nconnector_selection = ["b-mcp"]';
    expect(parseConnectorSelection(text)).toEqual({ kind: "list", names: ["b-mcp"] });
  });
  it("is not fooled by comment markers inside strings or by CRLF", () => {
    const tricky =
      'filter = "gs://b/*"\nconnector_selection = ["a-mcp", # roles/*\n "b-mcp"]\ncron = "*/5 * * * *"\n';
    expect(parseConnectorSelection(tricky)).toEqual({ kind: "list", names: ["a-mcp", "b-mcp"] });
    expect(parseConnectorSelection('connector_selection = [\r\n  "a-mcp", # x\r\n]\r\n')).toEqual({
      kind: "list",
      names: ["a-mcp"],
    });
  });
  it("reads only a top-level assignment: not one inside an object or a heredoc", () => {
    const nested = 'x = {\n  connector_selection = ["a-mcp"]\n}\nconnector_selection = ["b-mcp"]\n';
    expect(parseConnectorSelection(nested)).toEqual({ kind: "list", names: ["b-mcp"] });
    const heredoc =
      'doc = <<EOT\nconnector_selection = ["a-mcp"]\n/* \nEOT\nconnector_selection = ["b-mcp"]\n';
    expect(parseConnectorSelection(heredoc)).toEqual({ kind: "list", names: ["b-mcp"] });
    expect(parseConnectorSelection('x = {\n  connector_selection = ["a-mcp"]\n}\n')).toEqual({
      kind: "unset",
    });
  });
  it("recognises a hyphenated heredoc marker", () => {
    const text =
      'doc = <<END-X\nconnector_selection = ["a-mcp"]\nEND-X\nconnector_selection = ["b-mcp"]\n';
    expect(parseConnectorSelection(text)).toEqual({ kind: "list", names: ["b-mcp"] });
  });
  it("refuses an expression that merely starts like null or a list, and a double assignment", () => {
    expect(() => parseConnectorSelection("connector_selection = null == null ? [] : []")).toThrow(
      /literal list/
    );
    expect(() => parseConnectorSelection('connector_selection = ["a-mcp"] == []')).toThrow(
      /literal list/
    );
    expect(() =>
      parseConnectorSelection('connector_selection = ["a-mcp"]\nconnector_selection = []')
    ).toThrow(/more than once/);
  });
  it("accepts a leading byte-order mark", () => {
    expect(parseConnectorSelection('\uFEFFconnector_selection = ["a-mcp"]\n')).toEqual({
      kind: "list",
      names: ["a-mcp"],
    });
  });
  it("an empty list is a selection of nothing, not an unset one", () => {
    expect(parseConnectorSelection("connector_selection = []")).toEqual({
      kind: "list",
      names: [],
    });
  });
  it("absent and null are unset", () => {
    expect(parseConnectorSelection("project_id = 'x'")).toEqual({ kind: "unset" });
    expect(parseConnectorSelection("connector_selection = null")).toEqual({ kind: "unset" });
  });
  it("refuses anything it cannot read literally", () => {
    expect(() => parseConnectorSelection("connector_selection = var.x")).toThrow(/literal list/);
    expect(() => parseConnectorSelection('connector_selection = ["a-mcp", b]')).toThrow(/quoted/);
  });
});

describe("selectedConnectors", () => {
  it("unset means every stable server, in registry order", () => {
    expect(selectedConnectors(STABLE, { kind: "unset" })).toEqual(STABLE);
  });
  it("a list keeps registry order and only its names", () => {
    expect(selectedConnectors(STABLE, { kind: "list", names: ["c-mcp", "a-mcp"] })).toEqual([
      "a-mcp",
      "c-mcp",
    ]);
    expect(selectedConnectors(STABLE, { kind: "list", names: [] })).toEqual([]);
  });
  it("production (require) refuses an unset selection but accepts []", () => {
    expect(() => selectedConnectors(STABLE, { kind: "unset" }, { require: true })).toThrow(
      /Production/
    );
    expect(selectedConnectors(STABLE, { kind: "list", names: [] }, { require: true })).toEqual([]);
  });
  it("refuses an unknown or repeated name", () => {
    expect(() => selectedConnectors(STABLE, { kind: "list", names: ["z-mcp"] })).toThrow(/z-mcp/);
    expect(() => selectedConnectors(STABLE, { kind: "list", names: ["a-mcp", "a-mcp"] })).toThrow(
      /twice/
    );
  });
});

describe("fleet.mjs selected", () => {
  const run = (text, ...flags) => {
    const dir = mkdtempSync(join(tmpdir(), "selected-"));
    const file = join(dir, "x.tfvars");
    writeFileSync(file, text);
    return spawnSync("node", [join(ROOT, "scripts/fleet.mjs"), "selected", file, ...flags], {
      encoding: "utf8",
    });
  };
  it("prints nothing and succeeds for []", () => {
    const r = run("connector_selection = []\n", "--require");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });
  it("prints every deployable server when unset, and fails closed for production", () => {
    const all = spawnSync("node", [join(ROOT, "scripts/fleet.mjs"), "deployable"], {
      encoding: "utf8",
    });
    expect(run("x = 1\n").stdout).toBe(all.stdout);
    expect(run("x = 1\n", "--require").status).toBe(2);
  });
  it("fails on a name that is not a stable server", () => {
    const r = run('connector_selection = ["nope-mcp"]\n');
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/nope-mcp/);
  });
});

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Owner ruling, 5 December 2026 ("CM360: naming a preview or a report
// submission"): an action that only previews is "Preview change", a control
// that submits a report job is "Submit report", and `dry_run` stays in
// technical details. The governed app refuses a caller's `dry_run` on every
// write (it previews every write itself), so agent-facing text that tells an
// agent to run a write with `dry_run` makes the agent's call fail.
//
// `dry_run` may still appear in a parameter's own `.describe()` text and in
// output-field descriptions; this test reads only the text an agent is steered
// by: tool titles, tool descriptions, input examples and prompt messages.

import { describe, it, expect } from "vitest";
import { allTools } from "../src/mcp-server/tools/definitions/index.js";
import { promptRegistry } from "../src/mcp-server/prompts/index.js";
import { bulkCreateEntitiesTool } from "../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import { bulkUpdateEntitiesTool } from "../src/mcp-server/tools/definitions/bulk-update-entities.tool.js";
import { bulkUpdateStatusTool } from "../src/mcp-server/tools/definitions/bulk-update-status.tool.js";
import { submitReportTool } from "../src/mcp-server/tools/definitions/submit-report.tool.js";

const DRY_RUN = /dry[_ -]?run/i;

type ToolText = {
  name: string;
  title?: string;
  description: string;
  inputExamples?: Array<{ label: string; input: Record<string, unknown> }>;
};

const tools = allTools as unknown as ToolText[];

describe("CM360 preview and report wording (owner ruling, 5 Dec 2026)", () => {
  for (const tool of tools) {
    it(`${tool.name}: title and description do not steer toward dry_run`, () => {
      expect(tool.title ?? "").not.toMatch(DRY_RUN);
      expect(tool.description).not.toMatch(/(run|use|pass|call)[^.]{0,20}dry_run/i);
      expect(tool.description).not.toMatch(/dry_run[^.]{0,20}first/i);
    });

    it(`${tool.name}: no input example runs with dry_run`, () => {
      for (const example of tool.inputExamples ?? []) {
        expect(example.label).not.toMatch(DRY_RUN);
        expect(Object.keys(example.input)).not.toContain("dry_run");
      }
    });
  }

  for (const [name, def] of promptRegistry) {
    it(`prompt ${name} does not tell the agent to run with dry_run`, () => {
      expect(def.generateMessage({})).not.toMatch(DRY_RUN);
    });
  }

  it("the bulk tools name the preview as Preview change", () => {
    for (const tool of [bulkCreateEntitiesTool, bulkUpdateEntitiesTool, bulkUpdateStatusTool]) {
      expect(tool.description).toContain("Preview change checks a batch");
    }
  });

  it("the report-submission tool is named Submit report", () => {
    expect(submitReportTool.description).toMatch(/^Submit a CM360 report/);
    expect(submitReportTool.title).toMatch(/^Submit CM360 Report$/);
  });
});

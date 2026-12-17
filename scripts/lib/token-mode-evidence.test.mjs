// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  EVIDENCE_DOC_PATH,
  collectTokenModeEvidence,
  renderTokenModeEvidence,
} from "./token-mode-evidence.mjs";

describe("docs/governance/token-mode-evidence.md", () => {
  it("matches the code default and Terraform defaults (run `pnpm run sync:token-mode-evidence`)", () => {
    expect(readFileSync(EVIDENCE_DOC_PATH, "utf8")).toBe(renderTokenModeEvidence());
  });

  it("lists every stable governed connector with a valid mode", () => {
    const { rows } = collectTokenModeEvidence();
    const governed = rows.filter((r) => r.governed);
    expect(governed.length).toBeGreaterThan(0);
    for (const r of governed) expect(["off", "warn", "enforce"]).toContain(r.effective);
  });
});

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STATUS_DOC_PATH, renderVerificationStatus } from "./verification-status.mjs";

describe("docs/verification-status.md", () => {
  it("matches the ledgers and tool hashes (run `pnpm run sync:verification-status`)", () => {
    expect(readFileSync(STATUS_DOC_PATH, "utf-8")).toBe(renderVerificationStatus());
  });
});

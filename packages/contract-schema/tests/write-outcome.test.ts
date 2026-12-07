// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";

import {
  WRITE_OUTCOME_VERSION,
  bulkRowOutcomeFieldsSchema,
  writeOutcomeSchema,
} from "../src/index.js";

const V = WRITE_OUTCOME_VERSION;

describe("writeOutcomeSchema", () => {
  it("accepts an applied outcome, with or without an operation id", () => {
    expect(writeOutcomeSchema.safeParse({ version: V, state: "applied" }).success).toBe(true);
    expect(
      writeOutcomeSchema.safeParse({ version: V, state: "applied", operationId: "A1b2" }).success
    ).toBe(true);
  });

  it("accepts a refused outcome only with evidence", () => {
    expect(writeOutcomeSchema.safeParse({ version: V, state: "refused" }).success).toBe(false);
    expect(
      writeOutcomeSchema.safeParse({
        version: V,
        state: "refused",
        evidence: { kind: "pre_dispatch", message: "data is empty" },
      }).success
    ).toBe(true);
    expect(
      writeOutcomeSchema.safeParse({
        version: V,
        state: "refused",
        evidence: {
          kind: "upstream_rejection",
          httpStatus: 400,
          message: "Invalid parameter",
          platformCode: 100,
        },
      }).success
    ).toBe(true);
  });

  it("rejects evidence on an outcome that is not refused", () => {
    for (const state of ["applied", "unknown"] as const) {
      expect(
        writeOutcomeSchema.safeParse({
          version: V,
          state,
          evidence: { kind: "pre_dispatch", message: "x" },
        }).success
      ).toBe(false);
    }
  });

  it("does not take a 5xx as upstream rejection evidence", () => {
    expect(
      writeOutcomeSchema.safeParse({
        version: V,
        state: "refused",
        evidence: { kind: "upstream_rejection", httpStatus: 503, message: "unavailable" },
      }).success
    ).toBe(false);
  });

  it("rejects an unknown version and an unknown state", () => {
    expect(writeOutcomeSchema.safeParse({ version: 2, state: "applied" }).success).toBe(false);
    expect(writeOutcomeSchema.safeParse({ version: V, state: "failed" }).success).toBe(false);
  });
});

describe("bulkRowOutcomeFieldsSchema", () => {
  it("ties applied to success", () => {
    const ok = (success: boolean, outcome: string) =>
      bulkRowOutcomeFieldsSchema.safeParse({ success, outcome }).success;
    expect(ok(true, "applied")).toBe(true);
    expect(ok(false, "refused")).toBe(true);
    expect(ok(false, "unknown")).toBe(true);
    expect(ok(false, "applied")).toBe(false);
    expect(ok(true, "unknown")).toBe(false);
    expect(ok(true, "refused")).toBe(false);
    expect(ok(false, "maybe")).toBe(false);
  });
});

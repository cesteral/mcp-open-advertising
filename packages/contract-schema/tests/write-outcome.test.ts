// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";

import {
  WRITE_OUTCOME_VERSION,
  bulkRowOutcomeFieldsSchema,
  writeOutcomeReaderSchema,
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

describe("writeOutcomeReaderSchema (2.8.0, #493)", () => {
  const envelope = (evidence: Record<string, unknown>) => ({
    version: V,
    state: "refused",
    evidence: {
      kind: "upstream_envelope_rejection",
      httpStatus: 200,
      platformCode: 40105,
      message: "Invalid access token",
      ...evidence,
    },
    operationId: "202612071234567890ABCDEF",
  });

  it("accepts an envelope rejection: a 2xx carrying the platform's error code", () => {
    expect(writeOutcomeReaderSchema.safeParse(envelope({})).success).toBe(true);
    expect(writeOutcomeReaderSchema.safeParse(envelope({ body: "{}" })).success).toBe(true);
    expect(writeOutcomeReaderSchema.safeParse(envelope({ platformCode: "E1" })).success).toBe(true);
  });

  it("requires the platform code, and a 2xx status", () => {
    expect(writeOutcomeReaderSchema.safeParse(envelope({ platformCode: undefined })).success).toBe(
      false
    );
    expect(writeOutcomeReaderSchema.safeParse(envelope({ platformCode: "" })).success).toBe(false);
    for (const httpStatus of [199, 302, 400, 500]) {
      expect(writeOutcomeReaderSchema.safeParse(envelope({ httpStatus })).success).toBe(false);
    }
  });

  it("is only evidence for a refused outcome", () => {
    const { evidence } = envelope({});
    for (const state of ["applied", "unknown"] as const) {
      expect(writeOutcomeReaderSchema.safeParse({ version: V, state, evidence }).success).toBe(
        false
      );
    }
  });

  it("is not in writeOutcomeSchema: a reader on it fails safe (reads the outcome as malformed)", () => {
    expect(writeOutcomeSchema.safeParse(envelope({})).success).toBe(false);
  });

  it("accepts everything writeOutcomeSchema accepts", () => {
    const outcomes = [
      { version: V, state: "applied" },
      { version: V, state: "unknown", reason: "timeout", operationId: "x" },
      { version: V, state: "refused", evidence: { kind: "pre_dispatch", message: "m" } },
      {
        version: V,
        state: "refused",
        evidence: { kind: "upstream_rejection", httpStatus: 429, message: "m", platformCode: 4 },
      },
    ];
    for (const o of outcomes) {
      expect(writeOutcomeSchema.safeParse(o).success).toBe(true);
      expect(writeOutcomeReaderSchema.safeParse(o).success).toBe(true);
    }
    expect(writeOutcomeReaderSchema.safeParse({ version: V, state: "refused" }).success).toBe(
      false
    );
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

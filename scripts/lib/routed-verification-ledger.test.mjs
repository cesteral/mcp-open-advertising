// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.

import { describe, expect, it } from "vitest";
import { parseRoutedLedger, resolveRouted } from "./routed-verification-ledger.mjs";

const hash = "a".repeat(64);
const entry = {
  status: "routed-verified",
  verifiedDefinitionHash: hash,
  verifiedAt: "2026-12-16",
  checks: ["read-through-gateway"],
  evidence: "x",
};

describe("routed verification ledger", () => {
  it("binds a claim to the definition hash and demotes it when the hash moves", () => {
    expect(resolveRouted(entry, hash).status).toBe("routed-verified");
    expect(resolveRouted(entry, "b".repeat(64))).toEqual({
      status: "not-run",
      demotedFrom: "routed-verified",
    });
    expect(resolveRouted(undefined, hash).status).toBe("not-run");
  });
  it("refuses unbound, unevidenced, unknown-check and unexplained-hidden entries", () => {
    expect(() =>
      parseRoutedLedger({ tools: { t: { ...entry, verifiedDefinitionHash: "x" } } })
    ).toThrow(/Hash/);
    expect(() => parseRoutedLedger({ tools: { t: { ...entry, evidence: "" } } })).toThrow(
      /evidence/
    );
    expect(() => parseRoutedLedger({ tools: { t: { ...entry, checks: ["made-up"] } } })).toThrow(
      /unknown check/
    );
    expect(() => parseRoutedLedger({ tools: { t: { status: "gateway-hidden" } } })).toThrow(
      /reason/
    );
  });
  it("refuses a write marked routed-verified without the full set of write checks", () => {
    const write = { ...entry, checks: ["restricted-preview"] };
    expect(() => parseRoutedLedger({ tools: { t: write } })).toThrow(/routed-partial/);
    expect(() =>
      parseRoutedLedger({ tools: { t: { ...write, status: "routed-partial" } } })
    ).not.toThrow();
    expect(() =>
      parseRoutedLedger({
        tools: {
          t: {
            ...entry,
            checks: ["restricted-preview", "enforce-refusal", "governed-write"],
          },
        },
      })
    ).not.toThrow();
  });
});

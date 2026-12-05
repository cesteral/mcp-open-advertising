// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";

import {
  parseCesteralAnnotation,
  validationOnlyControlIsOn,
  validationOnlyControlSchema,
  type CesteralEffectWriteToolAnnotations,
  type ValidationOnlyControl,
} from "../src/index.js";

const META: ValidationOnlyControl = {
  name: "Meta's validate_only execution option",
  path: ["data", "execution_options"],
  arrayContains: "validate_only",
};

const on = (args: Record<string, unknown>, control: ValidationOnlyControl = META) =>
  validationOnlyControlIsOn(args, control);

describe("validationOnlyControlIsOn — array form", () => {
  it("is on when the array at the path holds the value, beside other values", () => {
    expect(on({ data: { execution_options: ["validate_only"] } })).toBe(true);
    expect(
      on({ data: { name: "x", execution_options: ["include_recommendations", "validate_only"] } })
    ).toBe(true);
  });

  it("is on for the array's JSON text, which a form-encoding connector sends the same", () => {
    expect(on({ data: { execution_options: '["validate_only"]' } })).toBe(true);
  });

  it("is off when the array holds only other values", () => {
    expect(on({ data: { execution_options: ["include_recommendations"] } })).toBe(false);
    expect(on({ data: { execution_options: [] } })).toBe(false);
    expect(on({ data: { execution_options: '["include_recommendations"]' } })).toBe(false);
  });

  it("is off when the path is absent", () => {
    expect(on({})).toBe(false);
    expect(on({ data: { daily_budget: 1 } })).toBe(false);
    expect(on({ execution_options: ["validate_only"] })).toBe(false);
  });

  it.each([
    ["a bare string", "validate_only"],
    ["a number", 1],
    ["true", true],
    ["null", null],
    ["an object", { validate_only: true }],
    ["text that is not JSON", "[validate_only"],
  ])("is off for a non-array at the path (%s)", (_label, value) => {
    expect(on({ data: { execution_options: value } })).toBe(false);
  });

  it("is off when the value is nested deeper than the path", () => {
    expect(on({ data: { execution_options: [["validate_only"]] } })).toBe(false);
    expect(on({ data: { execution_options: [{ value: "validate_only" }] } })).toBe(false);
    expect(on({ data: { targeting: { execution_options: ["validate_only"] } } })).toBe(false);
  });

  it("does not walk a path through an array or a non-object", () => {
    expect(on({ data: [{ execution_options: ["validate_only"] }] })).toBe(false);
    expect(on({ data: "execution_options" })).toBe(false);
  });

  it("reads only own keys", () => {
    const data = Object.create({ execution_options: ["validate_only"] }) as object;
    expect(on({ data })).toBe(false);
  });
});

describe('validationOnlyControlIsOn — "*" segment', () => {
  const BULK: ValidationOnlyControl = {
    ...META,
    path: ["items", "*", "data", "execution_options"],
  };

  it("is on when any element turns it on", () => {
    expect(
      on(
        {
          items: [
            { data: { name: "a" } },
            { data: { execution_options: ["include_recommendations", "validate_only"] } },
          ],
        },
        BULK
      )
    ).toBe(true);
  });

  it("is off when no element does, or the value is not an array", () => {
    expect(
      on({ items: [{ data: { execution_options: ["include_recommendations"] } }] }, BULK)
    ).toBe(false);
    expect(on({ items: { "*": { data: { execution_options: ["validate_only"] } } } }, BULK)).toBe(
      false
    );
    expect(on({ items: [] }, BULK)).toBe(false);
  });
});

describe("validationOnlyControlIsOn — key form (no arrayContains)", () => {
  const KEY: ValidationOnlyControl = { name: "validate_only", path: ["validate_only"] };

  it.each([true, false, null, "true", 1])("is on when the key is present (%j)", (value) => {
    expect(on({ validate_only: value }, KEY)).toBe(true);
  });

  it("is off when it is absent, or present elsewhere", () => {
    expect(on({}, KEY)).toBe(false);
    expect(on({ data: { validate_only: true } }, KEY)).toBe(false);
  });
});

describe("validationOnlyControlSchema", () => {
  it("accepts the array form and the key form", () => {
    expect(validationOnlyControlSchema.safeParse(META).success).toBe(true);
    expect(
      validationOnlyControlSchema.safeParse({ name: "validate_only", path: ["validate_only"] })
        .success
    ).toBe(true);
  });

  it.each([
    ["an empty path", { ...META, path: [] }],
    ["an empty segment", { ...META, path: ["data", ""] }],
    ['a leading "*"', { ...META, path: ["*", "execution_options"] }],
    ["no name", { path: META.path, arrayContains: "validate_only" }],
    ["an empty arrayContains", { ...META, arrayContains: "" }],
  ])("rejects %s", (_label, value) => {
    expect(validationOnlyControlSchema.safeParse(value).success).toBe(false);
  });
});

describe("validationOnlyControls on a write annotation", () => {
  const write: CesteralEffectWriteToolAnnotations = {
    kind: "write",
    writeClass: "effect",
    platform: "meta_ads",
    contractPlatformSlug: "meta",
    contractToolSlug: "bulk_update_entities",
    operation: ["bulk_job"],
    entityKinds: [],
    entityIdArgs: [],
    executableArgsExclude: ["dry_run"],
    validationOnlyControls: [{ ...META, path: ["items", "*", "data", "execution_options"] }],
    schemaVersion: 1,
    contractId: "meta.bulk_update_entities.v1",
    supportsBeforeAfterSnapshot: false,
    requiresValidation: true,
    requiresSimulation: true,
  };

  it("parses and keeps the declaration", () => {
    const r = parseCesteralAnnotation(write);
    expect(r.success).toBe(true);
    if (!r.success || r.data.kind !== "write") throw new Error("expected a write");
    expect(r.data.validationOnlyControls).toEqual(write.validationOnlyControls);
  });

  it("is optional", () => {
    const { validationOnlyControls: _omit, ...without } = write;
    expect(parseCesteralAnnotation(without).success).toBe(true);
  });

  it("rejects a malformed declaration", () => {
    expect(
      parseCesteralAnnotation({ ...write, validationOnlyControls: [{ name: "x", path: [] }] })
        .success
    ).toBe(false);
  });
});

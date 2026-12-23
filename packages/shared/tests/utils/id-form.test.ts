// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { McpError } from "../../src/utils/mcp-errors.js";
import {
  assertIdForms,
  declaredIds,
  FREE_TEXT,
  idForm,
  NUMERIC_ID,
  OPAQUE_TOKEN,
  PLAIN_ID,
  SAFE_INTEGER_ID,
} from "../../src/utils/mcp/id-form.js";

describe("id forms", () => {
  it.each(["0", "7", "123456789", "6987654321098765432"])("NUMERIC_ID accepts %j", (id) => {
    expect(NUMERIC_ID.matches(id)).toBe(true);
  });

  it.each(["", " ", "007", "+7", "-7", "7.0", "7e1", "0x7", "7 ", " 7", "7\n", "7,8", "٧", "abc"])(
    "NUMERIC_ID refuses %j",
    (id) => {
      expect(NUMERIC_ID.matches(id)).toBe(false);
    }
  );

  it("SAFE_INTEGER_ID stops where a JSON number would lose digits", () => {
    expect(SAFE_INTEGER_ID.matches("9007199254740991")).toBe(true);
    expect(SAFE_INTEGER_ID.matches("9007199254740993")).toBe(false);
  });

  it.each([
    "adv123abc",
    "bl-abc123",
    "8adc3db7-8148-4fbf-999c-8a2e1c5b8f0a",
    "amzn1.ads-account.g.abc",
    "campaign_abc123",
  ])("PLAIN_ID accepts %j", (id) => {
    expect(PLAIN_ID.matches(id)).toBe(true);
  });

  it.each([..."/\\?#%&=+;@$!*'()[]{}<>|\"^`, \t\n\u0000é"])("PLAIN_ID refuses %j in an id", (c) => {
    expect(PLAIN_ID.matches(`7${c}7`)).toBe(false);
  });

  it.each(["", ".", ".."])("PLAIN_ID refuses %j", (id) => {
    expect(PLAIN_ID.matches(id)).toBe(false);
  });

  it("OPAQUE_TOKEN takes base64 but no spaces or control characters", () => {
    expect(OPAQUE_TOKEN.matches("ab+/cd==")).toBe(true);
    expect(OPAQUE_TOKEN.matches("ab cd")).toBe(false);
    expect(OPAQUE_TOKEN.matches("ab\r\ncd")).toBe(false);
  });

  it("OPAQUE_TOKEN refuses a dot segment, which encoding leaves as it is", () => {
    expect(OPAQUE_TOKEN.matches(".")).toBe(false);
    expect(OPAQUE_TOKEN.matches("..")).toBe(false);
    expect(OPAQUE_TOKEN.matches("..a")).toBe(true);
  });

  it("idForm matches the whole value, every alternative and every call", () => {
    const form = idForm(/a|b/g, "a or b");
    expect([form.matches("a"), form.matches("a"), form.matches("ax"), form.matches("xb")]).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});

const schema = z
  .object({
    entityId: z.string(),
    campaignId: z.string().optional(),
    entityIds: z.array(z.string()).optional(),
    scope: z.object({ adGroupId: z.string().nullable() }).optional(),
    items: z
      .array(z.object({ entityId: z.string(), data: z.record(z.string(), z.unknown()) }))
      .optional(),
    commitmentIds: z.array(z.object({ commitmentId: z.string() })).optional(),
    target: z
      .union([z.object({ adId: z.string() }), z.array(z.object({ adId: z.string() }))])
      .optional(),
    byName: z.record(z.string(), z.object({ adId: z.string() })).optional(),
    piped: z.preprocess((v) => v, z.object({ adId: z.coerce.string() }).default({ adId: "1" })),
    clickId: z.string().optional(),
    reason: z.string().optional(),
  })
  .superRefine(() => {});

describe("declaredIds", () => {
  it("finds declared id fields at any depth, and nothing inside a free-form payload", () => {
    const input = schema.parse({
      entityId: "1",
      entityIds: ["2", "3"],
      scope: { adGroupId: "4" },
      items: [{ entityId: "5", data: { campaign_id: "x y", id: "z/" } }],
      commitmentIds: [{ commitmentId: "6" }],
      target: [{ adId: "7" }],
      byName: { a: { adId: "8" } },
      piped: { adId: 9 },
      reason: "not an id",
    });
    expect(declaredIds(schema, input).map((d) => [d.path, d.value])).toEqual([
      ["entityId", "1"],
      ["entityIds[0]", "2"],
      ["entityIds[1]", "3"],
      ["scope.adGroupId", "4"],
      ["items[0].entityId", "5"],
      ["commitmentIds[0].commitmentId", "6"],
      ["target[0].adId", "7"],
      ["byName.a.adId", "8"],
      ["piped.adId", "9"],
    ]);
  });
});

describe("assertIdForms", () => {
  const forms = {
    default: NUMERIC_ID,
    fields: { clickId: FREE_TEXT, "scope.adGroupId": PLAIN_ID },
  };
  const check = (input: Record<string, unknown>) =>
    assertIdForms("acme_update_entity", schema, { entityId: "1", ...input }, forms);

  it("accepts ids in the platform's form", () => {
    expect(() =>
      check({ entityIds: ["2"], clickId: "any text", scope: { adGroupId: "ag-1" } })
    ).not.toThrow();
    expect(() => check({ scope: { adGroupId: null } })).not.toThrow();
  });

  it("names every malformed id and never repeats its value", () => {
    let error: unknown;
    try {
      check({ campaignId: "not an id", entityIds: ["2", "also bad"] });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).data).toMatchObject({
      reason: "malformed_id",
      issues: [{ path: "campaignId" }, { path: "entityIds[1]" }],
    });
    expect((error as Error).message).toContain("expected digits only");
    expect((error as Error).message).not.toContain("also bad");
  });
});

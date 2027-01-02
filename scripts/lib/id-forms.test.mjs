// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Fleet-wide id-form ratchet.
//
// Every tool call goes through the shared factory, which refuses an id argument
// that is not in the platform's own id form (packages/shared/src/utils/mcp/id-form.ts).
// This drives each server over MCP: every tool, every id argument, dry run and
// real call. It boots its own servers because it calls tools rather than
// reading what they advertise.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isIdFieldName } from "../../packages/shared/dist/utils/mcp/id-form.js";
import { ROOT, withServerClient } from "./boot-server.mjs";
import { fleetPackages } from "./fleet-snapshot.mjs";
import { toolsOf } from "./fleet-snapshot-inject.mjs";

/** In no platform's form, whatever the field. */
const NEVER_AN_ID = "not an id";
/** Reserved in a URL path: only a field that never reaches a path may take it. */
const NOT_ONE_SEGMENT = "a/b";
/** A dot segment: percent-encoding leaves it as it is, so no id may be one. */
const DOT_SEGMENT = "..";

/**
 * Id arguments that accept more than one path segment, with where the value
 * goes. A field added here must not be written into a request path unencoded,
 * and still refuses `.` and `..`, which encoding does not change.
 */
const LOOSE = {
  "msads-mcp reportRequestId": "opaque handle, sent in the body",
  "msads-mcp scheduleId": "opaque handle, sent in the body",
  "pinterest-mcp taskId": "opaque handle, sent as an encoded query parameter",
  "sa360-mcp clickId": "free text, sent in the body",
  "sa360-mcp conversionId": "free text, sent in the body",
  "sa360-mcp reportId": "opaque handle, encoded into the path",
  "snapchat-mcp taskId": "opaque handle, sent as an encoded query parameter",
  "tiktok-mcp imageIds": "TikTok image ids hold a slash; sent as an encoded query parameter",
  "tiktok-mcp taskId": "opaque handle, sent as an encoded query parameter",
  "ttd-mcp executionId": "GraphQL variable",
  "ttd-mcp jobId": "GraphQL variable",
  "ttd-mcp templateId": "GraphQL variable",
};
/** Free text by design: the advertiser's own values. */
const FREE_TEXT = new Set(["sa360-mcp clickId", "sa360-mcp conversionId"]);

/** The smallest value a wire schema accepts, near enough for the ids beside it to be tested. */
function sample(schema) {
  if (schema?.const !== undefined) return schema.const;
  if (schema?.enum) return schema.enum[0];
  const branch = schema?.anyOf ?? schema?.oneOf;
  if (branch) return sample(branch[0]);
  if (schema?.type === "object") {
    return Object.fromEntries(
      (schema.required ?? []).map((key) => [key, sample(schema.properties?.[key])])
    );
  }
  if (schema?.type === "array") return [sample(schema.items)];
  if (schema?.type === "number" || schema?.type === "integer") return schema.minimum ?? 1;
  if (schema?.type === "boolean") return true;
  return schema?.format === "uri" ? "https://example.com/" : "1";
}

/** Every id field the wire schema declares, as steps from the root; key `0` is an array item. */
function idFields(schema, steps = [], name = "") {
  if (!schema || typeof schema !== "object") return [];
  const own =
    ["string", "number", "integer"].includes(schema.type) && !schema.enum && isIdFieldName(name)
      ? [{ steps, name, type: schema.type, pattern: schema.pattern }]
      : [];
  return [
    ...own,
    ...Object.entries(schema.properties ?? {}).flatMap(([key, child]) =>
      idFields(child, [...steps, { key, schema: child }], key)
    ),
    ...(schema.items
      ? idFields(schema.items, [...steps, { key: 0, schema: schema.items }], name)
      : []),
    ...["anyOf", "oneOf", "allOf"].flatMap((k) =>
      (schema[k] ?? []).flatMap((child) =>
        // The branch taken is the one the containers on the way are built from.
        idFields(child, [...steps.slice(0, -1), { ...steps.at(-1), schema: child }], name)
      )
    ),
  ];
}

/** `input` with `value` in the field at `steps`, building the containers it lacks. */
function withValueAt(input, steps, value) {
  const copy = globalThis.structuredClone(input);
  let node = copy;
  steps.slice(0, -1).forEach(({ key, schema }, i) => {
    const wantsArray = steps[i + 1].key === 0;
    const has = node[key];
    if (typeof has !== "object" || has === null || Array.isArray(has) !== wantsArray) {
      node[key] = wantsArray ? [] : sample(schema);
    }
    node = node[key];
  });
  node[steps.at(-1).key] = value;
  return copy;
}

const textOf = (result) => (result.content ?? []).map((c) => c.text ?? "").join("\n");
const REFUSED = /not a valid id \(expected/;
/** Refused by the input schema itself, so the call says nothing about the id form. */
const SCHEMA_REFUSED = /Invalid arguments for tool/;

const loadTools = async (pkg) =>
  (await import(pathToFileURL(join(ROOT, `packages/${pkg}/dist/mcp-server/tools/index.js`)).href))
    .allTools;

describe("an id argument is in its platform's id form", () => {
  let fetchSpy;
  beforeAll(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("no request may leave this test");
    });
  });
  afterAll(() => fetchSpy.mockRestore());

  it.each(fleetPackages())("%s", { timeout: 60_000 }, async (pkg) => {
    const definitions = new Map((await loadTools(pkg)).map((t) => [t.name, t]));
    const accepted = new Set();
    const loose = new Set();
    const notExercised = new Set();
    const examplesRefused = [];

    await withServerClient(pkg, async (client) => {
      const call = async (name, args) => {
        try {
          return textOf(await client.callTool({ name, arguments: args }));
        } catch (error) {
          return String(error?.message ?? error);
        }
      };

      for (const tool of toolsOf(pkg)) {
        const examples = (definitions.get(tool.name)?.inputExamples ?? []).map((e) => e.input);
        // A documented example is a legitimate call.
        for (const input of examples) {
          const answer = await call(tool.name, input);
          if (REFUSED.test(answer)) examplesRefused.push(`${tool.name}: ${answer}`);
        }

        const inputs = [...examples, sample(tool.inputSchema)];
        const hasDryRun = "dry_run" in (tool.inputSchema.properties ?? {});
        for (const id of idFields(tool.inputSchema)) {
          // A number, or a field its schema already limits, takes neither value.
          if (id.type !== "string" || id.pattern) continue;
          const field = `${tool.name} ${id.steps.map(({ key }) => (key === 0 ? "[]" : key)).join(".")}`;
          const key = `${pkg} ${id.name}`;
          for (const dry_run of hasDryRun ? [true, false] : [undefined]) {
            /** How the calls that got past the input schema were answered: refused or not. */
            const refusals = async (value) => {
              const answers = [];
              for (const input of inputs) {
                const args = withValueAt(input, id.steps, value);
                if (dry_run !== undefined) args.dry_run = dry_run;
                answers.push(await call(tool.name, args));
              }
              return answers
                .filter((a) => REFUSED.test(a) || !SCHEMA_REFUSED.test(a))
                .map((a) => REFUSED.test(a));
            };
            if ((await refusals(NOT_ONE_SEGMENT)).includes(false)) loose.add(key);
            if (FREE_TEXT.has(key)) continue;
            for (const value of [NEVER_AN_ID, DOT_SEGMENT]) {
              const bad = await refusals(value);
              if (bad.length === 0) notExercised.add(field);
              if (bad.includes(false)) accepted.add(`${field} ${value}`);
            }
          }
        }
      }
    });

    expect(examplesRefused, "a documented example is refused").toEqual([]);
    expect([...accepted], "an id in no known form reaches the tool").toEqual([]);
    expect([...notExercised], "no example lets this field be tested").toEqual([]);
    expect([...loose].sort(), "ids that may hold a path separator").toEqual(
      Object.keys(LOOSE).filter((k) => k.startsWith(`${pkg} `))
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

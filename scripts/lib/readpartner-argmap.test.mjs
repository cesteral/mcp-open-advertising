// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Fleet-wide release gate: every governed entity-write tool's `readPartner`
// must be self-describing.
//
// An entity-write contract declares a `readPartner` (the read tool that
// produces its before/after snapshot) plus an `argMap` mapping the write tool's
// arg names to the read tool's arg names. Governance reads the connector's
// manifest and calls the read partner using ONLY that argMap — so if the read
// partner has a REQUIRED arg that no argMap value supplies, the read is not
// satisfiable from the manifest alone (it silently relies on a naming
// convention). Risk #6 of the decision-token plan: DV360's update/delete/
// duplicate argMaps omitted the `entityType` discriminator that
// `dv360_get_entity` requires.
//
// This gate boots each server, reads the real tools/list wire (the exact
// representation governance ingests), and asserts for every governed write with
// a readPartner:
//   - the readPartner tool is advertised by the same server, and
//   - every REQUIRED arg of the readPartner that the write tool can SUPPLY from
//     its own inputs is covered by some argMap value (Object.values(argMap)), and
//   - every argMap entry maps an input of the write tool to an input of the
//     read partner (no entry names a parameter either side lacks).
//
// Required args come from the read partner's wire JSON-Schema `required` array.
// "Can supply" means the write tool declares an input arg of the same name: a
// `create_entity` write has no `entityId` input (the id only exists after the
// create, and governance reads the `after` snapshot by the created id from the
// response, not from the manifest), so the gate must not demand it — while
// `entityType`, which every governed entity write DOES take as input, must
// always be mapped. This is the discriminator DV360 omitted (Risk #6).

import { describe, expect, it } from "vitest";
import { ROOT } from "./boot-server.mjs";
import { toolsOf } from "./fleet-snapshot-inject.mjs";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const packages = readdirSync(join(ROOT, "packages"))
  .filter((p) => p.endsWith("-mcp"))
  .sort();

/** Top-level required args of a tool's wire input schema (empty if none/union). */
function requiredArgs(tool) {
  const schema = tool?.inputSchema;
  return Array.isArray(schema?.required) ? schema.required : [];
}

/**
 * Every input arg name a tool accepts — top-level `properties` plus the union
 * of any `anyOf`/`oneOf` branch properties (discriminated-union schemas, e.g.
 * `*_duplicate_entity`, carry their args inside branches, not at the top).
 */
function inputArgNames(tool) {
  const schema = tool?.inputSchema ?? {};
  const names = new Set(Object.keys(schema.properties ?? {}));
  for (const branch of schema.anyOf ?? schema.oneOf ?? []) {
    for (const name of Object.keys(branch.properties ?? {})) names.add(name);
  }
  return names;
}

/**
 * The top-level fields of a `NormalizedEntitySnapshot` that a read partner must
 * advertise: governance parses its `structuredContent` as one, and rejects the
 * preview of a write whose read returns anything else.
 */
const SNAPSHOT_FIELDS = [
  "schemaVersion",
  "platform",
  "entityKind",
  "platformEntityId",
  "status",
  "budget",
  "schedule",
];

/** Every readPartner problem in one server's advertised tools. */
function readPartnerProblems(pkg, tools) {
  const byName = new Map(tools.map((t) => [t.name, t]));

  const problems = [];
  for (const tool of tools) {
    const readPartner = tool.annotations?.cesteral?.readPartner;
    if (!readPartner) continue;

    const { toolName, argMap } = readPartner;
    const readTool = byName.get(toolName);
    if (!readTool) {
      problems.push(`${tool.name}: readPartner "${toolName}" is not advertised by ${pkg}`);
      continue;
    }
    // Governance reads the before/after snapshot through the read partner, so
    // it must itself be governed: a `cesteral` block with kind "read" and its
    // own manifest entry. `--add-write-stubs` can leave it ungoverned when the
    // contributor has edited get_entity.
    if (readTool.annotations?.cesteral?.kind !== "read") {
      problems.push(
        `${tool.name}: readPartner "${toolName}" has no cesteral block with kind "read"; ` +
          `give it one (see the template's get-entity.tool.ts)`
      );
    }

    const advertised = new Set(Object.keys(readTool.outputSchema?.properties ?? {}));
    const absent = SNAPSHOT_FIELDS.filter((field) => !advertised.has(field));
    if (absent.length > 0) {
      problems.push(
        `${tool.name}: readPartner "${toolName}" advertises no snapshot field(s) ` +
          `[${absent.join(", ")}] — spread readPartnerSnapshotShape into its output ` +
          `schema and return the snapshot at the top level`
      );
    }

    const mappedReadArgs = new Set(Object.values(argMap ?? {}));
    const suppliable = inputArgNames(tool);
    // Only fault required read args the write tool can actually source from
    // its own inputs; response-derived ids (e.g. create's entityId) are out
    // of the manifest's reach and legitimately unmapped.
    const missing = requiredArgs(readTool).filter(
      (arg) => suppliable.has(arg) && !mappedReadArgs.has(arg)
    );
    if (missing.length > 0) {
      problems.push(
        `${tool.name}: readPartner "${toolName}" requires [${missing.join(", ")}] ` +
          `but argMap supplies only [${[...mappedReadArgs].join(", ")}] — ` +
          `add the missing arg(s) to readPartner.argMap`
      );
    }

    // Both sides of every entry must name a real arg. A value the read
    // partner does not accept is stripped by its Zod schema, so the entry
    // is harmless at runtime but tells governance to pass a parameter
    // that does not exist (meta #22: `adAccountId` → meta_get_entity).
    const readArgs = inputArgNames(readTool);
    for (const [writeArg, readArg] of Object.entries(argMap ?? {})) {
      if (!suppliable.has(writeArg)) {
        problems.push(
          `${tool.name}: readPartner.argMap key "${writeArg}" is not an input of ${tool.name}`
        );
      }
      if (!readArgs.has(readArg)) {
        problems.push(
          `${tool.name}: readPartner.argMap maps "${writeArg}" to "${readArg}", ` +
            `which "${toolName}" does not accept`
        );
      }
    }
  }
  return problems;
}

describe("governed write readPartner.argMap self-containment", () => {
  for (const pkg of packages) {
    it(`${pkg}: every readPartner covers its read tool's required args and names real args`, () => {
      const problems = readPartnerProblems(pkg, toolsOf(pkg));
      expect(problems, problems.join("\n")).toEqual([]);
    });
  }
});

describe("readPartnerProblems", () => {
  const write = {
    name: "zz_update_entity",
    inputSchema: { properties: { entityId: {}, entityType: {} } },
    annotations: {
      cesteral: {
        kind: "write",
        readPartner: {
          toolName: "zz_get_entity",
          argMap: { entityId: "entityId", entityType: "entityType" },
        },
      },
    },
  };
  const snapshotOutput = {
    properties: Object.fromEntries(SNAPSHOT_FIELDS.map((field) => [field, {}])),
  };
  const read = (annotations, outputSchema = snapshotOutput) => ({
    name: "zz_get_entity",
    outputSchema,
    inputSchema: {
      properties: { entityId: {}, entityType: {} },
      required: ["entityId", "entityType"],
    },
    annotations,
  });

  it("passes a governed read partner", () => {
    expect(readPartnerProblems("zz-mcp", [write, read({ cesteral: { kind: "read" } })])).toEqual(
      []
    );
  });

  it("fails a read partner with no cesteral read block", () => {
    expect(readPartnerProblems("zz-mcp", [write, read({ readOnlyHint: true })])).toEqual([
      'zz_update_entity: readPartner "zz_get_entity" has no cesteral block with kind "read"; give it one (see the template\'s get-entity.tool.ts)',
    ]);
  });

  it("fails a read partner that returns no snapshot", () => {
    const entityOnly = { properties: { entity: {}, timestamp: {} } };
    expect(
      readPartnerProblems("zz-mcp", [write, read({ cesteral: { kind: "read" } }, entityOnly)])
    ).toEqual([
      'zz_update_entity: readPartner "zz_get_entity" advertises no snapshot field(s) [schemaVersion, platform, entityKind, platformEntityId, status, budget, schedule] — spread readPartnerSnapshotShape into its output schema and return the snapshot at the top level',
    ]);
  });
});

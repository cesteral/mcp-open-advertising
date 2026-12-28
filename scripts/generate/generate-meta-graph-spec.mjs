#!/usr/bin/env node
// Regenerates meta-mcp's vendored Graph field lists
// (packages/meta-mcp/tests/fixtures/graph-spec.json) from one commit of Meta's
// facebook-business-sdk-codegen, read with the GitHub CLI (`gh`). The API
// version is whatever that commit's version.txt says.
//
//   node scripts/generate/generate-meta-graph-spec.mjs <40-hex commit sha>
//
// Then move platform-facts `meta.graph_field_schema` to the same commit.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const REPOSITORY = "facebook/facebook-business-sdk-codegen";
const NODES = [
  "AdAccount",
  "Campaign",
  "AdSet",
  "Ad",
  "AdCreative",
  "CustomAudience",
  "AdsInsights",
  "AdsPixel",
  "AdActivity",
  "HighDemandPeriod",
];
const ENUMS = [
  "adaccountinsights_action_breakdowns_enum_param",
  "adaccountinsights_breakdowns_enum_param",
];
const OUTPUT = fileURLToPath(
  new URL("../../packages/meta-mcp/tests/fixtures/graph-spec.json", import.meta.url)
);

const commit = process.argv[2] ?? "";
if (!/^[0-9a-f]{40}$/.test(commit)) {
  console.error("usage: generate-meta-graph-spec.mjs <40-hex commit sha>");
  process.exit(2);
}

const files = [
  "api_specs/specs/version.txt",
  ...NODES.map((node) => `api_specs/specs/${node}.json`),
  "api_specs/specs/enum_types.json",
];

const read = (path) =>
  execFileSync(
    "gh",
    [
      "api",
      `repos/${REPOSITORY}/contents/${path}?ref=${commit}`,
      "-H",
      "Accept: application/vnd.github.raw",
    ],
    { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 }
  );
const sortedUnique = (values) => [...new Set(values)].sort();

const apiVersion = read(files[0]).trim();
const fields = Object.fromEntries(
  NODES.map((node) => [
    node,
    sortedUnique(JSON.parse(read(`api_specs/specs/${node}.json`)).fields.map((f) => f.name)),
  ])
);
const enumTypes = JSON.parse(read("api_specs/specs/enum_types.json"));
const enums = Object.fromEntries(
  ENUMS.map((name) => {
    const found = enumTypes.find((e) => e.name === name);
    if (!found) throw new Error(`enum_types.json has no ${name} at ${commit}`);
    return [name, sortedUnique(found.values)];
  })
);

const description =
  `Field names Meta's own generated API specs declare for Graph/Marketing API ${apiVersion}, ` +
  "vendored so meta-mcp's hard-coded default field lists and insights catalog are checked " +
  "against them hermetically (#229). Regenerate with " +
  "scripts/generate/generate-meta-graph-spec.mjs; never hand-edit a list. Graph rejects a " +
  "request naming a field its node does not have with (#100), so a stale name here breaks " +
  "every default-fields read.";

writeFileSync(
  OUTPUT,
  JSON.stringify(
    { description, source: { repository: REPOSITORY, commit, apiVersion, files }, fields, enums },
    null,
    2
  ) + "\n"
);
console.log(`${OUTPUT}: ${apiVersion} from ${commit}`);

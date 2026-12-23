import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeDefinitionHash } from "@cesteral/contract-hash";
import {
  ADMISSION_EFFECTS,
  CHANGES,
  compareReleases,
  EVIDENCE_FINDINGS,
} from "../lib/release-compare/compare.mjs";
import { changedWindow, diffDependencies, fileKind } from "../lib/release-compare/classify.mjs";
import { renderComparison } from "../lib/release-compare/render.mjs";
import { diffSchema } from "../lib/release-compare/schema-diff.mjs";
import { buildSourceGraph, TOKEN_SEPARATOR } from "../lib/release-compare/source-graph.mjs";

/**
 * The release comparison exists for changes that move no hash, so most of this
 * drives a small two-server fleet, on disk, through changes of that kind.
 */

const DEFS = "src/mcp-server/tools/definitions";
const toolFile = (name, body, imports = "") => `
${imports}
export async function logic(input: { id: string }, service: Api) { ${body} }
export const tool = { name: "${name}", description: "d", logic };
`;

const BASE = {
  "packages/shared/package.json": `{ "name": "@cesteral/shared", "version": "1.0.0" }`,
  "packages/shared/src/index.ts": `
    export { register } from "./register.js";
    export { Base } from "./base.js";
  `,
  "packages/shared/src/register.ts": `
    // Runs for every tool.
    export function register(tools: { name: string }[]) { return tools.length; }
  `,
  "packages/shared/src/base.ts": `
    export abstract class Base {
      send(body: unknown) { return this.dispatch(body); }
      protected abstract dispatch(body: unknown): unknown;
    }
  `,
  "packages/alpha-mcp/package.json": `{ "name": "@cesteral/alpha-mcp", "version": "1.0.0" }`,
  "packages/alpha-mcp/src/mcp-server/server.ts": `
    import { register } from "@cesteral/shared";
    import { tools } from "./tools/definitions/index.js";
    import "../setup.js";
    export function createMcpServer() { return register(tools); }
  `,
  "packages/alpha-mcp/src/setup.ts": `globalThis.setTimeout(() => {}, 1);`,
  "packages/alpha-mcp/src/service.ts": `
    import { Base } from "@cesteral/shared";
    export interface Api { read(id: string, extra: object): unknown; }
    export class Service extends Base implements Api {
      read(id: string, extra: object) { return { id, ...extra }; }
      write(id: string) { this.check(id); return this.send({ id }); }
      get(id: string) { return id; }
      private check(id: string) { if (!id) throw new Error("no id"); }
      protected dispatch(body: unknown) { return body; }
      unused() { return 1; }
    }
  `,
  [`packages/alpha-mcp/${DEFS}/index.ts`]: `
    import { tool as read } from "./read.tool.js";
    import { tool as write } from "./write.tool.js";
    import { tool as local } from "./local.tool.js";
    export const tools = [read, write, local];
  `,
  [`packages/alpha-mcp/${DEFS}/read.tool.ts`]: toolFile(
    "alpha_read",
    "return service.read(input.id, {});",
    `import type { Api } from "../../../service.js";`
  ),
  [`packages/alpha-mcp/${DEFS}/write.tool.ts`]: toolFile(
    "alpha_write",
    "return new Service().write(input.id);",
    `import { Service, type Api } from "../../../service.js";`
  ),
  // A Map lookup shares its name with Service.get and must not be taken for it.
  [`packages/alpha-mcp/${DEFS}/local.tool.ts`]: toolFile(
    "alpha_local",
    "return new Map<string, string>().get(input.id);",
    `import type { Api } from "../../../service.js";`
  ),
  "packages/beta-mcp/package.json": `{ "name": "@cesteral/beta-mcp", "version": "1.0.0" }`,
  "packages/beta-mcp/src/mcp-server/server.ts": `
    import { register } from "@cesteral/shared";
    import { tool } from "./tools/definitions/read.tool.js";
    export function createMcpServer() { return register([tool]); }
  `,
  [`packages/beta-mcp/${DEFS}/read.tool.ts`]: `
    export const tool = { name: "beta_read", description: "d", logic: () => 1 };
  `,
};

const wireTool = (name, extra = {}) => ({
  name,
  description: "d",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  annotations: {
    readOnlyHint: !name.endsWith("_write"),
    ...(name.startsWith("alpha") ? { cesteral: { kind: "x" } } : {}),
  },
  ...extra,
});
const server = (tools) => ({
  instructions: "",
  capabilities: {},
  tools,
  prompts: [],
  resources: [],
  resourceTemplates: [],
  cacheHints: {},
});
const WIRE = {
  "alpha-mcp": server([wireTool("alpha_read"), wireTool("alpha_write"), wireTool("alpha_local")]),
  "beta-mcp": server([wireTool("beta_read")]),
};
const hashOf = (name) => computeDefinitionHash(wireTool(name));

const dirs = [];
function graphOf(files) {
  const root = mkdtempSync(join(tmpdir(), "compare-releases-test-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return buildSourceGraph(root);
}
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function release(ref, graph, overrides = {}) {
  const wire = overrides.wire ?? WIRE;
  return {
    ref,
    sha: ref.padEnd(40, "0"),
    wire,
    graph,
    snapshot: Object.fromEntries(
      Object.entries(wire).map(([pkg, s]) => [
        pkg,
        Object.fromEntries(s.tools.map((t) => [t.name, computeDefinitionHash(t)])),
      ])
    ),
    ledgers: {},
    routed: {},
    manifests: { "alpha-mcp": { version: "1.0.0" }, "beta-mcp": { version: "1.0.0" } },
    lockfile: "",
    ...overrides,
  };
}

const live = (hash, extra = {}) => ({
  status: "live-verified",
  verifiedDefinitionHash: hash,
  verifiedAt: "2026-01-01",
  evidence: "fixture",
  ...extra,
});

let base;
beforeAll(() => {
  base = graphOf(BASE);
});

/** The report for BASE against BASE with some files replaced. */
function change(edits, { from = {}, to = {}, context = {} } = {}) {
  const next = Object.keys(edits).length ? graphOf({ ...BASE, ...edits }) : base;
  return compareReleases(release("old", base, from), release("new", next, to), {
    files: Object.keys(edits).map((path) => ({ path, status: "modified" })),
    ...context,
  });
}
const SERVICE = "packages/alpha-mcp/src/service.ts";
const editService = (from, to) => {
  expect(BASE[SERVICE]).toContain(from);
  return { [SERVICE]: BASE[SERVICE].replace(from, to) };
};
const changes = (report) => Object.fromEntries(report.tools.map((t) => [t.tool, t.change]));
const NOTHING = {
  alpha_read: "no_change_detected",
  alpha_write: "no_change_detected",
  alpha_local: "no_change_detected",
  beta_read: "no_change_detected",
};

describe("a change that moves no hash", () => {
  it("finds a reordered spread behind an interface, for the tool that calls it only", () => {
    const report = change(editService("{ id, ...extra }", "{ ...extra, id }"));
    expect(report.summary.hashesMoved).toBe(0);
    expect(changes(report)).toEqual({ ...NOTHING, alpha_read: "code_changed" });
    const [code] = report.tools.find((t) => t.tool === "alpha_read").code;
    expect(code.declaration).toBe(`${SERVICE}#Service.read`);
    expect(code.reachedThrough[0]).toBe("tool");
  });

  it("finds a removed check, though nothing in the newer release refers to it", () => {
    const text = BASE[SERVICE].replace("this.check(id); ", "").replace(/private check.*\n/, "\n");
    const report = change({ [SERVICE]: text });
    expect(changes(report)).toEqual({ ...NOTHING, alpha_write: "code_changed" });
    expect(report.tools.find((t) => t.tool === "alpha_write").code.map((c) => c.change)).toContain(
      "removed"
    );
  });

  it("follows a base class call into the subclass", () => {
    const report = change(
      editService(
        "dispatch(body: unknown) { return body",
        "dispatch(body: unknown) { return [body]"
      )
    );
    expect(changes(report)).toEqual({ ...NOTHING, alpha_write: "code_changed" });
  });

  it("does not take a library method for a class member of the same name", () => {
    const report = change(editService("{ return id; }", "{ return id + id; }"));
    expect(changes(report)).toEqual(NOTHING);
    expect(report.cannotDetermine.changedCodeNotTraced).toEqual([`${SERVICE}#Service.get`]);
  });

  it("marks shared runtime code for every tool of every server that runs it", () => {
    const path = "packages/shared/src/register.ts";
    const report = change({ [path]: BASE[path].replace("tools.length", "tools.length + 1") });
    expect(new Set(Object.values(changes(report)))).toEqual(new Set(["shared_runtime_changed"]));
    expect(report.declarations[0].allToolsOfServers).toEqual(["alpha-mcp", "beta-mcp"]);
  });

  it("counts code that only runs on import, for that server alone", () => {
    const path = "packages/alpha-mcp/src/setup.ts";
    const report = change({ [path]: BASE[path].replace("1)", "2)") });
    expect(changes(report)).toMatchObject({
      alpha_local: "shared_runtime_changed",
      beta_read: "no_change_detected",
    });
  });

  it("ignores comments and formatting, and says that the file changed", () => {
    const report = change({ [SERVICE]: `// note\n${BASE[SERVICE].replaceAll("; ", ";\n")}` });
    expect(changes(report)).toEqual(NOTHING);
    expect(report.files[0]).toMatchObject({ changedDeclarations: 0 });
    expect(report.files[0].note).toMatch(/Only comments/);
  });
});

describe("what it could not determine", () => {
  it("lists changed code that no tool was seen to use", () => {
    const report = change(editService("unused() { return 1", "unused() { return 2"));
    expect(report.cannotDetermine.changedCodeNotTraced).toEqual([`${SERVICE}#Service.unused`]);
    expect(renderComparison(report)).toContain("no tool or server was seen to use it");
  });

  it("lists a tool whose code it cannot find, and sends it to a person", () => {
    const wire = { ...WIRE, "beta-mcp": server([wireTool("beta_read"), wireTool("beta_new")]) };
    const report = change({}, { from: { wire }, to: { wire } });
    expect(report.cannotDetermine.toolsWithoutTracedCode).toEqual(["beta-mcp/beta_new"]);
    expect(report.tools.find((t) => t.tool === "beta_new").personMustReview).toEqual([
      "code_not_traced",
    ]);
  });

  it("lists a committed hash that its own server does not give", () => {
    const report = change({}, { to: { snapshot: {} } });
    expect(report.cannotDetermine.hashDisagreements).toHaveLength(4);
  });

  it("lists a file of an unknown kind", () => {
    const report = change({}, { context: { files: [{ path: "odd.bin", status: "added" }] } });
    expect(report.cannotDetermine.unclassifiedFiles).toEqual(["odd.bin"]);
  });
});

describe("evidence and admission", () => {
  const hash = hashOf("alpha_read");
  const ledgers = { "alpha-mcp": { alpha_read: live(hash) } };
  const read = (report) => report.tools.find((t) => t.tool === "alpha_read");

  it("says when live evidence covers the definition but not the changed code", () => {
    const report = change(editService("{ id, ...extra }", "{ ...extra, id }"), {
      from: { ledgers },
      to: { ledgers },
      context: {
        admittedHashes: [hash],
        tags: [
          { tag: "v1.0.0", snapshot: { "alpha-mcp": { alpha_read: hash } } },
          { tag: "v1.1.0", snapshot: { "alpha-mcp": { alpha_read: "other" } } },
        ],
      },
    });
    expect(read(report).evidence).toMatchObject({
      finding: "same_definition_code_changed",
      releasesWithThatDefinition: ["v1.0.0"],
    });
    expect(read(report).admission).toEqual({
      effect: "same_hash_hides_a_code_change",
      fromHashInAdmittedList: true,
      toHashInAdmittedList: true,
    });
  });

  it("separates evidence lost in this release from evidence lost before it", () => {
    const wire = {
      ...WIRE,
      "alpha-mcp": server([
        wireTool("alpha_read", { description: "changed" }),
        wireTool("alpha_write"),
        wireTool("alpha_local"),
      ]),
    };
    const lost = change({}, { from: { ledgers }, to: { ledgers, wire } });
    expect(read(lost)).toMatchObject({
      change: "definition_changed",
      evidence: { finding: "definition_no_longer_matches" },
      admission: { effect: "new_hash_not_yet_admitted" },
    });
    const stale = { "alpha-mcp": { alpha_read: live("0".repeat(64)) } };
    const before = change({}, { from: { ledgers: stale }, to: { ledgers: stale } });
    expect(read(before).evidence.finding).toBe("already_out_of_date_before");
  });

  it("tells a new live run from an edited note", () => {
    const withEntry = (extra) => ({ "alpha-mcp": { alpha_read: live(hash, extra) } });
    const edited = change({}, { from: { ledgers }, to: { ledgers: withEntry({ evidence: "e" }) } });
    expect(read(edited).evidence).toMatchObject({
      finding: "same_definition_no_change_detected",
      recordTextEdited: true,
    });
    const rerun = change(
      {},
      { from: { ledgers }, to: { ledgers: withEntry({ verifiedAt: "2026-02-02" }) } }
    );
    expect(read(rerun).evidence.finding).toBe("recorded_between_these_releases");
  });
});

describe("the report never judges", () => {
  it("has no value or sentence that clears a tool, even when nothing changed", () => {
    const report = change({});
    expect(changes(report)).toEqual(NOTHING);
    for (const t of report.tools) {
      expect(CHANGES).toContain(t.change);
      expect(EVIDENCE_FINDINGS).toContain(t.evidence.finding);
      expect(ADMISSION_EFFECTS).toContain(t.admission.effect);
    }
    const text = `${JSON.stringify(report)}\n${renderComparison(report)}`;
    expect(text).not.toMatch(
      /\b(safe|approved?|passed|no (action|review) (is )?(needed|required)|ready)\b/i
    );
    expect(report.limits.length).toBeGreaterThan(0);
    expect(report.notice).toMatch(/for a person to review/);
  });

  it("is the same for the same input", () => {
    const edit = editService("{ id, ...extra }", "{ ...extra, id }");
    expect(JSON.stringify(change(edit))).toBe(JSON.stringify(change(edit)));
  });
});

describe("definition differences", () => {
  const object = (properties, required = []) => ({ type: "object", properties, required });
  const diff = (a, b) => diffSchema(a, b).map((d) => `${d.path} ${d.change}`);

  it("names the field, and puts prose last", () => {
    const from = object({ a: { type: "string", maxLength: 9 }, gone: { type: "string" }, b: {} });
    const to = object(
      { a: { type: "string", maxLength: 5, description: "x" }, b: {}, n: { type: "string" } },
      ["b"]
    );
    expect(diff(from, to)).toEqual([
      "$.gone removed",
      "$.b became_required",
      "$.a constraint_changed",
      "$.n added",
      "$.a text_changed",
    ]);
  });

  it("looks inside arrays, unions and maps", () => {
    const nest = (type) =>
      object({
        list: { type: "array", items: object({ x: { type } }) },
        either: { anyOf: [{ type: "null" }, { type }] },
        map: { type: "object", additionalProperties: { type } },
      });
    expect(diff(nest("string"), nest("number"))).toEqual([
      "$.either.anyOf[1] constraint_changed",
      "$.list[].x constraint_changed",
      "$.map.additionalProperties constraint_changed",
    ]);
  });

  it("does not report the order of keys", () => {
    expect(diff({ type: "string", minLength: 1 }, { minLength: 1, type: "string" })).toEqual([]);
  });
});

describe("sorting changes", () => {
  it("shows a moved line as a change", () => {
    const code = (s) => s.split(" ").join(TOKEN_SEPARATOR);
    expect(changedWindow(code("a b c d"), code("a c b d"), 0)).toEqual(["b", "c", "c", "b"]);
  });

  it.each([
    ["packages/x-mcp/src/a.ts", "source"],
    ["packages/x-mcp/src/testkit/a.ts", "test"],
    ["packages/x-mcp/verification.json", "verification_evidence"],
    ["packages/x-mcp/package.json", "build_inputs"],
    ["terraform/main.tf", "deployment"],
    ["scripts/deploy.sh", "deployment"],
    ["scripts/lib/x.mjs", "tooling"],
    ["docs/a.md", "documentation"],
    ["something-new", "unclassified"],
  ])("%s is %s", (path, kind) => expect(fileKind(path)).toBe(kind));

  it("compares locked versions, scoped names included", () => {
    const lock = (v) =>
      `lockfileVersion: '9.0'\n\npackages:\n\n  '@s/a@${v}':\n    resolution: {}\n\n  b@1.0.0:\n    resolution: {}\n\nsnapshots:\n\n  c@9.9.9: {}\n`;
    expect(diffDependencies(lock("1.0.0"), lock("1.1.0"))).toEqual([
      { name: "@s/a", from: ["1.0.0"], to: ["1.1.0"] },
    ]);
  });
});

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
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
import {
  changedWindow,
  diffDependencies,
  fileKind,
  pullRequestOf,
} from "../lib/release-compare/classify.mjs";
import {
  buildEnv,
  changedFiles,
  existingCheckout,
  git,
  runIsolated,
} from "../lib/release-compare/checkout.mjs";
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
    expect(report.files[0].note).toBe("No change found in what runs.");
  });
});

describe("what it could not determine", () => {
  it("lists changed code that no tool was seen to use", () => {
    const report = change(editService("unused() { return 1", "unused() { return 2"));
    expect(report.cannotDetermine.changedCodeNotTraced).toEqual([`${SERVICE}#Service.unused`]);
    expect(renderComparison(report)).toContain("What uses it was not found");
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

  it.each([
    ["packages/x-mcp/src/fixtures/a.ts", "source"],
    ["packages/x-mcp/src/test/a.ts", "source"],
    ["packages/x-mcp/src/a.js", "source"],
    ["packages/x-mcp/src/a.json", "source_data"],
    ["packages/x-mcp/tests/fixtures/a.json", "test"],
    ["patches/a.patch", "build_inputs"],
  ])("%s is %s, because it ships", (path, kind) => expect(fileKind(path)).toBe(kind));

  it("takes (#N) for a pull request only where a squash merge would put it", () => {
    expect(pullRequestOf("Merge pull request #12 from a/b", false)).toBe(12);
    expect(pullRequestOf("feat: x (#13)", true)).toBe(13);
    expect(pullRequestOf("feat: x (#14)", false)).toBeNull();
  });
});

describe("third-party code", () => {
  const lock = ({
    version = "1.0.0",
    deep = "2.0.0",
    hash = "h",
    extra = "",
  } = {}) => `lockfileVersion: '9.0'
${extra}
importers:

  packages/alpha-mcp:
    dependencies:
      '@cesteral/shared':
        specifier: workspace:*
        version: link:../shared

  packages/beta-mcp:
    devDependencies:
      '@s/direct':
        specifier: ^1.0.0
        version: ${version}(peer@1.0.0)

  packages/shared:
    optionalDependencies:
      '@s/direct':
        specifier: ^1.0.0
        version: ${version}(peer@1.0.0)

packages:

  '@s/direct@1.0.0':
    resolution: {integrity: ${hash}}

  '@s/direct@1.1.0':
    resolution: {integrity: ${hash}}

  deep@2.0.0:
    resolution: {integrity: d}

  deep@2.1.0:
    resolution: {integrity: d}

snapshots:

  '@s/direct@1.0.0(peer@1.0.0)':
    optionalDependencies:
      deep: ${deep}

  '@s/direct@1.1.0(peer@1.0.0)': {}

  deep@2.0.0: {}

  deep@2.1.0: {}
`;
  const servers = ["alpha-mcp", "beta-mcp"];
  const byServer = (a, b) => diffDependencies(a, b, servers).byServer;

  it("follows a workspace link and a dependency's dependency, and leaves development ones out", () => {
    expect(byServer(lock(), lock({ version: "1.1.0" }))).toEqual({
      "alpha-mcp": ["@s/direct@1.0.0", "@s/direct@1.1.0", "deep@2.0.0"],
      "beta-mcp": [],
    });
    expect(byServer(lock(), lock({ deep: "2.1.0" }))["alpha-mcp"]).toEqual([
      "deep@2.0.0",
      "deep@2.1.0",
    ]);
  });

  it("sees other content under the same version, a patch, and through CRLF", () => {
    const diff = diffDependencies(lock(), lock({ hash: "other" }), servers);
    expect(diff.packages).toMatchObject([{ name: "@s/direct", sameVersionOtherContent: true }]);
    expect(diff.byServer["alpha-mcp"]).toEqual(["@s/direct@1.0.0"]);
    const patched = lock({ extra: "\npatchedDependencies:\n  deep@2.0.0: abc\n" });
    expect(diffDependencies(lock(), patched, servers).settings).toEqual(["patchedDependencies"]);
    expect(byServer(lock(), patched)["alpha-mcp"]).toEqual(["patchedDependencies"]);
    const crlf = (t) => t.replaceAll("\n", "\r\n");
    expect(byServer(crlf(lock()), crlf(lock({ deep: "2.1.0" })))["alpha-mcp"]).toHaveLength(2);
  });

  it("marks the tools of the servers that install it", () => {
    const report = change(
      {},
      { from: { lockfile: lock() }, to: { lockfile: lock({ version: "1.1.0" }) } }
    );
    expect(changes(report)).toMatchObject({
      alpha_read: "dependencies_changed",
      beta_read: "no_change_detected",
    });
    const read = report.tools.find((t) => t.tool === "alpha_read");
    expect(read.admission.effect).toBe("same_hash_hides_a_code_change");
    expect(renderComparison(report)).toContain("Changed third-party code");
  });
});

/**
 * One tool per way of reaching code. Each case changes what the tool does and
 * names the tool that must be marked, or the list that must own up to the gap.
 */
describe("ways a change can hide", () => {
  const P = "packages/alpha-mcp/src";
  const tools = {
    imported: [`return amount(1);`, `import { gross as amount } from "../../../money.js";`],
    reexported: [`return helper(1);`, `import { helper } from "../../../barrel.js";`],
    starred: [`return starred(1);`, `import { starred } from "../../../barrel.js";`],
    library: [
      `return same(a, b);`,
      `import { timingSafeEqual as same } from "node:crypto"; declare const a: any, b: any;`,
    ],
    dynamic: [`const { verify } = await import("../../../jwt.js"); return verify();`, ``],
    parameter: [
      `return take({ read: () => 1 } as any);`,
      `import { take } from "../../../patterns.js";`,
    ],
    untyped: [`const { onlyHere } = ctx; return onlyHere();`, `declare const ctx: any;`],
    literal_object: [`return api().run();`, `import { api } from "../../../patterns.js";`],
    class_expression: [
      `return expressed().go();`,
      `import { expressed } from "../../../patterns.js";`,
    ],
    quoted: [`return new Quoted()["say"]();`, `import { Quoted } from "../../../patterns.js";`],
    any_call: [`return (ctx.uniqueCall)(1);`, `declare const ctx: any;`],
    json: [
      `return JSON.stringify(new Quoted());`,
      `import { Quoted } from "../../../patterns.js";`,
    ],
    decorated: [`return new Decorated();`, `import { Decorated } from "../../../patterns.js";`],
    initialised: [
      `return new Initialised();`,
      `import { Initialised } from "../../../patterns.js";`,
    ],
    plain_js: [`return plain();`, `import { plain } from "../../../plain.js";`],
    asi: [`return asi(1);`, `import { asi } from "../../../patterns.js";`],
    behind_barrel: [
      `return same(a, b);`,
      `import { same } from "../../../barrel.js"; declare const a: any, b: any;`,
    ],
    as_list: [
      `return Object.values(all).map((f) => f(1));`,
      `import * as all from "../../../v1.js";`,
    ],
    lazy_list: [`const all = await import("../../../jwt.js"); return Object.values(all);`, ``],
    unpacked: [`return unpacks;`, `import { unpacks } from "../../../patterns.js";`],
    merged: [`return Merged.merges;`, `import { Merged } from "../../../patterns.js";`],
    computed: [`return table[input.id]!();`, `declare const table: Record<string, () => unknown>;`],
  };
  const TREE = {
    ...Object.fromEntries(Object.entries(BASE).filter(([p]) => !p.startsWith(P))),
    "packages/alpha-mcp/package.json": BASE["packages/alpha-mcp/package.json"],
    [`${P}/money.ts`]: `export const gross = (n: number) => n; export const net = (n: number) => n - 1;`,
    [`${P}/v1.ts`]: `export const helper = (n: number) => n; export const starred = (n: number) => n;`,
    [`${P}/v2.ts`]: `export const helper = (n: number) => -n; export const starred = (n: number) => -n;`,
    [`${P}/barrel.ts`]: `export { helper } from "./v1.js";\nexport * from "./v1.js";
      export { timingSafeEqual as same } from "node:crypto";`,
    [`${P}/jwt.ts`]: `export function verify() { return ["exp"]; }`,
    [`${P}/plain.js`]: `export function plain() { return 1; }`,
    [`${P}/patterns.ts`]: `
      interface Api { read(): number; }
      interface Runner { run(): number; }
      interface Goer { go(): number; }
      const mark = (n: number) => (c: unknown) => c;
      export class Reader implements Api { read() { return 10; } }
      export function take({ read }: Api) { return read(); }
      export function hidden() { return { onlyHere() { return 20; }, uniqueCall() { return 21; } }; }
      export function makeRunner(): Runner { return { run() { return 30; } }; }
      export function api(): Runner { return registry[0]!; }
      const registry: Runner[] = [];
      export const Expressed = class implements Goer { go() { return 40; } };
      export function expressed(): Goer { return pool[0]!; }
      const pool: Goer[] = [];
      export class Quoted { "say"() { return 50; } toJSON() { return 60; } }
      @mark(70) export class Decorated {}
      export class Initialised { value = 80; constructor() { this.value += 81; } }
      export function asi(x: number) { return x; }
      export const { unpacks } = { unpacks: 1 };
      export type Merged = { merges: number };
      export const Merged = { merges: 1 };
      let n = 1;
      n = n + 1;
      export const loaded = n;
    `,
    [`${P}/mcp-server/resources/text.ts`]: `import { shape } from "../../shape.js"; export const text = shape();`,
    [`${P}/shape.ts`]: `export function shape() { return "a"; }`,
    [`${P}/mcp-server/server.ts`]: BASE["packages/alpha-mcp/src/mcp-server/server.ts"].replace(
      `import "../setup.js";`,
      ""
    ),
    [`${P}/mcp-server/tools/definitions/index.ts`]: `${Object.keys(tools)
      .map((t) => `import { tool as ${t} } from "./${t}.tool.js";`)
      .join("\n")}\nexport const tools = [${Object.keys(tools).join(", ")}];`,
    ...Object.fromEntries(
      Object.entries(tools).map(([t, [body, imports]]) => [
        `${P}/mcp-server/tools/definitions/${t}.tool.ts`,
        toolFile(`alpha_${t}`, body, `${imports}\ntype Api = unknown;`),
      ])
    ),
  };
  const wire = {
    "alpha-mcp": server(Object.keys(tools).map((t) => wireTool(`alpha_${t}`))),
    "beta-mcp": WIRE["beta-mcp"],
  };
  let before;
  beforeAll(() => {
    before = graphOf(TREE);
  });
  const after = (file, from, to) => {
    const path = file.startsWith("packages/") ? file : `${P}/${file}`;
    expect(TREE[path]).toContain(from);
    const edited = graphOf({ ...TREE, [path]: TREE[path].replace(from, to) });
    return compareReleases(release("old", before, { wire }), release("new", edited, { wire }), {
      files: [{ path, status: "modified" }],
    });
  };
  const definition = (t) => `mcp-server/tools/definitions/${t}.tool.ts`;

  it.each([
    ["imported", definition("imported"), "gross as amount", "net as amount"],
    ["reexported", "barrel.ts", `{ helper } from "./v1.js"`, `{ helper } from "./v2.js"`],
    ["starred", "barrel.ts", `* from "./v1.js"`, `* from "./v2.js"`],
    [
      "library",
      definition("library"),
      `{ timingSafeEqual as same } from "node:crypto"`,
      `{ isDeepStrictEqual as same } from "node:util"`,
    ],
    ["dynamic", "jwt.ts", `["exp"]`, `[]`],
    ["parameter", "patterns.ts", "return 10", "return 11"],
    ["untyped", "patterns.ts", "return 20", "return 22"],
    ["any_call", "patterns.ts", "return 21", "return 22"],
    ["literal_object", "patterns.ts", "return 30", "return 31"],
    ["class_expression", "patterns.ts", "return 40", "return 41"],
    ["quoted", "patterns.ts", "return 50", "return 51"],
    ["json", "patterns.ts", "return 60", "return 61"],
    ["decorated", "patterns.ts", "@mark(70)", "@mark(71)"],
    ["initialised", "patterns.ts", "value = 80", "value = 82"],
    ["initialised", "patterns.ts", "+= 81", "+= 82"],
    ["plain_js", "plain.js", "return 1", "return 2"],
    [
      "behind_barrel",
      "barrel.ts",
      `timingSafeEqual as same } from "node:crypto"`,
      `isDeepStrictEqual as same } from "node:util"`,
    ],
    ["as_list", "v1.ts", "helper = (n: number) => n", "helper = (n: number) => n + 1"],
    ["as_list", "v1.ts", "export const starred", "export const extra = 1; export const starred"],
    ["lazy_list", "jwt.ts", `["exp"]`, `[]`],
    ["unpacked", "patterns.ts", "unpacks: 1", "unpacks: 2"],
    ["merged", "patterns.ts", "merges: 1", "merges: 2"],
    ["asi", "patterns.ts", "{ return x; }", "{ return\n x; }"],
  ])("marks %s when %s changes", (tool, file, from, to) => {
    const report = after(file, from, to);
    const row = report.tools.find((t) => t.tool === `alpha_${tool}`);
    expect(row.change).toBe("code_changed");
    expect(row.personMustReview).toContain("code_changed");
    // Not by marking everything.
    expect(changes(report).beta_read).toBe("no_change_detected");
    expect(changes(report).alpha_computed).toBe("no_change_detected");
  });

  it("names both targets of a switched import", () => {
    const report = after(definition("imported"), "gross as amount", "net as amount");
    expect(report.declarations).toHaveLength(1);
    expect(report.declarations[0]).toMatchObject({
      change: "retargeted",
      targets: {
        from: [`amount -> ${P}/money.ts#gross`],
        to: [`amount -> ${P}/money.ts#net`],
      },
    });
  });

  it.each([
    ["ctx.nobodyDefinesThis()", 1],
    [`ctx["nobodyDefinesThis"]()`, 1],
    ["ctx[ctx.key]()", 1],
    ["const g = table[key]; return g()", 1],
    ["const { [key]: x } = ctx; return x", 1],
    ["return import(key)", 1],
    [`return import("./nowhere.js")`, 1],
    ["return ctx.onlyAField", 0],
    [`return "text".trim()`, 0],
  ])("counts %s as %i not followed", (body, blind) => {
    const { decls } = graphOf({
      "packages/a-mcp/package.json": `{ "name": "a" }`,
      "packages/a-mcp/src/a.ts": `declare const ctx: any; declare const key: string;
        declare const table: Record<string, () => void>;
        export async function f() { ${body}; }`,
    });
    expect(decls.find((d) => d.name === "f").blind).toBe(blind);
  });

  it("counts a call it cannot follow, and says so on the tool", () => {
    const report = after("shape.ts", `"a"`, `"b"`);
    const row = report.tools.find((t) => t.tool === "alpha_computed");
    expect(row.untraceableCalls).toBe(1);
    expect(row.personMustReview).toContain("calls_not_followed");
  });

  it("reports code used only by prompts and resources, and never as a tool change", () => {
    const report = after("shape.ts", `"a"`, `"b"`);
    expect(report.declarations[0]).toMatchObject({
      tools: [],
      promptsAndResourcesOfServers: ["alpha-mcp"],
    });
    expect(renderComparison(report)).toContain("Changed code behind prompts and resources only");
  });

  it("reads the names of a switched import for its keyword hints", () => {
    const report = after(definition("imported"), "gross as amount", "netBudget as amount");
    expect(report.declarations[0].signals).toContain("financial_execution");
  });

  it.each([
    [
      `import "./plain.js"; import { verify } from "./jwt.js";`,
      `import { verify } from "./jwt.js"; import "./plain.js";`,
    ],
    [
      `import { helper } from "./v1.js"; import { verify } from "./jwt.js";`,
      `import { verify } from "./jwt.js"; import { helper } from "./v1.js";`,
    ],
    [`enum A { x = 1 } const b = 2;`, `const b = 2; enum A { x = 1 }`],
    [`class A { static x = 1 } const b = 2;`, `const b = 2; class A { static x = 1 }`],
  ])("reports a changed load order: %s", (from, to) => {
    const path = `${P}/loader.ts`;
    const [x, y] = [from, to].map((t) => graphOf({ ...TREE, [path]: t }));
    const report = compareReleases(release("old", x, { wire }), release("new", y, { wire }), {
      files: [{ path, status: "modified" }],
    });
    expect(report.cannotDetermine.linkageChanges).toEqual([
      `${path}: the order in which it runs on load`,
    ]);
    expect(report.files[0].note).toBeUndefined();
  });

  it("reports a changed order of what runs on load", () => {
    const report = after(
      "patterns.ts",
      "n = n + 1;\n      export const loaded = n;",
      "export const loaded = n;\n      n = n + 1;"
    );
    expect(report.cannotDetermine.linkageChanges).toEqual([
      `${P}/patterns.ts: the order in which it runs on load`,
    ]);
  });
});

describe("where a trace starts and ends", () => {
  const P = "packages/alpha-mcp/src";
  const FACTORY = "packages/shared/src/utils/mcp/tool-handler-factory.ts";
  const TREE = {
    ...BASE,
    "packages/shared/src/index.ts": `
      export { register } from "./register.js";
      export { Base } from "./base.js";
      export { parseWith, type Adapter, makeTool, createToolSearchTool } from "./factories.js";
      export { registerToolsFromDefinitions } from "./utils/mcp/tool-handler-factory.js";
    `,
    "packages/shared/src/factories.ts": `
      export interface Adapter { parse(): unknown; }
      export function parseWith(adapter: Adapter) { return adapter.parse(); }
      export function makeTool(o: { toolName: string }) { return { ...o, made: 1 }; }
      export function createToolSearchTool(o: { platform: string }) { return { ...o, ranked: 1 }; }
    `,
    [FACTORY]: `export function registerToolsFromDefinitions() { return 1; }`,
    [`${P}/adapter.ts`]: `
      import type { Adapter } from "@cesteral/shared";
      export class AlphaAdapter implements Adapter {
        limit = 5;
        parse() { return "alpha"; }
      }
      export const unrelated = { read(id: number) { return 90 + id; } };
    `,
    "packages/beta-mcp/src/adapter.ts": `
      import type { Adapter } from "@cesteral/shared";
      export class BetaAdapter implements Adapter { parse() { return "beta"; } }
      export function other() { return { onlyInBeta() { return 1; } }; }
    `,
    [`${P}/mcp-server/tools/definitions/index.ts`]: `
      import { createToolSearchTool, makeTool } from "@cesteral/shared";
      import { tool as read } from "./read.tool.js";
      import { tool as parse } from "./parse.tool.js";
      const made = makeTool({ toolName: "alpha_made" });
      const search = createToolSearchTool({ platform: "alpha" });
      export const tools = [read, parse, made, search];
    `,
    [`${P}/mcp-server/tools/definitions/parse.tool.ts`]: toolFile(
      "alpha_parse",
      "registerToolsFromDefinitions(); ctx.onlyInBeta(); return parseWith(adapter);",
      `import { parseWith, registerToolsFromDefinitions, type Adapter } from "@cesteral/shared";
       type Api = unknown; declare const ctx: any; declare const adapter: Adapter;`
    ),
  };
  delete TREE[`${P}/mcp-server/tools/definitions/write.tool.ts`];
  delete TREE[`${P}/mcp-server/tools/definitions/local.tool.ts`];
  const names = ["alpha_read", "alpha_parse", "alpha_made", "alpha_search_tools"];
  const wire = { "alpha-mcp": server(names.map((n) => wireTool(n))), "beta-mcp": WIRE["beta-mcp"] };
  let before;
  beforeAll(() => {
    before = graphOf(TREE);
  });
  const after = (path, from, to, context = {}) => {
    expect(TREE[path]).toContain(from);
    const edited = graphOf({ ...TREE, [path]: TREE[path].replace(from, to) });
    return compareReleases(release("old", before, { wire }), release("new", edited, { wire }), {
      files: [{ path, status: "modified" }],
      ...context,
    });
  };
  const own = (report) => report.tools.filter((t) => t.code.length > 0).map((t) => t.tool);

  it("finds the code of a tool made by a factory, and of the generated search tool", () => {
    const report = after("packages/shared/src/factories.ts", "ranked: 1", "ranked: 2");
    expect(report.cannotDetermine.toolsWithoutTracedCode).toEqual([]);
    expect(own(report)).toEqual(["alpha_search_tools"]);
  });

  it("does not lead a tool into another server, by an interface or by a name", () => {
    expect(own(after("packages/beta-mcp/src/adapter.ts", `"beta"`, `"b"`))).toEqual([]);
    expect(own(after(`${P}/adapter.ts`, `"alpha"`, `"a"`))).toEqual(["alpha_parse"]);
    const parse = before.decls.find((d) => d.key.endsWith("parse.tool.ts#logic"));
    expect(parse.refs.filter((r) => r.includes("beta-mcp"))).toEqual([]);
  });

  it("follows a method to the fields and constructor of its class", () => {
    expect(own(after(`${P}/adapter.ts`, "limit = 5", "limit = 6"))).toEqual(["alpha_parse"]);
  });

  it("does not take an object that cannot be the interface for one that is", () => {
    const report = after(`${P}/adapter.ts`, "90 + id", "91 + id");
    expect(own(report)).toEqual([]);
    expect(report.cannotDetermine.changedCodeNotTraced).toEqual([`${P}/adapter.ts#unrelated`]);
  });

  it("reports the registration of tools for the servers, not for a tool that names it", () => {
    const report = after(FACTORY, "return 1", "return 2");
    expect(own(report)).toEqual([]);
    expect(report.cannotDetermine.changedCodeNotTraced).toHaveLength(1);
  });

  it("keeps a changed type apart, because it cannot change what runs", () => {
    const path = "packages/shared/src/factories.ts";
    const report = after(path, "parse(): unknown; }", "parse(): unknown; extra?: 1 }");
    expect(report.declarations).toEqual([
      expect.objectContaining({ declaration: `${path}#Adapter`, typeOnly: true }),
    ]);
    expect(own(report)).toEqual([]);
  });

  it("names the servers when a pull request touches what every tool runs", () => {
    const path = "packages/shared/src/register.ts";
    const report = after(path, "tools.length", "tools.length + 1", {
      pullRequests: { [path]: [8] },
    });
    expect(report.pullRequests).toEqual([
      { number: 8, readTools: [], writeTools: [], allToolsOfServers: ["alpha-mcp", "beta-mcp"] },
    ]);
  });
});

describe("gaps are a doubt about every tool", () => {
  const files = (path) => ({ context: { files: [{ path, status: "modified" }] } });
  it.each([
    ["sourceNotRead", "packages/alpha-mcp/src/table.json"],
    ["sourceNotRead", "packages/alpha-mcp/src/not-in-the-graph.ts"],
    ["buildInputsChanged", "tsconfig.json"],
    ["buildInputsChanged", "patches/zod.patch"],
    ["deploymentChanged", "Dockerfile"],
    ["deploymentChanged", "terraform/main.tf"],
    ["unclassifiedFiles", "odd.bin"],
  ])("%s: %s", (list, path) => {
    const report = change({}, files(path));
    expect(report.cannotDetermine[list]).toEqual([path]);
    // A file of one server is a doubt about that server only.
    for (const t of report.tools)
      expect(t.personMustReview).toEqual([
        path.startsWith("packages/") && t.package !== "alpha-mcp"
          ? "nothing_found_is_not_a_clearance"
          : "release_has_changes_not_tied_to_a_tool",
      ]);
    expect(renderComparison(report)).toContain(path);
  });

  it("names an export that leads elsewhere, whatever else changed in the file", () => {
    const path = "packages/shared/src/index.ts";
    const text = (from, extra) => `${BASE[path]}
      export { trace } from "${from}"; export const note = ${extra};`;
    const [before, after] = [text("one", 1), text("two", 2)].map((t) =>
      graphOf({ ...BASE, [path]: t })
    );
    const report = compareReleases(release("old", before), release("new", after), {
      files: [{ path, status: "modified" }],
    });
    expect(report.cannotDetermine.linkageChanges).toContain(
      `${path}: what its exports lead to (trace)`
    );
  });

  it("does not call a changed import list a comment", () => {
    const path = "packages/shared/src/index.ts";
    const report = change({ [path]: `${BASE[path]} export * from "./register.js";` });
    expect(changes(report)).toEqual(NOTHING);
    expect(report.files[0].note).toBe("Only its import and export statements changed.");
  });

  it("does not take a version bump for a build change, but does take the rest", () => {
    const path = "packages/alpha-mcp/package.json";
    const manifest = (extra) => ({
      manifests: { "alpha-mcp": { version: "1.0.1", ...extra }, "beta-mcp": { version: "1.0.0" } },
    });
    const bump = change({}, { ...files(path), to: manifest({}) });
    expect(bump.cannotDetermine.buildInputsChanged).toEqual([]);
    const more = change({}, { ...files(path), to: manifest({ type: "module" }) });
    expect(more.cannotDetermine.buildInputsChanged).toEqual([path]);
  });

  it("never cuts the list, and never leaves a tool without a line for a person", () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ path: `odd-${i}.bin`, status: "added" }));
    expect(renderComparison(change({}, { context: { files: many } }))).toContain("odd-59.bin");
    for (const t of change({}).tools)
      expect(t.personMustReview).toEqual(["nothing_found_is_not_a_clearance"]);
  });
});

describe("evidence and admission that moved between the releases", () => {
  const hash = hashOf("alpha_read");
  const entry = (h, extra) => ({ "alpha-mcp": { alpha_read: live(h, extra) } });
  const of = (sides, edits = {}) => {
    const report = change(edits, sides);
    const row = report.tools.find((t) => t.tool === "alpha_read");
    // Every finding must also survive being written out.
    const written = renderComparison(report);
    if (row.evidence.finding !== "no_live_evidence")
      expect(written.replace(/ +/g, " ")).toContain(
        `| \`alpha_read\` | ${row.evidence.finding.replaceAll("_", " ")} |`
      );
    return row;
  };
  const wireWith = (extra) => ({
    ...WIRE,
    "alpha-mcp": server([
      wireTool("alpha_read", extra),
      wireTool("alpha_write"),
      wireTool("alpha_local"),
    ]),
  });

  it("does not call a run on an intermediate definition out of date before", () => {
    const row = of({ to: { ledgers: entry("0".repeat(64)) } });
    expect(row.evidence.finding).toBe("recorded_between_on_another_definition");
  });

  it("says that the code changed too when the run is new", () => {
    const row = of(
      { to: { ledgers: entry(hash) } },
      editService("{ id, ...extra }", "{ ...extra, id }")
    );
    expect(row.evidence).toMatchObject({
      finding: "recorded_between_and_code_changed",
      changedBetweenReleases: { code: true },
    });
  });

  it("says whether it was run through the gateway on the newer definition", () => {
    const routed = (verifiedDefinitionHash) => ({
      "alpha-mcp": {
        alpha_read: { status: "routed-verified", verifiedDefinitionHash, checks: ["read"] },
      },
    });
    const gateway = (h) => of({ to: { routed: routed(h) } }).evidence.throughGateway;
    expect(gateway(hash)).toMatchObject({ from: "not-run", to: "routed-verified" });
    expect(gateway("0".repeat(64)).to).toBe("not-run");
    // Lost with a moved definition: said, not left to a missing line.
    const sides = {
      from: { routed: routed(hash) },
      to: { routed: routed(hash), wire: wireWith({ description: "changed" }) },
    };
    expect(of(sides).evidence.throughGateway).toMatchObject({
      from: "routed-verified",
      to: "not-run",
    });
    expect(renderComparison(change({}, sides))).toMatch(/alpha_read.*no longer applies/);
  });

  it("reports a live record that was removed", () => {
    expect(of({ from: { ledgers: entry(hash) } }).evidence).toMatchObject({
      finding: "live_record_removed",
      recordedAgainstHash: hash,
    });
  });

  it("reports a record that applies again because the definition went back", () => {
    const ledgers = entry(hash);
    const row = of({ from: { ledgers, wire: wireWith({ description: "x" }) }, to: { ledgers } });
    expect(row.evidence).toMatchObject({
      finding: "definition_matches_the_record_again",
      changedBetweenReleases: { definition: true, code: false },
    });
  });

  it("says that the tool is gone, not that its record is out of date", () => {
    const wire = { ...WIRE, "alpha-mcp": server([wireTool("alpha_write")]) };
    const ledgers = entry(hash);
    expect(of({ from: { ledgers }, to: { ledgers, wire } })).toMatchObject({
      change: "removed",
      evidence: { finding: "tool_removed" },
      admission: { effect: "tool_removed" },
    });
  });

  it("holds shared runtime and third-party changes against evidence and admission too", () => {
    const ledgers = entry(hash);
    const path = "packages/shared/src/register.ts";
    const runtime = of(
      { from: { ledgers }, to: { ledgers } },
      { [path]: BASE[path].replace("tools.length", "tools.length + 1") }
    );
    expect(runtime).toMatchObject({
      evidence: {
        finding: "same_definition_shared_runtime_changed",
        changedBetweenReleases: { sharedRuntime: true, code: false },
      },
      admission: { effect: "same_hash_hides_a_code_change" },
    });
    const lock = (v) => `importers:

  packages/alpha-mcp:
    dependencies:
      dep:
        specifier: ^1.0.0
        version: ${v}

packages:

  dep@${v}:
    resolution: {integrity: x}

snapshots:

  dep@${v}: {}
`;
    const installed = of({
      from: { ledgers, lockfile: lock("1.0.0") },
      to: { ledgers, lockfile: lock("1.0.1") },
    });
    expect(installed.evidence.finding).toBe("same_definition_dependencies_changed");
  });

  it("reports a new hash that is in the given list, and governance that was dropped", () => {
    const changed = wireWith({ description: "changed" });
    const newHash = computeDefinitionHash(changed["alpha-mcp"].tools[0]);
    const listed = of({ to: { wire: changed }, context: { admittedHashes: [newHash] } });
    expect(listed.admission.effect).toBe("new_hash_in_admitted_list");
    const dropped = of({ to: { wire: wireWith({ annotations: { readOnlyHint: true } }) } });
    expect(dropped.admission.effect).toBe("governance_removed");
    expect(dropped.definitionDiff.annotations).toEqual([
      expect.objectContaining({ path: "$.cesteral" }),
    ]);
    const free = change({}).tools.find((t) => t.tool === "beta_read");
    expect(free.admission.effect).toBe("not_governed");
  });
});

describe("the older release counts as much as the newer one", () => {
  const setup = "packages/alpha-mcp/src/setup.ts";
  const prompt = "packages/alpha-mcp/src/mcp-server/prompts/a.ts";
  const fromOlder = (graph, wire = WIRE) =>
    compareReleases(release("old", graph, { wire }), release("new", base), { files: [] });

  it("reports removed shared runtime and prompt code", () => {
    const older = graphOf({
      ...BASE,
      [setup]: `${BASE[setup]} audit(); function audit() { return 1; }`,
      [prompt]: `export const text = () => "a";`,
    });
    const rows = Object.fromEntries(fromOlder(older).declarations.map((d) => [d.declaration, d]));
    expect(rows[`${setup}#audit`]).toMatchObject({
      change: "removed",
      allToolsOfServers: ["alpha-mcp"],
    });
    expect(rows[`${prompt}#text`]).toMatchObject({
      change: "removed",
      promptsAndResourcesOfServers: ["alpha-mcp"],
    });
  });

  it("lists a removed tool whose code it never found, and a removed library", () => {
    const wire = { ...WIRE, "beta-mcp": server([wireTool("beta_read"), wireTool("beta_old")]) };
    expect(fromOlder(base, wire).cannotDetermine.toolsWithoutTracedCode).toEqual([
      "beta-mcp/beta_old",
    ]);
    const report = change({}, { from: { manifests: { lib: { version: "2.0.0" } } } });
    expect(report.libraries).toEqual([{ package: "lib", version: { from: "2.0.0", to: null } }]);
  });
});

describe("what the summary must not leave out", () => {
  it("names untraced tools, hash disagreements and newly required inputs", () => {
    const required = wireTool("beta_read", {
      inputSchema: { type: "object", properties: { id: {}, account: {} }, required: ["account"] },
    });
    const next = { ...WIRE, "beta-mcp": server([required, wireTool("beta_new")]) };
    const text = renderComparison(change({}, { to: { wire: next, snapshot: {} } }));
    expect(text).toContain("No code found for `beta-mcp/beta_new`");
    expect(text).toContain("beta-mcp/beta_read: new commits no hash");
    expect(text).toContain("`beta_read` input: `$.account` added (required)");
  });

  it("says when a field differs that the hash does not cover", () => {
    const next = { ...WIRE, "beta-mcp": server([wireTool("beta_read", { icons: [1] })]) };
    const text = renderComparison(change({}, { to: { wire: next } }));
    expect(text).toContain("beta-mcp/beta_read: a field differs but the hash did not move");
  });
});

describe("what the summary says in its later sections", () => {
  const definition = (extra) => ({
    ...WIRE,
    "alpha-mcp": server([
      wireTool("alpha_read", extra),
      wireTool("alpha_write"),
      wireTool("alpha_local"),
    ]),
  });
  const edited = editService("{ id, ...extra }", "{ ...extra, id }");

  it("says that the code behind a changed definition changed too", () => {
    const wire = definition({ description: "new" });
    expect(renderComparison(change(edited, { to: { wire } }))).toContain("Its code also changed.");
    expect(renderComparison(change({}, { to: { wire } }))).not.toContain("Its code also changed.");
  });

  it("says so for a record that applies again", () => {
    const text = (edits) =>
      renderComparison(
        change(edits, {
          from: {
            wire: definition({ description: "new" }),
            ledgers: { "alpha-mcp": { alpha_read: live(hashOf("alpha_read")) } },
          },
          to: { ledgers: { "alpha-mcp": { alpha_read: live(hashOf("alpha_read")) } } },
        })
      );
    expect(text(edited)).toContain("definition matches the record again, code also changed");
    expect(text({})).not.toContain("code also changed");
  });

  it("lists silent changes, code of every tool, removed tools and other text", () => {
    const register = "packages/shared/src/register.ts";
    const wire = {
      "alpha-mcp": { ...WIRE["alpha-mcp"], instructions: "new" },
      "beta-mcp": server([]),
    };
    const text = renderComparison(
      change(
        { ...edited, [register]: BASE[register].replace("tools.length", "tools.length + 1") },
        { to: { wire } }
      )
    );
    const part = (title) => text.split(`## ${title}\n`)[1]?.split("\n## ")[0];
    expect(part("Changed code, same hash")).toMatch(/`alpha_read` *\| read/);
    expect(part("Changed code that runs for every tool of a server")).toContain(
      "register.ts#register"
    );
    expect(part("Tools removed")).toContain("`beta_read` (beta-mcp)");
    expect(part("Versions, dependencies and other files")).toContain("alpha-mcp: instructions");
  });

  it("lists what leads elsewhere", () => {
    const setup = "packages/alpha-mcp/src/setup.ts";
    const text = (order) => ({
      [setup]: `${order.map((n) => `export const ${n} = Date.now();`).join("\n")}`,
    });
    const [x, y] = [
      ["a", "b"],
      ["b", "a"],
    ].map((order) => graphOf({ ...BASE, ...text(order) }));
    const report = compareReleases(release("old", x), release("new", y), {
      files: [{ path: setup, status: "modified" }],
    });
    expect(renderComparison(report)).toContain(`Changed in ${setup}: the order in which it runs`);
  });

  it("does not take a guide beside the deployment files for one of them", () => {
    expect(fileKind("terraform/README.md")).toBe("documentation");
    expect(fileKind("packages/alpha-mcp/tests/README.md")).toBe("test");
    expect(fileKind("packages/alpha-mcp/LICENSE.md")).toBe("published_metadata");
  });
});

describe("what a file loads and exports", () => {
  const A = "packages/alpha-mcp/src/a.ts";
  const fileOf = (text) =>
    graphOf({
      [A]: text,
      "packages/alpha-mcp/src/b.ts": `export const value = 1; export interface Shape { x: 1 }`,
      "packages/alpha-mcp/package.json": `{ "name": "@cesteral/alpha-mcp" }`,
    }).files[A];

  it("exports values only, and names the declaration of its own", () => {
    expect(
      fileOf(`export { value, type Shape } from "./b.js"; export type Id = string;`).exports
    ).toEqual(["value -> packages/alpha-mcp/src/b.ts#value"]);
    expect(fileOf(`export { gone } from "./not-there.js";`).exports).toEqual([
      "gone -> ./not-there.js:gone",
    ]);
  });

  it("does not count an import of types as loading a module", () => {
    expect(
      fileOf(`import type { Shape } from "./b.js"; import { type Shape as S } from "./b.js";`).order
    ).toEqual([]);
    expect(fileOf(`import { value } from "./b.js"; console.log(value);`).order[0]).toBe(
      "load ./b.js"
    );
  });

  it("counts an empty element, not a trailing comma", () => {
    const tokens = (text) =>
      graphOf({
        [A]: `export const x = ${text};`,
        "packages/alpha-mcp/package.json": `{ "name": "@cesteral/alpha-mcp" }`,
      }).decls[0].tokens;
    expect(tokens("[1, 2,]")).toBe(tokens("[1, 2]"));
    expect(tokens("[,]")).not.toBe(tokens("[]"));
  });
});

describe("the rest of what a server advertises", () => {
  it("reports prompts, resources and instructions", () => {
    const next = {
      ...WIRE,
      "beta-mcp": {
        ...WIRE["beta-mcp"],
        instructions: "new",
        prompts: [{ prompt: { name: "p" }, renders: [] }],
        resources: [{ uri: "x://y", text: "" }],
      },
    };
    const beta = change({}, { to: { wire: next } }).packages.find((p) => p.package === "beta-mcp");
    expect(beta.otherAdvertisedChanges).toEqual([
      "instructions",
      "prompt p added",
      "resource x://y added",
    ]);
  });

  it("lists a tool that exists in the code but is not advertised", () => {
    const less = { ...WIRE, "beta-mcp": server([]) };
    const report = change({}, { from: { wire: less }, to: { wire: less } });
    expect(report.cannotDetermine.toolsDefinedButNotAdvertised).toEqual([
      "beta_read (old)",
      "beta_read (new)",
    ]);
  });

  it("ties a pull request to the tools its files reach", () => {
    const report = change(editService("{ id, ...extra }", "{ ...extra, id }"), {
      context: { files: [{ path: SERVICE, status: "modified" }], pullRequests: { [SERVICE]: [7] } },
    });
    expect(report.pullRequests).toEqual([
      { number: 7, readTools: ["alpha-mcp/alpha_read"], writeTools: [], allToolsOfServers: [] },
    ]);
  });

  it("gives a keyword hint from the changed code only", () => {
    const report = change(editService("{ id, ...extra }", "{ ...extra, accountId: id }"));
    expect(report.tools.find((t) => t.tool === "alpha_read").signals).toContain("account_scope");
  });
});

describe("what a build and a server may see of the caller", () => {
  const temp = () => {
    const dir = mkdtempSync(join(tmpdir(), "compare-releases-test-"));
    dirs.push(dir);
    return dir;
  };

  it("runs a server in an empty directory with an empty environment", async () => {
    const dir = temp();
    const script = join(dir, "probe.mjs");
    writeFileSync(
      script,
      `import { readdirSync, writeFileSync } from "node:fs";
       const seen = { env: Object.keys(process.env), files: readdirSync(".") };
       writeFileSync(process.argv[2], JSON.stringify(seen));`
    );
    process.env.COMPARE_RELEASES_SECRET = "x";
    try {
      await runIsolated([script, join(dir, "out.json")], dir);
    } finally {
      delete process.env.COMPARE_RELEASES_SECRET;
    }
    const seen = JSON.parse(readFileSync(join(dir, "out.json"), "utf8"));
    expect(seen.files).toEqual([]);
    expect(seen.env.filter((k) => !/^(PATH|HOME|TMPDIR|__CF.*)$/.test(k))).toEqual([]);
  });

  it("gives a build what pnpm needs and nothing else", () => {
    const env = buildEnv({
      PATH: "p",
      https_proxy: "h",
      META_ACCESS_TOKEN: "t",
      NODE_OPTIONS: "o",
    });
    expect(env).toEqual({ PATH: "p", https_proxy: "h", TURBO_TELEMETRY_DISABLED: "1" });
  });

  it("stops what it started when it is interrupted, and passes errors on", async () => {
    const dir = temp();
    const stop = new AbortController();
    const running = runIsolated(["-e", "setInterval(() => {}, 1000)"], dir, stop.signal);
    stop.abort();
    await expect(running).rejects.toThrow(/abort/i);
    const failing = runIsolated(["-e", "console.error('why'); process.exit(3)"], dir);
    await expect(failing).rejects.toThrow("why");
  });

  it("accepts a checkout only at the exact commit, without edits or stray source", () => {
    const dir = temp();
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    const commit = () =>
      git([...identity, "-c", "commit.gpgsign=false", "commit", "-qam", "x"], dir);
    const write = (path, text) => writeFileSync(join(dir, path), text);
    git(["init", "-q"], dir);
    mkdirSync(join(dir, "packages/a"), { recursive: true });
    write("packages/a/a.ts", "one\ntwo\nthree\n");
    git(["add", "."], dir);
    commit();
    const first = git(["rev-parse", "HEAD"], dir).trim();
    write("notes.txt", "");
    expect(existingCheckout(dir, "r", first)).toBe(dir);
    write("packages/a/stray.ts", "");
    expect(() => existingCheckout(dir, "r", first)).toThrow(/untracked/);
    rmSync(join(dir, "packages/a/stray.ts"));
    write("packages/a/a.ts", "edited");
    expect(() => existingCheckout(dir, "r", first)).toThrow(/uncommitted/);
    git(["checkout", "-q", "."], dir);
    git(["mv", "packages/a/a.ts", "packages/a/b.ts"], dir);
    commit();
    expect(() => existingCheckout(dir, "r", first)).toThrow(/not r/);
    // A rename is both: the old path had code that is gone.
    expect(changedFiles(first, "HEAD", dir)).toEqual([
      { path: "packages/a/a.ts", status: "removed" },
      { path: "packages/a/b.ts", status: "added" },
    ]);
  });
});

describe("the command", () => {
  const run = (...args) =>
    spawnSync(process.execPath, ["scripts/generate/compare-releases.mjs", ...args], {
      encoding: "utf8",
    });
  it("refuses missing arguments, an unknown ref and a file with no hash", () => {
    const out = join(tmpdir(), "compare-releases-never-written");
    for (const [args, message] of [
      [["HEAD", "HEAD"], "Usage"],
      [["no-such-ref", "HEAD", "--out", out], "no-such-ref"],
      [["HEAD", "HEAD", "--out", out, "--admitted", "LICENSE.md"], "no definition hash"],
    ]) {
      const result = run(...args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
    }
  });
});

#!/usr/bin/env node
// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Runs the tools of two releases against the same calls and simulated platform
// answers, and reports what each sent and answered differently. See
// docs/guides/comparing-releases.md.
//
//   node scripts/generate/compare-behaviour.mjs --from-dir <checkout> --to-dir <checkout> --out <dir>
//     [--comparison <release-comparison.json>]  classify the tools it lists as changed
//     [--reviews <file>]                        a person's or reviewer's reading of each change
//     [--packages <a-mcp,b-mcp>]                only these servers
//     [--traces <dir>]                          keep the recorded calls, and use those already
//                                               there for the same commits (delete them after
//                                               changing this tool)
//
// Both checkouts must be installed, built and clean. Nothing in them is edited:
// the runs happen in copies of their packages under the temp directory.
// It needs no credentials and sends nothing.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ROOT } from "../lib/boot-server.mjs";
import { buildEnv, existingCheckout, git, run } from "../lib/release-compare/checkout.mjs";
import { compareBehaviour, verdictsOf } from "../lib/release-compare/behaviour/compare.mjs";
import { renderBehaviour } from "../lib/release-compare/behaviour/render.mjs";

const HERE = join(ROOT, "scripts", "lib", "release-compare", "behaviour");
const log = (message) => console.error(message);
const url = (...path) => pathToFileURL(join(...path)).href;

/** A checkout's root and packages by link, except the one package that is run. */
function overlay(dir, pkg, testsFrom, into) {
  mkdirSync(join(into, "packages"), { recursive: true });
  for (const name of readdirSync(dir))
    if (!["packages", ".git"].includes(name)) symlinkSync(join(dir, name), join(into, name));
  for (const name of readdirSync(join(dir, "packages")))
    if (name !== pkg) symlinkSync(join(dir, "packages", name), join(into, "packages", name));
  const at = join(into, "packages", pkg);
  mkdirSync(at);
  for (const name of readdirSync(join(dir, "packages", pkg))) {
    const from = join(dir, "packages", pkg, name);
    if (name === "src") cpSync(from, join(at, name), { recursive: true });
    else if (name !== "tests" && !name.startsWith(".")) symlinkSync(from, join(at, name));
  }
  cpSync(join(testsFrom, "packages", pkg, "tests"), join(at, "tests"), { recursive: true });
  return at;
}

/** Test files that call a tool; the others cannot add a call to compare. */
function testFiles(at) {
  return readdirSync(join(at, "tests"), { recursive: true })
    .filter((f) => /\.test\.[cm]?tsx?$/.test(f))
    .filter((f) => /Logic\b|\.logic\b/.test(readFileSync(join(at, "tests", f), "utf8")))
    .map((f) => `tests/${f}`);
}

async function toolsOf(dir, pkg) {
  const { allTools } = await import(url(dir, "packages", pkg, "dist/mcp-server/tools/index.js"));
  return allTools.map((t) => ({
    name: t.name,
    logic: t.logic.name,
    examples: (t.inputExamples ?? []).map((e) => e.input),
  }));
}

async function runCorpus({ dir, pkg, testsFrom, examples, label, scratch, signal }) {
  const at = overlay(dir, pkg, testsFrom, join(scratch, `${pkg}-${label}`));
  const kit = ["tests/helpers/wire.ts", "tests/testkit/wire.ts"].find((f) =>
    existsSync(join(at, f))
  );
  const files = testFiles(at);
  if (kit) {
    mkdirSync(join(at, "tests", "behaviour"));
    writeFileSync(join(at, "tests", "behaviour", "examples.json"), JSON.stringify(examples));
    writeFileSync(
      join(at, "tests", "behaviour", "examples.test.ts"),
      readFileSync(join(HERE, "examples.template.txt"), "utf8").replace(
        "__KIT__",
        `../${kit.slice("tests/".length).replace(/\.ts$/, ".js")}`
      )
    );
    files.push("tests/behaviour/examples.test.ts");
  }
  const own = existsSync(join(at, "vitest.config.ts"))
    ? `import own from "./vitest.config.ts";`
    : "const own = {};";
  writeFileSync(
    join(at, "behaviour.config.mjs"),
    `import { mergeConfig } from "vitest/config";
import { recorder } from ${JSON.stringify(url(HERE, "plugin.mjs"))};
${own}
export default mergeConfig(own, {
  plugins: [recorder()],
  resolve: { preserveSymlinks: false },
  server: { fs: { strict: false } },
  test: { include: ${JSON.stringify(files)}, setupFiles: [${JSON.stringify(join(HERE, "setup.mjs"))}],
          coverage: { enabled: false }, testTimeout: 30000, hookTimeout: 30000, maxWorkers: 2 },
});\n`
  );
  const out = join(scratch, `${pkg}-${label}.trace`);
  try {
    await run(join(at, "node_modules/.bin/vitest"), ["run", "--config", "behaviour.config.mjs"], {
      cwd: at,
      env: { ...buildEnv({ PATH: process.env.PATH, HOME: scratch }), BEHAVIOUR_OUT: out },
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    // Expected: one release's tests assert behaviour the other does not have.
  }
  const calls = readdirSync(scratch)
    .filter((f) => f.startsWith(`${pkg}-${label}.trace.`))
    .flatMap((f) => readFileSync(join(scratch, f), "utf8").split("\n").filter(Boolean))
    .map((line) => JSON.parse(line));
  if (calls.length === 0) throw new Error(`${pkg}: no call was recorded for ${label}`);
  if (kit && !calls.some((c) => c.tool.startsWith("server#")))
    throw new Error(`${pkg}: the published examples did not run for ${label}`);
  return calls;
}

async function main() {
  const { values } = parseArgs({
    options: {
      "from-dir": { type: "string" },
      "to-dir": { type: "string" },
      out: { type: "string" },
      comparison: { type: "string" },
      reviews: { type: "string" },
      packages: { type: "string" },
      traces: { type: "string" },
    },
  });
  if (!values["from-dir"] || !values["to-dir"] || !values.out)
    throw new Error("Usage: compare-behaviour.mjs --from-dir <dir> --to-dir <dir> --out <dir>");
  const side = (dir) => {
    const sha = git(["rev-parse", "HEAD"], dir).trim();
    return { dir: existingCheckout(resolve(dir), sha, sha), sha };
  };
  const from = side(values["from-dir"]);
  const to = side(values["to-dir"]);
  const read = (path) => (path ? JSON.parse(readFileSync(path, "utf8")) : null);
  const comparison = read(values.comparison);
  if (comparison && (comparison.from.sha !== from.sha || comparison.to.sha !== to.sha))
    throw new Error("--comparison is of other commits than the two checkouts");

  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => stop.abort());
  const { signal } = stop;
  const scratch = mkdtempSync(join(tmpdir(), "compare-behaviour-"));
  try {
    const packages = (dir) =>
      readdirSync(join(dir, "packages"))
        .filter((p) => p.endsWith("-mcp"))
        .sort();
    const wanted = values.packages?.split(",");
    const both = packages(from.dir)
      .filter((p) => packages(to.dir).includes(p))
      .filter((p) => !wanted || wanted.includes(p));
    const runs = {};
    const queue = [...both];
    const work = async () => {
      for (let pkg = queue.shift(); pkg; pkg = queue.shift()) {
        const kept = values.traces && join(resolve(values.traces), `${pkg}.json`);
        if (kept && existsSync(kept)) {
          const old = read(kept);
          if (old.from !== from.sha || old.to !== to.sha)
            throw new Error(`${kept} is of other commits`);
          runs[pkg] = old.run;
          continue;
        }
        log(`Running ${pkg} ...`);
        const listed = [...(await toolsOf(from.dir, pkg)), ...(await toolsOf(to.dir, pkg))];
        const examples = {};
        const tools = {};
        for (const { name, logic, examples: own } of listed) {
          examples[name] = [
            ...new Set([...(examples[name] ?? []), ...own].map((e) => JSON.stringify(e))),
          ].map((e) => JSON.parse(e));
          tools[logic] = [...new Set([...(tools[logic] ?? []), name])];
        }
        const go = (source, tests, label) =>
          runCorpus({
            dir: source.dir,
            pkg,
            testsFrom: tests.dir,
            examples,
            label,
            scratch,
            signal,
          });
        runs[pkg] = {
          tools,
          fromTests: [await go(from, from, "old-old"), await go(to, from, "new-old")],
          toTests: [await go(from, to, "old-new"), await go(to, to, "new-new")],
          // The same run twice: what differs here differs by itself.
          repeat: [await go(from, from, "old-old-2"), await go(to, to, "new-new-2")],
        };
        if (kept) {
          mkdirSync(resolve(values.traces), { recursive: true });
          writeFileSync(kept, JSON.stringify({ from: from.sha, to: to.sha, run: runs[pkg] }));
        }
      }
    };
    await Promise.all([work(), work()]);
    const report = compareBehaviour({
      from: { sha: from.sha, ref: comparison?.from.ref ?? from.sha },
      to: { sha: to.sha, ref: comparison?.to.ref ?? to.sha },
      runs: Object.fromEntries(Object.entries(runs).sort(([a], [b]) => (a < b ? -1 : 1))),
      comparison,
      reviews: read(values.reviews),
    });
    mkdirSync(values.out, { recursive: true });
    writeFileSync(
      join(values.out, "behaviour-comparison.json"),
      `${JSON.stringify(report, null, 2)}\n`
    );
    writeFileSync(join(values.out, "behaviour-comparison.md"), renderBehaviour(report));
    writeFileSync(
      join(values.out, "execution-behaviour.json"),
      `${JSON.stringify(verdictsOf(report), null, 2)}\n`
    );
    log(`Wrote ${values.out}. A person must review it.`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exit(1);
}

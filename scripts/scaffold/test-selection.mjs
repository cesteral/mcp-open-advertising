// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Which package tests can give a different result once the scaffold has
// written its files: the scaffold smoke runs those, not every package's tests.
//
// CI's build-and-test job runs every package's tests on the unscaffolded tree.
// A package test can only change result in the scaffolded tree through one of
// the files the scaffold wrote, so the smoke runs:
//
//   full   the new package; every package whose own files the scaffold wrote
//          (@cesteral/shared: the reporting platform enums and the generated
//          registry module); and every package whose code or tests name a
//          value exported from a written source file whose emitted JavaScript
//          changed (or from a file of that package that imports one): the
//          report-schedule tools of ttd, cm360 and msads, whose schema and
//          definition hash take the new key. The ReportingPlatform edit is a
//          type, emits nothing, and selects nothing.
//   files  in every other package, each test file that names a written
//          repo-level file (registry.json, the hash snapshot, README.md, ...),
//          imports a local helper that does, or imports @cesteral/shared/testkit
//          when a testkit file does (describeServerCard reads registry.json).
//
// The written files are read from git in the scaffolded tree, so a new test
// that reads one is selected without anyone editing this file.
//
// Two written files reach every package and are allowed only on a proof that
// they cannot change an existing package's result. Without the proof the smoke
// runs every test (`fallback`), as before:
//
//   registry-data.generated.ts  (REGISTRY_DATA, built into shared's dist)
//     every REGISTRY_DATA read in package code is `.servers.find(` or a
//     top-level field; registry.json's top-level fields and every existing
//     entry are unchanged and the new entries come last. A find() keyed on an
//     existing package or tool then returns what it returned before.
//   pnpm-lock.yaml
//     the change only adds lines, so no existing importer resolves differently.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, relative } from "node:path";

export const REGISTRY_DATA_MODULE =
  "packages/shared/src/utils/transport/registry-data.generated.ts";
const LOCKFILE = "pnpm-lock.yaml";
const CODE = /\.(m?[jt]s|tsx?)$/;

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (CODE.test(name)) out.push(p);
  }
  return out;
}

/** Workspace packages: { dir (repo-relative), name }. */
export function workspacePackages(root) {
  return readdirSync(join(root, "packages"))
    .filter((d) => existsSync(join(root, "packages", d, "package.json")))
    .map((d) => ({
      dir: `packages/${d}`,
      name: JSON.parse(readFileSync(join(root, "packages", d, "package.json"), "utf8")).name,
    }));
}

/** Source text without comments, so a path named in a comment selects nothing. */
export function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

const isTest = (p) => /\.test\.m?[jt]s$/.test(p);

/** Names of the runtime values a module exports (types and interfaces leave no trace at runtime). */
export function valueExports(text) {
  const names = new Set();
  const re =
    /export\s+(?:declare\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|enum)\s+([A-Za-z_$][\w$]*)/g;
  for (const m of text.matchAll(re)) names.add(m[1]);
  return names;
}

/** Whether `text` imports the module at `file` by a relative specifier. */
function importsModule(text, file) {
  const stem = basename(file).replace(/\.[^.]+$/, "");
  return new RegExp(`from\\s+["'][^"']*/${stem.replace(/[.$]/g, "\\$&")}(\\.m?js)?["']`).test(text);
}

const mentions = (text, names) => names.some((n) => text.includes(n));
const wordIn = (text, ids) =>
  [...ids].some((id) => new RegExp(`\\b${id.replace(/\$/g, "\\$")}\\b`).test(text));

/**
 * The selection for a scaffolded tree, from the list of files the scaffold
 * wrote (repo-relative, the new package's own files excluded).
 * `runtimeChanged(file)` says whether a written source file's emitted
 * JavaScript changed (a type-only edit, like the ReportingPlatform union,
 * changes no test's result). Returns { full: package names, files: { packageDir: test files }, reasons, ids }.
 */
export function selectTests(root, written, newPackage, runtimeChanged = () => true) {
  const pkgs = workspacePackages(root);
  const reasons = [];
  const full = new Set([pkgs.find((p) => p.dir === `packages/${newPackage}`).name]);
  const writtenInPkg = written.filter((f) => f.startsWith("packages/"));
  const repoFiles = written.filter((f) => !f.startsWith("packages/"));
  const repoNames = [...new Set(repoFiles.map((f) => basename(f)))];

  // Packages whose own files were written run in full.
  for (const f of writtenInPkg) {
    const pkg = pkgs.find((p) => f.startsWith(`${p.dir}/`));
    if (pkg && !full.has(pkg.name)) {
      full.add(pkg.name);
      reasons.push(`${pkg.name}: the scaffold wrote ${f}`);
    }
  }

  // Values exported from a written source file, closed over the files of the
  // same package that import it (the barrel index re-exports names, it adds none).
  const ids = new Set();
  const changedSources = writtenInPkg.filter(
    (f) => f !== REGISTRY_DATA_MODULE && CODE.test(f) && runtimeChanged(f)
  );
  for (const f of changedSources) {
    const pkg = pkgs.find((p) => f.startsWith(`${p.dir}/`));
    if (!pkg) continue;
    const srcFiles = walk(join(root, pkg.dir, "src")).filter((p) => !isTest(p));
    const seen = new Set();
    const queue = [join(root, f)];
    while (queue.length) {
      const file = queue.pop();
      if (seen.has(file) || !existsSync(file)) continue;
      seen.add(file);
      for (const id of valueExports(readFileSync(file, "utf8"))) ids.add(id);
      for (const other of srcFiles) {
        if (basename(other) === "index.ts") continue;
        if (importsModule(readFileSync(other, "utf8"), file)) queue.push(other);
      }
    }
  }

  // Files that read a written repo-level file from outside the test files:
  // a package's own source makes the whole package affected, a helper selects
  // the tests that import it, and a shared testkit file selects every test
  // that imports @cesteral/shared/testkit.
  const testkitReads = walk(join(root, "packages/shared/src/testkit")).some((p) =>
    mentions(stripComments(readFileSync(p, "utf8")), repoNames)
  );

  const files = {};
  for (const pkg of pkgs) {
    if (full.has(pkg.name)) continue;
    const all = [...walk(join(root, pkg.dir, "src")), ...walk(join(root, pkg.dir, "tests"))];
    const text = new Map(all.map((p) => [p, stripComments(readFileSync(p, "utf8"))]));
    const hit = all.find((p) => wordIn(text.get(p), ids));
    if (hit) {
      full.add(pkg.name);
      reasons.push(`${pkg.name}: ${relative(root, hit)} uses a value the scaffold changed`);
      continue;
    }
    const srcRead = all.find(
      (p) => !isTest(p) && p.includes(`/${pkg.dir}/src/`) && mentions(text.get(p), repoNames)
    );
    if (srcRead) {
      full.add(pkg.name);
      reasons.push(`${pkg.name}: ${relative(root, srcRead)} names a file the scaffold wrote`);
      continue;
    }
    const helpers = all.filter((p) => !isTest(p) && mentions(text.get(p), repoNames));
    const chosen = all.filter((p) => {
      if (!isTest(p)) return false;
      const t = text.get(p);
      return (
        mentions(t, repoNames) ||
        helpers.some((h) => importsModule(t, h)) ||
        (testkitReads && t.includes("@cesteral/shared/testkit"))
      );
    });
    if (chosen.length) files[pkg.dir] = chosen.map((p) => relative(join(root, pkg.dir), p)).sort();
  }
  return { full: [...full].sort(), files, reasons, ids: [...ids].sort() };
}

/**
 * Every read of REGISTRY_DATA in package code is keyed: `.servers.find(` or a
 * top-level field. Returns the offending reads (empty when the proof holds).
 */
export function unkeyedRegistryDataReads(root) {
  const bad = [];
  for (const pkg of workspacePackages(root)) {
    for (const p of walk(join(root, pkg.dir, "src"))) {
      if (relative(root, p) === REGISTRY_DATA_MODULE || isTest(p)) continue;
      const code = stripComments(readFileSync(p, "utf8")).replace(
        /import[^;]*?from\s*["'][^"']*["'];?/g,
        ""
      );
      for (const m of code.matchAll(/\bREGISTRY_DATA\b(.{0,24})/g)) {
        if (!/^\.(servers\.find\(|repository\b|protocol_version\b)/.test(m[1])) {
          bad.push(`${relative(root, p)}: REGISTRY_DATA${m[1]}`);
        }
      }
    }
  }
  return bad;
}

/** Problems with the registry change: an existing entry or top-level field changed, or a new entry is not last. */
export function registryChangeProblems(before, after) {
  const problems = [];
  const top = (r) => JSON.stringify({ ...r, servers: undefined });
  if (top(before) !== top(after)) problems.push("registry.json top-level fields changed");
  before.servers.forEach((s, i) => {
    if (JSON.stringify(s) !== JSON.stringify(after.servers[i])) {
      problems.push(`registry.json entry ${s.package} changed or moved`);
    }
  });
  return problems;
}

const git = (tree, args) =>
  execFileSync("git", args, { cwd: tree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/**
 * Whether the JavaScript TypeScript emits for `file` differs from HEAD's.
 * A new file, or one that fails to transpile, counts as changed.
 */
export function emittedJsChanged(tree, file) {
  let before;
  try {
    before = git(tree, ["show", `HEAD:${file}`]);
  } catch {
    return true;
  }
  try {
    const ts = createRequire(join(tree, "package.json"))("typescript");
    const emit = (src) =>
      ts.transpileModule(src, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText;
    return emit(before) !== emit(readFileSync(join(tree, file), "utf8"));
  } catch {
    return true;
  }
}

/** Files the scaffold wrote in `tree`, relative to it, the new package's own excluded. */
export function scaffoldWrittenFiles(tree, newPackage) {
  return git(tree, ["status", "--porcelain", "--untracked-files=all", "--no-renames"])
    .split("\n")
    .filter(Boolean)
    .map((l) => l.slice(3))
    .filter((f) => !f.startsWith(`packages/${newPackage}/`));
}

/**
 * The plan for the scaffolded `tree`: { fallback: reason | null, full, files, reasons }.
 * A fallback means: run every package's tests.
 */
export function planTests(tree, newPackage) {
  const written = scaffoldWrittenFiles(tree, newPackage);
  const fallback = [];
  if (written.includes(REGISTRY_DATA_MODULE)) {
    fallback.push(...unkeyedRegistryDataReads(tree).map((r) => `unkeyed registry read: ${r}`));
    if (written.includes("registry.json")) {
      const before = JSON.parse(git(tree, ["show", "HEAD:registry.json"]));
      const after = JSON.parse(readFileSync(join(tree, "registry.json"), "utf8"));
      fallback.push(...registryChangeProblems(before, after));
    }
  }
  if (written.includes(LOCKFILE)) {
    const removed = git(tree, ["diff", "-U0", "HEAD", "--", LOCKFILE])
      .split("\n")
      .filter((l) => l.startsWith("-") && !l.startsWith("---"));
    if (removed.length) fallback.push(`${LOCKFILE} changed existing lines (${removed.length})`);
  }
  const selection = selectTests(tree, written, newPackage, (f) => emittedJsChanged(tree, f));
  return { fallback: fallback.length ? fallback.join("; ") : null, written, ...selection };
}

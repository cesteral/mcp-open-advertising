#!/usr/bin/env node
// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Compares two releases: definitions, the code behind them, live evidence and
// what a hash-keyed admission would and would not notice. Report only; see
// docs/guides/comparing-releases.md.
//
//   node scripts/generate/compare-releases.mjs <fromRef> <toRef> --out <dir>
//     [--admitted <file>]      any text file holding the application's admitted hashes
//     [--from-dir <checkout>]  use an existing built checkout of <fromRef>
//     [--to-dir <checkout>]    likewise for <toRef>
//
// Without --from-dir / --to-dir it checks both refs out under the system's temp
// directory, installs and builds them, and removes them afterwards. Building
// runs the code of both refs. Needs about 4 GB of free memory and no
// credentials: the servers are booted without any.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ROOT } from "../lib/boot-server.mjs";
import { parseLedger } from "../lib/verification-ledger.mjs";
import { parseRoutedLedger } from "../lib/routed-verification-ledger.mjs";
import { pullRequestOf } from "../lib/release-compare/classify.mjs";
import { compareReleases } from "../lib/release-compare/compare.mjs";
import { renderComparison } from "../lib/release-compare/render.mjs";

const SNAPSHOT = "scripts/lib/tool-definition-hashes.snapshot.json";
const CAPTURE = join(ROOT, "scripts", "lib", "release-compare", "capture.mjs");

function git(args, cwd = ROOT) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** A file at a ref, or null where that ref has no such file. Any other failure is one. */
function show(ref, path) {
  if (!git(["ls-tree", ref, "--", path]).trim()) return null;
  return git(["show", `${ref}:${path}`]);
}

/** What pnpm needs to install and build, and none of the caller's other settings. */
const BUILD_ENV =
  /^(PATH|HOME|TMPDIR|LANG|PNPM_HOME|COREPACK_\w+|XDG_\w+|npm_config_(registry|cafile|store_dir)|(https?|no|all)_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_(FILE|DIR))$/i;

const log = (message) => console.error(message);

function checkout(ref, sha, dir) {
  log(`Checking out and building ${ref} ...`);
  git(["worktree", "add", "--quiet", "--detach", dir, sha]);
  const run = (args) =>
    execFileSync("pnpm", args, {
      cwd: dir,
      stdio: ["ignore", "ignore", "inherit"],
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => BUILD_ENV.test(k))),
        TURBO_TELEMETRY_DISABLED: "1",
      },
    });
  run(["install", "--frozen-lockfile", "--prefer-offline"]);
  run(["run", "build"]);
  return dir;
}

/** An existing checkout must be exactly the ref, or the report describes another tree. */
function existing(dir, ref, sha) {
  const head = git(["rev-parse", "HEAD"], dir).trim();
  if (head !== sha) throw new Error(`${dir} is at ${head.slice(0, 8)}, not ${ref}`);
  // Untracked files under packages/ count: the source is read from disk.
  const changed = git(["status", "--porcelain", "--untracked-files=no"], dir).trim();
  const untracked = git(["ls-files", "--others", "--exclude-standard", "packages"], dir).trim();
  if (changed || untracked)
    throw new Error(`${dir} has uncommitted or untracked changes, so it is not ${ref}`);
  return resolve(dir);
}

function capture(mode, dir, out) {
  // No inherited settings and no .env, which the servers read from the working
  // directory: a tool list must not depend on who runs this, or load a secret.
  const home = mkdtempSync(join(dirname(out), "empty-"));
  try {
    execFileSync(process.execPath, ["--max-old-space-size=6144", CAPTURE, mode, dir, out], {
      stdio: ["ignore", "ignore", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: home },
    });
  } catch (error) {
    // Kept back otherwise: every booted server warns that it has no .env file.
    throw new Error(`Could not read ${dir} (${mode}): ${error.stderr || error.message}`, {
      cause: error,
    });
  }
  return JSON.parse(readFileSync(out, "utf8"));
}

function release(ref, sha, dir, scratch, label) {
  log(`Reading ${ref} ...`);
  const wire = capture("wire", dir, join(scratch, `${label}-wire.json`));
  const graph = capture("graph", dir, join(scratch, `${label}-graph.json`));
  const json = (path) => {
    const text = show(sha, path);
    return text === null ? null : JSON.parse(text);
  };
  const ledgers = {};
  const routed = {};
  const manifests = {};
  for (const pkg of readdirSync(join(dir, "packages")).sort()) {
    const at = `packages/${pkg}`;
    const manifest = json(`${at}/package.json`);
    if (!manifest) continue;
    manifests[pkg] = manifest;
    ledgers[pkg] = parseLedger(json(`${at}/verification.json`) ?? {}, `${ref}:${at}`);
    routed[pkg] = parseRoutedLedger(json(`${at}/routed-verification.json`) ?? {}, `${ref}:${at}`);
  }
  const lockfile = show(sha, "pnpm-lock.yaml");
  return { ref, sha, wire, graph, snapshot: json(SNAPSHOT), ledgers, routed, manifests, lockfile };
}

/** path -> the pull requests between the refs that touched it, from commit subjects. */
function pullRequestsByFile(from, to) {
  const out = {};
  const mainLine = new Set(git(["rev-list", "--first-parent", `${from}..${to}`]).split("\n"));
  const lines = git(["log", "--format=%H%x09%P%x09%s", `${from}..${to}`]).split("\n");
  for (const line of lines.filter(Boolean)) {
    const [sha, parents, subject] = line.split("\t");
    const pr = pullRequestOf(subject, mainLine.has(sha));
    if (pr === null) continue;
    const base = parents.split(" ")[0];
    for (const path of git(["diff", "--name-only", "--no-renames", base, sha]).split("\n")) {
      if (!path) continue;
      out[path] ??= [];
      if (!out[path].includes(pr)) out[path].push(pr);
    }
  }
  for (const numbers of Object.values(out)) numbers.sort((a, b) => a - b);
  return out;
}

function changedFiles(from, to) {
  return git(["diff", "--name-status", "--no-renames", from, to])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [status, path] = line.split("\t");
      return { path, status: { A: "added", D: "removed" }[status] ?? "modified" };
    });
}

/** The hash snapshot at every release tag that has one, oldest first. */
function taggedSnapshots() {
  return git(["tag", "--list", "v*", "--sort=version:refname"])
    .split("\n")
    .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag))
    .map((tag) => ({ tag, text: show(tag, SNAPSHOT) }))
    .filter(({ text }) => text !== null)
    .map(({ tag, text }) => ({ tag, snapshot: JSON.parse(text) }));
}

function admittedHashes(path) {
  const hashes = readFileSync(path, "utf8").match(/\b[0-9a-f]{64}\b/g) ?? [];
  if (hashes.length === 0) throw new Error(`${path} contains no definition hash`);
  return [...new Set(hashes)];
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string" },
      admitted: { type: "string" },
      "from-dir": { type: "string" },
      "to-dir": { type: "string" },
    },
  });
  if (positionals.length !== 2 || !values.out)
    throw new Error(
      "Usage: compare-releases.mjs <fromRef> <toRef> --out <dir> [--admitted <file>]"
    );
  const [fromRef, toRef] = positionals;
  const shaOf = (ref) => git(["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  const fromSha = shaOf(fromRef);
  const toSha = shaOf(toRef);
  const admitted = values.admitted ? admittedHashes(values.admitted) : null;

  // Without a handler an interrupt ends the process before `finally` can clean up.
  // The running child gets the signal too, so its call throws.
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {});
  const scratch = mkdtempSync(join(tmpdir(), "compare-releases-"));
  const made = [];
  try {
    const dirFor = (label, ref, sha) => {
      const given = values[`${label}-dir`];
      if (given) return existing(given, ref, sha);
      const dir = join(scratch, label);
      made.push(dir);
      return checkout(ref, sha, dir);
    };
    const fromDir = dirFor("from", fromRef, fromSha);
    const toDir = dirFor("to", toRef, toSha);
    const report = compareReleases(
      release(fromRef, fromSha, fromDir, scratch, "from"),
      release(toRef, toSha, toDir, scratch, "to"),
      {
        files: changedFiles(fromSha, toSha),
        pullRequests: pullRequestsByFile(fromSha, toSha),
        tags: taggedSnapshots(),
        admittedHashes: admitted,
      }
    );
    mkdirSync(values.out, { recursive: true });
    writeFileSync(
      join(values.out, "release-comparison.json"),
      `${JSON.stringify(report, null, 2)}\n`
    );
    writeFileSync(join(values.out, "release-comparison.md"), renderComparison(report));
    log(
      `Wrote ${values.out}: ${report.summary.hashesMoved} of ${report.summary.tools} hashes moved, ` +
        `${report.summary.codeChangedWithoutHashMove} tools changed without one. A person must review it.`
    );
  } finally {
    for (const dir of made) {
      try {
        git(["worktree", "remove", "--force", dir]);
      } catch {
        // Never created, or already gone.
      }
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exit(1);
}

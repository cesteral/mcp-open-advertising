#!/usr/bin/env node
// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Writes the release hash-diff report (docs/reviews/<yyyy-mm>-<release>-hash-diff.md)
// between two git refs (#507). The logic, and what is left to a human, is in
// scripts/lib/hash-diff-report.mjs.
//
// Usage:
//   node scripts/generate/generate-hash-diff-report.mjs <fromRef> <toRef> [--release vX.Y.Z] [--out <file>]
//
//   pnpm run build   # first: governed-ness comes from booting the built servers
//   node scripts/generate/generate-hash-diff-report.mjs v1.17.1 HEAD --release v1.18.0 \
//     --out docs/reviews/2026-12-v1.18.0-hash-diff.md
//
// Hashes, ledgers and versions are read from git at each ref. Whether a tool is
// governed is not in any committed file, so it comes from the built checkout,
// and the script refuses to run when the built servers' hashes differ from the
// snapshot at <toRef>: the governed split would otherwise describe a different
// tree. Check out and build <toRef> first. Without --out the report goes to
// stdout.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { ROOT, withServerClient, listRawTools } from "../lib/boot-server.mjs";
import { definitionHashesOf } from "../lib/tool-definition-hashes.mjs";
import { buildHashDiff, collectRefData, renderHashDiffReport } from "../lib/hash-diff-report.mjs";

function git(args) {
  return execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function readerAt(ref) {
  return (path) => {
    try {
      return git(["show", `${ref}:${path}`]);
    } catch {
      return null;
    }
  };
}

function parseArgs(argv) {
  const positional = [];
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--release" || a === "--out") opts[a.slice(2)] = argv[++i];
    else if (a.startsWith("--")) throw new Error(`Unknown option ${a}`);
    else positional.push(a);
  }
  if (positional.length !== 2) {
    throw new Error(
      "Usage: generate-hash-diff-report.mjs <fromRef> <toRef> [--release vX.Y.Z] [--out <file>]"
    );
  }
  return { fromRef: positional[0], toRef: positional[1], ...opts };
}

async function main() {
  const { fromRef, toRef, release, out } = parseArgs(process.argv.slice(2));
  const sha = (ref) => git(["rev-parse", "--short=8", `${ref}^{commit}`]).trim();
  const fromSha = sha(fromRef);
  const toSha = sha(toRef);

  const from = collectRefData(readerAt(fromRef));
  const to = collectRefData(readerAt(toRef));

  // Governed tools, from the built servers, which must be <toRef>'s.
  const governed = new Set();
  const mismatches = [];
  for (const pkg of Object.keys(to.hashes).sort()) {
    const tools = await withServerClient(pkg, listRawTools);
    const live = definitionHashesOf(tools);
    for (const tool of new Set([...Object.keys(live), ...Object.keys(to.hashes[pkg])])) {
      if (live[tool] !== to.hashes[pkg][tool]) mismatches.push(`${pkg}/${tool}`);
    }
    for (const tool of tools) if (tool.annotations?.cesteral) governed.add(`${pkg}/${tool.name}`);
  }
  if (mismatches.length > 0) {
    throw new Error(
      `The built servers do not match the hash snapshot at ${toRef} (${mismatches.length} tool(s), ` +
        `e.g. ${mismatches.slice(0, 3).join(", ")}). Check out ${toRef}, run \`pnpm run build\`, and re-run.`
    );
  }

  const diff = buildHashDiff(from, to, governed);
  const command = [
    "node scripts/generate/generate-hash-diff-report.mjs",
    fromRef,
    toRef,
    ...(release ? ["--release", release] : []),
  ].join(" ");
  const report = renderHashDiffReport(diff, {
    release: release ?? toRef,
    fromRef,
    toRef,
    fromSha,
    toSha,
    command,
  });

  if (out) {
    writeFileSync(out, report);
    console.error(
      `Wrote ${out}: ${diff.moved.length} of ${diff.total} hashes moved ` +
        `(${diff.moved.filter((r) => r.governed).length} governed), ` +
        `${diff.verification.publishedDemotions.length} published demotion(s).`
    );
  } else {
    process.stdout.write(report);
  }
}

main().catch((error) => {
  console.error(`ERROR: ${error.message}`);
  process.exit(1);
});

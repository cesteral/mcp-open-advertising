#!/usr/bin/env node
// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Waits until npm serves the workspace version of each named package (#507).
//
// The release workflow publishes every package to npm and then, in the next
// steps of the same job, registers the servers with the MCP Registry. The
// Registry validates each server by fetching its version from npm, and a
// version npm has just accepted can take a while to appear there: v1.17.1 and
// v1.18.0 both failed the Registry step with `version 'X' was not found
// (status: 404)` and needed a manual re-run. `publish-all.sh --registry-only`
// runs this first, so the Registry is only asked once npm answers for every
// package.
//
// Usage: node scripts/wait-for-npm-versions.mjs --fleet | <package-dir>...
//   --fleet  the packages a fleet release publishes: the contract libraries,
//            shared and every stable server (scripts/fleet.mjs deployable)
//   e.g.     node scripts/wait-for-npm-versions.mjs shared contract-hash dv360-mcp
//
// release.yml runs it as its own step BEFORE `mcp-publisher login`, whose JWT
// lives about ten minutes, so the wait cannot eat into it; the Registry step's
// own call then finds every version at once.
//
// Each package's name and version come from packages/<dir>/package.json. A
// version that is already on npm (most of them, on a routine release) resolves
// on the first check. Bounded: exits 1 naming the packages still missing after
// NPM_WAIT_TIMEOUT_SECONDS (default 480). NPM_WAIT_INTERVAL_SECONDS (default 10)
// sets the pause between rounds.

import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deployableServers } from "./lib/server-status.mjs";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");

/**
 * Asks npm whether `name@version` exists, giving up after `timeoutMs`. `npm
 * view` prints the version when it does and prints nothing (exit 0) when the
 * package exists but the version does not; an unknown package is E404 (exit 1).
 * `--prefer-online` skips the local cache, which would otherwise keep answering
 * "not there" for a while.
 *
 * The probe is killed when its time is up and counts as "not there", so a hung
 * npm cannot carry the wait past its deadline (review of #523). An answer is
 * read on `close`, once stdout has drained: on `exit` the last chunk may not
 * have arrived, and a version npm does serve would read as missing. A probe
 * whose pipes stay open after the kill (a grandchild holding them) is already
 * settled by the timer and its streams are destroyed.
 */
export function npmHasVersion(name, version, timeoutMs) {
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(value);
    };
    const child = spawn("npm", ["view", `${name}@${version}`, "version", "--prefer-online"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(
      () => {
        child.kill("SIGKILL");
        done(false);
      },
      Math.max(0, timeoutMs)
    );
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("error", () => done(false));
    child.on("close", (code) => done(code === 0 && out.trim().split(/\s+/).includes(version)));
  });
}

/**
 * Polls `hasVersion` for every spec until all resolve or `timeoutMs` passes.
 * A spec that resolved is not asked again. Each probe is handed the time left
 * before the deadline and must give up by then; the specs still pending in a
 * round are probed together. Pure apart from the injected functions, so the
 * timing is testable without a network or a real clock.
 *
 * @param {object} opts
 * @param {{ name: string, version: string }[]} opts.specs
 * @param {(name: string, version: string, remainingMs: number) => boolean | Promise<boolean>} opts.hasVersion
 * @param {number} opts.timeoutMs
 * @param {number} opts.intervalMs
 * @param {(ms: number) => Promise<void>} [opts.sleep]
 * @param {() => number} [opts.now]
 * @param {(line: string) => void} [opts.log]
 * @returns {Promise<{ ok: boolean, missing: string[], rounds: number }>}
 */
export async function waitForVersions({
  specs,
  hasVersion,
  timeoutMs,
  intervalMs,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  log = () => {},
}) {
  const deadline = now() + timeoutMs;
  let pending = specs.map((s) => `${s.name}@${s.version}`);
  const byKey = new Map(specs.map((s) => [`${s.name}@${s.version}`, s]));
  let rounds = 0;

  for (;;) {
    rounds += 1;
    const remaining = Math.max(0, deadline - now());
    const answers = await Promise.all(
      pending.map(async (key) => {
        const { name, version } = byKey.get(key);
        return (await hasVersion(name, version, remaining)) === true;
      })
    );
    pending = pending.filter((_, i) => !answers[i]);
    if (pending.length === 0) return { ok: true, missing: [], rounds };
    if (now() >= deadline) return { ok: false, missing: pending, rounds };
    log(`  waiting for npm to serve ${pending.length} version(s): ${pending.join(", ")}`);
    await sleep(Math.max(0, Math.min(intervalMs, deadline - now())));
  }
}

/** The contract libraries, shared, then every stable server: what a fleet release publishes. */
export function fleetPackages() {
  const registry = JSON.parse(readFileSync(join(ROOT, "registry.json"), "utf8"));
  return [
    "contract-hash",
    "contract-schema",
    "shared",
    ...deployableServers(registry).map((s) => s.package),
  ];
}

function secondsFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0)
    throw new Error(`${name} must be a non-negative number, got ${raw}`);
  return n;
}

async function main(argv) {
  const fleet = argv.includes("--fleet");
  const unknown = argv.filter((a) => a.startsWith("-") && a !== "--fleet");
  const dirs = argv.filter((a) => !a.startsWith("-"));
  if (unknown.length > 0 || fleet === dirs.length > 0) {
    console.error("Usage: wait-for-npm-versions.mjs --fleet | <package-dir>...");
    return 2;
  }
  if (fleet) dirs.push(...fleetPackages());
  const specs = dirs.map((dir) => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "packages", dir, "package.json"), "utf8"));
    return { name: pkg.name, version: pkg.version };
  });
  const timeoutMs = secondsFromEnv("NPM_WAIT_TIMEOUT_SECONDS", 480) * 1000;
  const intervalMs = secondsFromEnv("NPM_WAIT_INTERVAL_SECONDS", 10) * 1000;

  console.log(`==> Waiting for npm to serve ${specs.length} package version(s)...`);
  const result = await waitForVersions({
    specs,
    hasVersion: npmHasVersion,
    timeoutMs,
    intervalMs,
    log: (line) => console.log(line),
  });
  if (result.ok) {
    console.log(`==>   npm serves every version (${result.rounds} round(s)).`);
    return 0;
  }
  console.error(
    `ERROR: npm still does not serve ${result.missing.length} version(s) after ` +
      `${timeoutMs / 1000}s: ${result.missing.join(", ")}. The MCP Registry validates ` +
      `against npm, so registering now would fail. Re-run the failed job once ` +
      `\`npm view <pkg>@<version> version\` answers.`
  );
  return 1;
}

/**
 * True when this file is the program node was asked to run. Both sides are
 * resolved to real paths: run through a symlink, `process.argv[1]` is the
 * link and `import.meta.url` the target, and a plain comparison made the CLI
 * exit 0 without polling anything (review of #523).
 */
function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`ERROR: ${error.message}`);
      process.exit(1);
    }
  );
}

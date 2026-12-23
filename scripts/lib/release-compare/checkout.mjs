// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// How the release comparison reads git and starts other programs: what a build
// and a booted server may see of the caller, and which checkouts it accepts.

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";

export function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** What pnpm needs to install and build, and none of the caller's other settings. */
const BUILD_ENV =
  /^(PATH|HOME|TMPDIR|LANG|PNPM_HOME|COREPACK_\w+|XDG_\w+|npm_config_(registry|cafile|store_dir)|(https?|no|all)_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_(FILE|DIR))$/i;

export function buildEnv(env = process.env) {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([k]) => BUILD_ENV.test(k))),
    TURBO_TELEMETRY_DISABLED: "1",
  };
}

/** Runs a program to its end, or stops it when `signal` aborts. Rejects with its stderr. */
export function run(command, args, { cwd, env, signal, showErrors = false }) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, {
      cwd,
      env,
      signal,
      stdio: ["ignore", "ignore", showErrors ? "inherit" : "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => (stderr += chunk));
    child.on("error", fail);
    child.on("close", (code) =>
      code === 0 ? done() : fail(new Error(stderr || `${command} ended with ${code}`))
    );
  });
}

/**
 * Runs a script in a new empty directory with an empty environment. The servers
 * read `.env` from the working directory: what they advertise must not depend on
 * who runs this, and no secret of the caller may reach the code of a release.
 */
export function runIsolated(nodeArgs, scratch, signal) {
  const home = mkdtempSync(join(scratch, "empty-"));
  return run(process.execPath, nodeArgs, {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: home },
    signal,
  });
}

/** An existing checkout must be exactly the ref, or the report describes another tree. */
export function existingCheckout(dir, ref, sha) {
  const head = git(["rev-parse", "HEAD"], dir).trim();
  if (head !== sha) throw new Error(`${dir} is at ${head.slice(0, 8)}, not ${ref}`);
  // Untracked files under packages/ count: the source is read from disk.
  const changed = git(["status", "--porcelain", "--untracked-files=no"], dir).trim();
  const untracked = git(["ls-files", "--others", "--exclude-standard", "packages"], dir).trim();
  if (changed || untracked)
    throw new Error(`${dir} has uncommitted or untracked changes, so it is not ${ref}`);
  return resolve(dir);
}

/** Every path that differs. A rename is a removal and an addition: both paths count. */
export function changedFiles(from, to, cwd) {
  return git(["diff", "--name-status", "--no-renames", from, to], cwd)
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [status, path] = line.split("\t");
      return { path, status: { A: "added", D: "removed" }[status] ?? "modified" };
    });
}

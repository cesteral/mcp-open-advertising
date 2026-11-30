// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// `pnpm ci:local` reads its steps from ci.yml at run time. These tests pin that
// the parser still understands the real workflow (so a CI edit cannot leave the
// local run silently short), and that it refuses what it cannot represent.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandMatrix, parseWorkflowJobs, planJob } from "../ci-local.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");

describe("ci-local against the real ci.yml", () => {
  const jobs = parseWorkflowJobs(ci);

  it("finds every job, and every step of each job", () => {
    const jobsBlock = ci.slice(ci.search(/^jobs:/m));
    const jobKeys = [...jobsBlock.matchAll(/^ {2}([A-Za-z0-9_-]+):\s*$/gm)].map((m) => m[1]);
    expect(jobs.map((j) => j.name)).toEqual(jobKeys);
    for (const job of jobs) {
      const block = ci.slice(ci.indexOf(`\n  ${job.name}:`) + 1).split(/\n {2}\S/)[0];
      const stepCount = (block.match(/^ {6}- /gm) ?? []).length;
      expect(job.steps.length, job.name).toBe(stepCount);
    }
  });

  it("maps every action to a local equivalent (planning never throws)", () => {
    expect(() => jobs.flatMap(expandMatrix).map(planJob)).not.toThrow();
  });

  it("runs every scaffold-smoke leg, with its type and variant substituted", () => {
    const smoke = jobs.find((j) => j.name === "scaffold-smoke");
    const runs = expandMatrix(smoke).map((j) => planJob(j).commands.at(-1).run);
    expect(runs).toEqual([
      "node scripts/scaffold/smoke.mjs --type management --variant read-only",
      "node scripts/scaffold/smoke.mjs --type management --variant journey",
      "node scripts/scaffold/smoke.mjs --type reporting --variant staged",
      "node scripts/scaffold/smoke.mjs --type reporting_conversions --variant read-only",
      "node scripts/scaffold/smoke.mjs --type reporting_conversions --variant journey",
    ]);
  });

  it("runs each job's commands in CI's order", () => {
    // The gitleaks action has no `run:`; its command is the local stand-in.
    for (const job of jobs) {
      const block = ci.slice(ci.indexOf(`\n  ${job.name}:`) + 1).split(/\n {2}\S/)[0];
      const runs = [...block.matchAll(/^ {8}run: (.+)$/gm)].map((m) => m[1]);
      const [first] = expandMatrix(job);
      const sub = (r) => r.replace(/\$\{\{\s*matrix\.(\w+)\s*\}\}/g, (_m, k) => first.matrix[k]);
      expect(
        planJob(first)
          .commands.filter((c) => c.requires !== "gitleaks")
          .map((c) => c.run),
        job.name
      ).toEqual(runs.map(sub));
    }
  });

  it("keeps every check CI has run (none dropped by merging or splitting jobs)", () => {
    const all = jobs
      .flatMap(expandMatrix)
      .flatMap((job) => planJob(job).commands.map((c) => c.run));
    for (const command of [
      "pnpm run format:check",
      "pnpm run check:registry",
      "pnpm run check:registry-tools",
      "pnpm run check:doc-tool-counts",
      "pnpm run check:account-scope",
      "pnpm run check:platform-facts",
      "pnpm run build",
      "pnpm run lint",
      "pnpm run test:scripts",
      "pnpm run generate:manifests",
      "pnpm run check:registry-runtime",
      "pnpm exec turbo run typecheck --only",
      "pnpm exec turbo run test --only",
      "pnpm run test:conformance:ci",
      "pnpm run check:client-configs",
      "node scripts/check/check-contract-version-bump.mjs",
      "gitleaks git --redact --no-banner .",
      "terraform init -backend=false -lockfile=readonly -input=false",
      "terraform validate",
      "terraform fmt -check -recursive",
    ]) {
      expect(all, command).toContain(command);
    }
  });

  it("runs the checks that need built packages after the build, in the same job", () => {
    // `--only` and the scripts suite assume dist/ exists, and nothing else in
    // the workflow provides it.
    const runs = planJob(jobs.find((j) => j.name === "build-and-test")).commands.map((c) => c.run);
    const build = runs.indexOf("pnpm run build");
    expect(build).toBeGreaterThan(-1);
    for (const command of [
      "pnpm run lint",
      "pnpm exec turbo run typecheck --only",
      "pnpm exec turbo run test --only",
      "pnpm run test:scripts",
      "pnpm run generate:manifests",
      "pnpm run check:registry-runtime",
      "pnpm run test:conformance:ci",
    ]) {
      expect(runs.indexOf(command), command).toBeGreaterThan(build);
    }
  });

  it("keeps needs: and working-directory:, and ties each tool to its own steps", () => {
    expect(jobs.find((j) => j.name === "build-and-test").needs).toEqual(["checks"]);
    const checks = planJob(jobs.find((j) => j.name === "checks"));
    expect(checks.requires.sort()).toEqual(["gitleaks", "terraform"]);
    const tf = checks.commands.filter((c) => c.requires === "terraform");
    expect(tf.map((c) => c.run.split(" ")[1])).toEqual(["init", "validate", "fmt"]);
    expect(tf.every((c) => c.cwd === "terraform")).toBe(true);
    // Without terraform or gitleaks installed, the format and registry checks still run.
    expect(checks.commands.find((c) => c.run === "pnpm run format:check").requires).toBeUndefined();
  });
});

describe("parseWorkflowJobs refuses what it cannot represent", () => {
  it("rejects a multi-line run:", () => {
    const text = "jobs:\n  a:\n    steps:\n      - run: |\n          echo hi\n";
    expect(() => parseWorkflowJobs(text)).toThrow(/multi-line run/);
  });

  it("expands a matrix into one job per value", () => {
    const text =
      "jobs:\n  a:\n    strategy:\n      fail-fast: false\n      matrix:\n        v: [x, y]\n    steps:\n      - run: echo ${{ matrix.v }}\n";
    const [job] = parseWorkflowJobs(text);
    expect(expandMatrix(job).map((j) => planJob(j).commands[0].run)).toEqual(["echo x", "echo y"]);
  });

  it("expands matrix.include into one job per entry", () => {
    const text =
      "jobs:\n  a:\n    strategy:\n      matrix:\n        include:\n" +
      "          - { t: x, v: one }\n          - { t: y, v: two }\n" +
      "    steps:\n      - run: echo ${{ matrix.t }} ${{ matrix.v }}\n";
    const [job] = parseWorkflowJobs(text);
    expect(expandMatrix(job).map((j) => planJob(j).commands[0].run)).toEqual([
      "echo x one",
      "echo y two",
    ]);
  });

  it("rejects any other ${{ }} left in a run:", () => {
    const [job] = parseWorkflowJobs(
      "jobs:\n  a:\n    steps:\n      - run: echo ${{ github.sha }}\n"
    );
    expect(() => planJob(job)).toThrow(/\$\{\{ github\.sha \}\}/);
  });

  it("rejects an unknown action at planning time", () => {
    const [job] = parseWorkflowJobs("jobs:\n  a:\n    steps:\n      - uses: acme/deploy@v1\n");
    expect(() => planJob(job)).toThrow(/does not know how to run acme\/deploy@v1/);
  });
});

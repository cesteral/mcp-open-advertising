// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// `deploy.sh --skip-build` pins every service to a tag the registry holds.
//
// It used to pin `:latest`, which only the script's own full builds ever pushed
// (Cloud Build pushes `:<sha>` and `:<env>-latest`), so a skip-build deploy
// re-deployed whatever the last full build left there. This runs the script
// against stand-in gcloud/docker/terraform commands and asserts the tag it
// hands to Terraform and what it refuses.

import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "./boot-server.mjs";

const STABLE_A = "zza-mcp";
const STABLE_B = "zzb-mcp";

/**
 * @param {{ missing?: string[] }} [opts] servers whose image the registry lacks
 */
function fixtureRepo({ missing = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "deploy-pin-"));
  for (const file of ["scripts/deploy.sh", "scripts/fleet.mjs", "scripts/lib/server-status.mjs"]) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    cpSync(join(ROOT, file), join(root, file));
  }
  writeFileSync(
    join(root, "registry.json"),
    JSON.stringify({
      servers: [
        { package: STABLE_A, port: 3901, status: "stable" },
        { package: STABLE_B, port: 3902, status: "stable" },
      ],
    })
  );
  mkdirSync(join(root, "terraform"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "calls.log");
  const imagesCopy = join(root, "images.json");
  const stub = (cmd, body) => {
    const path = join(bin, cmd);
    writeFileSync(path, `#!/bin/sh\necho "${cmd} $*" >> "${log}"\n${body}\n`);
    chmodSync(path, 0o755);
  };
  // `describe` prints a digest unless the image is one of the missing ones.
  const missingCase = missing.map((m) => `*"/${m}:"*) exit 1;;`).join("\n");
  stub(
    "gcloud",
    `case "$*" in *"artifacts docker images describe"*)\ncase "$*" in\n${missingCase}\nesac\necho sha256:abc;;\nesac`
  );
  stub("docker", "");
  stub("curl", "");
  // Keep the generated image map: deploy.sh deletes its temp dir on exit.
  stub(
    "terraform",
    `for a in "$@"; do case "$a" in -var-file=*mcp-images*) cp "\${a#-var-file=}" "${imagesCopy}";; esac; done\ncase "$*" in *"output -json"*) echo '{}';; esac`
  );
  execFileSync("git", ["init", "-q"], { cwd: root });
  return {
    root,
    log,
    imagesCopy,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GCP_PROJECT_DEV: "p" },
  };
}

function run(repo, args) {
  const r = spawnSync("bash", [join(repo.root, "scripts/deploy.sh"), "dev", ...args], {
    cwd: repo.root,
    env: repo.env,
    input: "no\n",
    encoding: "utf8",
  });
  const read = (f) => {
    try {
      return readFileSync(f, "utf8");
    } catch {
      return "";
    }
  };
  return {
    status: r.status,
    output: `${r.stdout}\n${r.stderr}`,
    calls: read(repo.log),
    images: read(repo.imagesCopy),
  };
}

describe("deploy.sh --skip-build pins an existing, named image", () => {
  it("pins every service to --image-tag, and builds nothing", () => {
    const repo = fixtureRepo();
    try {
      const r = run(repo, ["--skip-build", "--image-tag", "abc1234", "--plan-only"]);
      expect(r.status, r.output).toBe(0);
      const { mcp_images } = JSON.parse(r.images);
      expect(mcp_images).toEqual({
        [STABLE_A]: `europe-west2-docker.pkg.dev/p/cesteral/${STABLE_A}:abc1234`,
        [STABLE_B]: `europe-west2-docker.pkg.dev/p/cesteral/${STABLE_B}:abc1234`,
      });
      expect(r.calls).not.toMatch(/^docker /m);
      expect(r.output).toContain(`${STABLE_A}:abc1234 -> sha256:abc`);
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  });

  it("stops before Terraform when an image is missing, naming the service", () => {
    const repo = fixtureRepo({ missing: [STABLE_B] });
    try {
      const r = run(repo, ["--skip-build", "--image-tag", "abc1234", "--plan-only"]);
      expect(r.status).toBe(1);
      expect(r.output).toContain(`No image tagged abc1234 for: ${STABLE_B}`);
      expect(r.output).not.toContain(`for: ${STABLE_A}`);
      expect(r.calls).not.toMatch(/^terraform /m);
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  });

  it.each([["latest"], ["dev-latest"]])("refuses the mutable tag %s", (tag) => {
    const repo = fixtureRepo();
    try {
      const r = run(repo, ["--skip-build", "--image-tag", tag, "--plan-only"]);
      expect(r.status).toBe(1);
      expect(r.output).toContain("mutable tag");
      expect(r.calls).not.toMatch(/^(terraform|docker) /m);
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  });

  it("needs a tag outside a git checkout, and rejects --image-tag on a build", () => {
    const repo = fixtureRepo();
    try {
      const noTag = run(repo, ["--skip-build", "--plan-only"]);
      expect(noTag.status).toBe(1);
      expect(noTag.output).toContain("Pass --image-tag");

      const build = run(repo, ["--image-tag", "abc1234", "--plan-only"]);
      expect(build.status).toBe(1);
      expect(build.output).toContain("--image-tag only applies with --skip-build");
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  });

  it("a build pushes only the SHA tag", () => {
    const repo = fixtureRepo();
    try {
      const r = run(repo, ["--plan-only"]);
      expect(r.status, r.output).toBe(0);
      expect(r.calls).not.toMatch(/:latest/);
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  });
});

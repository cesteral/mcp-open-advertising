// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// deploy.sh pins every service to an image digest, and --plan-only changes
// nothing.
//
// Two regressions are held here:
//
//  1. `--skip-build` pinned `:latest`, which only a full deploy.sh build ever
//     pushed (Cloud Build pushes `:<sha>` and `:<env>-latest`), so it
//     redeployed an old build. Every service is now pinned to a digest that
//     was resolved from a named tag, and the digests are written to a record.
//  2. `--plan-only` built and pushed images, switched gcloud's active project
//     and could import into Terraform state before it stopped. It is now a
//     preflight with no such effect.
//
// The script runs against stand-in gcloud / docker / terraform commands that
// log every call, in a throwaway git repository.

import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "./boot-server.mjs";

const SERVERS = ["zza-mcp", "zzb-mcp"];
const REGISTRY = "europe-west2-docker.pkg.dev/p/cesteral";
const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

/**
 * @param {{ missing?: string[], split?: boolean, noRevisionDigest?: boolean }} [opts]
 *   missing: servers whose tagged image the registry lacks; split: a 90/10 traffic
 *   split; noRevisionDigest: revisions that report no image digest
 */
function fixtureRepo({ missing = [], split = false, noRevisionDigest = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "deploy-pin-"));
  for (const file of [
    "scripts/deploy.sh",
    "scripts/fleet.mjs",
    "scripts/lib/server-status.mjs",
    "scripts/lib/connector-selection.mjs",
    "scripts/lib/serving-revisions.mjs",
  ]) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    cpSync(join(ROOT, file), join(root, file));
  }
  writeFileSync(
    join(root, "registry.json"),
    JSON.stringify({
      servers: SERVERS.map((p, i) => ({ package: p, port: 3901 + i, status: "stable" })),
    })
  );
  writeFileSync(join(root, "Dockerfile"), "FROM scratch\n");
  for (const s of SERVERS) {
    mkdirSync(join(root, "packages", s), { recursive: true });
    writeFileSync(join(root, "packages", s, "package.json"), "{}\n");
  }
  mkdirSync(join(root, "terraform"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "calls.log");
  const imagesCopy = join(root, "images.json");
  const stub = (cmd, body) => {
    const path = join(bin, cmd);
    writeFileSync(
      path,
      `#!/bin/sh\necho "${cmd} [$PWD] [project=$CLOUDSDK_CORE_PROJECT] $*" >> "${log}"\n${body}\n`
    );
    chmodSync(path, 0o755);
  };
  const traffic = split
    ? '{"revisionName":"@NAME@-00007-abc","percent":90},{"revisionName":"@NAME@-00008-new","percent":10}'
    : '{"revisionName":"@NAME@-00007-abc","percent":100}';
  const digestField = noRevisionDigest ? '"x":1' : `"imageDigest":"${REGISTRY}/%s@sha256:%s"`;
  const missingCase = missing.map((m) => `*"/${m}:"*) exit 1;;`).join("\n");
  stub(
    "gcloud",
    // artifacts docker images describe REF: a digest derived from REF, unless missing.
    // run services describe NAME: the image the service runs now.
    // artifacts repositories describe: succeeds, so a real deploy would import.
    `case "$*" in
*"artifacts docker images describe"*)
  case "$*" in
${missingCase}
  esac
  ref=$5
  printf 'sha256:%s' "$(printf '%s' "$ref" | sha256sum | cut -d' ' -f1)";;
*"run services describe"*)
  # The newest revision (00008-new) is ready but NOT the one serving: 00007-abc keeps the traffic.
  printf '{"spec":{"template":{"spec":{"containers":[{"image":"${REGISTRY}/%s:old"}]}}},"status":{"latestReadyRevisionName":"%s-00008-new","latestCreatedRevisionName":"%s-00008-new","traffic":[${traffic}]}}' "$4" "$4" "$4" | sed "s/@NAME@/$4/g";;
*"run revisions describe"*)
  # the digest the revision runs: deliberately NOT the digest the :old tag resolves to today
  rev=$4
  name=\${rev%-0000?-*}
  printf '{"spec":{"containers":[{"image":"${REGISTRY}/%s:old","env":[{"name":"GOVERNANCE_TOKEN_MODE","value":"warn"},{"name":"X","valueFrom":{}}]}]},"status":{${digestField}}}' "$name" "$name" "$(printf 'revision-%s' "$rev" | sha256sum | cut -d' ' -f1)" | sed "s/@@//";;
esac`
  );
  stub("docker", "");
  stub("curl", "");
  // Logs every git call, then runs the real one: a preflight must not add a worktree.
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  stub("git", `exec ${realGit} "$@"`);
  stub(
    "terraform",
    `for a in "$@"; do case "$a" in -var-file=*mcp-images*) cp "\${a#-var-file=}" "${imagesCopy}";; esac; done
case "$1" in
  state) ;;
  plan) for a in "$@"; do case "$a" in -out=*) : > "\${a#-out=}";; esac; done;;
  output) echo '{}';;
esac`
  );
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      env: { ...process.env, ...GIT_ENV },
      encoding: "utf8",
    }).trim();
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  return {
    root,
    git,
    log,
    imagesCopy,
    records: join(root, "deploy-records"),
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
  const recordFiles = existsSync(repo.records) ? readdirSync(repo.records) : [];
  return {
    status: r.status,
    output: `${r.stdout}\n${r.stderr}`,
    calls: read(repo.log),
    images: read(repo.imagesCopy),
    recordFiles,
    record: (i = 0) => JSON.parse(read(join(repo.records, recordFiles[i]))),
  };
}

const withRepo = (opts, fn) => {
  const repo = fixtureRepo(opts);
  try {
    return fn(repo);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
};

const digestOf = (ref) =>
  `sha256:${execFileSync("sha256sum", { input: ref, encoding: "utf8" }).split(" ")[0]}`;

/** What the stand-in revision says it runs: not what the service's tag resolves to now. */
const revisionDigestOf = (server) =>
  `sha256:${execFileSync("sha256sum", { input: `revision-${server}-00007-abc`, encoding: "utf8" }).split(" ")[0]}`;

/**
 * An allow-list, not a deny-list: every call a preflight makes must be one of
 * these read-only ones. A new gcloud, terraform, docker, curl or git call (a tag
 * add, an IAM binding, a refresh, a taint, a worktree) fails here.
 */
function expectOnlyReadOnlyCalls(calls) {
  const allowed = {
    gcloud: [
      /^artifacts docker images describe /,
      /^artifacts repositories describe /,
      /^run services describe /,
      /^run revisions describe /,
    ],
    terraform: [/^init /, /^state list$/, /^plan .*-lock=false/],
    git: [/^(-C \S+ )?rev-parse /],
    // `node` is not stubbed. No docker, curl or other command is allowed at all.
  };
  for (const line of calls.split("\n").filter(Boolean)) {
    const m = line.match(/^(\S+) \[[^\]]*\] \[project=[^\]]*\] ?(.*)$/);
    expect(m, `unparsed call: ${line}`).not.toBeNull();
    const [, cmd, args] = m;
    expect(allowed[cmd], `${cmd} is not allowed in a preflight: ${line}`).toBeDefined();
    expect(
      allowed[cmd].some((re) => re.test(args)),
      `not an allowed read-only ${cmd} call: ${line}`
    ).toBe(true);
  }
}

describe("--plan-only is a preflight that changes nothing", () => {
  it("pins digests, records them, and mutates nothing", () =>
    withRepo({}, (repo) => {
      const sha = repo.git("rev-parse", "--short=7", "HEAD");
      // The images exist under the SHA tag (the stand-in registry has them all).
      const r = run(repo, ["--plan-only"]);
      expect(r.status, r.output).toBe(0);

      const { mcp_images } = JSON.parse(r.images);
      for (const s of SERVERS) {
        expect(mcp_images[s]).toBe(`${REGISTRY}/${s}@${digestOf(`${REGISTRY}/${s}:${sha}`)}`);
      }

      // Nothing built or pushed, docker never configured.
      expect(r.calls).not.toMatch(/^docker /m);
      expect(r.calls).not.toContain("configure-docker");
      // gcloud's active project is never changed...
      expect(r.calls).not.toMatch(/gcloud .*config (set|unset)/);
      // ...but every gcloud call ran under the project, through the environment.
      for (const line of r.calls.split("\n").filter((l) => l.startsWith("gcloud "))) {
        expect(line).toContain("[project=p]");
      }
      // No state or infrastructure write, no secret write, no service update.
      expect(r.calls).not.toMatch(/^terraform .* (import|apply|destroy|state (rm|mv|push))\b/m);
      expect(r.calls).not.toMatch(
        /gcloud .*(secrets|run deploy|run services (update|replace)|update-traffic)/
      );
      // The plan takes no lock and is written outside the repository.
      const plan = r.calls.split("\n").find((l) => / plan /.test(l) && l.startsWith("terraform"));
      expect(plan).toContain("-lock=false");
      expect(existsSync(join(repo.root, "terraform", "tfplan"))).toBe(false);
      // The import a real deploy would do is reported, not done.
      expect(r.output).toContain("A real deploy would import it; the preflight does not.");
      expect(r.output).toContain("nothing was built, pushed, imported, applied or deployed");

      // The record names every digest and the image each service runs now.
      expect(r.recordFiles).toHaveLength(1);
      const rec = r.record();
      expect(rec.mode).toBe("preflight");
      expect(rec.status).toBe("planned");
      expect(rec.sourceSha).toBe(sha);
      for (const s of SERVERS) {
        expect(rec.images[s].digest).toBe(digestOf(`${REGISTRY}/${s}:${sha}`));
        // The digest is the one the serving revision runs, not what the :old tag
        // resolves to today (Cloud Build moves tags after a revision is created).
        expect(rec.previous[s].image).toBe(`${REGISTRY}/${s}:old`);
        expect(rec.previous[s].revision).toBe(`${s}-00007-abc`);
        // The newest ready revision is recorded but is not the one serving.
        expect(rec.previous[s].latestReadyRevision).toBe(`${s}-00008-new`);
        expect(rec.previous[s].latestReadyIsServing).toBe(false);
        expect(rec.previous[s].serving).toEqual([
          expect.objectContaining({ revision: `${s}-00007-abc`, percent: 100 }),
        ]);
        expect(rec.previous[s].digest).toBe(revisionDigestOf(s));
        expect(rec.previous[s].digest).not.toBe(digestOf(`${REGISTRY}/${s}:old`));
        expect(rec.previous[s].digestRef).toBe(`${REGISTRY}/${s}@${revisionDigestOf(s)}`);
      }
      expectOnlyReadOnlyCalls(r.calls);
      // The operator sees the traffic split and that the latest ready revision is not serving.
      expect(r.output).toContain("zza-mcp: 100% zza-mcp-00007-abc");
      // The serving revision's decision-token posture is shown: here still warn, no jti store.
      expect(r.output).toContain("token mode warn, jti store unset");
      expect(rec.previous["zza-mcp"].serving[0].governance).toEqual({
        GOVERNANCE_TOKEN_MODE: "warn",
        GOVERNANCE_JTI_STORE: "",
      });
      expect(r.output).toContain("latest ready revision zza-mcp-00008-new is NOT serving");
    }));

  it("records a traffic split, and leaves the digest reference empty", () =>
    withRepo({ split: true }, (repo) => {
      const r = run(repo, ["--plan-only", "--image-tag", "abc1234"]);
      expect(r.status, r.output).toBe(0);
      const prev = r.record().previous["zza-mcp"];
      expect(prev.serving.map((x) => [x.revision, x.percent])).toEqual([
        ["zza-mcp-00007-abc", 90],
        ["zza-mcp-00008-new", 10],
      ]);
      expect(prev.latestReadyIsServing).toBe(true);
      expect(prev.digestRef).toBe("");
      expect(prev.note).toContain("traffic is split");
      expect(r.output).toContain("zza-mcp: 10% zza-mcp-00008-new");
    }));

  it("with --source-ref: no worktree, no build, the ref's SHA, only read-only calls", () =>
    withRepo({}, (repo) => {
      const oldSha = repo.git("rev-parse", "--short=7", "HEAD");
      repo.git("tag", "v-release");
      writeFileSync(join(repo.root, "newer-tooling.txt"), "x\n");
      repo.git("add", "-A");
      repo.git("commit", "-q", "-m", "tooling moves on");
      const r = run(repo, ["--plan-only", "--source-ref", "v-release"]);
      expect(r.status, r.output).toBe(0);
      expect(r.calls).not.toMatch(/worktree/);
      expect(repo.git("worktree", "list").split("\n")).toHaveLength(1);
      expect(r.record().sourceSha).toBe(oldSha);
      expect(r.record().sourceRef).toBe("v-release");
      expect(JSON.parse(r.images).mcp_images["zza-mcp"]).toBe(
        `${REGISTRY}/zza-mcp@${digestOf(`${REGISTRY}/zza-mcp:${oldSha}`)}`
      );
      expectOnlyReadOnlyCalls(r.calls);
    }));

  it("stops before Terraform when an image is missing, naming the service", () =>
    withRepo({ missing: ["zzb-mcp"] }, (repo) => {
      const r = run(repo, ["--plan-only", "--image-tag", "abc1234"]);
      expect(r.status).toBe(1);
      expect(r.output).toContain("No image tagged abc1234 for: zzb-mcp");
      expect(r.output).not.toContain("for: zza-mcp");
      expect(r.calls).not.toMatch(/^terraform /m);
      expect(r.calls).not.toMatch(/^docker /m);
      expect(r.recordFiles).toHaveLength(0);
    }));

  it.each([["latest"], ["dev-latest"]])("refuses the mutable tag %s", (tag) =>
    withRepo({}, (repo) => {
      for (const flags of [["--skip-build"], ["--plan-only"]]) {
        const r = run(repo, [...flags, "--image-tag", tag]);
        expect(r.status).toBe(1);
        expect(r.output).toContain("mutable tag");
        expect(r.calls).not.toMatch(/^(terraform|docker) /m);
      }
    })
  );

  it("--image-tag on a build is rejected", () =>
    withRepo({}, (repo) => {
      const r = run(repo, ["--image-tag", "abc1234"]);
      expect(r.status).toBe(1);
      expect(r.output).toContain("--image-tag only applies with --skip-build or --plan-only");
      expect(r.calls).not.toMatch(/^(terraform|docker) /m);
    }));
});

describe("a deploy pins digests and records them", () => {
  it("builds the SHA tag only, pins the pushed digest, and marks the record applied", () =>
    withRepo({}, (repo) => {
      const sha = repo.git("rev-parse", "--short=7", "HEAD");
      const r = run(repo, []);
      expect(r.status, r.output).toBe(0);
      expect(r.calls).toContain(`docker [${repo.root}] [project=p] build`);
      expect(r.calls).not.toMatch(/:latest|-latest/);
      expect(r.calls).not.toMatch(/gcloud .*config (set|unset)/);
      expect(r.calls).toMatch(/terraform .* import /); // a real deploy still imports an unmanaged registry
      expect(r.calls).toMatch(/^terraform \[.*\] \[project=p\] apply /m);
      const { mcp_images } = JSON.parse(r.images);
      for (const s of SERVERS) {
        expect(mcp_images[s]).toBe(`${REGISTRY}/${s}@${digestOf(`${REGISTRY}/${s}:${sha}`)}`);
      }
      expect(r.recordFiles).toHaveLength(1);
      expect(r.record().status).toBe("applied");
      expect(r.record().mode).toBe("deploy");
    }));

  it("--skip-build deploys the named tag by digest and builds nothing", () =>
    withRepo({}, (repo) => {
      const r = run(repo, ["--skip-build", "--image-tag", "abc1234"]);
      expect(r.status, r.output).toBe(0);
      expect(r.calls).not.toMatch(/^docker /m);
      const { mcp_images } = JSON.parse(r.images);
      for (const s of SERVERS) {
        expect(mcp_images[s]).toBe(`${REGISTRY}/${s}@${digestOf(`${REGISTRY}/${s}:abc1234`)}`);
      }
    }));
});

describe("--source-ref separates the build source from the tooling", () => {
  it("builds the ref's commit in a throwaway worktree, tags it with that SHA", () =>
    withRepo({}, (repo) => {
      const oldSha = repo.git("rev-parse", "--short=7", "HEAD");
      repo.git("tag", "v-release");
      writeFileSync(join(repo.root, "newer-tooling.txt"), "x\n");
      repo.git("add", "-A");
      repo.git("commit", "-q", "-m", "tooling moves on");
      const headSha = repo.git("rev-parse", "--short=7", "HEAD");
      expect(headSha).not.toBe(oldSha);

      const r = run(repo, ["--source-ref", "v-release"]);
      expect(r.status, r.output).toBe(0);
      const builds = r.calls
        .split("\n")
        .filter((l) => l.startsWith("docker ") && l.includes(" build "));
      expect(builds).toHaveLength(SERVERS.length);
      for (const b of builds) {
        // Not built in the checkout, and tagged with the ref's SHA, not HEAD's.
        expect(b).not.toContain(`[${repo.root}]`);
        expect(b).toContain(`:${oldSha}`);
        expect(b).not.toContain(`:${headSha}`);
      }
      const { mcp_images } = JSON.parse(r.images);
      expect(mcp_images["zza-mcp"]).toContain(digestOf(`${REGISTRY}/zza-mcp:${oldSha}`));
      expect(r.record().sourceRef).toBe("v-release");
      // The worktree is gone and registered nowhere.
      expect(repo.git("worktree", "list").split("\n")).toHaveLength(1);
    }));

  it("refuses a ref that is not a commit", () =>
    withRepo({}, (repo) => {
      const r = run(repo, ["--source-ref", "no-such-tag"]);
      expect(r.status).toBe(1);
      expect(r.output).toContain("is not a commit in this repository");
      expect(r.calls).not.toMatch(/^(terraform|docker) /m);
    }));
});

describe("--rollback-from restores the recorded previous images", () => {
  it("pins the serving revisions' digests from a deploy record, and builds nothing", () =>
    withRepo({}, (repo) => {
      const deploy = run(repo, ["--skip-build", "--image-tag", "abc1234"]);
      expect(deploy.status, deploy.output).toBe(0);
      const record = join(repo.records, deploy.recordFiles[0]);
      for (const flags of [["--plan-only"], []]) {
        const r = run(repo, [...flags, "--rollback-from", record]);
        expect(r.status, r.output).toBe(0);
        expect(r.calls).not.toMatch(/^docker /m);
        const { mcp_images } = JSON.parse(r.images);
        for (const s of SERVERS) {
          expect(mcp_images[s]).toBe(`${REGISTRY}/${s}@${revisionDigestOf(s)}`);
        }
      }
    }));

  it("the preflight form makes only read-only calls", () =>
    withRepo({}, (repo) => {
      const deploy = run(repo, ["--skip-build", "--image-tag", "abc1234"]);
      const record = join(repo.records, deploy.recordFiles[0]);
      writeFileSync(repo.log, "");
      const r = run(repo, ["--plan-only", "--rollback-from", record]);
      expect(r.status, r.output).toBe(0);
      expectOnlyReadOnlyCalls(r.calls);
    }));

  it("refuses a preflight record: its previous images go stale after any later deploy", () =>
    withRepo({}, (repo) => {
      const pre = run(repo, ["--plan-only", "--image-tag", "abc1234"]);
      const r = run(repo, ["--rollback-from", join(repo.records, pre.recordFiles[0])]);
      expect(r.status).toBe(1);
      expect(r.output).toContain("is a 'preflight' record");
    }));

  it("stops when the record names no previous digest", () =>
    withRepo({}, (repo) => {
      const record = join(repo.root, "bad.json");
      writeFileSync(
        record,
        JSON.stringify({ mode: "deploy", previous: { "zza-mcp": { digestRef: "" } } })
      );
      const r = run(repo, ["--rollback-from", record]);
      expect(r.status).toBe(1);
      expect(r.output).toContain("names no previous image by digest for: zza-mcp zzb-mcp");
      expect(r.calls).not.toMatch(/^terraform /m);
    }));

  it("records no digest, never a guessed one, when the revision reports none", () =>
    withRepo({ noRevisionDigest: true }, (repo) => {
      const r = run(repo, ["--plan-only", "--image-tag", "abc1234"]);
      expect(r.status, r.output).toBe(0);
      for (const s of SERVERS) {
        expect(r.record().previous[s].digestRef).toBe("");
        expect(r.record().previous[s].note).toContain("no image digest");
      }
    }));

  it("refuses to roll back a service that was split across revisions", () =>
    withRepo({ split: true }, (repo) => {
      const deploy = run(repo, ["--skip-build", "--image-tag", "abc1234"]);
      const r = run(repo, ["--rollback-from", join(repo.records, deploy.recordFiles[0])]);
      expect(r.status).toBe(1);
      expect(r.output).toContain("names no previous image by digest for: zza-mcp zzb-mcp");
    }));
});

describe("--build-only is its own, separately authorised step", () => {
  it("builds and pushes, records digests, and stops before Terraform", () =>
    withRepo({}, (repo) => {
      const sha = repo.git("rev-parse", "--short=7", "HEAD");
      const r = run(repo, ["--build-only"]);
      expect(r.status, r.output).toBe(0);
      expect(
        r.calls.split("\n").filter((l) => l.startsWith("docker ") && l.includes(" push "))
      ).toHaveLength(SERVERS.length);
      expect(r.calls).not.toMatch(/^terraform /m);
      expect(r.record().mode).toBe("build");
      expect(r.record().status).toBe("built");
      expect(r.record().images["zza-mcp"].digest).toBe(digestOf(`${REGISTRY}/zza-mcp:${sha}`));
    }));

  it.each([
    ["--plan-only"],
    ["--skip-build"],
    ["--rollback-from", "x"],
    ["--image-tag", "abc1234"],
  ])("is not combined with %s", (...flags) =>
    withRepo({}, (repo) => {
      const r = run(repo, ["--build-only", ...flags]);
      expect(r.status).toBe(1);
      expect(r.output).toContain("--build-only builds and pushes, then stops");
      expect(r.calls).not.toMatch(/^(docker|terraform) /m);
    })
  );
});

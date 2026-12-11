import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  chmodSync,
  rmSync,
  symlinkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fleetPackages, waitForVersions } from "../wait-for-npm-versions.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "publish-all.sh");

/**
 * #507: the MCP Registry step raced npm. v1.17.1 and v1.18.0 both published to
 * npm and then failed `publish-all.sh --registry-only` with
 * `version 'X' was not found (status: 404)` for every changed server, which
 * skipped the GitHub release until someone re-ran the job.
 *
 * The step now (1) waits, bounded, until `npm view <pkg>@<version>` answers for
 * every package, and (2) retries a publish that still meets that exact 404.
 */

describe("waitForVersions", () => {
  const specs = [
    { name: "@cesteral/a", version: "1.0.0" },
    { name: "@cesteral/b", version: "2.0.0" },
  ];

  function fakeClock() {
    let t = 0;
    return { now: () => t, sleep: async (ms) => void (t += ms) };
  }

  it("returns at once when npm already serves every version", async () => {
    const clock = fakeClock();
    const res = await waitForVersions({
      specs,
      hasVersion: () => true,
      timeoutMs: 60_000,
      intervalMs: 10_000,
      ...clock,
    });
    expect(res).toEqual({ ok: true, missing: [], rounds: 1 });
  });

  it("keeps polling until a late version appears, and stops asking for ones it has seen", async () => {
    const clock = fakeClock();
    const asked = [];
    const res = await waitForVersions({
      specs,
      // b appears on the third round
      hasVersion: (name) => {
        asked.push(name);
        return name === "@cesteral/a" || asked.filter((n) => n === name).length >= 3;
      },
      timeoutMs: 60_000,
      intervalMs: 10_000,
      ...clock,
    });
    expect(res.ok).toBe(true);
    expect(res.rounds).toBe(3);
    expect(asked.filter((n) => n === "@cesteral/a")).toHaveLength(1);
    expect(clock.now()).toBe(20_000);
  });

  it("gives up at the deadline and names what is still missing", async () => {
    const clock = fakeClock();
    const res = await waitForVersions({
      specs,
      hasVersion: (name) => name === "@cesteral/a",
      timeoutMs: 25_000,
      intervalMs: 10_000,
      ...clock,
    });
    expect(res.ok).toBe(false);
    expect(res.missing).toEqual(["@cesteral/b@2.0.0"]);
    // never sleeps past the deadline
    expect(clock.now()).toBe(25_000);
  });
});

describe("wait-for-npm-versions.mjs keeps its deadline (review of #523)", () => {
  let dir;
  const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "wait-for-npm-versions.mjs");

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "npm-wait-deadline-"));
    // SLOW: npm hangs far past any budget. Otherwise it answers at once and
    // counts each call in $STATE/calls.
    writeFileSync(
      path.join(dir, "npm"),
      [
        "#!/usr/bin/env bash",
        'echo x >> "$STATE/calls"',
        'if [ -n "${SLOW:-}" ]; then sleep 5; fi',
        'spec="$2"; echo "${spec##*@}"',
      ].join("\n")
    );
    chmodSync(path.join(dir, "npm"), 0o755);
    symlinkSync(SCRIPT_PATH, path.join(dir, "linked-wait.mjs"));
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function cli(scriptPath, extra) {
    const state = mkdtempSync(path.join(dir, "state-"));
    const started = Date.now();
    const res = spawnSync(process.execPath, [scriptPath, "shared"], {
      encoding: "utf8",
      env: {
        PATH: `${dir}:/usr/bin:/bin`,
        HOME: process.env.HOME ?? "/tmp",
        STATE: state,
        NPM_WAIT_INTERVAL_SECONDS: "0",
        ...extra,
      },
    });
    let calls = 0;
    try {
      calls = readFileSync(path.join(state, "calls"), "utf8").trim().split("\n").length;
    } catch {
      calls = 0;
    }
    return { code: res.status, out: `${res.stdout}${res.stderr}`, ms: Date.now() - started, calls };
  }

  it("kills a hung npm at the deadline and fails, instead of waiting for it", () => {
    // The probe may be killed before the stub even counts its call: 100 ms is
    // about what bash needs to start. What matters is that it ends there.
    const { code, out, ms } = cli(SCRIPT_PATH, {
      SLOW: "1",
      NPM_WAIT_TIMEOUT_SECONDS: "0.1",
    });
    expect(code).toBe(1);
    expect(out).toMatch(/still does not serve 1 version\(s\) after 0\.1s: @cesteral\/shared@/);
    // the stub sleeps 5s; node startup is the only other cost, slow on a busy runner
    expect(ms).toBeLessThan(3000);
  });

  it("kills a probe that hangs past a longer deadline too, after it ran", () => {
    // 2 s: long enough for the stub to log its call on a busy machine, and the
    // run must still end well before the stub's 5 s hang.
    const { code, ms, calls } = cli(SCRIPT_PATH, { SLOW: "1", NPM_WAIT_TIMEOUT_SECONDS: "2" });
    expect(code).toBe(1);
    expect(calls).toBe(1);
    expect(ms).toBeGreaterThanOrEqual(2000);
    expect(ms).toBeLessThan(4500);
  });

  it("polls when run through a symlink", () => {
    const { code, out, calls } = cli(path.join(dir, "linked-wait.mjs"), {
      NPM_WAIT_TIMEOUT_SECONDS: "5",
    });
    expect(code, out).toBe(0);
    expect(out).toContain("npm serves every version");
    expect(calls).toBe(1);
  });

  it("hands each probe the time left before the deadline", async () => {
    let t = 0;
    const budgets = [];
    const res = await waitForVersions({
      specs: [{ name: "@cesteral/a", version: "1.0.0" }],
      hasVersion: (_n, _v, remaining) => {
        budgets.push(remaining);
        t += remaining; // a probe that uses its whole budget
        return false;
      },
      timeoutMs: 100,
      intervalMs: 10,
      now: () => t,
      sleep: async (ms) => void (t += ms),
    });
    expect(res.ok).toBe(false);
    expect(budgets).toEqual([100]);
    expect(t).toBe(100);
  });
});

describe("publish-all.sh --registry-only against a lagging npm", () => {
  let stubDir;
  let stateDir;
  let env;

  beforeAll(() => {
    stubDir = mkdtempSync(path.join(tmpdir(), "publish-registry-"));

    // npm: `view <name>@<version> version` prints the version unless the
    // package's short name is in NPM_MISSING, or has been asked fewer than
    // NPM_LAG times. Every call is counted in $STATE/npm-<short>.
    writeFileSync(
      path.join(stubDir, "npm"),
      [
        "#!/usr/bin/env bash",
        'if [ "$1" != "view" ]; then exit 0; fi',
        'spec="$2"; ver="${spec##*@}"; name="${spec%@*}"; short="${name#@cesteral/}"',
        'echo x >> "$STATE/npm-$short"',
        'n=$(wc -l < "$STATE/npm-$short")',
        'case ",${NPM_MISSING:-}," in *",$short,"*) exit 0;; esac',
        'if [ "$n" -le "${NPM_LAG:-0}" ]; then exit 0; fi',
        'echo "$ver"',
      ].join("\n")
    );
    // mcp-publisher: `publish` answers the Registry's npm 404 for the first
    // PUBLISHER_404 calls per server, a different error if PUBLISHER_OTHER is
    // set, then succeeds. Calls are counted in $STATE/pub-<server>.
    writeFileSync(
      path.join(stubDir, "mcp-publisher"),
      [
        "#!/usr/bin/env bash",
        'server=$(basename "$PWD")',
        'echo x >> "$STATE/pub-$server"',
        // when each attempt started, in ms, so a test can tell it from the deadline
        'node -e "process.stdout.write(Date.now() + String.fromCharCode(10))" >> "$STATE/start-$server"',
        'n=$(wc -l < "$STATE/pub-$server")',
        // FAIL_ONLY: only that server misbehaves; every other one publishes at once
        'if [ -n "${FAIL_ONLY:-}" ] && [ "$server" != "$FAIL_ONLY" ]; then echo "published"; exit 0; fi',
        'if [ -n "${PUB_SLEEP:-}" ]; then sleep "$PUB_SLEEP"; fi',
        'if [ -n "${PUBLISHER_OTHER:-}" ]; then echo "Error: publish failed: server returned status 401: token expired"; exit 1; fi',
        'if [ "$n" -le "${PUBLISHER_404:-0}" ]; then',
        '  echo "Error: publish failed: server returned status 400: {\\"errors\\":[{\\"message\\":\\"registry validation failed for package 0 (@cesteral/$server): NPM package \'@cesteral/$server\' exists, but version \'1.0.0\' was not found (status: 404). A newly published release can take a moment to appear on the registry.\\"}]}"',
        "  exit 1",
        "fi",
        'echo "Publishing to https://registry.example.invalid... done"',
      ].join("\n")
    );
    writeFileSync(path.join(stubDir, "pnpm"), "#!/usr/bin/env bash\nexit 0\n");
    for (const f of ["npm", "mcp-publisher", "pnpm"]) chmodSync(path.join(stubDir, f), 0o755);
    // A real node, but no other tool from wherever node lives (see publish-all-preflight.test.mjs).
    symlinkSync(process.execPath, path.join(stubDir, "node"));
  });

  beforeEach(() => {
    stateDir = mkdtempSync(path.join(tmpdir(), "publish-registry-state-"));
    env = {
      PATH: `${stubDir}:/usr/bin:/bin`,
      HOME: process.env.HOME ?? "/tmp",
      STATE: stateDir,
      NPM_WAIT_INTERVAL_SECONDS: "0",
      NPM_WAIT_TIMEOUT_SECONDS: "2",
      MCP_REGISTRY_RETRY_DELAYS: "0 0 0",
    };
  });

  afterAll(() => rmSync(stubDir, { recursive: true, force: true }));

  function run(extra = {}, args = ["--registry-only"]) {
    const started = Date.now();
    const res = spawnSync("bash", [SCRIPT, ...args], {
      env: { ...env, ...extra },
      encoding: "utf8",
      cwd: REPO_ROOT,
    });
    return {
      code: res.status,
      out: `${res.stdout ?? ""}${res.stderr ?? ""}`,
      ms: Date.now() - started,
    };
  }

  function calls(prefix) {
    const counts = {};
    for (const f of readdirSync(stateDir)) {
      if (f.startsWith(prefix)) {
        counts[f.slice(prefix.length)] = readFileSync(path.join(stateDir, f), "utf8")
          .trim()
          .split("\n").length;
      }
    }
    return counts;
  }

  const servers = () =>
    spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts", "fleet.mjs"), "deployable"], {
      encoding: "utf8",
    })
      .stdout.trim()
      .split(/\s+/);

  it("waits for npm before asking the Registry, then publishes every server once", () => {
    // A deadline no loaded runner reaches: this case is about the count of polls.
    const { code, out } = run({ NPM_LAG: "2", NPM_WAIT_TIMEOUT_SECONDS: "60" });

    expect(code, out).toBe(0);
    expect(out).toContain("waiting for npm to serve");
    const npm = calls("npm-");
    // the libraries and every server were checked, each until it answered
    for (const pkg of ["shared", "contract-hash", "contract-schema", ...servers()]) {
      expect(npm[pkg], pkg).toBe(3);
    }
    const pub = calls("pub-");
    expect(Object.keys(pub).sort()).toEqual([...servers()].sort());
    expect(Object.values(pub).every((n) => n === 1)).toBe(true);
    // the wait finished before the first publish
    expect(out.indexOf("npm serves every version")).toBeLessThan(
      out.indexOf("Publishing to MCP Registry")
    );
  });

  it("fails before any Registry call when npm never serves a version", () => {
    const { code, out } = run({ NPM_MISSING: "gads-mcp" });

    expect(code).not.toBe(0);
    expect(out).toMatch(/still does not serve 1 version\(s\).*@cesteral\/gads-mcp@/);
    expect(calls("pub-")).toEqual({});
  });

  it("retries the Registry's npm 404 and succeeds once it clears", () => {
    const { code, out } = run({ PUBLISHER_404: "2" });

    expect(code, out).toBe(0);
    expect(out).toContain("npm has not caught up for @cesteral/");
    expect(Object.values(calls("pub-")).every((n) => n === 3)).toBe(true);
  });

  it("stops retrying after the last delay and fails the step", () => {
    const { code, out } = run({ PUBLISHER_404: "99" });

    expect(code).not.toBe(0);
    // one try plus one per delay
    expect(Object.values(calls("pub-")).every((n) => n === 4)).toBe(true);
    expect(out).toContain("MCP Registry publish failed for");
  });

  it("does not retry any other Registry error", () => {
    const { code } = run({ PUBLISHER_OTHER: "1" });

    expect(code).not.toBe(0);
    expect(Object.values(calls("pub-")).every((n) => n === 1)).toBe(true);
  });

  it("with --skip-npm-wait (the CI path) never asks npm, even when npm would not answer", () => {
    const { code, out } = run({ NPM_MISSING: "gads-mcp" }, ["--registry-only", "--skip-npm-wait"]);

    expect(code, out).toBe(0);
    expect(out).toContain("Skipping the npm wait (--skip-npm-wait)");
    expect(calls("npm-")).toEqual({});
    expect(Object.values(calls("pub-")).every((n) => n === 1)).toBe(true);
  });

  it("refuses --skip-npm-wait outside --registry-only", () => {
    const { code, out } = run({}, ["--npm-only", "--skip-npm-wait"]);
    expect(code).not.toBe(0);
    expect(out).toContain("--skip-npm-wait only applies to --registry-only");
  });

  it("shares one retry deadline across all servers instead of N x the delays", () => {
    // Every server keeps failing with the npm 404. Per-server delays of
    // 1+1+1+1 s would sleep 4 s for each server (52 s for 13); the shared 2 s
    // budget ends the whole step in about 2 s of sleep. The count of servers
    // comes from registry.json: the scaffold smoke job adds one.
    const n = servers().length;
    const { code, out, ms } = run(
      {
        PUBLISHER_404: "99",
        MCP_REGISTRY_RETRY_DELAYS: "1 1 1 1",
        MCP_REGISTRY_RETRY_BUDGET_SECONDS: "2",
      },
      ["--registry-only", "--skip-npm-wait"]
    );

    expect(code).not.toBe(0);
    expect(out).toContain(`MCP Registry publish failed for ${n} package(s)`);
    expect(out).toContain("retry budget (2s, shared by all servers) is spent");
    const pub = calls("pub-");
    expect(Object.keys(pub)).toHaveLength(n);
    // one call each, plus at most one retry per second of budget (+1 for
    // SECONDS' whole-second ticks)
    const total = Object.values(pub).reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(n + 3);
    expect(Object.values(pub).filter((c) => c === 1).length).toBeGreaterThanOrEqual(n - 2);
    expect(ms).toBeLessThan(10_000);
  });

  it("starts no retry after the deadline when a slow attempt and the pause use it up (owner's case)", () => {
    // 3 s budget; the publisher takes 2 s and answers the npm 404. Attempt 1
    // runs 0-2 s, the pause is cut to the 1 s left, and at 3 s the budget is
    // spent: no second attempt, and the step fails.
    const [first] = servers();
    const started = Date.now();
    const { code, out } = run(
      {
        FAIL_ONLY: first,
        PUBLISHER_404: "99",
        PUB_SLEEP: "2",
        MCP_REGISTRY_RETRY_DELAYS: "10 10",
        MCP_REGISTRY_RETRY_BUDGET_SECONDS: "3",
      },
      ["--registry-only", "--skip-npm-wait"]
    );

    expect(code).not.toBe(0);
    expect(out).toContain(`FAIL @cesteral/${first}`);
    expect(out).toContain(
      `budget (3s, shared by all servers) is spent; not retrying @cesteral/${first}`
    );
    const pub = calls("pub-");
    expect(pub[first]).toBe(1);
    expect(Object.keys(pub).sort()).toEqual([...servers()].sort());
    // every attempt of the failing server started inside the budget
    const starts = readFileSync(path.join(stateDir, `start-${first}`), "utf8")
      .trim()
      .split("\n")
      .map(Number);
    expect(starts.every((t) => t < started + 3000)).toBe(true);
  });

  it("makes zero further attempts for a server whose pause consumed the remaining budget", () => {
    // A fast 404 and a 2 s pause against a 2 s budget: the pause takes all of it.
    const [first, second] = servers();
    const { code, out } = run(
      {
        FAIL_ONLY: first,
        PUBLISHER_404: "99",
        MCP_REGISTRY_RETRY_DELAYS: "2 2 2",
        MCP_REGISTRY_RETRY_BUDGET_SECONDS: "2",
      },
      ["--registry-only", "--skip-npm-wait"]
    );

    expect(code).not.toBe(0);
    // the pause took everything that was left (2 s, or 1 s if the first
    // attempt crossed a second boundary on a busy machine)
    const pause = out.match(/retrying in (\d+)s \((\d+)s of the shared retry budget left\)/);
    expect(pause).not.toBeNull();
    expect(pause[1]).toBe(pause[2]);
    const pub = calls("pub-");
    expect(pub[first]).toBe(1);
    // the servers after it still get their one attempt, and publish
    expect(pub[second]).toBe(1);
    expect(out).toContain("MCP Registry publish failed for 1 package(s)");
  });

  it("never sleeps past the remaining deadline", () => {
    // A 30 s delay against a 3 s budget: the pause is cut to what is left
    // (3 s, less whatever the first attempt took on a busy machine).
    const [first] = servers();
    const { code, out, ms } = run(
      {
        FAIL_ONLY: first,
        PUBLISHER_404: "99",
        MCP_REGISTRY_RETRY_DELAYS: "30",
        MCP_REGISTRY_RETRY_BUDGET_SECONDS: "3",
      },
      ["--registry-only", "--skip-npm-wait"]
    );

    expect(code).not.toBe(0);
    const pause = out.match(/retrying in (\d+)s \((\d+)s of the shared retry budget left\)/);
    expect(pause).not.toBeNull();
    expect(pause[1]).toBe(pause[2]);
    expect(Number(pause[1])).toBeLessThanOrEqual(3);
    expect(out).not.toContain("retrying in 30s");
    expect(ms).toBeLessThan(15_000);
  });

  it("refuses a retry budget or delay that is not whole seconds", () => {
    const { code, out } = run({ MCP_REGISTRY_RETRY_BUDGET_SECONDS: "2.5" }, [
      "--registry-only",
      "--skip-npm-wait",
    ]);
    expect(code).not.toBe(0);
    expect(out).toContain("take whole seconds, got '2.5'");
    expect(calls("pub-")).toEqual({});
  });

  it("shows the wait in a dry run without calling npm or the Registry", () => {
    mkdirSync(stateDir, { recursive: true });
    const res = spawnSync("bash", [SCRIPT, "--registry-only", "--dry-run"], {
      env,
      encoding: "utf8",
      cwd: REPO_ROOT,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("(dry-run) node scripts/wait-for-npm-versions.mjs");
    expect(calls("npm-")).toEqual({});
    expect(calls("pub-")).toEqual({});
  });
});

describe("release.yml waits for npm inside the release job", () => {
  const yaml = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  const job = yaml.slice(yaml.indexOf("\n  release:\n"), yaml.indexOf("\n  github-release:\n"));

  it("runs the wait after the npm publish and before the Registry login and publish", () => {
    const npm = job.indexOf("publish-all.sh --provenance --npm-only");
    const wait = job.indexOf("node scripts/wait-for-npm-versions.mjs --fleet");
    const login = job.indexOf("mcp-publisher login github-oidc");
    const registry = job.indexOf("publish-all.sh --registry-only");
    expect(npm).toBeGreaterThan(-1);
    expect(wait).toBeGreaterThan(npm);
    // the Registry JWT lives about ten minutes: the wait must not run after it is minted
    expect(login).toBeGreaterThan(wait);
    expect(registry).toBeGreaterThan(login);
  });

  it("waits for npm exactly once: the Registry step skips its own wait", () => {
    expect(job.match(/wait-for-npm-versions\.mjs/g)).toHaveLength(1);
    const registryStep = job.slice(job.indexOf("- name: Publish to the MCP Registry"));
    expect(registryStep).toMatch(/publish-all\.sh --registry-only --skip-npm-wait/);
  });

  it("adds no job or needs edge for it", () => {
    expect(yaml.slice(yaml.indexOf("\njobs:\n")).match(/^ {2}[\w-]+:\n/gm)).toEqual([
      "  release:\n",
      "  github-release:\n",
      "  release-contracts:\n",
      "  github-release-contracts:\n",
    ]);
    expect(yaml.match(/needs:/g)).toHaveLength(2);
  });

  it("--fleet covers the libraries and every stable server", () => {
    const deployable = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts", "fleet.mjs"), "deployable"],
      { encoding: "utf8" }
    )
      .stdout.trim()
      .split(/\s+/);
    expect(fleetPackages()).toEqual(["contract-hash", "contract-schema", "shared", ...deployable]);
  });

  it("refuses --fleet together with named packages", () => {
    const res = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts", "wait-for-npm-versions.mjs"), "--fleet", "shared"],
      { encoding: "utf8" }
    );
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("Usage");
  });
});

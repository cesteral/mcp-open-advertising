// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Connector-side write refusal, proven against stand-ins.
//
// The governance layer proves it never SENDS a write it should hold. This file
// proves the other half: every governed write tool the connectors publish
// refuses a call that has no valid governance decision token when its token
// mode is `enforce`, and states exactly what `warn` and `off` let through.
//
// How it stays harmless: each tool's real definition (name, input schema,
// cesteral annotation, input example) is registered through the real
// `registerToolsFromDefinitions` on a real McpServer, over an in-memory
// transport, but its `logic` is swapped for a spy. A call that reaches `logic`
// is a call that would have reached the platform client, so "the spy was not
// called" is the same claim as "nothing was sent", with no network, no
// credential and no platform account involved. `fetch` is also replaced for the
// whole file by a function that fails the test, so a stray real call cannot go
// unnoticed.
//
// What it does NOT prove (so a reader does not over-read it): that each tool's
// own `logic` sends nothing when called with a dry run (the wire-request tests
// own that), or the deployment's env (the governance layer's fleet token check
// reads the live Cloud Run revisions; the table at the bottom pins that the two
// resolvers agree on what each env value means).

import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Buffer } from "node:buffer";
import { ROOT } from "./boot-server.mjs";

const shared = await import(
  pathToFileURL(join(ROOT, "packages", "shared", "dist", "index.js")).href
);
const contractHash = await import(
  pathToFileURL(join(ROOT, "packages", "contract-hash", "dist", "index.js")).href
);
const sharedRequire = createRequire(join(ROOT, "packages", "shared", "package.json"));
const jose = await import(pathToFileURL(sharedRequire.resolve("jose")).href);
const { McpServer, InMemoryTransport } = await import(
  pathToFileURL(sharedRequire.resolve("@modelcontextprotocol/server")).href
);
const { Client } = await import(
  pathToFileURL(sharedRequire.resolve("@modelcontextprotocol/client")).href
);

const {
  registerToolsFromDefinitions,
  InMemoryJtiStore,
  resolveTokenMode,
  createManifestEntryResolver,
  runWithRequestContext,
  createRequestContext,
  extractZodShape,
} = shared;
const { hashActionInput, canonicalizeExecutableArgs } = contractHash;

const registry = JSON.parse(readFileSync(join(ROOT, "registry.json"), "utf8"));
const governedPackages = registry.servers
  .filter((s) => s.governed === true)
  .map((s) => s.package)
  .sort();

const SECRET = "connector-refusal-test-secret-aaaaaaaaaaaa";
const enc = new globalThis.TextEncoder();

const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = vi.fn(async (url) => {
    throw new Error(`connector-write-refusal: a real network call was attempted to ${url}`);
  });
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

function recordingLogger() {
  const lines = [];
  const make = () => {
    const l = {
      info: (o, m) => lines.push({ level: "info", o, m }),
      warn: (o, m) => lines.push({ level: "warn", o, m }),
      error: (o, m) => lines.push({ level: "error", o, m }),
      debug: () => {},
      child: () => make(),
    };
    return l;
  };
  const logger = make();
  logger.lines = lines;
  return logger;
}

/** Mint a decision token over the RAW dispatched arguments, as the governance layer does. */
async function mint({ tool, args, overrides = {}, secret = SECRET, header = { alg: "HS256" } }) {
  const c = tool.annotations.cesteral;
  const executable = canonicalizeExecutableArgs({
    rawArgs: args,
    exclude: c.executableArgsExclude ?? [],
  });
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "cesteral-intelligence",
    aud: "mcp-open-advertising",
    sub: "tenant-1",
    contractId: c.contractId,
    definitionHash: tool.__definitionHash,
    actionHash: hashActionInput(executable),
    jti: `jti-${tool.name}-${now}-${Math.random().toString(36).slice(2)}`,
    iat: now - 5,
    exp: now + 3600,
    ...overrides,
  };
  return new jose.SignJWT(claims).setProtectedHeader(header).sign(enc.encode(secret));
}

/**
 * Register one package's real write tools, each with a spy for `logic`, and
 * return a caller. `mode` is the governance env; `manifest` the entry resolver.
 */
async function bootPackage(pkg, { env, resolveManifest = true }) {
  const tools = (
    await import(
      pathToFileURL(join(ROOT, "packages", pkg, "dist", "mcp-server", "tools", "index.js")).href
    )
  ).allTools;
  const manifestUrl = pathToFileURL(join(ROOT, "packages", pkg, "dist", "cesteral-manifest.json"));
  const resolver = createManifestEntryResolver(manifestUrl);

  const writes = tools
    .filter((t) => t.annotations?.cesteral?.kind === "write")
    .map((t) => {
      const spy = vi.fn(async () => ({ spy: true }));
      // A shallow copy: the fleet's own definitions stay untouched.
      return {
        ...t,
        logic: spy,
        __spy: spy,
        __definitionHash: resolver(t.name)?.definitionHash,
      };
    });

  const server = new McpServer({ name: `${pkg}-refusal-probe`, version: "0.0.0" });
  const logger = recordingLogger();
  registerToolsFromDefinitions({
    server,
    tools: writes,
    logger,
    sessionId: "refusal-session",
    transformSchema: (s) => extractZodShape(s),
    createRequestContext: ({ operation }) => ({
      requestId: "req-refusal",
      timestamp: new Date().toISOString(),
      operation,
    }),
    governanceEnv: env,
    jtiStore: new InMemoryJtiStore(),
    resolveManifestEntry: resolveManifest ? resolver : () => undefined,
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "refusal-client", version: "0.0.0" }, { capabilities: {} });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  async function call(tool, args, token) {
    const ctx = createRequestContext("connector-write-refusal");
    if (token !== undefined) ctx.decisionToken = token;
    tool.__spy.mockClear();
    const result = await runWithRequestContext(ctx, () =>
      client.callTool({ name: tool.name, arguments: args })
    );
    return {
      isError: result.isError === true,
      text: (result.content ?? []).map((c) => c.text ?? "").join("\n"),
      sent: tool.__spy.mock.calls.length,
    };
  }
  return { writes, call, logger, close: () => Promise.all([client.close(), server.close()]) };
}

const ENFORCE = {
  GOVERNANCE_TOKEN_MODE: "enforce",
  GOVERNANCE_DECISION_TOKEN_SECRET: SECRET,
};
const WARN = { GOVERNANCE_TOKEN_MODE: "warn", GOVERNANCE_DECISION_TOKEN_SECRET: SECRET };
const OFF = { GOVERNANCE_TOKEN_MODE: "off", GOVERNANCE_DECISION_TOKEN_SECRET: SECRET };

// A tool whose first published example does not satisfy its own schema cannot be
// called with it: the call would be refused as invalid input, which proves
// nothing about the token. Each entry completes the example so the call is valid.
// This list is a ratchet: an entry whose example now validates fails the test
// below, so it can only shrink. Fixing the example itself changes the tool
// description and so its definition hash; that is a connector change for the
// owner, not part of a test PR.
const EXAMPLE_COMPLETIONS = {
  // The example omits `reportTemplateId`, which the schema requires.
  ttd_create_report_schedule: { reportTemplateId: 123456789 },
};

function exampleArgs(tool) {
  const ex = tool.inputExamples?.[0]?.input;
  if (!ex) throw new Error(`${tool.name}: no inputExamples[0] to call it with`);
  return { ...ex, ...(EXAMPLE_COMPLETIONS[tool.name] ?? {}) };
}

describe("governed write tools exist to be proven", () => {
  it("the registry declares governed packages", () => {
    expect(governedPackages.length).toBeGreaterThan(0);
  });
});

describe.each(governedPackages)("%s", (pkg) => {
  describe("enforce: a write with no valid decision token is refused and nothing is sent", () => {
    let probe;
    beforeAll(async () => {
      probe = await bootPackage(pkg, { env: ENFORCE });
    });
    afterAll(async () => {
      await probe?.close();
    });

    it("has write tools, each with a published definition hash", () => {
      expect(probe.writes.length).toBeGreaterThan(0);
      for (const t of probe.writes) {
        expect(t.__definitionHash, `${t.name}: no manifest entry`).toMatch(/^[0-9a-f]{64}$/);
      }
    });

    it("every call below is valid input, so a refusal is the token's and not the schema's", () => {
      for (const t of probe.writes) {
        const parsed = t.inputSchema.safeParse(exampleArgs(t));
        expect(parsed.success, `${t.name}: call does not validate`).toBe(true);
      }
    });

    it("the example completions are still needed (the list only shrinks)", () => {
      for (const t of probe.writes) {
        if (!(t.name in EXAMPLE_COMPLETIONS)) continue;
        const raw = t.inputSchema.safeParse(t.inputExamples[0].input);
        expect(raw.success, `${t.name}: its example validates now; drop the completion`).toBe(
          false
        );
      }
    });

    it("every write tool's own first example validates unless it is listed as completed", () => {
      const broken = probe.writes
        .filter((t) => !(t.name in EXAMPLE_COMPLETIONS))
        .filter((t) => !t.inputSchema.safeParse(t.inputExamples?.[0]?.input).success)
        .map((t) => t.name);
      expect(broken).toEqual([]);
    });

    const refusals = [
      ["no token", "MISSING_TOKEN", async () => undefined],
      ["a malformed token", "MALFORMED_TOKEN", async () => "not-a-jwt"],
      [
        "a token signed with another secret",
        "INVALID_SIGNATURE",
        async (t, a) =>
          mint({ tool: t, args: a, secret: "some-other-secret-bbbbbbbbbbbbbbbbbbbbbb" }),
      ],
      [
        "an expired token",
        "EXPIRED",
        async (t, a) => {
          const now = Math.floor(Date.now() / 1000);
          return mint({ tool: t, args: a, overrides: { iat: now - 7200, exp: now - 3600 } });
        },
      ],
      [
        "a token for another audience",
        "WRONG_AUDIENCE",
        async (t, a) => mint({ tool: t, args: a, overrides: { aud: "another-service" } }),
      ],
      [
        "a token for another issuer",
        "WRONG_ISSUER",
        async (t, a) => mint({ tool: t, args: a, overrides: { iss: "someone-else" } }),
      ],
      [
        "a token for another contract",
        "CONTRACT_MISMATCH",
        async (t, a) => mint({ tool: t, args: a, overrides: { contractId: "other.tool.v1" } }),
      ],
      [
        "a token for an older tool definition",
        "DEFINITION_HASH_MISMATCH",
        async (t, a) => mint({ tool: t, args: a, overrides: { definitionHash: "0".repeat(64) } }),
      ],
      [
        "a token approved for different arguments",
        "ACTION_HASH_MISMATCH",
        async (t, a) => mint({ tool: t, args: a, overrides: { actionHash: "f".repeat(64) } }),
      ],
      [
        "a token with no jti",
        "MISSING_CLAIM",
        async (t, a) => {
          const token = await mint({ tool: t, args: a });
          const p = token.split(".")[1];
          const claims = JSON.parse(Buffer.from(p, "base64url").toString());
          delete claims.jti;
          // Re-sign: dropping a claim without re-signing would test the signature, not the claim.
          return new jose.SignJWT(claims)
            .setProtectedHeader({ alg: "HS256" })
            .sign(enc.encode(SECRET));
        },
      ],
      [
        "an unsigned (alg none) token",
        "UNSUPPORTED_ALG",
        async (t, a) => {
          const token = await mint({ tool: t, args: a });
          const [, p] = token.split(".");
          const h = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
          return `${h}.${p}.`;
        },
      ],
    ];

    it.each(refusals)("%s", async (_label, reason, makeToken) => {
      const failures = [];
      for (const t of probe.writes) {
        const args = exampleArgs(t);
        const r = await probe.call(t, args, await makeToken(t, args));
        if (!r.isError || r.sent !== 0 || !r.text.includes(reason)) {
          failures.push(
            `${t.name}: isError=${r.isError} sent=${r.sent} text=${r.text.slice(0, 120)}`
          );
        }
      }
      expect(failures, `expected ${reason} and no send`).toEqual([]);
    });

    it("a valid token is admitted exactly once; replaying it is refused", async () => {
      const failures = [];
      for (const t of probe.writes) {
        const args = exampleArgs(t);
        const token = await mint({ tool: t, args });
        const first = await probe.call(t, args, token);
        const second = await probe.call(t, args, token);
        // A destructive tool may answer a confirmation round instead of running
        // (no elicitation channel here); what must hold is that the token check
        // did not refuse the first call and did refuse the second.
        const firstRefusedByToken = /Governance decision token rejected/.test(first.text);
        const secondReplay = second.sent === 0 && /REPLAYED_JTI/.test(second.text);
        const firstAdmitted = !firstRefusedByToken;
        // After a confirmation round the jti is given back (#244), so a destructive
        // tool's second call is a fresh first call, not a replay.
        const gaveJtiBack = first.sent === 0 && !firstRefusedByToken;
        if (!firstAdmitted || !(secondReplay || gaveJtiBack)) {
          failures.push(
            `${t.name}: first(sent=${first.sent}, ${first.text.slice(0, 80)}) second(sent=${second.sent}, ${second.text.slice(0, 80)})`
          );
        }
      }
      expect(failures).toEqual([]);
    });
  });

  describe("enforce with no manifest entry for the tool fails closed", () => {
    it("refuses even a correctly signed token, and sends nothing", async () => {
      const probe = await bootPackage(pkg, { env: ENFORCE, resolveManifest: false });
      try {
        const failures = [];
        for (const t of probe.writes) {
          const args = exampleArgs(t);
          const r = await probe.call(t, args, await mint({ tool: t, args }));
          if (!r.isError || r.sent !== 0 || !r.text.includes("definition hash unavailable")) {
            failures.push(`${t.name}: ${r.text.slice(0, 100)}`);
          }
        }
        expect(failures).toEqual([]);
      } finally {
        await probe.close();
      }
    });
  });

  describe("enforce with the signing secret unset refuses every write", () => {
    it("SECRET_UNCONFIGURED, nothing sent", async () => {
      const probe = await bootPackage(pkg, { env: { GOVERNANCE_TOKEN_MODE: "enforce" } });
      try {
        const failures = [];
        for (const t of probe.writes) {
          const args = exampleArgs(t);
          const r = await probe.call(t, args, await mint({ tool: t, args }));
          if (!r.isError || r.sent !== 0 || !r.text.includes("SECRET_UNCONFIGURED")) {
            failures.push(`${t.name}: ${r.text.slice(0, 100)}`);
          }
        }
        expect(failures).toEqual([]);
      } finally {
        await probe.close();
      }
    });
  });

  // The default a hosted connector runs in when an operator sets no mode at all.
  // It is what flipping the fleet to enforce means: no env, only `K_SERVICE`.
  describe("hosted default (no mode configured): an untokened write is refused and nothing is sent", () => {
    // A hosted enforce refuses to start on a non-distributed jti store, and this
    // probe injects an in-memory one; the opt-out is what a single-instance
    // deployment sets. The store is not what is under test here.
    const HOSTED_DEFAULT = {
      K_SERVICE: "cloud-run-service",
      GOVERNANCE_DECISION_TOKEN_SECRET: SECRET,
      GOVERNANCE_ALLOW_INMEMORY_JTI_UNDER_ENFORCE: "true",
    };

    it("refuses every write with no token, and every write with a bad one", async () => {
      const probe = await bootPackage(pkg, { env: HOSTED_DEFAULT });
      try {
        const failures = [];
        for (const t of probe.writes) {
          const args = exampleArgs(t);
          for (const token of [undefined, "not-a-jwt"]) {
            const r = await probe.call(t, args, token);
            if (!r.isError || r.sent !== 0 || !/Governance decision token rejected/.test(r.text)) {
              failures.push(`${t.name} (${token ?? "no token"}): ${r.text.slice(0, 100)}`);
            }
          }
        }
        expect(failures).toEqual([]);
      } finally {
        await probe.close();
      }
    });

    it("the per-connector override (GOVERNANCE_TOKEN_MODE_<SLUG>=warn) admits this connector only", async () => {
      const probe = await bootPackage(pkg, { env: HOSTED_DEFAULT });
      const slugs = new Set(
        probe.writes.map((t) => t.annotations.cesteral.contractId.split(".")[0])
      );
      expect(slugs.size, `${pkg}: expected one contract slug`).toBe(1);
      const [slug] = [...slugs];
      await probe.close();
      const weakened = await bootPackage(pkg, {
        env: { ...HOSTED_DEFAULT, [`GOVERNANCE_TOKEN_MODE_${slug.toUpperCase()}`]: "warn" },
      });
      try {
        const failures = [];
        for (const t of weakened.writes) {
          const r = await weakened.call(t, exampleArgs(t), undefined);
          if (/Governance decision token rejected/.test(r.text)) failures.push(t.name);
        }
        expect(failures).toEqual([]);
      } finally {
        await weakened.close();
      }
    });
  });

  describe("warn: verifies and logs, never blocks (the documented gap)", () => {
    it("admits a write with no token or a bad token, and logs the rejected verdict", async () => {
      const probe = await bootPackage(pkg, { env: WARN });
      try {
        const failures = [];
        for (const t of probe.writes) {
          const args = exampleArgs(t);
          for (const token of [undefined, "not-a-jwt"]) {
            probe.logger.lines.length = 0;
            const r = await probe.call(t, args, token);
            const logged = probe.logger.lines.some(
              (l) =>
                l.o?.event === "decision_token_verification" &&
                l.o?.mode === "warn" &&
                l.o?.toolName === t.name &&
                l.o?.status === "rejected"
            );
            // Admitted = not refused by the token. A destructive tool may still
            // answer a confirmation round, which is a different gate.
            const blockedByToken = /Governance decision token rejected/.test(r.text);
            if (blockedByToken || !logged) {
              failures.push(
                `${t.name} (${token ?? "no token"}): blocked=${blockedByToken} logged=${logged}`
              );
            }
          }
        }
        expect(failures).toEqual([]);
      } finally {
        await probe.close();
      }
    });
  });

  describe("off: no verification at all (the posture the fleet check must never see)", () => {
    it("never consults the token", async () => {
      const probe = await bootPackage(pkg, { env: OFF });
      try {
        const failures = [];
        for (const t of probe.writes) {
          probe.logger.lines.length = 0;
          const r = await probe.call(t, exampleArgs(t), undefined);
          const verified = probe.logger.lines.some(
            (l) => l.o?.event === "decision_token_verification"
          );
          if (/Governance decision token rejected/.test(r.text) || verified) failures.push(t.name);
        }
        expect(failures).toEqual([]);
      } finally {
        await probe.close();
      }
    });
  });
});

// The governance layer's fleet check (scripts/check-fleet-token-mode.ts,
// `pnpm check:fleet-token-mode`) reads each Cloud Run revision's env and must
// agree with `resolveTokenMode` about which env is `enforce`. The cases below
// are the shared vocabulary: the same rows are asserted in that repo's test, so
// a change to either resolver that moves a row fails in one of the two places.
describe("token mode resolution (shared table with the governance fleet check)", () => {
  const CONTRACT = "meta.adjust_bids.v1";
  const rows = [
    ["hosted, nothing set", { K_SERVICE: "x" }, "enforce"],
    ["self-host, nothing set", {}, "off"],
    ["hosted, global enforce", { K_SERVICE: "x", GOVERNANCE_TOKEN_MODE: "enforce" }, "enforce"],
    ["hosted, global warn", { K_SERVICE: "x", GOVERNANCE_TOKEN_MODE: "warn" }, "warn"],
    ["hosted, global off", { K_SERVICE: "x", GOVERNANCE_TOKEN_MODE: "off" }, "off"],
    [
      "hosted, invalid global (a typo)",
      { K_SERVICE: "x", GOVERNANCE_TOKEN_MODE: "Enforce" },
      "enforce",
    ],
    [
      "per-server override lowers an enforce global",
      { K_SERVICE: "x", GOVERNANCE_TOKEN_MODE: "enforce", GOVERNANCE_TOKEN_MODE_META: "warn" },
      "warn",
    ],
    [
      "invalid per-server value is ignored",
      { K_SERVICE: "x", GOVERNANCE_TOKEN_MODE: "enforce", GOVERNANCE_TOKEN_MODE_META: "nope" },
      "enforce",
    ],
    [
      "WARN list lowers an enforce global for the contract",
      {
        K_SERVICE: "x",
        GOVERNANCE_TOKEN_MODE: "enforce",
        GOVERNANCE_TOKEN_MODE_WARN_CONTRACTS: CONTRACT,
      },
      "warn",
    ],
    [
      "OFF list lowers an enforce global for the contract",
      {
        K_SERVICE: "x",
        GOVERNANCE_TOKEN_MODE: "enforce",
        GOVERNANCE_TOKEN_MODE_OFF_CONTRACTS: CONTRACT,
      },
      "off",
    ],
    [
      "ENFORCE list raises a warn fleet for that contract only",
      {
        K_SERVICE: "x",
        GOVERNANCE_TOKEN_MODE: "warn",
        GOVERNANCE_TOKEN_MODE_ENFORCE_CONTRACTS: CONTRACT,
      },
      "enforce",
    ],
    [
      "a contract in two lists resolves to the stricter",
      {
        K_SERVICE: "x",
        GOVERNANCE_TOKEN_MODE_ENFORCE_CONTRACTS: CONTRACT,
        GOVERNANCE_TOKEN_MODE_OFF_CONTRACTS: CONTRACT,
      },
      "enforce",
    ],
  ];
  it.each(rows)("%s -> %s", (_label, env, expected) => {
    expect(resolveTokenMode({ contractId: CONTRACT, env })).toBe(expected);
  });
});

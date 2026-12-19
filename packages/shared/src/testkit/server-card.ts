// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

interface RegistryEntry {
  package: string;
  title: string;
  runtime_description: string;
  platform: string;
  documentation_url: string;
  auth: { modes: string[] };
}

interface Registry {
  protocol_version: string;
  servers: RegistryEntry[];
}

/** A server card as served at `/.well-known/mcp/server-card.json`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ServerCard = Record<string, any>;

export interface ServerCardOptions {
  /** The package name in `registry.json`, e.g. `meta-mcp`. */
  packageName: string;
  /** The server's `createMcpHttpServer`. */
  createServer: (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    config: any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    logger: any
  ) => {
    app: { request(path: string): Response | Promise<Response> };
    shutdown(): void | Promise<void>;
  };
  /**
   * The server's own config keys: its `port` and platform API settings. The
   * suite supplies the rest (service name, host, auth mode, timeouts).
   */
  platformConfig: Record<string, unknown>;
  /**
   * Tools (full names) the card must declare terminal in
   * `operational.rollback.terminalOperations`: the ones that can write a value
   * the platform cannot undo. Omit when the server declares none.
   */
  terminalTools?: readonly string[];
  /**
   * The server's shared-layer `RetryConfig` (the one its HTTP client runs).
   * The suite asserts `operational.writeDuration` is a bound that covers it:
   * attempts, per-attempt timeout, backoff and queue wait. Omit it only for a
   * server with no write tool, and say so with `noWriteTools`.
   */
  retryConfig?: { timeoutMs?: number; maxRetries?: number; maxBackoffMs?: number };
  /** The server has no write tool: its card must publish `worstCaseMs: null` with a reason. */
  noWriteTools?: boolean;
  /**
   * The slowest per-attempt timeout any single-entity write uses, when it is
   * above `retryConfig.timeoutMs` (DV360's high-latency methods).
   */
  slowestWriteTimeoutMs?: number;
}

/** `registry.json` sits at the repo root; find it from the running package. */
function loadRegistry(): Registry {
  let dir = process.cwd();
  for (;;) {
    const candidate = resolve(dir, "registry.json");
    if (existsSync(candidate)) return JSON.parse(readFileSync(candidate, "utf8")) as Registry;
    const parent = dirname(dir);
    if (parent === dir) throw new Error("registry.json not found above " + process.cwd());
    dir = parent;
  }
}

function registryEntry(registry: Registry, packageName: string): RegistryEntry {
  const entry = registry.servers.find((s) => s.package === packageName);
  if (!entry) throw new Error(`${packageName} is not in registry.json`);
  return entry;
}

function createLogger() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const logger: any = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger;
}

/**
 * Boot the server with the suite's test config (plus `overrides`), request its
 * server card, and shut the server down. For per-server assertions beside
 * {@link describeServerCard}.
 */
export async function readServerCard(
  options: ServerCardOptions,
  overrides: Record<string, unknown> = {}
): Promise<ServerCard> {
  const entry = registryEntry(loadRegistry(), options.packageName);
  const { app, shutdown } = options.createServer(
    {
      serviceName: options.packageName,
      host: "127.0.0.1",
      nodeEnv: "test",
      mcpStatefulSessionTimeoutMs: 60_000,
      mcpAuthMode: entry.auth.modes[0],
      mcpAllowedOrigins: "*",
      ...options.platformConfig,
      ...overrides,
    },
    createLogger()
  );
  try {
    const res = await app.request("/.well-known/mcp/server-card.json");
    expect(res.status).toBe(200);
    return (await res.json()) as ServerCard;
  } finally {
    await shutdown();
  }
}

/**
 * The server card of one server matches its `registry.json` entry: name,
 * title, auth modes, description, platform, documentation URL, protocol
 * version and transports.
 */
export function describeServerCard(options: ServerCardOptions): void {
  describe(`/.well-known/mcp/server-card.json (${options.packageName})`, () => {
    it("matches the registry.json entry", async () => {
      const registry = loadRegistry();
      const entry = registryEntry(registry, options.packageName);
      const body = await readServerCard(options);
      expect(body.name).toBe(entry.package);
      expect(body.title).toBe(entry.title);
      expect(body.auth.current_mode).toBe(entry.auth.modes[0]);
      expect(body.auth.supported_modes).toEqual(entry.auth.modes);
      expect(body.description).toBe(entry.runtime_description);
      expect(body.platform).toBe(entry.platform);
      expect(body.documentation_url).toBe(entry.documentation_url);
      expect(body.mcp_protocol_versions).toContain(registry.protocol_version);
      expect(body.transports).toEqual([{ type: "streamable_http", endpoint: "/mcp" }]);
    });

    it("declares that it reads the account allowlist from _meta too (#505)", async () => {
      // A caller moves the list out of the header only once the card says so.
      const body = await readServerCard(options);
      expect(body.account_selection).toEqual({
        version: 1,
        header: "X-Cesteral-Allowed-Accounts",
        metaKey: "cesteral/allowedAccounts",
        headerValueForMetaOnly: "@meta",
        combine: "intersection",
      });
    });

    it("serves a v1 Server Card at /mcp/server-card that matches the registry entry", async () => {
      // SEP-2127 Final (ext-server-card v1). The description must fit the v1
      // limit of 100 characters as written in registry.json, not by truncation.
      const registry = loadRegistry();
      const entry = registryEntry(registry, options.packageName);
      expect(entry.runtime_description.length).toBeLessThanOrEqual(100);
      const { app, shutdown } = options.createServer(
        {
          serviceName: options.packageName,
          host: "127.0.0.1",
          nodeEnv: "test",
          mcpStatefulSessionTimeoutMs: 60_000,
          mcpAuthMode: entry.auth.modes[0],
          mcpAllowedOrigins: "*",
          ...options.platformConfig,
        },
        createLogger()
      );
      try {
        const res = await app.request("http://127.0.0.1/mcp/server-card");
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("application/mcp-server-card+json");
        const card = (await res.json()) as ServerCard;
        expect(card.$schema).toBe(
          "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json"
        );
        expect(card.name).toBe(`io.github.cesteral/${entry.package}`);
        expect(card.title).toBe(entry.title);
        expect(card.description).toBe(entry.runtime_description);
        expect(card.remotes).toHaveLength(1);
        expect(card.remotes[0].type).toBe("streamable-http");
        expect(card.remotes[0].url).toBe("http://127.0.0.1/mcp");
        expect(card.remotes[0].supportedProtocolVersions).toContain(registry.protocol_version);
        expect(card._meta["io.github.cesteral/server-card"].auth.supportedModes).toEqual(
          entry.auth.modes
        );
      } finally {
        await shutdown();
      }
    });

    it("publishes a write duration that covers the server's retry config", async () => {
      const { retryConfig, noWriteTools } = options;
      const body = await readServerCard(options);
      const wd = body.operational?.writeDuration;
      expect(wd, "operational.writeDuration is missing from the card").toBeDefined();
      expect(wd.notCovered.length).toBeGreaterThan(0);
      expect(wd.note).toEqual(expect.any(String));

      if (noWriteTools) {
        expect(wd.worstCaseMs).toBeNull();
        expect(wd.reason).toEqual(expect.any(String));
        return;
      }
      expect(retryConfig, `${options.packageName} must pass its retryConfig`).toBeDefined();
      const { timeoutMs, maxRetries, maxBackoffMs } = retryConfig as Required<
        NonNullable<typeof retryConfig>
      >;
      const slowest = Math.max(timeoutMs, options.slowestWriteTimeoutMs ?? 0);
      const attempts = maxRetries + 1;
      const queue: number = wd.maxQueueWaitMs;

      expect(wd.reason).toBeNull();
      expect(wd.maxAttempts).toBe(attempts);
      expect(wd.perAttemptTimeoutMs).toBe(slowest);
      // Every sleep between attempts is at most the platform's longest wait,
      // which the retry layer jitters up by 20% and refuses above the cap.
      expect(wd.maxBackoffWaitMs).toBeGreaterThanOrEqual(maxRetries * maxBackoffMs);
      // Queue wait is the live limiter's, not a literal.
      expect(queue).toBeGreaterThanOrEqual(0);
      // One before read, one write, one after read: each pays the queue, every
      // attempt, and every backoff. A bound below this understates a write.
      const floor =
        (wd.upstreamCallsPerWrite - 1) *
          (queue + attempts * timeoutMs + maxRetries * maxBackoffMs) +
        (queue + attempts * slowest + maxRetries * maxBackoffMs);
      expect(wd.upstreamCallsPerWrite).toBeGreaterThanOrEqual(3);
      expect(wd.worstCaseMs).toBeGreaterThanOrEqual(floor);
      expect(wd.worstCaseExcludingQueueMs).toBeGreaterThanOrEqual(
        floor - wd.upstreamCallsPerWrite * queue
      );
      expect(wd.worstCaseMs).toBeGreaterThanOrEqual(wd.worstCaseExcludingQueueMs);
    });

    it("states whether it honours the caller's time budget, and names the key", async () => {
      const body = await readServerCard(options);
      const wd = body.operational?.writeDuration;
      // A server with a write tool sends it through the shared layer that stops
      // at the budget (a ratchet in scripts/lib/time-budget-coverage.test.mjs
      // keeps every request on that layer); one with no write tool has nothing to honour.
      expect(wd.honoursTimeBudget).toBe(!options.noWriteTools);
      expect(wd.timeBudgetMetaKey).toBe("cesteral/timeBudgetMs");
    });

    const { terminalTools } = options;
    if (terminalTools) {
      it(`declares ${terminalTools.join(", ")} terminal`, async () => {
        const body = await readServerCard(options);
        const terminal = body.operational.rollback.terminalOperations.map(
          (t: { tool: string }) => t.tool
        );
        expect(terminal).toEqual(expect.arrayContaining([...terminalTools]));
      });
    }
  });
}

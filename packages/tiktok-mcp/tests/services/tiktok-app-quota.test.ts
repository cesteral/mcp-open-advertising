// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * TikTok's app-wide, per-endpoint limiter (#503): the counting rule, the
 * limiter's wait / refuse / hold behaviour, and the Firestore store's sharing
 * across instances.
 *
 * basis: TikTok "Rate limits" (https://business-api.tiktok.com/portal/docs/rate-limits/v1.3,
 * read 2026-12-19): limits are per developer app and per endpoint; Basic is
 * 10 QPS / 600 QPM / 864,000 QPD; /ad/create/ 5 / 150 / 86,400 and async report
 * create 2 / 60 / 4,500 on Basic; the QPD limit resets at 00:00 UTC.
 */

import { describe, expect, it } from "vitest";
import { JsonRpcErrorCode, McpError, NOT_DISPATCHED } from "@cesteral/shared";
import {
  parseEndpointQuotaOverrides,
  resolveEndpointQuota,
  tiktokEndpointKey,
} from "../../src/services/tiktok/app-quota/endpoint-quotas.js";
import {
  decideQuota,
  type QuotaBucketState,
} from "../../src/services/tiktok/app-quota/quota-state.js";
import {
  FirestoreTikTokAppQuotaStore,
  InMemoryTikTokAppQuotaStore,
  type FirestoreQuotaDbLike,
  type TikTokAppQuotaStore,
} from "../../src/services/tiktok/app-quota/quota-store.js";
import { TikTokAppRateLimiter } from "../../src/services/tiktok/app-quota/app-rate-limiter.js";

const silent: any = { info() {}, warn() {}, error() {}, debug() {}, child: () => silent };
/** 2026-12-19T00:00:00Z: a minute, second and day boundary. */
const T0 = Date.UTC(2026, 11, 19);

describe("endpoint quotas", () => {
  it("keys a request on the path after /open_api/{version}/", () => {
    expect(tiktokEndpointKey("/open_api/v1.3/ad/create/")).toBe("ad/create/");
    expect(tiktokEndpointKey("/open_api/v1.3/report/task/create")).toBe("report/task/create/");
  });

  it("uses TikTok's documented levels and endpoint rows", () => {
    expect(resolveEndpointQuota("campaign/get/", "basic")).toEqual({
      qps: 10,
      qpm: 600,
      qpd: 864_000,
    });
    expect(resolveEndpointQuota("campaign/get/", "ultimate")).toEqual({
      qps: 50,
      qpm: 3_000,
      qpd: 4_320_000,
    });
    expect(resolveEndpointQuota("ad/create/", "basic")).toEqual({ qps: 5, qpm: 150, qpd: 86_400 });
    expect(resolveEndpointQuota("report/task/create/", "premium")).toEqual({
      qps: 2,
      qpm: 60,
      qpd: 4_500,
    });
  });

  it("lets configuration replace an endpoint or the app level", () => {
    const overrides = parseEndpointQuotaOverrides(
      JSON.stringify({
        "/open_api/v1.3/ad/create": { qps: 1, qpm: 2, qpd: 3 },
        "*": { qps: 4, qpm: 5, qpd: 6 },
      })
    );
    expect(resolveEndpointQuota("ad/create/", "basic", overrides)).toEqual({
      qps: 1,
      qpm: 2,
      qpd: 3,
    });
    expect(resolveEndpointQuota("campaign/get/", "basic", overrides)).toEqual({
      qps: 4,
      qpm: 5,
      qpd: 6,
    });
    // A documented endpoint row still wins over the `*` app level.
    expect(resolveEndpointQuota("report/task/create/", "basic", overrides).qpm).toBe(60);
  });

  it.each(["not json", "[]", JSON.stringify({ "ad/create/": { qps: 0, qpm: 1, qpd: 1 } })])(
    "refuses a malformed override at boot: %s",
    (raw) => {
      expect(() => parseEndpointQuotaOverrides(raw)).toThrow(/TIKTOK_APP_ENDPOINT_QUOTAS/);
    }
  );
});

describe("decideQuota", () => {
  const quota = { qps: 2, qpm: 4, qpd: 6 };
  const run = (state: QuotaBucketState | undefined, now: number, tokenKey = "a", tokenShare = 1) =>
    decideQuota(state, { now, quota, tokenKey, tokenShare });

  /** Admit `n` requests at `now`, returning the state. */
  function fill(n: number, now: number, state?: QuotaBucketState, tokenKey = "a") {
    for (let i = 0; i < n; i++) {
      const d = run(state, now, tokenKey);
      if (!d.admitted) throw new Error(`refused at ${i}: ${d.reason}`);
      state = d.state;
    }
    return state!;
  }

  it("refuses past the per-second limit, and admits at the time it names", () => {
    const state = fill(2, T0);
    const refused = run(state, T0);
    expect(refused).toMatchObject({ admitted: false, reason: "qps" });
    const wait = (refused as { retryAfterMs: number }).retryAfterMs;
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(2_000);
    expect(run(state, T0 + wait).admitted).toBe(true);
  });

  it("never counts looser than a calendar minute (sliding window weighs the last minute)", () => {
    let state = fill(2, T0);
    state = fill(2, T0 + 2_000, state);
    expect(run(state, T0 + 4_000)).toMatchObject({ admitted: false, reason: "qpm" });
    // Just into the next minute the previous minute still weighs almost fully.
    expect(run(state, T0 + 60_100)).toMatchObject({ admitted: false, reason: "qpm" });
    const refused = run(state, T0 + 60_100) as { retryAfterMs: number };
    expect(run(state, T0 + 60_100 + refused.retryAfterMs).admitted).toBe(true);
  });

  it("refuses past the day's quota until 00:00 UTC", () => {
    let state = fill(2, T0);
    state = fill(2, T0 + 120_000, state);
    state = fill(2, T0 + 240_000, state);
    const refused = run(state, T0 + 360_000);
    expect(refused).toMatchObject({
      admitted: false,
      reason: "qpd",
      retryAfterMs: 86_400_000 - 360_000,
    });
    expect(run(state, T0 + 86_400_000).admitted).toBe(true);
  });

  it("caps one token's share of the minute and leaves the rest for other tokens", () => {
    const share = (state: QuotaBucketState | undefined, now: number, token: string) =>
      decideQuota(state, { now, quota, tokenKey: token, tokenShare: 0.5 });
    let state: QuotaBucketState | undefined;
    for (const now of [T0, T0 + 2_000]) {
      const d = share(state, now, "a");
      expect(d.admitted).toBe(true);
      state = (d as { state: QuotaBucketState }).state;
    }
    expect(share(state, T0 + 4_000, "a")).toMatchObject({ admitted: false, reason: "token_share" });
    expect(share(state, T0 + 4_000, "b").admitted).toBe(true);
  });

  it("refuses everything while held, and nothing after", () => {
    const state = { ...fill(1, T0), holdUntil: T0 + 300_000 };
    expect(run(state, T0 + 1_000)).toMatchObject({
      admitted: false,
      reason: "hold",
      retryAfterMs: 299_000,
    });
    expect(run(state, T0 + 300_000).admitted).toBe(true);
  });
});

function limiter(
  store: TikTokAppQuotaStore,
  clock: { now: number },
  extra: Record<string, unknown> = {}
) {
  return new TikTokAppRateLimiter({
    store,
    appKey: "app",
    level: "basic",
    overrides: { "campaign/get/": { qps: 2, qpm: 100, qpd: 1_000 } },
    tokenShare: 1,
    maxWaitMs: 1_000,
    throttleHoldMs: 300_000,
    logger: silent,
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
    ...extra,
  });
}
const GET = { pathname: "/open_api/v1.3/campaign/get/", tokenKey: "t1" };

describe("TikTokAppRateLimiter", () => {
  it("waits a short while for room instead of refusing", async () => {
    const clock = { now: T0 + 500 };
    const l = limiter(new InMemoryTikTokAppQuotaStore(), clock);
    await l.acquire(GET);
    await l.acquire(GET);
    await l.acquire(GET);
    expect(clock.now).toBeGreaterThan(T0 + 500);
    expect(clock.now - (T0 + 500)).toBeLessThanOrEqual(1_000);
  });

  it("refuses a wait longer than maxWaitMs with RateLimited, retryAfterMs and notDispatched", async () => {
    const clock = { now: T0 };
    const l = limiter(new InMemoryTikTokAppQuotaStore(), clock, { maxWaitMs: 0 });
    await l.acquire(GET);
    await l.acquire(GET);
    const error = await l.acquire(GET).catch((e) => e);
    expect(error).toBeInstanceOf(McpError);
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({
      [NOT_DISPATCHED]: true,
      reason: "tiktok_app_quota_qps",
      endpoint: "campaign/get/",
    });
    expect(error.data.retryAfterMs).toBeGreaterThan(0);
  });

  it("holds an endpoint for every token after a throttle, and only that endpoint", async () => {
    const clock = { now: T0 };
    const l = limiter(new InMemoryTikTokAppQuotaStore(), clock);
    expect(await l.holdAfterThrottle("/open_api/v1.3/campaign/get/", 40100)).toBe(300_000);
    const error = await l.acquire({ ...GET, tokenKey: "another" }).catch((e) => e);
    expect(error.data).toMatchObject({ reason: "tiktok_app_quota_hold", retryAfterMs: 300_000 });
    await expect(
      l.acquire({ pathname: "/open_api/v1.3/adgroup/get/", tokenKey: "t1" })
    ).resolves.toBeUndefined();
    clock.now += 300_000;
    await expect(l.acquire(GET)).resolves.toBeUndefined();
  });

  it("refuses, and sends nothing, when the store cannot be read", async () => {
    const broken: TikTokAppQuotaStore = {
      distributed: true,
      acquire: async () => {
        throw new Error("unavailable");
      },
      hold: async () => {},
    };
    const error = await limiter(broken, { now: T0 })
      .acquire(GET)
      .catch((e) => e);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data[NOT_DISPATCHED]).toBe(true);
  });

  it("rejects a token share outside (0, 1]", () => {
    expect(() =>
      limiter(new InMemoryTikTokAppQuotaStore(), { now: T0 }, { tokenShare: 0 })
    ).toThrow(RangeError);
  });
});

/**
 * A Firestore stand-in with Firestore's transaction contract for this use: reads
 * then writes, committed only if no document read changed meanwhile, else re-run.
 */
function fakeFirestore(): FirestoreQuotaDbLike & { docs: Map<string, any> } {
  const docs = new Map<string, any>();
  const versions = new Map<string, number>();
  return {
    docs,
    collection: (name: string) => ({ doc: (id: string) => ({ path: `${name}/${id}` }) }),
    async runTransaction(fn) {
      for (;;) {
        const read = new Map<string, number>();
        const writes: Array<[string, any]> = [];
        const result = await fn({
          get: async (ref: any) => {
            read.set(ref.path, versions.get(ref.path) ?? 0);
            const data = docs.get(ref.path);
            return { exists: data !== undefined, data: () => structuredClone(data) };
          },
          set: (ref: any, data: Record<string, unknown>) => writes.push([ref.path, data]),
        });
        if ([...read].some(([p, v]) => (versions.get(p) ?? 0) !== v)) continue;
        for (const [p, data] of writes) {
          docs.set(p, structuredClone(data));
          versions.set(p, (versions.get(p) ?? 0) + 1);
        }
        return result;
      }
    },
  };
}

describe("FirestoreTikTokAppQuotaStore", () => {
  it("counts every instance's requests against one quota", async () => {
    const db = fakeFirestore();
    const clock = { now: T0 };
    // Two server instances, each with its own limiter, one Firestore.
    const a = limiter(new FirestoreTikTokAppQuotaStore(db), clock, { maxWaitMs: 0 });
    const b = limiter(new FirestoreTikTokAppQuotaStore(db), clock, { maxWaitMs: 0 });
    await a.acquire(GET);
    await b.acquire(GET);
    // The endpoint's 2 per second are used, whichever instance asks.
    await expect(a.acquire(GET)).rejects.toMatchObject({
      data: { reason: "tiktok_app_quota_qps" },
    });
    await expect(b.acquire(GET)).rejects.toMatchObject({
      data: { reason: "tiktok_app_quota_qps" },
    });
  });

  it("shares a throttle hold across instances, and keys documents without '/'", async () => {
    const db = fakeFirestore();
    const clock = { now: T0 };
    const a = limiter(new FirestoreTikTokAppQuotaStore(db), clock);
    const b = limiter(new FirestoreTikTokAppQuotaStore(db), clock);
    await a.holdAfterThrottle("/open_api/v1.3/campaign/get/", 40016);
    await expect(b.acquire(GET)).rejects.toMatchObject({
      data: { reason: "tiktok_app_quota_hold" },
    });
    for (const path of db.docs.keys()) {
      expect(path.split("/")).toHaveLength(2);
    }
    const [doc] = [...db.docs.values()];
    expect(doc.expiresAt).toBeInstanceOf(Date);
  });

  it("admits concurrent requests exactly up to the quota under contention", async () => {
    const db = fakeFirestore();
    const clock = { now: T0 };
    const instances = Array.from({ length: 4 }, () =>
      limiter(new FirestoreTikTokAppQuotaStore(db), clock, { maxWaitMs: 0 })
    );
    const outcomes = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => instances[i % 4]!.acquire(GET))
    );
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(2);
  });
});

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Consume-once store for decision-token `jti` claims — the replay-protection
 * primitive. A token's `jti` may be consumed exactly once within its TTL;
 * a second attempt is a replay.
 *
 * `actionHash` binding alone is NOT replay-proof: an attacker can resend the
 * identical signed token with identical args and the binding still matches.
 * Consuming `jti` exactly once is what stops that.
 */
export interface JtiStore {
  /**
   * Atomically record `jti` as consumed. Returns `"fresh"` if this is the
   * first time within `ttlMs`, or `"replayed"` if already consumed.
   */
  consumeOnce(jti: string, ttlMs: number): Promise<"fresh" | "replayed">;

  /**
   * Give back a `jti` that this process consumed on a call that did NOT execute
   * the write (#244): a destructive call answers `input_required` before any
   * write, and the client's retry carries the same decision token. Without this
   * the confirmation round would burn the token and the executing round would
   * be rejected as a replay.
   *
   * Only the factory calls it, only for a `jti` it just consumed fresh, and only
   * on a round that ended in `input_required`. Optional: a store without it
   * cannot give a token back, so a confirmation round under that store makes the
   * retry fail as a replay (fail closed; the caller mints a new token).
   */
  release?(jti: string): Promise<void>;

  /**
   * Whether this store's consume-once guarantee holds ACROSS PROCESSES.
   *
   * The enforce-mode boot guard keys on this rather than on "was a store
   * injected?" (sweep 2026-07-25, 10-F1). Inferring safety from injection meant
   * that following half of governance-runtime.md's remediation — wiring
   * `selectJtiStore(...)` without setting `GOVERNANCE_JTI_STORE=firestore` —
   * handed the factory an `InMemoryJtiStore` that the guard then treated as
   * safe, producing an in-memory enforce posture on multi-instance Cloud Run
   * with no throw and no warn: quieter than doing nothing, which correctly
   * throws. A store is the only thing that knows what it guarantees, so it says
   * so itself.
   *
   * Optional for source compatibility with existing implementations, and
   * ABSENT IS TREATED AS NOT DISTRIBUTED — a custom store that does not declare
   * the guarantee cannot be assumed to provide it. A distributed custom store
   * declares `distributed = true`.
   */
  readonly distributed?: boolean;
}

/**
 * Single-instance in-memory {@link JtiStore}. Correct for stdio, self-host,
 * single-instance, and CI. On multi-instance Cloud Run it only blocks replays
 * routed to the same instance — use {@link FirestoreJtiStore} when enforcement
 * is enabled on a scaled-out deployment.
 *
 * The clock is injectable for deterministic tests.
 */
export class InMemoryJtiStore implements JtiStore {
  /** Per-process only — see the enforce-mode boot guard in tool-handler-factory. */
  readonly distributed = false;

  private readonly seen = new Map<string, number>(); // jti -> expiry epoch ms

  constructor(private readonly now: () => number = () => Date.now()) {}

  async consumeOnce(jti: string, ttlMs: number): Promise<"fresh" | "replayed"> {
    const t = this.now();
    const existing = this.seen.get(jti);
    // Inclusive (`>=`): treat an entry expiring at exactly `t` as still present.
    // With `consumeTtlMs = max(jtiTtlMs, tokenRemainingMs)` the stored expiry can
    // land exactly on the token's own acceptance boundary `(exp+tolerance)*1000`;
    // a strict `>` there would let a replay arriving on that precise millisecond
    // pass both the expiry check and the store check. Erring toward `"replayed"`
    // at the boundary closes that one-ms window and never admits a fresh replay.
    if (existing !== undefined && existing >= t) {
      return "replayed";
    }
    this.seen.set(jti, t + ttlMs);
    this.sweep(t);
    return "fresh";
  }

  async release(jti: string): Promise<void> {
    this.seen.delete(jti);
  }

  /**
   * Drop expired entries opportunistically so the map does not grow unbounded.
   * Uses strict `< t` (not `<= t`) to stay consistent with `consumeOnce`'s
   * inclusive `>= t` boundary check: an entry expiring at exactly `t` is still
   * treated as present by a consume this same tick, so it must not be swept yet.
   */
  private sweep(t: number): void {
    if (this.seen.size < 1024) return;
    for (const [jti, expiry] of this.seen) {
      if (expiry < t) this.seen.delete(jti);
    }
  }
}

/** Minimal structural subset of `@google-cloud/firestore` used by the store. */
export interface FirestoreLike {
  collection(name: string): {
    doc(id: string): {
      create(data: Record<string, unknown>): Promise<unknown>;
      delete(): Promise<unknown>;
    };
  };
}

/** gRPC ALREADY_EXISTS status code raised by Firestore `create()` on a duplicate. */
const FIRESTORE_ALREADY_EXISTS = 6;

/**
 * Distributed {@link JtiStore} backed by Firestore. Replay protection is
 * correct across Cloud Run instances: `doc(jti).create()` is an atomic
 * create-if-absent, so a second consume of the same `jti` rejects with
 * ALREADY_EXISTS → `"replayed"`. Any other error propagates — we never swallow
 * an upstream failure into a silent `"fresh"`.
 *
 * TTL: the `expiresAt` field is written as a Firestore **Timestamp** (a `Date`,
 * which the SDK stores as a Timestamp) so a Firestore TTL policy can reclaim it.
 * A TTL policy only acts on Timestamp-typed fields — writing an ISO string here
 * would be silently ignored and the collection would grow unbounded. The policy
 * is the storage-cost control, not the correctness mechanism — correctness is
 * the atomic create.
 */
export class FirestoreJtiStore implements JtiStore {
  /** `doc(jti).create()` is atomic create-if-absent across every instance. */
  readonly distributed = true;

  constructor(
    private readonly db: FirestoreLike,
    private readonly collectionName = "governance_jti",
    private readonly now: () => number = () => Date.now()
  ) {}

  async consumeOnce(jti: string, ttlMs: number): Promise<"fresh" | "replayed"> {
    try {
      await this.db
        .collection(this.collectionName)
        .doc(jti)
        .create({ expiresAt: new Date(this.now() + ttlMs) });
      return "fresh";
    } catch (error: unknown) {
      if ((error as { code?: number } | null)?.code === FIRESTORE_ALREADY_EXISTS) {
        return "replayed";
      }
      throw error;
    }
  }

  async release(jti: string): Promise<void> {
    await this.db.collection(this.collectionName).doc(jti).delete();
  }
}

/**
 * A Firestore client from `@google-cloud/firestore`, loaded on first use. Shared
 * so a connector that keeps its own Firestore state (TikTok's app-wide quota
 * store, #503) needs no direct dependency on the SDK. `T` is the structural
 * subset the caller uses; `settings` go to the constructor (`databaseId`).
 */
export async function loadFirestoreClient<T>(settings?: { databaseId?: string }): Promise<T> {
  // Dynamic import so `@google-cloud/firestore` stays an optional peer dep —
  // stdio / in-memory deployments never load the SDK. Same pattern as
  // report-spill.ts (@google-cloud/storage).
  const moduleName = "@google-cloud/firestore";
  const mod = (await import(moduleName)) as {
    Firestore: new (settings?: { databaseId?: string }) => T;
  };
  return settings ? new mod.Firestore(settings) : new mod.Firestore();
}

async function defaultFirestoreFactory(): Promise<FirestoreLike> {
  return loadFirestoreClient<FirestoreLike>();
}

/**
 * Choose the {@link JtiStore} implementation from configuration.
 *
 * - `GOVERNANCE_JTI_STORE=firestore` → {@link FirestoreJtiStore} (hosted,
 *   scale-out-safe). The Firestore client is loaded via dynamic import unless a
 *   `firestoreFactory` is injected (tests).
 * - otherwise → {@link InMemoryJtiStore}. If `enforcementEnabled` is true, this
 *   is logged as a WARNING because in-memory replay protection does not hold
 *   across multiple Cloud Run instances.
 */
export async function selectJtiStore(opts: {
  env: Record<string, string | undefined>;
  enforcementEnabled?: boolean;
  logger?: { warn: (obj: unknown, msg?: string) => void };
  firestoreFactory?: () => Promise<FirestoreLike>;
}): Promise<JtiStore> {
  const { env, enforcementEnabled = false, logger, firestoreFactory } = opts;

  if (env.GOVERNANCE_JTI_STORE === "firestore") {
    const db = await (firestoreFactory ?? defaultFirestoreFactory)();
    return new FirestoreJtiStore(db, env.GOVERNANCE_JTI_COLLECTION || undefined);
  }

  if (enforcementEnabled) {
    logger?.warn(
      { component: "governance", jtiStore: "in-memory" },
      "Decision-token enforcement is enabled with an in-memory jti store — replay " +
        "protection does not hold across multiple instances. Set GOVERNANCE_JTI_STORE=firestore."
    );
  }
  return new InMemoryJtiStore();
}

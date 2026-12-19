// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  decideQuota,
  withHold,
  type QuotaBucketState,
  type QuotaDecision,
  type QuotaRequest,
} from "./quota-state.js";

/**
 * Where TikTok's app-wide quota is counted (#503). The decision itself is
 * `decideQuota`; a store only makes read-decide-write atomic for its scope.
 */
export interface TikTokAppQuotaStore {
  /**
   * Whether the count holds across processes. The in-process store is exact for
   * one instance and undercounts with several (each counts only its own calls).
   */
  readonly distributed: boolean;
  /** Decide one request on `bucket` and, if admitted, count it, atomically. */
  acquire(bucket: string, request: QuotaRequest): Promise<QuotaDecision>;
  /** Hold `bucket` until `until` (epoch ms): nothing is admitted before it. */
  hold(bucket: string, until: number, now: number): Promise<void>;
}

/** In-process store: exact for a single instance, which is the hosted shape today. */
export class InMemoryTikTokAppQuotaStore implements TikTokAppQuotaStore {
  readonly distributed = false;
  private readonly buckets = new Map<string, QuotaBucketState>();

  async acquire(bucket: string, request: QuotaRequest): Promise<QuotaDecision> {
    const decision = decideQuota(this.buckets.get(bucket), request);
    if (decision.admitted) this.buckets.set(bucket, decision.state);
    return decision;
  }

  async hold(bucket: string, until: number): Promise<void> {
    this.buckets.set(bucket, withHold(this.buckets.get(bucket), until));
  }
}

/** The structural subset of `@google-cloud/firestore` this store uses. */
export interface FirestoreTransactionLike {
  get(ref: FirestoreDocRefLike): Promise<{ exists: boolean; data(): unknown }>;
  set(ref: FirestoreDocRefLike, data: Record<string, unknown>): unknown;
}
export type FirestoreDocRefLike = object;
export interface FirestoreQuotaDbLike {
  collection(name: string): { doc(id: string): FirestoreDocRefLike };
  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T>;
}

/** A bucket document is kept two days after its last write (a TTL policy on `expiresAt`). */
const DOC_TTL_MS = 2 * 86_400_000;

/**
 * Distributed store: one Firestore document per bucket, read, decided and
 * written in one transaction, so every instance of every revision counts
 * against the same numbers. Firestore retries a transaction that loses a race,
 * and an error it cannot resolve propagates: the limiter refuses the request
 * rather than send it uncounted.
 *
 * `expiresAt` is a Timestamp (a `Date`) so a Firestore TTL policy on it can
 * reclaim idle buckets; correctness does not depend on the policy.
 */
export class FirestoreTikTokAppQuotaStore implements TikTokAppQuotaStore {
  readonly distributed = true;

  constructor(
    private readonly db: FirestoreQuotaDbLike,
    private readonly collectionName = "tiktok_app_quota"
  ) {}

  private ref(bucket: string): FirestoreDocRefLike {
    // A document id may not contain "/".
    return this.db.collection(this.collectionName).doc(encodeURIComponent(bucket));
  }

  async acquire(bucket: string, request: QuotaRequest): Promise<QuotaDecision> {
    const ref = this.ref(bucket);
    return this.db.runTransaction(async (tx) => {
      const decision = decideQuota(await readState(tx, ref), request);
      if (decision.admitted) {
        tx.set(ref, { state: decision.state, expiresAt: new Date(request.now + DOC_TTL_MS) });
      }
      return decision;
    });
  }

  async hold(bucket: string, until: number, now: number): Promise<void> {
    const ref = this.ref(bucket);
    await this.db.runTransaction(async (tx) => {
      const state = withHold(await readState(tx, ref), until);
      tx.set(ref, { state, expiresAt: new Date(Math.max(until, now) + DOC_TTL_MS) });
    });
  }
}

async function readState(
  tx: FirestoreTransactionLike,
  ref: FirestoreDocRefLike
): Promise<QuotaBucketState | undefined> {
  const snapshot = await tx.get(ref);
  if (!snapshot.exists) return undefined;
  const data = snapshot.data() as { state?: QuotaBucketState } | undefined;
  return data?.state;
}

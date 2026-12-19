// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import { loadFirestoreClient } from "@cesteral/shared";
import type { AppConfig } from "../../../config/index.js";
import { TikTokAppRateLimiter } from "./app-rate-limiter.js";
import { parseEndpointQuotaOverrides } from "./endpoint-quotas.js";
import {
  FirestoreTikTokAppQuotaStore,
  InMemoryTikTokAppQuotaStore,
  type FirestoreQuotaDbLike,
} from "./quota-store.js";

export { TikTokAppRateLimiter } from "./app-rate-limiter.js";
export type { TikTokAppQuotaRequest } from "./app-rate-limiter.js";
export { tiktokEndpointKey } from "./endpoint-quotas.js";

type AppQuotaConfig = Pick<
  AppConfig,
  | "tiktokAppQuotaStore"
  | "tiktokAppRateLimitLevel"
  | "tiktokAppEndpointQuotas"
  | "tiktokAppQuotaAppKey"
  | "tiktokAppId"
  | "tiktokAppQuotaTokenShare"
  | "tiktokAppQuotaMaxWaitMs"
  | "tiktokAppThrottleHoldMs"
  | "tiktokAppQuotaFirestoreCollection"
  | "tiktokAppQuotaFirestoreDatabase"
>;

/**
 * The deployment's app-wide limiter, or `undefined` when
 * `TIKTOK_APP_QUOTA_STORE=off`. Every session shares it: one deployment serves
 * one TikTok developer app (`TIKTOK_APP_QUOTA_APP_KEY`, else `TIKTOK_APP_ID`,
 * else `default`). The app is never taken from a caller's headers, so a caller
 * cannot pick a fresh set of counters.
 *
 * Throws on a malformed `TIKTOK_APP_ENDPOINT_QUOTAS`, so a typo stops the boot.
 */
export function createTikTokAppRateLimiter(
  cfg: AppQuotaConfig,
  logger: Logger
): TikTokAppRateLimiter | undefined {
  if (cfg.tiktokAppQuotaStore === "off") return undefined;
  const overrides = parseEndpointQuotaOverrides(cfg.tiktokAppEndpointQuotas);
  const store =
    cfg.tiktokAppQuotaStore === "firestore"
      ? async () =>
          new FirestoreTikTokAppQuotaStore(
            await loadFirestoreClient<FirestoreQuotaDbLike>(
              cfg.tiktokAppQuotaFirestoreDatabase
                ? { databaseId: cfg.tiktokAppQuotaFirestoreDatabase }
                : undefined
            ),
            cfg.tiktokAppQuotaFirestoreCollection
          )
      : new InMemoryTikTokAppQuotaStore();
  return new TikTokAppRateLimiter({
    store,
    appKey: cfg.tiktokAppQuotaAppKey ?? cfg.tiktokAppId ?? "default",
    level: cfg.tiktokAppRateLimitLevel,
    overrides,
    tokenShare: cfg.tiktokAppQuotaTokenShare,
    maxWaitMs: cfg.tiktokAppQuotaMaxWaitMs,
    throttleHoldMs: cfg.tiktokAppThrottleHoldMs,
    logger,
  });
}

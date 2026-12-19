// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * TikTok's developer-app rate limits, per endpoint (#503).
 *
 * basis: TikTok API for Business, "Rate limits" (v1.3),
 * https://business-api.tiktok.com/portal/docs/rate-limits/v1.3, read 2026-12-19
 * in a rendered browser (the portal is client-side):
 *
 * - "Developer app-level rate limits apply to API requests to each endpoint by a
 *   developer app", and "Rate limits for different endpoints are independent".
 *   So the quota belongs to the app, is counted per endpoint, and every tenant
 *   whose token the app issued shares it.
 * - Four levels, each with a QPS, QPM and QPD limit: Basic 10 / 600 / 864,000,
 *   Advanced 20 / 1,200 / 1,728,000, Premium 30 / 1,800 / 2,592,000, Ultimate
 *   50 / 3,000 / 4,320,000. "All apps are set to Basic level by default."
 * - Endpoint-specific limits replace the app level for some endpoints; the rows
 *   below are the ones for endpoints this server calls.
 * - On a limit TikTok returns code 40100; after a QPM limit "wait 5 minutes",
 *   after a QPD limit wait until 00:00:00 UTC.
 *
 * Every number here can be replaced by configuration (`TIKTOK_APP_RATE_LIMIT_LEVEL`,
 * `TIKTOK_APP_ENDPOINT_QUOTAS`), because an app's level changes when TikTok
 * grants an upgrade.
 */

export interface EndpointQuota {
  /** Requests per second. */
  readonly qps: number;
  /** Requests per minute. */
  readonly qpm: number;
  /** Requests per UTC day. */
  readonly qpd: number;
}

export const TIKTOK_APP_RATE_LIMIT_LEVELS = ["basic", "advanced", "premium", "ultimate"] as const;
export type TikTokAppRateLimitLevel = (typeof TIKTOK_APP_RATE_LIMIT_LEVELS)[number];

/** The app-level limit, which every endpoint without its own row gets. */
const APP_LEVEL: Record<TikTokAppRateLimitLevel, EndpointQuota> = {
  basic: { qps: 10, qpm: 600, qpd: 864_000 },
  advanced: { qps: 20, qpm: 1_200, qpd: 1_728_000 },
  premium: { qps: 30, qpm: 1_800, qpd: 2_592_000 },
  ultimate: { qps: 50, qpm: 3_000, qpd: 4_320_000 },
};

/**
 * Endpoint-specific limits from the same page, for the endpoints this server
 * calls. Keys are the path after `/open_api/{version}/`. `report/task/create/`
 * is TikTok's "Asynchronous reports (/report/task/create/ with POST method)".
 */
const ENDPOINT_LEVELS: Readonly<Record<string, Record<TikTokAppRateLimitLevel, EndpointQuota>>> = {
  "ad/create/": {
    basic: { qps: 5, qpm: 150, qpd: 86_400 },
    advanced: { qps: 10, qpm: 200, qpd: 86_400 },
    premium: { qps: 10, qpm: 300, qpd: 86_400 },
    ultimate: { qps: 15, qpm: 300, qpd: 86_400 },
  },
  "report/task/create/": {
    basic: { qps: 2, qpm: 60, qpd: 4_500 },
    advanced: { qps: 2, qpm: 60, qpd: 4_500 },
    premium: { qps: 2, qpm: 60, qpd: 4_500 },
    ultimate: { qps: 2, qpm: 60, qpd: 4_500 },
  },
  "campaign/copy/task/create/": {
    basic: { qps: 1, qpm: 30, qpd: 432_000 },
    advanced: { qps: 1, qpm: 30, qpd: 432_000 },
    premium: { qps: 1, qpm: 30, qpd: 432_000 },
    ultimate: { qps: 1, qpm: 30, qpd: 432_000 },
  },
  "campaign/copy/task/check/": {
    basic: { qps: 2, qpm: 60, qpd: 864_000 },
    advanced: { qps: 2, qpm: 60, qpd: 864_000 },
    premium: { qps: 2, qpm: 60, qpd: 864_000 },
    ultimate: { qps: 2, qpm: 60, qpd: 864_000 },
  },
};

/** Overrides from configuration: an endpoint key, or `*` for the app level. */
export type EndpointQuotaOverrides = Readonly<Record<string, EndpointQuota>>;

/**
 * The endpoint key of a TikTok API path: what follows `/open_api/{version}/`,
 * with a trailing slash, so `/open_api/v1.3/ad/create/` is `ad/create/`. A path
 * outside `/open_api/` keys on its whole pathname.
 */
export function tiktokEndpointKey(pathname: string): string {
  const match = /^\/open_api\/[^/]+\/(.+)$/.exec(pathname);
  const key = match?.[1] ?? pathname.replace(/^\/+/, "");
  return key.endsWith("/") ? key : `${key}/`;
}

/** The quota of one endpoint at `level`, after overrides. */
export function resolveEndpointQuota(
  endpoint: string,
  level: TikTokAppRateLimitLevel,
  overrides: EndpointQuotaOverrides = {}
): EndpointQuota {
  return (
    overrides[endpoint] ?? ENDPOINT_LEVELS[endpoint]?.[level] ?? overrides["*"] ?? APP_LEVEL[level]
  );
}

/**
 * Parse `TIKTOK_APP_ENDPOINT_QUOTAS`: a JSON object from endpoint key (or `*`)
 * to `{ qps, qpm, qpd }`, each a positive integer. Throws on anything else, so a
 * typo stops the server at boot instead of silently removing a limit.
 */
export function parseEndpointQuotaOverrides(raw: string | undefined): EndpointQuotaOverrides {
  if (raw === undefined || raw.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("TIKTOK_APP_ENDPOINT_QUOTAS must be a JSON object");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("TIKTOK_APP_ENDPOINT_QUOTAS must be a JSON object");
  }
  const result: Record<string, EndpointQuota> = {};
  for (const [rawKey, value] of Object.entries(parsed)) {
    const key = rawKey === "*" ? "*" : tiktokEndpointKey(`/${rawKey.replace(/^\/+/, "")}`);
    const quota = value as Partial<Record<keyof EndpointQuota, unknown>>;
    for (const field of ["qps", "qpm", "qpd"] as const) {
      const n = quota?.[field];
      if (typeof n !== "number" || !Number.isInteger(n) || n < 1) {
        throw new Error(
          `TIKTOK_APP_ENDPOINT_QUOTAS["${rawKey}"].${field} must be a positive integer`
        );
      }
    }
    result[key] = { qps: quota.qps as number, qpm: quota.qpm as number, qpd: quota.qpd as number };
  }
  return result;
}

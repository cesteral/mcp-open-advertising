// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

// ─── Unified API entities (#234) ────────────────────────────────────────────

/**
 * A Unified API DSP entity as Amazon returns it (`DSPCampaign`, `DSPAdGroup`,
 * `DSPAd`, `DSPTarget`, `DSPAdAssociation` in unified-api-dsp.json). Kept as
 * an open record: the tools pass platform objects through, and the shapes are
 * large oneOf trees that this server does not interpret beyond the fields
 * named in capture-snapshot.ts.
 */
export type AmazonDspUnifiedEntity = Record<string, unknown>;

/** One entry of a multi-status `error[]` (spec `ErrorsIndex` / `Error`). */
export interface AmazonDspUnifiedErrorIndex {
  index: number;
  errors: Array<{ code?: string; message?: string; fieldLocation?: string }>;
}

/** One page of a Unified `query/*` response. */
export interface AmazonDspUnifiedPage {
  entities: AmazonDspUnifiedEntity[];
  /** Amazon's `nextToken`; undefined on the last page. */
  nextToken: string | undefined;
}

/**
 * Hooks a write tool passes to a service write. `onDispatch` is called once the
 * write's own checks have passed and just before its request path begins (the
 * rate limiter, the token fetch, the request): a failure before it sent nothing
 * and is a `pre_dispatch` refusal for the write outcome (#444); from it on a
 * failure is classified by what Amazon answered.
 */
export interface WriteHooks {
  onDispatch?: () => void;
}

// ─── Advertiser accounts (`POST /adsApi/v1/query/advertiserAccounts`) ────────

/**
 * One entry of `alternateIds` (spec `AlternateIdentifier`): the marketplace
 * identifiers of an advertiser account. A DSP entry carries `dspAdvertiserId`
 * + `region`; a Sponsored Ads entry carries `entityId`, `profileId` and
 * `countryCode`.
 */
export interface AmazonDspAlternateId {
  /** The regional DSP advertiser ID — the value for `Amazon-Ads-AccountId` on DSP calls. */
  dspAdvertiserId?: string;
  region?: "NA" | "EU" | "FE";
  countryCode?: string;
  entityId?: string;
  profileId?: string;
}

/** Spec `AdvertiserAccount`, trimmed to the fields this server reads. */
export interface AmazonDspAdvertiserAccount {
  /**
   * `amzn1.ads-account.g.*` for a global account, `amzn1.ads1.aa1.{country}.{entityId}`
   * for a non-global one. NOT the DSP advertiser ID.
   */
  advertiserAccountId: string;
  alternateIds?: AmazonDspAlternateId[];
  displayName?: string;
  isGlobalAccount?: boolean;
  [key: string]: unknown;
}

/**
 * One entry of `GET /v2/profiles`, as Amazon documents it ("Retrieve and use a
 * profile ID"). `profileId` is a JSON number on the wire.
 */
export interface AmazonAdsProfile {
  profileId: number | string;
  countryCode?: string;
  currencyCode?: string;
  timezone?: string;
  accountInfo?: {
    marketplaceStringId?: string;
    id?: string;
    type?: string;
    name?: string;
    validPaymentMethod?: boolean;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** One page of `query/advertiserAccounts`. */
export interface AmazonDspAdvertiserAccountPage {
  accounts: AmazonDspAdvertiserAccount[];
  /** Amazon's `nextToken`; undefined on the last page. A page may be empty and still carry one. */
  nextToken: string | undefined;
}

// ─── Error Type ──────────────────────────────────────────────────────────────

export interface AmazonDspApiError {
  code?: string;
  message: string;
  details?: string;
  status?: number;
}

export function isAmazonDspApiError(value: unknown): value is AmazonDspApiError {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AmazonDspApiError).message === "string"
  );
}

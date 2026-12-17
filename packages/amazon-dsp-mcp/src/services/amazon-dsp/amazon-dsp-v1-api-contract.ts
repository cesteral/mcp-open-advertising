// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

export const AMAZON_DSP_V1_PATHS = {
  listCommitments: "/adsApi/v1/commitments/dsp",
  retrieveCommitments: "/adsApi/v1/retrieve/commitments/dsp",
  createCommitments: "/adsApi/v1/create/commitments/dsp",
  updateCommitments: "/adsApi/v1/update/commitments/dsp",
  retrieveCampaignForecast: "/adsApi/v1/retrieve/campaignForecasts/dsp",
  retrieveCommitmentSpend: "/adsApi/v1/retrieve/commitmentSpends/dsp",
} as const;

export type AmazonDspV1Path = (typeof AMAZON_DSP_V1_PATHS)[keyof typeof AMAZON_DSP_V1_PATHS];

/** Every Amazon Ads API v1 path lives under this prefix. */
export const AMAZON_ADS_V1_PATH_PREFIX = "/adsApi/v1/";

/**
 * Header names for the Amazon Ads API v1 (`/adsApi/v1/*`) family. They differ
 * from the legacy `/dsp/*` + reporting family, which uses
 * `Amazon-Advertising-API-ClientId`.
 *
 * Source: amzn/ads-advanced-tools-docs `unified-api-dsp.json` —
 * `components.parameters.ClientIdHeader` (`Amazon-Ads-ClientId`, required on
 * every operation) and `AccountIdHeader` (`Amazon-Ads-AccountId`, required on
 * `DSPRetrieveCampaignForecast` and on every campaign / adGroup / ad / target
 * / adAssociation operation — #234); mirrored in `src/generated/v1/types.ts`.
 * No operation declares `Amazon-Advertising-API-Scope`, and the DSP migration
 * guide (skills/unified-dsp-cm-migration/SKILL.md §2, commit e25aace0) lists
 * it as "Not used", so the HTTP client omits it on this path family, except on
 * the commitment paths (`AMAZON_DSP_V1_PROFILE_SCOPED_PATHS`).
 */
export const AMAZON_ADS_V1_HEADERS = {
  clientId: "Amazon-Ads-ClientId",
  accountId: "Amazon-Ads-AccountId",
} as const;

/**
 * `POST /adsApi/v1/query/advertiserAccounts` (`QueryAdvertiserAccount`) —
 * lists the advertiser accounts the credentials can see. It replaces the
 * legacy `GET /dsp/advertisers`, deprecated by Amazon's release note of
 * 2026-07-20 (`Warning: 299` headers now, HTTP 404 from July 2027).
 *
 * Source: AdvertiserAccounts API 3.0, the spec behind
 * https://advertising.amazon.com/API/docs/en-us/api-spec-v1-advertiseraccounts
 * (https://d1y2lf8k3vrkfu.cloudfront.net/openapi/en-us/dest/AmazonAdsAPIALLAdvertiserAccountsContract_prod_3p.json),
 * read 2026-11-13. The operation declares one header parameter,
 * `Amazon-Ads-ClientId` — no `Amazon-Ads-AccountId`, no scope header.
 */
export const AMAZON_ADS_V1_ADVERTISER_ACCOUNTS_QUERY_PATH = "/adsApi/v1/query/advertiserAccounts";

/**
 * `GET /v2/profiles` (`listProfiles`) — lists the advertising profiles
 * (one per account and marketplace) the credentials can see in the regional
 * host it is sent to. It is the one call that takes no profile scope: it is
 * how a profile id is found. Headers: `Amazon-Advertising-API-ClientId` and
 * `Authorization: Bearer` only.
 *
 * Source: "Retrieve and use a profile ID",
 * https://advertising.amazon.com/API/docs/en-us/guides/get-started/retrieve-profiles
 * (summarised in docs/amazon-ads-api-get-started.md §4). Amazon notes it does
 * not return Amazon DSP advertiser accounts; those come from
 * `AMAZON_ADS_V1_ADVERTISER_ACCOUNTS_QUERY_PATH`.
 */
export const AMAZON_ADS_PROFILES_PATH = "/v2/profiles";

/** Legacy client-id header, still documented for `/dsp/*` and DSP reporting. */
export const AMAZON_LEGACY_CLIENT_ID_HEADER = "Amazon-Advertising-API-ClientId";

export function isAmazonAdsV1Path(path: string): boolean {
  return path.startsWith(AMAZON_ADS_V1_PATH_PREFIX);
}

/**
 * The Unified API paths that need `Amazon-Advertising-API-Scope: {profileId}`
 * although the spec declares no such header: the commitment and
 * commitment-spend operations. Live, 2026-12-11 (EU host): without the header
 * Amazon answers HTTP 400 "Invalid Input exception while handling 3P Request:
 * profile ID required" on GET /adsApi/v1/commitments/dsp and on POST
 * /adsApi/v1/retrieve/commitments/dsp and /retrieve/commitmentSpends/dsp,
 * whether or not `Amazon-Ads-AccountId` is sent; with it the answer moves to
 * authorization. The Unified Postman collection also sends the scope header
 * on these requests. Create and update are the same commitments resource and
 * were not sent live. Forecasts are not included: the same day,
 * /retrieve/campaignForecasts/dsp answered 207 with `Amazon-Ads-AccountId`
 * and no scope header.
 */
export const AMAZON_DSP_V1_PROFILE_SCOPED_PATHS: ReadonlySet<string> = new Set([
  AMAZON_DSP_V1_PATHS.listCommitments,
  AMAZON_DSP_V1_PATHS.retrieveCommitments,
  AMAZON_DSP_V1_PATHS.createCommitments,
  AMAZON_DSP_V1_PATHS.updateCommitments,
  AMAZON_DSP_V1_PATHS.retrieveCommitmentSpend,
]);

/** Whether a request on `path` carries `Amazon-Advertising-API-Scope`. */
export function needsProfileScopeHeader(path: string): boolean {
  if (path === AMAZON_ADS_PROFILES_PATH) return false;
  return !isAmazonAdsV1Path(path) || AMAZON_DSP_V1_PROFILE_SCOPED_PATHS.has(path);
}

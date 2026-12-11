// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Display & Video 360 API reads that the Bid Manager API cannot answer.
 *
 * Bid Manager has no endpoint that lists the partners or advertisers a
 * credential can see: reports are filtered by ids the caller already knows.
 * Account discovery therefore reads DV360's `partners.list` and
 * `advertisers.list` (API v4), with the same credential and the extra
 * `display-video` OAuth scope. Only these two list calls are made; dbm-mcp
 * never writes through the DV360 API.
 */

import type { displayvideo_v4 } from "googleapis";
import type { Logger } from "pino";
import type { RateLimiter } from "@cesteral/shared";
import { AccountListingError } from "../../utils/errors/bid-manager-errors.js";

/** A partner as dbm_list_partners returns it. */
export interface Dv360PartnerSummary {
  partnerId: string;
  displayName?: string;
  entityStatus?: string;
  currencyCode?: string;
}

/** An advertiser as dbm_list_advertisers returns it. */
export interface Dv360AdvertiserSummary {
  advertiserId: string;
  partnerId: string;
  displayName?: string;
  entityStatus?: string;
  currencyCode?: string;
}

export interface Page<T> {
  items: T[];
  nextPageToken?: string;
}

export interface ListPageOptions {
  pageSize?: number;
  pageToken?: string;
}

/** Read `undefined` instead of `null` from googleapis' optional fields. */
function opt(value: string | null | undefined): string | undefined {
  return value ?? undefined;
}

export class DisplayVideoService {
  constructor(
    private readonly logger: Logger,
    private readonly client: displayvideo_v4.Displayvideo,
    private readonly rateLimiter?: RateLimiter
  ) {}

  /** One page of the partners the credential can access. */
  async listPartners(options: ListPageOptions = {}): Promise<Page<Dv360PartnerSummary>> {
    // Outside the try: a local rate-limit refusal is the RateLimited McpError
    // it is (nothing was sent), not an upstream listing failure. The key is
    // under the server's one limiter ("bidmanager:*"), in its own bucket.
    await this.rateLimiter?.consume("bidmanager:displayvideo");
    try {
      const response = await this.client.partners.list({
        pageSize: options.pageSize,
        pageToken: options.pageToken,
      });
      const items: Dv360PartnerSummary[] = [];
      for (const partner of response.data.partners ?? []) {
        if (!partner.partnerId) continue;
        items.push({
          partnerId: partner.partnerId,
          displayName: opt(partner.displayName),
          entityStatus: opt(partner.entityStatus),
          currencyCode: opt(partner.generalConfig?.currencyCode),
        });
      }
      return { items, nextPageToken: opt(response.data.nextPageToken) };
    } catch (error) {
      this.logger.error({ error }, "Failed to list DV360 partners");
      throw new AccountListingError("partners", error);
    }
  }

  /** One page of the advertisers under a partner. */
  async listAdvertisers(
    partnerId: string,
    options: ListPageOptions = {}
  ): Promise<Page<Dv360AdvertiserSummary>> {
    await this.rateLimiter?.consume("bidmanager:displayvideo");
    try {
      const response = await this.client.advertisers.list({
        partnerId,
        pageSize: options.pageSize,
        pageToken: options.pageToken,
      });
      const items: Dv360AdvertiserSummary[] = [];
      for (const advertiser of response.data.advertisers ?? []) {
        if (!advertiser.advertiserId) continue;
        items.push({
          advertiserId: advertiser.advertiserId,
          partnerId: advertiser.partnerId ?? partnerId,
          displayName: opt(advertiser.displayName),
          entityStatus: opt(advertiser.entityStatus),
          currencyCode: opt(advertiser.generalConfig?.currencyCode),
        });
      }
      return { items, nextPageToken: opt(response.data.nextPageToken) };
    } catch (error) {
      this.logger.error({ error, partnerId }, "Failed to list DV360 advertisers");
      throw new AccountListingError("advertisers", error);
    }
  }
}

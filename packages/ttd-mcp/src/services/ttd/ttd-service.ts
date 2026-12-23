// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { TtdHttpClient } from "./ttd-http-client.js";
import type { BulkCapacityCheck, RateLimiter } from "@cesteral/shared";
import {
  type RequestContext,
  executeBulkConcurrent,
  fetchWithTimeout,
  readErrorBody,
} from "@cesteral/shared";
import { McpError, JsonRpcErrorCode, attachWriteOutcome } from "@cesteral/shared";
import {
  getEntityConfig,
  type TtdEntityType,
} from "../../mcp-server/tools/utils/entity-mapping.js";
import { withAdvertiserId } from "../../mcp-server/tools/utils/capture-snapshot.js";
import {
  graphqlAnswerErrorData,
  throwIfGraphqlErrors,
} from "../../mcp-server/tools/utils/graphql-errors.js";
import { consumeTtdQuota, ttdQuotaBucket } from "./rate-limit-keys.js";
import {
  assertRowConfirmed,
  markLaterUploadStep,
  outcomeOfBidListMutation,
  refusedRow,
  ttdRowFailureOutcome,
} from "./write-outcome.js";
import type { BulkRowOutcome } from "@cesteral/shared";
import { isReadOnlyGraphqlDocument } from "../../mcp-server/tools/utils/graphql-document.js";
import { assertPlainFieldList } from "../../mcp-server/tools/utils/bid-list-selection.js";
import type {
  TtdAdvertiser,
  TtdCampaign,
  TtdAdGroup,
  TtdCreative,
  TtdConversionTracker,
} from "./types.js";

export type { TtdAdvertiser, TtdCampaign, TtdAdGroup, TtdCreative, TtdConversionTracker };

/** One ad group's bid change, as `ttd_adjust_bids` takes it. */
export interface BidAdjustment {
  adGroupId: string;
  baseBidCpm?: number;
  maxBidCpm?: number;
  currencyCode?: string;
}

/** A row of a bulk create or update: the shared executor's row with its outcome stated. */
export interface BulkWriteRow {
  success: boolean;
  entity?: unknown;
  error?: string;
  outcome?: BulkRowOutcome;
}

/**
 * A row of a bulk status change or archive. An applied status-change row also
 * carries TTD's answer to its PUT (`entity`), so the tool can report the value
 * it wrote (#514).
 */
export interface BulkStatusRow {
  entityId: string;
  success: boolean;
  error?: string;
  outcome: BulkRowOutcome;
  entity?: unknown;
}

/**
 * The fields a status change writes: TTD's `Availability` has no "Paused", so
 * an ad group is switched off and on by `IsEnabled`; every other change sets
 * `Availability`.
 */
export function ttdStatusFields(
  entityType: TtdEntityType,
  status: "Available" | "Paused" | "Archived"
): Record<string, unknown> {
  return entityType === "adGroup" && status !== "Archived"
    ? { IsEnabled: status === "Available" }
    : { Availability: status };
}

interface GraphqlQueryOptions {
  betaFeatures?: string;
}

interface TtdEntityMap {
  advertiser: TtdAdvertiser;
  campaign: TtdCampaign;
  adGroup: TtdAdGroup;
  creative: TtdCreative;
  conversionTracker: TtdConversionTracker;
}

/**
 * TTD Service — Generic CRUD operations for TTD entities,
 * plus bulk operations, archive, GraphQL passthrough, and validate-only mode.
 *
 * Uses entity-mapping.ts for path construction and the TtdHttpClient
 * for authenticated HTTP calls with retry logic.
 */
export class TtdService {
  constructor(
    private readonly logger: Logger,
    private readonly rateLimiter: RateLimiter,
    private readonly httpClient: TtdHttpClient,
    private readonly graphqlUrl: string = "https://desk.thetradedesk.com/graphql"
  ) {}

  /** The GraphQL endpoint this service sends to (sandbox or production). */
  get graphqlEndpoint(): string {
    return this.graphqlUrl;
  }

  /**
   * The bulk-capacity projection input for a batch this service would run.
   *
   * Every call in this service consumes ONE token from the session's
   * per-credential key `ttd:client:{quotaClient}` (see `rate-limit-keys.ts`), so
   * a batch tool describes its per-item pattern as `costPerItem` (one entry per
   * `consume` an item makes, in order) and this fills in the limiter and key the
   * calls will actually hit. Pass the result to `assertBulkCapacity` (execute)
   * or `projectBulkCapacity` (dry run). The projection is therefore per tenant:
   * another tenant's traffic neither fills this bucket nor refuses this batch.
   */
  bulkCapacityCheck(
    toolName: string,
    itemCount: number,
    costPerItem: readonly number[]
  ): BulkCapacityCheck {
    return {
      rateLimiter: this.rateLimiter,
      toolName,
      itemCount,
      buckets: [ttdQuotaBucket(this.httpClient, costPerItem)],
    };
  }

  // ─── Standard CRUD ─────────────────────────────────────────────────

  async listEntities<T extends TtdEntityType>(
    entityType: T,
    filters: Record<string, unknown>,
    pageToken?: string,
    pageSize?: number,
    context?: RequestContext
  ): Promise<{ entities: TtdEntityMap[T][]; nextPageToken?: string }> {
    const config = getEntityConfig(entityType);
    await consumeTtdQuota(this.rateLimiter, this.httpClient);

    this.logger.debug({ entityType }, "Listing TTD entities");

    // TTD v3 uses POST for queries/list operations
    const body: Record<string, unknown> = {
      ...filters,
      PageSize: pageSize || 25,
    };

    if (entityType === "advertiser") {
      if (typeof body.PartnerId !== "string" || body.PartnerId.trim().length === 0) {
        throw new McpError(
          JsonRpcErrorCode.InvalidParams,
          "partnerId is required when listing advertiser entities"
        );
      }
    }

    const startIndex = pageToken ? parseInt(pageToken, 10) || 0 : 0;
    body.PageStartIndex = startIndex;

    // The by-advertiser query ignores `CampaignId` and returns every campaign's
    // ad groups, so a campaign filter needs the by-campaign query.
    const queryPath =
      entityType === "adGroup" && body.CampaignId ? "/adgroup/query/campaign" : config.queryPath;

    const result = (await this.httpClient.fetch(
      queryPath,
      context,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      // The /query/* endpoints list entities; they write nothing.
      { readOnly: true }
    )) as Record<string, unknown>;

    const entities = (Array.isArray(result.Result) ? result.Result : []) as TtdEntityMap[T][];

    return {
      entities,
      nextPageToken: computeNextPageToken(
        startIndex,
        entities.length,
        body.PageSize as number,
        result
      ),
    };
  }

  async getEntity<T extends TtdEntityType>(
    entityType: T,
    entityId: string,
    context?: RequestContext
  ): Promise<TtdEntityMap[T]> {
    const config = getEntityConfig(entityType);
    await consumeTtdQuota(this.rateLimiter, this.httpClient);

    return this.httpClient.fetch(`${config.apiPath}/${entityId}`, context, {
      method: "GET",
    }) as Promise<TtdEntityMap[T]>;
  }

  async createEntity<T extends TtdEntityType>(
    entityType: T,
    data: Record<string, unknown>,
    context?: RequestContext,
    options?: { strictMode?: boolean }
  ): Promise<TtdEntityMap[T]> {
    const config = getEntityConfig(entityType);
    await consumeTtdQuota(this.rateLimiter, this.httpClient);

    return this.httpClient.fetch(config.apiPath, context, {
      method: "POST",
      body: JSON.stringify(data),
      ...(options?.strictMode ? { headers: { "TTD-Strict-Mode": "true" } } : {}),
    }) as Promise<TtdEntityMap[T]>;
  }

  // ─── Hosted Video Creative Upload ─────────────────────────────────
  //
  // TTD CAN host video creatives (they need not be third-party VAST-hosted).
  // The documented flow is three steps (OpenTTD Platform API
  // reference, REST POST /v3/creative/generateuploadurlforvideocreative —
  // "Generates a URL for uploading video files. The returned upload attributes
  // must be included in the subsequent POST creative call"):
  //   1. POST /v3/creative/generateuploadurlforvideocreative → presigned URL + attributes
  //   2. PUT the raw video bytes to the presigned URL (no TTD auth — it is a
  //      self-authenticating storage URL)
  //   3. POST /v3/creative with CreativeType "Video" + the returned upload attributes
  //
  // basis: TTD "Creative REST" guide, "Upload video creative hosted by The
  // Trade Desk" (open.thetradedesk.com/advertiser/docsApp/GuidesAdvertiser/
  // api/doc/CreativeREST): step 1 answers { VideoUploadUrl, VideoContentType,
  // VideoUploadAttributes }; the PUT sends VideoContentType (Azure URLs also
  // x-ms-blob-type: BlockBlob); the create nests VideoUploadAttributes and the
  // URLs in TradeDeskHostedVideoAttributes. Not yet run against TTD.

  /** Upload a video file to TTD and create a hosted video creative. */
  async uploadVideoCreative(
    advertiserId: string,
    fileName: string,
    buffer: Buffer,
    creative: { creativeName: string; clickThroughUrl: string; landingPageUrl: string },
    context?: RequestContext
  ): Promise<TtdCreative> {
    // One token per TTD API call: step 1 and step 3 each draw their own (#236:
    // this used to draw one token for both). Step 2 goes to the presigned
    // storage URL, not TTD's API, and draws none.
    // basis: TTD Foundations §12 "Rate Limits" limits
    // the calls a client makes to each platform endpoint — the generate-URL
    // POST and the /creative POST are two such calls.
    await consumeTtdQuota(this.rateLimiter, this.httpClient);

    // Step 1 — presigned upload URL + the attributes to send back on create.
    const genResponse = (await this.httpClient.fetch(
      "/creative/generateuploadurlforvideocreative",
      context,
      {
        method: "POST",
        body: JSON.stringify({ FileName: fileName, AdvertiserId: advertiserId }),
      }
    )) as Record<string, unknown>;

    const { uploadUrl, contentType, uploadAttributes } = parseVideoUploadResponse(genResponse);

    // Step 2 — PUT the bytes to the presigned URL. No TTD-Auth header: presigned
    // storage URLs carry their own signature and reject extra auth. `fetchDirect`
    // would inject TTD-Auth, so use the bare timeout-guarded fetch instead.
    const putResponse = await fetchWithTimeout(uploadUrl, 300_000, context, {
      method: "PUT",
      body: buffer,
      headers: {
        "Content-Type": contentType,
        ...(new URL(uploadUrl).hostname.endsWith(".blob.core.windows.net")
          ? { "x-ms-blob-type": "BlockBlob" }
          : {}),
      },
    });
    if (!putResponse.ok) {
      const errBody = await readErrorBody(putResponse);
      throw new McpError(
        JsonRpcErrorCode.InternalError,
        `TTD video upload failed: PUT to presigned URL returned HTTP ${putResponse.status}. ${errBody.substring(0, 200)}`
      );
    }

    // Step 3 — create the hosted video creative referencing the uploaded file.
    const body = {
      AdvertiserId: advertiserId,
      CreativeName: creative.creativeName,
      TradeDeskHostedVideoAttributes: {
        ClickthroughUrl: creative.clickThroughUrl,
        LandingPageUrl: creative.landingPageUrl,
        VideoUploadAttributes: uploadAttributes,
      },
    };
    await consumeTtdQuota(this.rateLimiter, this.httpClient);
    try {
      return (await this.httpClient.fetch("/creative", context, {
        method: "POST",
        body: JSON.stringify(body),
      })) as TtdCreative;
    } catch (error) {
      // Steps 1 and 2 already ran (TTD issued an upload URL and the bytes are
      // stored), so even TTD's own 429 here does not show the upload did not
      // happen: the marker keeps this failure `unknown` (#493).
      throw markLaterUploadStep(error);
    }
  }

  /**
   * Duplicate an entity via a client-side read + create. Only entity types
   * flagged `supportsDuplicate` (campaign) are allowed.
   *
   * The create body is built by `buildDuplicateCreateBody`: an allowlist of
   * documented create fields, NOT the whole GET payload. TTD advises against
   * pasting GET responses into writes (Foundations §8/§10) and answers a
   * request that uses a deprecated property with 410 Gone (§11); GET payloads
   * carry such properties. Only the campaign itself is created — ad groups are
   * not copied — so the copy has nothing to bid with until ad groups are added.
   *
   * TTD also has a native, asynchronous clone (`POST /v3/campaign/clone`,
   * GraphQL `campaignClonesCreate`) that copies ad groups; this method does not
   * use it.
   */
  async duplicateEntity<T extends TtdEntityType>(
    entityType: T,
    entityId: string,
    options?: Record<string, unknown>,
    context?: RequestContext,
    /** Called after the source was read and the copy's body built, just before the create is sent. */
    beforeWrite?: () => void
  ): Promise<TtdEntityMap[T]> {
    const config = getEntityConfig(entityType);
    if (!config.supportsDuplicate) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Entity type ${entityType} does not support duplication`
      );
    }

    const source = (await this.getEntity(entityType, entityId, context)) as unknown as Record<
      string,
      unknown
    >;

    const body = buildDuplicateCreateBody(entityType, source, options);
    beforeWrite?.();
    return this.createEntity(entityType, body, context);
  }

  async updateEntity<T extends TtdEntityType>(
    entityType: T,
    entityId: string,
    data: Record<string, unknown>,
    context?: RequestContext,
    options?: { strictMode?: boolean }
  ): Promise<TtdEntityMap[T]> {
    const config = getEntityConfig(entityType);
    await consumeTtdQuota(this.rateLimiter, this.httpClient);

    // TTD PUT endpoints take no ID in URL; ID must be in the request body
    const payload = { ...data, [config.idField]: entityId };

    return this.httpClient.fetch(config.apiPath, context, {
      method: "PUT",
      body: JSON.stringify(payload),
      ...(options?.strictMode ? { headers: { "TTD-Strict-Mode": "true" } } : {}),
    }) as Promise<TtdEntityMap[T]>;
  }

  /** Archive the entity. Resolves to TTD's answer to the PUT, which confirms the write. */
  async deleteEntity(
    entityType: TtdEntityType,
    entityId: string,
    context?: RequestContext
  ): Promise<unknown> {
    // TTD's Platform API does not expose REST DELETE for advertiser, campaign,
    // adGroup, creative, or conversionTracker (returns 405 Method Not Allowed).
    // The platform's data model uses Availability="Archived" as soft-delete —
    // this is TTD's documented end-state for retired entities. We delegate to
    // updateAvailability so callers get the semantic they expect without a 405.
    return this.writeStatusFields(entityType, entityId, { Availability: "Archived" }, context);
  }

  // ─── Bulk Operations ──────────────────────────────────────────────

  /**
   * Bulk create entities of the same type.
   * Sends individual create calls in parallel (concurrency-limited).
   */
  async bulkCreateEntities(
    entityType: TtdEntityType,
    items: Record<string, unknown>[],
    context?: RequestContext
  ): Promise<{ results: BulkWriteRow[] }> {
    const { idField } = getEntityConfig(entityType);
    const results = await executeBulkConcurrent(
      items,
      async (data) => {
        // A 2xx that does not carry the created entity's id is not a confirmed create.
        return assertRowConfirmed(await this.createEntity(entityType, data, context), idField);
      },
      { logger: this.logger, classifyFailure: ttdRowFailureOutcome }
    );
    return { results };
  }

  /**
   * Bulk update entities of the same type: one partial PUT of the sent fields
   * per item, and no read (a server makes no upstream call the write does not
   * need, #514). A row that applied carries TTD's answer to the PUT (`entity`).
   */
  async bulkUpdateEntities(
    entityType: TtdEntityType,
    items: Array<{ entityId: string; data: Record<string, unknown> }>,
    context?: RequestContext
  ): Promise<{ results: BulkWriteRow[] }> {
    const { idField } = getEntityConfig(entityType);
    const results = await executeBulkConcurrent(
      items,
      async (item) => {
        return assertRowConfirmed(
          await this.updateEntity(entityType, item.entityId, item.data, context),
          idField,
          item.entityId
        );
      },
      { logger: this.logger, classifyFailure: ttdRowFailureOutcome }
    );
    return { results };
  }

  /**
   * GET an entity a write needs to read first. A failure here sent no write:
   * the error is marked `refused`.
   */
  private async readBeforeWrite(
    entityType: TtdEntityType,
    entityId: string,
    context?: RequestContext
  ): Promise<Record<string, unknown>> {
    try {
      return (await this.getEntity(entityType, entityId, context)) as unknown as Record<
        string,
        unknown
      >;
    } catch (error) {
      throw refusedRow(error);
    }
  }

  // ─── Archive (Batch Soft-Delete) ──────────────────────────────────

  /**
   * Archive multiple entities by setting Availability to "Archived".
   * One partial PUT per entity ({ id, Availability }) — see `writeStatusFields`.
   */
  async archiveEntities(
    entityType: TtdEntityType,
    entityIds: string[],
    context?: RequestContext
  ): Promise<{ results: BulkStatusRow[] }> {
    const { idField } = getEntityConfig(entityType);
    const bulkResults = await executeBulkConcurrent(
      entityIds,
      async (entityId) => {
        return assertRowConfirmed(
          await this.writeStatusFields(entityType, entityId, { Availability: "Archived" }, context),
          idField,
          entityId
        );
      },
      { logger: this.logger, classifyFailure: ttdRowFailureOutcome }
    );

    return {
      results: bulkResults.map((r, i) => ({
        entityId: entityIds[i],
        success: r.success,
        error: r.error,
        outcome: r.outcome!,
      })),
    };
  }

  // ─── Bulk Status Update ───────────────────────────────────────────

  /**
   * Batch update status for multiple entities of the same type, one partial PUT
   * per entity and no read. TTD's `Availability` has no "Paused": an ad group is switched
   * off and on by `IsEnabled`, and no other type can be paused.
   */
  async bulkUpdateStatus(
    entityType: TtdEntityType,
    entityIds: string[],
    status: "Available" | "Paused" | "Archived",
    context?: RequestContext
  ): Promise<{ results: BulkStatusRow[] }> {
    const { idField } = getEntityConfig(entityType);
    const fields = ttdStatusFields(entityType, status);
    const bulkResults = await executeBulkConcurrent(
      entityIds,
      async (entityId) => {
        return assertRowConfirmed(
          await this.writeStatusFields(entityType, entityId, fields, context),
          idField,
          entityId
        );
      },
      { logger: this.logger, classifyFailure: ttdRowFailureOutcome }
    );

    return {
      results: bulkResults.map((r, i) => ({
        entityId: entityIds[i],
        success: r.success,
        error: r.error,
        outcome: r.outcome!,
        ...(r.success ? { entity: r.entity } : {}),
      })),
    };
  }

  /**
   * Set status fields with a single partial PUT of `{ <idField>, ...fields }`.
   * TTD PUTs are partial: only the properties sent are updated (Foundations §8,
   * "submit the object ID and the properties that need to be updated"), so no
   * GET is needed and no other field is touched.
   */
  private async writeStatusFields(
    entityType: TtdEntityType,
    entityId: string,
    fields: Record<string, unknown>,
    context?: RequestContext
  ): Promise<unknown> {
    const config = getEntityConfig(entityType);
    await consumeTtdQuota(this.rateLimiter, this.httpClient);

    // Partial PUT — only the ID + status fields. Per TTD Foundations §8
    // best practices: "avoid copying GET payloads to PUT requests" — round-tripping
    // the full entity is fragile (TTD deprecates fields silently and rejects them
    // on PUT, e.g. 410 Gone for CtvTargetingAndAttribution). Single-call write is
    // also half the API budget.
    return this.httpClient.fetch(config.apiPath, context, {
      method: "PUT",
      body: JSON.stringify({ [config.idField]: entityId, ...fields }),
    });
  }

  // ─── Bid Adjustment ───────────────────────────────────────────────

  /**
   * Batch adjust bids for multiple ad groups: one partial PUT of
   * `RTBAttributes.BaseBidCPM` / `MaxBidCPM` per ad group. An adjustment sent
   * without `currencyCode` reads the ad group first for its bid currency; that
   * row also carries the read as `previous`, so it can report the bids it
   * replaced (#514). No read is made only for `previous`.
   */
  async adjustBids(
    adjustments: BidAdjustment[],
    context?: RequestContext
  ): Promise<{
    results: Array<{
      adGroupId: string;
      success: boolean;
      previous?: Record<string, unknown>;
      entity?: unknown;
      error?: string;
      outcome: BulkRowOutcome;
    }>;
  }> {
    const adGroupConfig = getEntityConfig("adGroup");
    // One advertiser lookup per batch, shared by every ad group under it.
    const advertiserCurrency = new Map<string, Promise<string | undefined>>();

    // Partial PUTs only. Round-tripping the full entity is fragile under TTD —
    // deprecated fields (e.g. AdBrainHouseholdCrossDeviceEnabled, retired
    // 2026-01-12) come back from GET but TTD rejects them on PUT with 410 Gone.
    // Per TTD Foundations §8: "avoid copying GET payloads to PUT requests".
    // The PUT sends only {AdGroupId, RTBAttributes:{BaseBidCPM, MaxBidCPM}}.
    const putResults = await executeBulkConcurrent(
      adjustments,
      async (adj) => {
        // The read and the currency lookup send no write: a failure there
        // refuses the row. Everything from the PUT on is classified as a write.
        const { previous, rtb } = await this.prepareBidAdjustment(
          adj,
          advertiserCurrency,
          context,
          false
        );
        await consumeTtdQuota(this.rateLimiter, this.httpClient);
        const entity = assertRowConfirmed(
          await this.httpClient.fetch(adGroupConfig.apiPath, context, {
            method: "PUT",
            body: JSON.stringify({ AdGroupId: adj.adGroupId, RTBAttributes: rtb }),
          }),
          adGroupConfig.idField,
          adj.adGroupId
        );
        return { previous, entity };
      },
      { logger: this.logger, classifyFailure: ttdRowFailureOutcome }
    );

    return {
      results: putResults.map((r, i) => ({
        adGroupId: adjustments[i].adGroupId,
        success: r.success,
        previous: r.entity?.previous,
        entity: r.entity?.entity,
        error: r.error,
        outcome: r.outcome!,
      })),
    };
  }

  /**
   * What each bid adjustment would send, without sending it (a dry run, #514):
   * the ad group as read now (`previous`) and the `RTBAttributes` the PUT would
   * carry, or why the ad group could not be read or its currency found. Reads
   * every ad group (a dry run is an explicit ask for a preview), and writes
   * nothing.
   */
  async previewBidAdjustments(
    adjustments: BidAdjustment[],
    context?: RequestContext
  ): Promise<
    Array<{
      adGroupId: string;
      previous?: Record<string, unknown>;
      rtb?: Record<string, unknown>;
      error?: string;
    }>
  > {
    const advertiserCurrency = new Map<string, Promise<string | undefined>>();
    const rows = await executeBulkConcurrent(
      adjustments,
      (adj) => this.prepareBidAdjustment(adj, advertiserCurrency, context, true),
      { logger: this.logger }
    );
    return rows.map((r, i) => ({
      adGroupId: adjustments[i].adGroupId,
      ...(r.success ? { previous: r.entity?.previous, rtb: r.entity?.rtb } : { error: r.error }),
    }));
  }

  /**
   * Build the `RTBAttributes` of an ad group's bid PUT. The currency is the
   * caller's, else the ad group's current bid currency, else its advertiser's.
   * The ad group is read when its currency is needed or `alwaysRead` is set (a
   * dry run), and the read is returned as `previous`. Any failure here is
   * before the write: `refused`.
   */
  private async prepareBidAdjustment(
    adj: BidAdjustment,
    advertiserCurrency: Map<string, Promise<string | undefined>>,
    context: RequestContext | undefined,
    alwaysRead: boolean
  ): Promise<{ previous?: Record<string, unknown>; rtb: Record<string, unknown> }> {
    const previous =
      alwaysRead || !adj.currencyCode
        ? await this.readBeforeWrite("adGroup", adj.adGroupId, context)
        : undefined;
    let cc: string;
    try {
      cc =
        adj.currencyCode ||
        (await this.resolveAdGroupBidCurrency(
          adj.adGroupId,
          previous ?? {},
          advertiserCurrency,
          context
        ));
    } catch (error) {
      throw refusedRow(error);
    }
    const rtb: Record<string, unknown> = {};
    if (adj.baseBidCpm !== undefined) rtb.BaseBidCPM = { Amount: adj.baseBidCpm, CurrencyCode: cc };
    if (adj.maxBidCpm !== undefined) rtb.MaxBidCPM = { Amount: adj.maxBidCpm, CurrencyCode: cc };
    return { previous, rtb };
  }

  /**
   * Currency for a bid adjustment the caller sent without `currencyCode`.
   *
   * The partial PUT carries TTD money objects (`{ Amount, CurrencyCode }`), so
   * a currency has to be sent. Hard-coding "USD" (the previous behaviour) sent
   * the wrong currency for every non-USD advertiser. Instead: reuse the ad
   * group's current BaseBidCPM/MaxBidCPM currency, else the owning advertiser's
   * `CurrencyCode`; throw (failing just this item) when neither is known.
   */
  private async resolveAdGroupBidCurrency(
    adGroupId: string,
    adGroup: Record<string, any>,
    advertiserCurrency: Map<string, Promise<string | undefined>>,
    context?: RequestContext
  ): Promise<string> {
    const rtb = adGroup?.RTBAttributes as Record<string, any> | undefined;
    const fromBid = [rtb?.BaseBidCPM?.CurrencyCode, rtb?.MaxBidCPM?.CurrencyCode].find(
      (c): c is string => typeof c === "string" && c.length > 0
    );
    if (fromBid) return fromBid;

    const advertiserId = (await withAdvertiserId(this, "adGroup", adGroup, context)).AdvertiserId;
    if (typeof advertiserId === "string" && advertiserId.length > 0) {
      let pending = advertiserCurrency.get(advertiserId);
      if (!pending) {
        pending = this.getEntity("advertiser", advertiserId, context).then((adv) => {
          const code = (adv as unknown as Record<string, unknown>)?.CurrencyCode;
          return typeof code === "string" && code.length > 0 ? code : undefined;
        });
        advertiserCurrency.set(advertiserId, pending);
      }
      const fromAdvertiser = await pending;
      if (fromAdvertiser) return fromAdvertiser;
    }

    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Could not determine the bid currency for ad group ${adGroupId}; pass currencyCode explicitly.`
    );
  }

  // ─── GraphQL Passthrough ──────────────────────────────────────────

  /**
   * Execute a GraphQL query or mutation against the TTD GraphQL API.
   *
   * This is a passthrough to the TTD GraphQL endpoint, enabling
   * rich nested queries and mutations not available in the REST API.
   */
  async graphqlQuery(
    query: string,
    variables?: Record<string, unknown>,
    context?: RequestContext,
    options?: GraphqlQueryOptions
  ): Promise<unknown> {
    await consumeTtdQuota(this.rateLimiter, this.httpClient);

    // GraphQL lives on a different host (desk.thetradedesk.com) from the REST API
    return this.httpClient.fetchDirect(
      this.graphqlUrl,
      context,
      {
        method: "POST",
        headers: options?.betaFeatures ? { "TTD-GQL-Beta": options.betaFeatures } : undefined,
        body: JSON.stringify({ query, variables }),
      },
      { readOnly: isReadOnlyGraphqlDocument(query) }
    );
  }

  /**
   * Execute an immediate dimension-specific entity report via GraphQL.
   * Returns a download URL directly — no polling required.
   */
  async executeEntityReport(
    entityType: "adGroup" | "campaign" | "advertiser",
    entityId: string,
    reportType: string,
    context?: RequestContext
  ): Promise<unknown> {
    const mutationMap = {
      adGroup: { name: "adGroupReportExecute", typeEnum: "AdGroupReportType" },
      campaign: { name: "campaignReportExecute", typeEnum: "CampaignReportType" },
      advertiser: { name: "advertiserReportExecute", typeEnum: "AdvertiserReportType" },
    } as const;
    const { name, typeEnum } = mutationMap[entityType];
    if (!/^[A-Z][A-Z0-9_]*$/.test(reportType)) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `reportType must be a valid ${typeEnum} enum value. Use ttd_get_entity_report_types to discover supported values for this entity.`
      );
    }

    // Draw the token only for a request that will be sent: a refused report
    // type used to spend one on nothing (#236).
    await consumeTtdQuota(this.rateLimiter, this.httpClient);

    const query = `
      mutation($entityId: ID!) {
        ${name}(input: { id: $entityId, report: ${reportType} }) {
          data { id url hasSampleData }
          userErrors { field message }
        }
      }
    `;
    return this.httpClient.fetchDirect(this.graphqlUrl, context, {
      method: "POST",
      body: JSON.stringify({ query, variables: { entityId } }),
    });
  }

  /**
   * Query available report types for an entity via GraphQL.
   * The `tile` parameter is the Kokai tile abbreviation from the TTD UI (e.g. Ag, Ca, Af).
   */
  async getEntityReportMetadata(
    entityType: "adGroup" | "campaign" | "advertiser",
    entityId: string,
    tile: string,
    context?: RequestContext
  ): Promise<unknown> {
    await consumeTtdQuota(this.rateLimiter, this.httpClient);

    const variables: Record<string, string> = { tile };
    if (entityType === "adGroup") variables.adGroupId = entityId;
    else if (entityType === "campaign") variables.campaignId = entityId;
    else variables.advertiserId = entityId;

    const query = `
      query($adGroupId: ID, $campaignId: ID, $advertiserId: ID, $tile: ID!) {
        programmaticTileReportMetadata(input: {
          adGroupId: $adGroupId
          campaignId: $campaignId
          advertiserId: $advertiserId
          tile: $tile
        }) {
          data { available schedule type }
          userErrors { field message }
        }
      }
    `;
    return this.httpClient.fetchDirect(
      this.graphqlUrl,
      context,
      {
        method: "POST",
        body: JSON.stringify({ query, variables }),
      },
      { readOnly: isReadOnlyGraphqlDocument(query) }
    );
  }

  // ─── Bid Lists (GraphQL) ──────────────────────────────────────────
  //
  // All `/v3/bidlist*` REST endpoints are deprecated per TTD docs
  // (OpenTTD Platform API reference, GQL bidList Query). These methods route to
  // the documented replacements: `bidList` query + `bidListCreate` /
  // `bidListUpdate` / `bidListSet` / `bidListDelete` mutations.
  //
  // The query selection is intentionally narrow (`id name`) so callers can
  // extend it via the `selection` parameter when they need richer payloads.

  //
  // Every GraphQL failure arrives as HTTP 200 (TTD GraphQL API docs
  // "Mutation Errors"), so each method below checks the response itself and
  // THROWS on failure — that is what makes the single-item tool fail instead of
  // emitting a governed success effect, and what makes `executeBulkConcurrent`
  // count a failed batch item as failed. Checked, in order:
  //   1. top-level `errors[]` (GraphQL/server errors);
  //   2. the mutation payload's own error list — `userErrors` on
  //      bidListCreate/Update/Set (`PayloadWithErrorsOfBidList`), `errors` on
  //      bidListDelete (TTD Partner Portal docs (retired; no public equivalent located) "Create and
  //      Manage Bid Lists in GraphQL" examples);
  //   3. a delete the API reports as not performed (`wasDeleted: false`).

  private async bidListGraphql(
    body: { query: string; variables: Record<string, unknown> },
    context?: RequestContext
  ): Promise<Record<string, unknown>> {
    await consumeTtdQuota(this.rateLimiter, this.httpClient);
    return (await this.httpClient.fetchDirect(
      this.graphqlUrl,
      context,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      { readOnly: isReadOnlyGraphqlDocument(body.query) }
    )) as Record<string, unknown>;
  }

  async createBidList(
    input: Record<string, unknown>,
    context?: RequestContext,
    selection = "id name"
  ): Promise<unknown> {
    assertPlainFieldList(selection);
    const query = `mutation BidListCreate($input: BidListCreateInput!) {
      bidListCreate(input: $input) {
        data { ${selection} }
        userErrors { field message }
      }
    }`;
    const raw = await this.bidListGraphql({ query, variables: { input } }, context);
    assertBidListMutationSucceeded(raw, "bidListCreate");
    return raw;
  }

  async getBidList(
    bidListId: string,
    context?: RequestContext,
    selection = "id name"
  ): Promise<unknown> {
    assertPlainFieldList(selection);
    const query = `query BidListGet($id: ID!) {
      bidList(id: $id) { ${selection} }
    }`;
    const raw = await this.bidListGraphql({ query, variables: { id: bidListId } }, context);
    throwIfGraphqlErrors(raw, `TTD bidList query failed for ${bidListId}`);
    return raw;
  }

  /**
   * `bidListUpdate` — add and/or remove specific lines without restating the entire list.
   * Use this when you know the deltas (per TTD: "set lines to add and lines to remove").
   */
  async updateBidList(
    input: Record<string, unknown>,
    context?: RequestContext,
    selection = "id name"
  ): Promise<unknown> {
    assertPlainFieldList(selection);
    const query = `mutation BidListUpdate($input: BidListUpdateInput!) {
      bidListUpdate(input: $input) {
        data { ${selection} }
        userErrors { field message }
      }
    }`;
    const raw = await this.bidListGraphql({ query, variables: { input } }, context);
    assertBidListMutationSucceeded(raw, "bidListUpdate");
    return raw;
  }

  /**
   * `bidListSet` — replace ALL lines with the supplied set (atomic full-replace).
   */
  async setBidList(
    input: Record<string, unknown>,
    context?: RequestContext,
    selection = "id name"
  ): Promise<unknown> {
    assertPlainFieldList(selection);
    const query = `mutation BidListSet($input: BidListSetInput!) {
      bidListSet(input: $input) {
        data { ${selection} }
        userErrors { field message }
      }
    }`;
    const raw = await this.bidListGraphql({ query, variables: { input } }, context);
    assertBidListMutationSucceeded(raw, "bidListSet");
    return raw;
  }

  async deleteBidList(input: Record<string, unknown>, context?: RequestContext): Promise<unknown> {
    // Selection per TTD's documented bidListDelete example: `data { wasDeleted }`
    // plus the `errors` object (which needs `__typename` to be inspectable).
    const query = `mutation BidListDelete($input: BidListDeleteInput!) {
      bidListDelete(input: $input) {
        data { wasDeleted }
        errors {
          __typename
          ... on InSchemaError { field message }
        }
      }
    }`;
    const raw = await this.bidListGraphql({ query, variables: { input } }, context);
    assertBidListMutationSucceeded(raw, "bidListDelete");
    return raw;
  }

  /**
   * Batch get: fans out `bidList(id:)` queries in parallel.
   * (TTD's GraphQL has no native multi-id bidList query.)
   */
  async batchGetBidLists(
    bidListIds: string[],
    context?: RequestContext,
    selection = "id name"
  ): Promise<Array<{ bidListId: string; success: boolean; data?: unknown; error?: string }>> {
    const results = await executeBulkConcurrent(
      bidListIds,
      async (id) => this.getBidList(id, context, selection),
      { logger: this.logger }
    );
    return results.map((r, i) => ({
      bidListId: bidListIds[i],
      success: r.success,
      data: r.entity,
      error: r.error,
    }));
  }

  /**
   * Batch update: fans out `bidListUpdate` mutations in parallel.
   * Each item must be a complete `BidListUpdateInput` (TTD's GraphQL has no
   * native multi-input update for bid lists).
   */
  async batchUpdateBidLists(
    items: Record<string, unknown>[],
    context?: RequestContext,
    selection = "id name"
  ): Promise<
    Array<{
      index: number;
      success: boolean;
      data?: unknown;
      error?: string;
      outcome: BulkRowOutcome;
    }>
  > {
    const results = await executeBulkConcurrent(
      items,
      async (input) => {
        const raw = await this.updateBidList(input, context, selection);
        const outcome = outcomeOfBidListMutation(raw, "bidListUpdate");
        if (outcome.state !== "applied") {
          // A 200 that does not show the written list is not a confirmed update.
          throw attachWriteOutcome(
            new Error("TTD did not confirm this bid list update; it may have been applied"),
            outcome
          );
        }
        return raw;
      },
      { logger: this.logger, classifyFailure: ttdRowFailureOutcome }
    );
    return results.map((r, i) => ({
      index: i,
      success: r.success,
      data: r.entity,
      error: r.error,
      outcome: r.outcome!,
    }));
  }
}

/**
 * Campaign settings a client-side duplicate copies from the source. These are
 * the fields of TTD's documented `POST /v3/campaign` create body
 * (TTD Partner Portal docs (retired; no public equivalent located) "Create a Campaign" example and
 * time-zone section; thetradedesk/platform
 * Python/Campaign/Creating/CreateCampaignWorkflowREST.py) plus `Description`.
 *
 * `DailyBudget` is not in that sample, but a live create on 2026-12-19 took it
 * and set the new flight's daily target from it; without it a copy lost the
 * source's daily cap.
 *
 * Deliberately NOT copied: IDs and audit fields, `Availability` (the source's
 * state), flights (they carry the source's flight IDs; the create makes one
 * flight from `Budget`, `DailyBudget` and the dates), and every other property
 * of the GET payload — any of which may be read-only or deprecated. Pass
 * anything else explicitly via the duplicate `options`.
 */
export const CAMPAIGN_DUPLICATE_FIELDS = [
  "AdvertiserId",
  "CampaignName",
  "Description",
  "Version",
  "SeedId",
  "Budget",
  "DailyBudget",
  "StartDate",
  "EndDate",
  "TimeZone",
  "PacingMode",
  "Objective",
  "PrimaryChannel",
  "PrimaryGoal",
  "SecondaryGoal",
  "TertiaryGoal",
  "CampaignConversionReportingColumns",
] as const;

/**
 * Build the create body for a duplicate: the allowlisted source fields, then
 * the caller's `options` (which win). Pure — shared by the execute path and
 * the dry-run projection so both describe the same request.
 */
export function buildDuplicateCreateBody(
  entityType: TtdEntityType,
  source: Record<string, unknown>,
  options?: Record<string, unknown>
): Record<string, unknown> {
  if (entityType !== "campaign") {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Entity type ${entityType} does not support duplication`
    );
  }
  const body: Record<string, unknown> = {};
  for (const field of CAMPAIGN_DUPLICATE_FIELDS) {
    if (source?.[field] !== undefined && source[field] !== null) body[field] = source[field];
  }
  return { ...body, ...(options ?? {}) };
}

/**
 * Throw unless a bid-list mutation response reports success. See the
 * "Bid Lists (GraphQL)" section comment on `TtdService` for what is checked.
 */
export function assertBidListMutationSucceeded(
  raw: Record<string, unknown>,
  mutationName: "bidListCreate" | "bidListUpdate" | "bidListSet" | "bidListDelete"
): void {
  throwIfGraphqlErrors(raw ?? {}, `TTD ${mutationName} failed`);

  const data = raw?.data as Record<string, unknown> | null | undefined;
  const payload = data?.[mutationName] as Record<string, unknown> | null | undefined;
  if (!payload || typeof payload !== "object") {
    throw new McpError(
      JsonRpcErrorCode.InternalError,
      `TTD ${mutationName} returned no payload — the operation cannot be confirmed`,
      graphqlAnswerErrorData({ response: raw })
    );
  }

  const payloadErrors = [
    ...(Array.isArray(payload.userErrors) ? payload.userErrors : []),
    ...(Array.isArray(payload.errors) ? payload.errors : []),
  ] as Array<{ field?: unknown; message?: unknown; __typename?: unknown }>;
  if (payloadErrors.length > 0) {
    const messages = payloadErrors
      .map((e) => {
        const field = Array.isArray(e.field) ? e.field.join(".") : e.field;
        const message = typeof e.message === "string" ? e.message : String(e.__typename ?? "error");
        return field ? `${String(field)}: ${message}` : message;
      })
      .join("; ");
    // TTD answered (HTTP 200) and refused with a payload error. Still `unknown`,
    // not `refused`: no TTD source says such a mutation applied nothing
    // (`graphqlAnswerErrorData`, docs/write-outcome.md).
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `TTD ${mutationName} failed: ${messages}`,
      graphqlAnswerErrorData({ errors: payloadErrors })
    );
  }

  if (mutationName === "bidListDelete") {
    const wasDeleted = (payload.data as Record<string, unknown> | null | undefined)?.wasDeleted;
    if (wasDeleted !== true) {
      throw new McpError(
        JsonRpcErrorCode.InternalError,
        `TTD bidListDelete did not confirm the deletion (wasDeleted: ${String(wasDeleted)})`,
        graphqlAnswerErrorData({ response: raw })
      );
    }
  }
}

/**
 * Next-page token for a TTD v3 paged query (`PageStartIndex` / `PageSize`).
 *
 * The total comes from `TotalFilteredCount` — the field TTD Foundations
 * (TTD Foundations §12, "TotalFilteredCount or
 * TotalUnfilteredCount") and this package's own `TtdPagedResponse` name. The
 * former `TotalCount` read appears in no TTD source; when it was absent every
 * listing silently stopped after page 1.
 *
 * The page advance uses the number of rows actually returned rather than
 * `ResultCount`, whose meaning the OpenTTD reference describes as a total
 * (Appendix, "Standard Pagination Response Fields (REST)"). When no
 * total is present (e.g. a caller sent `ExcludeTotalCounts`), a full page means
 * there may be more — at worst one extra, empty page is fetched, never a
 * silently truncated listing.
 */
export function computeNextPageToken(
  startIndex: number,
  returnedCount: number,
  pageSize: number,
  response: Record<string, unknown>
): string | undefined {
  if (returnedCount <= 0) return undefined;
  const nextStartIndex = startIndex + returnedCount;
  const total = response.TotalFilteredCount;
  if (typeof total === "number" && Number.isFinite(total)) {
    return nextStartIndex < total ? String(nextStartIndex) : undefined;
  }
  return returnedCount >= pageSize ? String(nextStartIndex) : undefined;
}

/** Parse the `generateuploadurlforvideocreative` response by its documented field names. */
export function parseVideoUploadResponse(response: Record<string, unknown>): {
  uploadUrl: string;
  contentType: string;
  uploadAttributes: Record<string, unknown>;
} {
  const { VideoUploadUrl, VideoContentType, VideoUploadAttributes } = response ?? {};
  if (
    typeof VideoUploadUrl !== "string" ||
    typeof VideoContentType !== "string" ||
    typeof VideoUploadAttributes !== "object" ||
    VideoUploadAttributes === null
  ) {
    throw new McpError(
      JsonRpcErrorCode.InternalError,
      "TTD generateuploadurlforvideocreative did not return VideoUploadUrl, VideoContentType and VideoUploadAttributes"
    );
  }
  return {
    uploadUrl: VideoUploadUrl,
    contentType: VideoContentType,
    uploadAttributes: VideoUploadAttributes as Record<string, unknown>,
  };
}

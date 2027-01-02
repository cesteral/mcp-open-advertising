// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { randomBytes } from "node:crypto";
import type { TikTokHttpClient } from "./tiktok-http-client.js";
import { consumeTikTokQuota, tiktokQuotaBucket } from "./rate-limit-keys.js";
import type { BulkCapacityBucket, DryRunValidationError, RateLimiter } from "@cesteral/shared";
import {
  type RequestContext,
  executeBulkConcurrent,
  McpError,
  JsonRpcErrorCode,
  CurrencyCache,
  pollUntilComplete,
  ReportTimeoutError,
  bulkRowOutcomeOfFailure,
  attachWriteOutcome,
  writeOutcomeUnknown,
  sanitizeOperationId,
} from "@cesteral/shared";
import type { BulkRowOutcome } from "@cesteral/shared";
import {
  buildCampaignCopyBody,
  campaignCopyErrors,
  campaignCopyOptionErrors,
  CAMPAIGN_COPY_CUTOFF_HINT,
  isCampaignCopyTaskFinished,
  type CampaignCopyCheckData,
  type CampaignCopyCreateData,
} from "./campaign-copy.js";
import {
  getEntityConfig,
  type TikTokEntityType,
} from "../../mcp-server/tools/utils/entity-mapping.js";
import {
  getSmartPlusEntityConfig,
  type SmartPlusEntityType,
} from "../../mcp-server/tools/utils/smart-plus-mapping.js";
import { createdEntityId, tiktokRowFailureOutcome } from "./write-outcome.js";
import type { Logger } from "pino";
import type {
  CreateTikTokAdGroupRequest,
  CreateTikTokAdRequest,
  CreateTikTokCampaignRequest,
  TikTokAd,
  TikTokAdAccount,
  TikTokAdGroup,
  TikTokCampaign,
  TikTokPageInfoShape,
} from "./types.js";

export type {
  CreateTikTokAdGroupRequest,
  CreateTikTokAdRequest,
  CreateTikTokCampaignRequest,
  TikTokAd,
  TikTokAdAccount,
  TikTokAdGroup,
  TikTokCampaign,
  TikTokPageInfoShape,
};

interface TikTokEntityMap {
  campaign: TikTokCampaign;
  adGroup: TikTokAdGroup;
  ad: TikTokAd;
}

// Tool inputs arrive as free-form records validated upstream; the typed
// request shapes document the common fields.
type TikTokCreateEntityInputMap = {
  campaign: CreateTikTokCampaignRequest | Record<string, unknown>;
  adGroup: CreateTikTokAdGroupRequest | Record<string, unknown>;
  ad: CreateTikTokAdRequest | Record<string, unknown>;
};

type TikTokUpdateEntityInputMap = {
  [K in TikTokEntityType]: Partial<TikTokEntityMap[K]> & Record<string, unknown>;
};

/**
 * Limiter tokens one read / one write `consume` costs (a read passes no count,
 * i.e. `consume`'s default of 1). Exported because the bulk capacity pre-check
 * (`tools/utils/bulk-capacity.ts`) projects a batch from exactly these costs —
 * a change here must move the projection with it.
 */
export const TIKTOK_READ_TOKENS = 1;
export const TIKTOK_WRITE_TOKENS = 3;

/** A row whose request TikTok answered `code: 0` without the data that confirms it. */
const ROW_NOT_CONFIRMED_MESSAGE =
  "TikTok answered code 0 without confirming this row (see its outcome); it may have been applied";

export const TIKTOK_DUPLICATE_UNSUPPORTED_MESSAGE =
  "tiktok_duplicate_entity copies campaigns only. TikTok's asynchronous copy task " +
  "(/campaign/copy/task/create/) takes a campaign id and copies it with its ad groups and ads, " +
  "and TikTok's Business API has no copy endpoint for a single ad group or ad. To duplicate an " +
  "ad group or ad, read the source with tiktok_get_entity and create a new entity with " +
  "tiktok_create_entity (set operation_status to DISABLE so the copy does not start delivering).";

/** How long `tiktok_duplicate_entity` waits for TikTok's copy task. */
export interface TikTokCopyPollOptions {
  intervalMs: number;
  maxAttempts: number;
}

/** What a finished campaign copy task reports, beside the new campaign. */
export interface TikTokCampaignCopySummary {
  taskId: string;
  taskStatus: string;
  totalAdCount: number | null;
  successAdCount: number | null;
  /** Ad-group-level problems TikTok reported; the campaign exists regardless. */
  warnings: string[];
}

export const TIKTOK_AD_PREVIEW_UNSUPPORTED_MESSAGE =
  "Ad previews are not available: TikTok's official Business API SDK defines no ad-preview " +
  "endpoint for v1.3. Inspect the ad with tiktok_get_entity (entityType 'ad') instead.";

/**
 * `ad/update/` body fields that sit at the TOP level of `AdUpdateBody`;
 * every other field of an ad update belongs to the creative.
 *
 * basis: official SDK (tiktok/tiktok-business-api-sdk @ f809c39)
 * `python_sdk/business_api_client/models/ad_update_body.py` `swagger_types`:
 * `adgroup_id` (required), `advertiser_id` (required), `creatives`
 * (list[AdupdateCreatives], required), `patch_update` (optional). There is no
 * top-level `ad_id`; `adupdate_creatives.py` carries `ad_id` per creative.
 * `ad_api.py` `ad_update`: POST /open_api/v1.3/ad/update/.
 */
const AD_UPDATE_BODY_FIELDS = new Set(["adgroup_id", "advertiser_id", "creatives", "patch_update"]);

/**
 * A fresh `request_id` for an Upgraded Smart+ create: a positive 64-bit integer
 * as a string, which is the form TikTok's `campaign/create/` and
 * `adgroup/create/` document for it.
 */
function newSmartPlusRequestId(): string {
  const id = BigInt(`0x${randomBytes(8).toString("hex")}`) & 0x7fffffffffffffffn;
  return (id === 0n ? 1n : id).toString();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Why an ad update's `data` cannot be mapped onto `AdUpdateBody` for
 * `entityId`, or none. Shared by `TikTokService.updateEntity` (which throws)
 * and the update tool's dry run (which reports), so the two agree.
 *
 * The update tools change ONE ad (`entityId`), so the body carries exactly one
 * creative, whose `ad_id` is `entityId`. Creative fields may be given at the
 * top level of `data` (`{ ad_name }`) or as `data.creatives[0]`, not both.
 */
export function adUpdateShapeErrors(
  entityId: string,
  data: Record<string, unknown>
): DryRunValidationError[] {
  const errors: DryRunValidationError[] = [];
  if (data.ad_id !== undefined && String(data.ad_id) !== entityId) {
    errors.push({
      code: "AD_ID_CONFLICT",
      message: `data.ad_id (${String(data.ad_id)}) names a different ad than entityId (${entityId}); an ad update changes the ad named by entityId.`,
      field: "data.ad_id",
    });
  }
  if (data.creatives !== undefined) {
    const creatives = data.creatives;
    if (!Array.isArray(creatives) || creatives.length !== 1 || !isPlainRecord(creatives[0])) {
      errors.push({
        code: "INVALID_AD_CREATIVES",
        message:
          "data.creatives must be an array of exactly one creative object: this tool updates one ad (entityId), and TikTok's ad/update/ body carries that ad as creatives[0].",
        field: "data.creatives",
      });
    } else {
      const creativeAdId = creatives[0].ad_id;
      if (creativeAdId !== undefined && String(creativeAdId) !== entityId) {
        errors.push({
          code: "AD_ID_CONFLICT",
          message: `data.creatives[0].ad_id (${String(creativeAdId)}) names a different ad than entityId (${entityId}).`,
          field: "data.creatives[0].ad_id",
        });
      }
      const topLevelCreativeFields = Object.keys(data).filter(
        (k) => !AD_UPDATE_BODY_FIELDS.has(k) && k !== "ad_id"
      );
      if (topLevelCreativeFields.length > 0) {
        errors.push({
          code: "AMBIGUOUS_AD_CREATIVE_FIELDS",
          message: `Creative fields were given both in data.creatives[0] and at the top level of data (${topLevelCreativeFields.join(", ")}); put them in one place.`,
          field: "data",
        });
      }
    }
  }
  if (
    data.adgroup_id !== undefined &&
    (data.adgroup_id === null || String(data.adgroup_id).length === 0)
  ) {
    errors.push({
      code: "INVALID_ADGROUP_ID",
      message: "data.adgroup_id must be the ad's ad group id, or omitted to read it from the ad.",
      field: "data.adgroup_id",
    });
  }
  return errors;
}

/**
 * Map an ad update onto TikTok's `AdUpdateBody` (see AD_UPDATE_BODY_FIELDS):
 * `{ adgroup_id, creatives: [{ ad_id: entityId, ...creative fields }] }`,
 * plus `patch_update` / `advertiser_id` when the caller set them. The HTTP
 * client adds the session's `advertiser_id`. `patch_update` is passed through
 * only when given: the SDK types it (optional bool) without saying what it
 * does, so this server does not choose a value.
 */
export function buildAdUpdateBody(
  entityId: string,
  data: Record<string, unknown>,
  adgroupId: string
): Record<string, unknown> {
  const creativeFields: Record<string, unknown> = {};
  const topLevel: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === "ad_id" || key === "adgroup_id" || key === "creatives") continue;
    if (AD_UPDATE_BODY_FIELDS.has(key)) topLevel[key] = value;
    else creativeFields[key] = value;
  }
  const given = Array.isArray(data.creatives) ? (data.creatives[0] as Record<string, unknown>) : {};
  return {
    ...topLevel,
    adgroup_id: adgroupId,
    creatives: [{ ...creativeFields, ...given, ad_id: entityId }],
  };
}

/** TikTok list response data shape */
interface TikTokListData<T> {
  list: T[];
  page_info: TikTokPageInfoShape;
}

interface TikTokAdvertiserListData {
  list?: TikTokAdAccount[];
}

/** A downloaded media file to upload (see `downloadFileToBuffer`). */
export interface MediaFile {
  buffer: Buffer;
  filename: string;
  contentType: string;
}

/**
 * TikTok Service — Generic CRUD operations for TikTok Marketing API entities,
 * plus bulk operations and entity duplication.
 *
 * Key differences from Meta:
 * - advertiser_id is always required (injected by TikTokHttpClient)
 * - Updates use POST (not PATCH), with entity ID in the body
 * - Status updates use separate /status/update/ endpoints
 * - Deletes are status updates with operation_status "DELETE" (v1.3 has no
 *   campaign/adgroup/ad /delete/ endpoint in TikTok's official SDK)
 * - Pagination is page-based (page, page_size), not cursor-based
 */
/** Why the advertisers a grant reaches cannot be listed without the app's credentials. */
export const TIKTOK_LISTING_NEEDS_APP_MESSAGE =
  "Listing the advertisers a TikTok grant reaches needs the TikTok app's id and secret " +
  "(oauth2/advertiser/get/ is scoped by the app). Send X-TikTok-App-Id and X-TikTok-App-Secret " +
  "with the Bearer token (or set TIKTOK_APP_ID and TIKTOK_APP_SECRET), or bind the session to " +
  "one advertiser with X-TikTok-Advertiser-Id.";

export class TikTokService {
  private readonly currencies = new CurrencyCache();

  constructor(
    private readonly rateLimiter: RateLimiter,
    private readonly httpClient: TikTokHttpClient,
    private readonly logger: Logger,
    private readonly apiVersion: string = "v1.3"
  ) {}

  /**
   * The bulk-capacity projection bucket for a batch this service would run.
   *
   * Every call in this service draws on the session's per-token key
   * `tiktok:token:{quotaClient}` (see `rate-limit-keys.ts`), so a batch tool
   * describes its per-item pattern as `costPerItem` (one entry per `consume`
   * an item makes, in order) and this fills in the key the calls will actually
   * hit. The projection is therefore per tenant: another tenant's traffic
   * neither fills this bucket nor refuses this batch.
   */
  bulkCapacityBucket(costPerItem: readonly number[]): BulkCapacityBucket {
    return tiktokQuotaBucket(this.httpClient, costPerItem);
  }

  // The HTTP client is deliberately not exposed: a call made on it directly
  // draws no limiter tokens. The upload tools used to reach it through a
  // `client` getter, and their POSTs and video-info polls bypassed the limiter
  // (#236); every upstream call now goes through a method here that consumes.

  // ─── Standard CRUD ──────────────────────────────────────────────

  async listEntities<T extends TikTokEntityType>(
    entityType: T,
    filters?: Record<string, unknown>,
    page = 1,
    pageSize = 10,
    context?: RequestContext
  ): Promise<{ entities: TikTokEntityMap[T][]; pageInfo: TikTokPageInfoShape }> {
    await consumeTikTokQuota(this.rateLimiter, this.httpClient);

    const config = getEntityConfig(entityType);
    const params: Record<string, string> = {
      page: String(page),
      page_size: String(pageSize),
      fields: JSON.stringify(config.defaultFields),
    };

    if (filters && Object.keys(filters).length > 0) {
      params.filtering = JSON.stringify(filters);
    }

    const result = (await this.httpClient.get(config.listPath, params, context)) as TikTokListData<
      TikTokEntityMap[T]
    >;

    return {
      entities: result?.list ?? [],
      pageInfo: result?.page_info ?? {
        page,
        page_size: pageSize,
        total_number: 0,
        total_page: 0,
      },
    };
  }

  async getEntity<T extends TikTokEntityType>(
    entityType: T,
    entityId: string,
    context?: RequestContext
  ): Promise<TikTokEntityMap[T]> {
    await consumeTikTokQuota(this.rateLimiter, this.httpClient);

    const config = getEntityConfig(entityType);
    const params: Record<string, string> = {
      page_size: "1",
      fields: JSON.stringify(config.defaultFields),
      // STATUS_ALL: without it a deleted entity drops out of an id-filtered get a
      // few minutes after deletion (seen live 2026-12-09), so it reads as "not
      // found" instead of reading back as deleted (secondary_status *_STATUS_DELETE).
      filtering: JSON.stringify({
        [config.idsField]: [entityId],
        primary_status: "STATUS_ALL",
      }),
    };

    const result = (await this.httpClient.get(config.listPath, params, context)) as TikTokListData<
      TikTokEntityMap[T]
    >;

    const list = result?.list ?? [];
    if (list.length === 0) {
      throw new McpError(
        JsonRpcErrorCode.NotFound,
        `${config.displayName} with ID ${entityId} not found`
      );
    }

    return list[0];
  }

  async createEntity<T extends TikTokEntityType>(
    entityType: T,
    data: TikTokCreateEntityInputMap[T],
    context?: RequestContext
  ): Promise<TikTokEntityMap[T]> {
    const config = getEntityConfig(entityType);

    await consumeTikTokQuota(this.rateLimiter, this.httpClient, TIKTOK_WRITE_TOKENS);

    return this.httpClient.post(
      config.createPath,
      data as unknown as Record<string, unknown>,
      context
    ) as Promise<TikTokEntityMap[T]>;
  }

  /**
   * POST `{entity}/update/`. Campaigns and ad groups carry their id at the top
   * level of the body (`campaign_id` / `adgroup_id`, CampaignUpdateBody /
   * AdgroupUpdateBody). Ads do not: `AdUpdateBody` has `adgroup_id` and
   * `creatives[]`, with `ad_id` inside the creative (see `buildAdUpdateBody`).
   *
   * An ad update needs the ad's `adgroup_id`. It is taken from `data`, else
   * from `options.adgroupId` (a caller that already read the ad), else read
   * here with one `getEntity` — one extra read token, which the bulk capacity
   * pre-check models (`tiktokBulkBuckets.bulkUpdate`).
   */
  async updateEntity<T extends TikTokEntityType>(
    entityType: T,
    entityId: string,
    data: TikTokUpdateEntityInputMap[T],
    context?: RequestContext,
    options?: { adgroupId?: string }
  ): Promise<TikTokEntityMap[T]> {
    const config = getEntityConfig(entityType);

    let body: Record<string, unknown>;
    if (entityType === "ad") {
      body = await this.adUpdateBody(entityId, data, context, options?.adgroupId);
    } else {
      // TikTok uses POST for updates, with entity ID in body. It is applied last
      // so `data` cannot redirect the update to another entity.
      body = { ...data, [config.idField]: entityId };
    }

    await consumeTikTokQuota(this.rateLimiter, this.httpClient, TIKTOK_WRITE_TOKENS);

    return this.httpClient.post(config.updatePath, body, context) as Promise<TikTokEntityMap[T]>;
  }

  private async adUpdateBody(
    entityId: string,
    data: Record<string, unknown>,
    context: RequestContext | undefined,
    knownAdgroupId: string | undefined
  ): Promise<Record<string, unknown>> {
    const errors = adUpdateShapeErrors(entityId, data);
    if (errors.length > 0) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Invalid ad update payload: ${errors.map((e) => e.message).join("; ")}`
      );
    }
    let adgroupId = data.adgroup_id !== undefined ? String(data.adgroup_id) : knownAdgroupId;
    if (!adgroupId) {
      const ad = (await this.getEntity("ad", entityId, context)) as { adgroup_id?: unknown };
      if (ad?.adgroup_id !== undefined && ad.adgroup_id !== null && String(ad.adgroup_id)) {
        adgroupId = String(ad.adgroup_id);
      }
    }
    if (!adgroupId) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Could not determine the ad group of ad ${entityId}, which TikTok's ad/update/ requires; pass it as data.adgroup_id.`
      );
    }
    return buildAdUpdateBody(entityId, data, adgroupId);
  }

  /**
   * Delete entities. TikTok's official v1.3 SDK defines no `campaign/delete/`,
   * `adgroup/delete/` or `ad/delete/` endpoint; deletion is
   * `{entity}/status/update/` with `operation_status: "DELETE"` (enum
   * StatusOptType: ENABLE/DISABLE/DELETE). Irreversible.
   */
  async deleteEntity(
    entityType: TikTokEntityType,
    entityIds: string[],
    context?: RequestContext
  ): Promise<unknown> {
    return this.updateEntityStatus(entityType, entityIds, "DELETE", context);
  }

  async updateEntityStatus(
    entityType: TikTokEntityType,
    entityIds: string[],
    operationStatus: "ENABLE" | "DISABLE" | "DELETE",
    context?: RequestContext
  ): Promise<unknown> {
    const config = getEntityConfig(entityType);

    if (!config.supportsStatusUpdate) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Entity type '${entityType}' does not support status updates. Use the regular update endpoint instead.`
      );
    }

    await consumeTikTokQuota(this.rateLimiter, this.httpClient, TIKTOK_WRITE_TOKENS);

    return this.httpClient.post(
      config.statusUpdatePath,
      {
        [config.idsField]: entityIds,
        operation_status: operationStatus,
      },
      context
    );
  }

  // ─── Upgraded Smart+ ─────────────────────────────────────────────

  /**
   * GET `/smart_plus/{campaign,adgroup,ad}/get/` filtered to one id
   * (`campaign_ids` / `adgroup_ids` / `smart_plus_ad_ids`). `fields` is omitted:
   * the endpoint documents it as optional, and the response then carries
   * TikTok's full field set for the entity.
   */
  async getSmartPlusEntity(
    entityType: SmartPlusEntityType,
    entityId: string,
    context?: RequestContext
  ): Promise<Record<string, unknown>> {
    await consumeTikTokQuota(this.rateLimiter, this.httpClient);

    const config = getSmartPlusEntityConfig(entityType);
    const result = (await this.httpClient.get(
      config.getPath,
      {
        page_size: "1",
        filtering: JSON.stringify({ [config.idsField]: [entityId] }),
      },
      context
    )) as { list?: Record<string, unknown>[] };

    const list = result?.list ?? [];
    if (list.length === 0) {
      throw new McpError(
        JsonRpcErrorCode.NotFound,
        `${config.displayName} with ID ${entityId} not found`
      );
    }
    return list[0];
  }

  /**
   * POST `/smart_plus/{campaign,adgroup,ad}/create/`.
   *
   * `campaign/create/` and `adgroup/create/` require a `request_id` — "a string
   * representation of a 64-bit integer" that is also TikTok's idempotency key
   * ("if you retry requests with the same request ID multiple times, then only
   * one will succeed"). A caller-supplied one is kept; otherwise one is made
   * here, once per call, so the HTTP client's retries of a failed POST reuse it
   * and cannot create the entity twice. `ad/create/` takes none.
   */
  async createSmartPlusEntity(
    entityType: SmartPlusEntityType,
    data: Record<string, unknown>,
    context?: RequestContext
  ): Promise<Record<string, unknown>> {
    const config = getSmartPlusEntityConfig(entityType);
    const body =
      config.requiresRequestId && data.request_id === undefined
        ? { ...data, request_id: newSmartPlusRequestId() }
        : data;

    await consumeTikTokQuota(this.rateLimiter, this.httpClient, TIKTOK_WRITE_TOKENS);

    return this.httpClient.post(config.createPath, body, context) as Promise<
      Record<string, unknown>
    >;
  }

  /**
   * POST `/smart_plus/{campaign,adgroup,ad}/update/`. The entity id rides in the
   * body (`campaign_id` / `adgroup_id` / `smart_plus_ad_id`); it is applied last
   * so `data` cannot redirect the update to another entity.
   */
  async updateSmartPlusEntity(
    entityType: SmartPlusEntityType,
    entityId: string,
    data: Record<string, unknown>,
    context?: RequestContext
  ): Promise<Record<string, unknown>> {
    const config = getSmartPlusEntityConfig(entityType);

    await consumeTikTokQuota(this.rateLimiter, this.httpClient, TIKTOK_WRITE_TOKENS);

    return this.httpClient.post(
      config.updatePath,
      { ...data, [config.idField]: entityId },
      context
    ) as Promise<Record<string, unknown>>;
  }

  /**
   * POST `/smart_plus/{campaign,adgroup,ad}/status/update/` — enable, pause or
   * delete (DELETE is irreversible). Ads take `smart_plus_ad_ids`.
   */
  async updateSmartPlusStatus(
    entityType: SmartPlusEntityType,
    entityIds: string[],
    operationStatus: "ENABLE" | "DISABLE" | "DELETE",
    context?: RequestContext
  ): Promise<unknown> {
    const config = getSmartPlusEntityConfig(entityType);

    await consumeTikTokQuota(this.rateLimiter, this.httpClient, TIKTOK_WRITE_TOKENS);

    return this.httpClient.post(
      config.statusUpdatePath,
      { [config.idsField]: entityIds, operation_status: operationStatus },
      context
    );
  }

  // ─── Advertiser Account ──────────────────────────────────────────

  /**
   * GET advertiser/info/. Per the official SDK spec (advertiser_info.yml)
   * `advertiser_ids` is a required query parameter — this endpoint returns
   * info for the advertisers you name, it does not enumerate accessible ones
   * (that is `oauth2/advertiser/get/`, which needs app_id + secret).
   */
  async listAdvertisers(
    advertiserIds: string[],
    context?: RequestContext
  ): Promise<TikTokAdvertiserListData> {
    await consumeTikTokQuota(this.rateLimiter, this.httpClient);

    return this.httpClient.get(
      `/open_api/${this.apiVersion}/advertiser/info/`,
      { advertiser_ids: JSON.stringify(advertiserIds) },
      context
    ) as Promise<TikTokAdvertiserListData>;
  }

  /**
   * The advertisers the session's token is authorized for
   * (`GET oauth2/advertiser/get/`). TikTok scopes it by the app, not an
   * advertiser: it takes `app_id` and `secret` as query params beside the
   * `Access-Token` header, so it needs the session's app credentials and names
   * no advertiser. One call answers the whole list; it has no paging.
   */
  async listAuthorizedAdvertisers(context?: RequestContext): Promise<TikTokAdvertiserListData> {
    const app = this.httpClient.appCredentials;
    if (!app) {
      throw new McpError(JsonRpcErrorCode.InvalidRequest, TIKTOK_LISTING_NEEDS_APP_MESSAGE);
    }
    await consumeTikTokQuota(this.rateLimiter, this.httpClient);

    return this.httpClient.getUnscoped(
      `/open_api/${this.apiVersion}/oauth2/advertiser/get/`,
      { app_id: app.appId, secret: app.appSecret },
      context
    ) as Promise<TikTokAdvertiserListData>;
  }

  /** The session's advertiser id: the `accountId` of a snapshot whose entity names none. */
  get advertiserId(): string {
    return this.httpClient.advertiserId;
  }

  /**
   * The session advertiser's ISO 4217 currency (`advertiser/info/`), read once
   * per session. Every budget this connector returns is in it.
   */
  getAccountCurrency(context?: RequestContext): Promise<string> {
    const advertiserId = this.httpClient.advertiserId;
    return this.currencies.get(advertiserId, async () => {
      const data = await this.listAdvertisers([advertiserId], context);
      return (data?.list?.[0] as { currency?: unknown } | undefined)?.currency;
    });
  }

  // ─── Duplicate ──────────────────────────────────────────────────

  /**
   * Copy a campaign with TikTok's asynchronous copy task.
   * `POST campaign/copy/task/create/` returns a `task_id`; `GET
   * campaign/copy/task/check/` is then polled (bounded by `poll`) until
   * `task_status` is `SUCCESS` or `FAILURE`.
   *
   * The copy is created `operation_status: "DISABLE"` (sent explicitly). The
   * new campaign is then read back; were it not disabled (TikTok did not honour
   * the request) it is disabled before this returns.
   *
   * Only campaigns can be copied: TikTok has no copy endpoint for an ad group
   * or ad, so those refuse without a request.
   *
   * basis: see `campaign-copy.ts` for the cited TikTok docs.
   */
  async duplicateEntity(
    entityType: TikTokEntityType,
    entityId: string,
    options: Record<string, unknown> | undefined,
    context: RequestContext | undefined,
    poll: TikTokCopyPollOptions
  ): Promise<{ campaign: Record<string, unknown>; copy: TikTokCampaignCopySummary }> {
    if (entityType !== "campaign") {
      this.logger.debug({ entityType }, "Duplicate refused: TikTok copies campaigns only");
      throw new McpError(JsonRpcErrorCode.InvalidRequest, TIKTOK_DUPLICATE_UNSUPPORTED_MESSAGE);
    }
    const optionErrors = campaignCopyOptionErrors(options);
    if (optionErrors.length > 0) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Invalid copy options: ${optionErrors.map((e) => e.message).join("; ")}`
      );
    }

    await consumeTikTokQuota(this.rateLimiter, this.httpClient, TIKTOK_WRITE_TOKENS);
    const created = (await this.httpClient.post(
      `/open_api/${this.apiVersion}/campaign/copy/task/create/`,
      buildCampaignCopyBody(entityId, options, newSmartPlusRequestId()),
      context
    )) as CampaignCopyCreateData | undefined;

    // No task id when any ad group could not be set up: nothing was copied.
    const taskId = created?.task_id;
    if (!taskId) {
      const errors = (created?.adgroup_error_list ?? [])
        .map((e) => `ad group ${e.adgroup_id ?? "?"}: ${e.error_message ?? "unknown error"}`)
        .join("; ");
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `TikTok did not start the campaign copy task (no task_id), so nothing was copied${errors ? `: ${errors}` : "."}`
      );
    }

    // From here the copy task exists at TikTok. Whatever fails next (a check
    // that errors, a task that fails or does not finish, the read-back) does not
    // show the copy did not happen, whatever status the failing request got, so
    // the write outcome is `unknown`, never a refusal drawn from the check's own
    // 4xx. The task id names it.
    try {
      let finished: CampaignCopyCheckData;
      try {
        finished = await pollUntilComplete<CampaignCopyCheckData>({
          fetchStatus: async () => {
            await consumeTikTokQuota(this.rateLimiter, this.httpClient, TIKTOK_READ_TOKENS);
            return ((await this.httpClient.get(
              `/open_api/${this.apiVersion}/campaign/copy/task/check/`,
              { task_id: taskId },
              context
            )) ?? {}) as CampaignCopyCheckData;
          },
          isComplete: isCampaignCopyTaskFinished,
          initialDelayMs: poll.intervalMs,
          maxDelayMs: poll.intervalMs,
          maxAttempts: poll.maxAttempts,
          backoffFactor: 1,
        });
      } catch (error) {
        if (error instanceof ReportTimeoutError) {
          // The task keeps running at TikTok: a copy may still appear.
          throw new McpError(
            JsonRpcErrorCode.Timeout,
            `TikTok's campaign copy task ${taskId} had not finished when polling stopped (${
              error.data?.reason === "deadline_after_dispatch"
                ? "the call's time budget ran out"
                : `after ${poll.maxAttempts} checks`
            }). ` +
              "The copy may still complete (it is created disabled): look for a new campaign with " +
              "tiktok_list_entities before copying again, or a duplicate will result.",
            { taskId }
          );
        }
        throw error;
      }

      const { campaign: campaignErrors, adGroups: warnings } = campaignCopyErrors(finished);
      const newCampaignId = finished.task_result?.campaign_id;
      if (finished.task_status === "FAILURE" || campaignErrors.length > 0 || !newCampaignId) {
        throw new McpError(
          JsonRpcErrorCode.InternalError,
          `TikTok's campaign copy task ${taskId} failed${
            campaignErrors.length > 0 ? `: ${campaignErrors.join("; ")}` : "."
          }${
            newCampaignId
              ? ` TikTok names campaign ${newCampaignId} in the result: check it with tiktok_get_entity before retrying.`
              : ""
          } ${CAMPAIGN_COPY_CUTOFF_HINT}`,
          { taskId, ...(newCampaignId ? { campaignId: newCampaignId } : {}) }
        );
      }

      const campaign = await this.ensureCopyDisabled(newCampaignId, context);
      return {
        campaign,
        copy: {
          taskId,
          taskStatus: String(finished.task_status),
          totalAdCount: finished.task_info?.total_ad_count ?? null,
          successAdCount: finished.task_info?.success_ad_count ?? null,
          warnings,
        },
      };
    } catch (error) {
      throw attachWriteOutcome(
        error,
        writeOutcomeUnknown(
          `TikTok accepted copy task ${taskId}, but the copy's result is not confirmed: the campaign may exist`,
          sanitizeOperationId(taskId)
        )
      );
    }
  }

  /**
   * Read the copy back and make sure it is not delivering. The request already
   * said DISABLE; this is the check that it was honoured, and the fix if not.
   * A read that fails leaves the copy as TikTok reported it (id and name only).
   */
  private async ensureCopyDisabled(
    campaignId: string,
    context: RequestContext | undefined
  ): Promise<Record<string, unknown>> {
    const isDisabled = (c: Record<string, unknown>) =>
      typeof c.operation_status === "string" ? c.operation_status === "DISABLE" : undefined;
    let campaign: Record<string, unknown>;
    try {
      campaign = (await this.getEntity("campaign", campaignId, context)) as unknown as Record<
        string,
        unknown
      >;
    } catch (error) {
      this.logger.warn({ campaignId, err: error }, "Copied campaign could not be read back");
      return { campaign_id: campaignId };
    }
    if (isDisabled(campaign) === false) {
      await this.updateEntityStatus("campaign", [campaignId], "DISABLE", context);
      campaign = (await this.getEntity("campaign", campaignId, context)) as unknown as Record<
        string,
        unknown
      >;
    }
    return campaign;
  }

  // ─── Bid Adjustment ─────────────────────────────────────────────

  async adjustBids(
    adjustments: Array<{ adGroupId: string; bidPrice: number }>,
    context?: RequestContext
  ): Promise<{
    results: Array<{
      adGroupId: string;
      success: boolean;
      previousBid?: number;
      newBid?: number;
      error?: string;
      outcome: BulkRowOutcome;
    }>;
  }> {
    const results: Array<{
      adGroupId: string;
      success: boolean;
      previousBid?: number;
      newBid?: number;
      error?: string;
      outcome: BulkRowOutcome;
    }> = [];

    for (const adjustment of adjustments) {
      // The read of the current bid sends no write: a failed read is a refusal
      // (nothing was sent). A failed update is classified like any other write.
      let previousBid: number | undefined;
      try {
        const entity = await this.getEntity("adGroup", adjustment.adGroupId, context);
        previousBid = entity.bid_price;
      } catch (error) {
        results.push({
          adGroupId: adjustment.adGroupId,
          success: false,
          error: error instanceof Error ? error.message : String(error),
          outcome: bulkRowOutcomeOfFailure(error, { dispatched: false }),
        });
        continue;
      }

      try {
        const updated = await this.updateEntity(
          "adGroup",
          adjustment.adGroupId,
          {
            bid_price: adjustment.bidPrice,
          },
          context
        );
        if (typeof updated !== "object" || updated === null) {
          results.push({
            adGroupId: adjustment.adGroupId,
            success: false,
            previousBid,
            error: ROW_NOT_CONFIRMED_MESSAGE,
            outcome: "unknown",
          });
          continue;
        }
        results.push({
          adGroupId: adjustment.adGroupId,
          success: true,
          previousBid,
          newBid: adjustment.bidPrice,
          outcome: "applied",
        });
      } catch (error) {
        results.push({
          adGroupId: adjustment.adGroupId,
          success: false,
          error: error instanceof Error ? error.message : String(error),
          outcome: tiktokRowFailureOutcome(error),
        });
      }
    }

    return { results };
  }

  // ─── Bulk Operations ────────────────────────────────────────────

  async bulkCreateEntities<T extends TikTokEntityType>(
    entityType: T,
    items: TikTokCreateEntityInputMap[T][],
    context?: RequestContext
  ): Promise<{
    results: Array<{
      success: boolean;
      entity?: TikTokEntityMap[T];
      error?: string;
      outcome: BulkRowOutcome;
    }>;
  }> {
    const results = await executeBulkConcurrent(
      items,
      async (data) => {
        return this.createEntity(entityType, data, context);
      },
      { logger: this.logger, classifyFailure: tiktokRowFailureOutcome }
    );
    return {
      results: results.map((r) =>
        // `code: 0` that names no created id does not show the row was created.
        r.success && createdEntityId(r.entity) === undefined
          ? {
              success: false,
              entity: r.entity,
              error: ROW_NOT_CONFIRMED_MESSAGE,
              outcome: "unknown" as const,
            }
          : {
              ...r,
              outcome: r.outcome ?? (r.success ? ("applied" as const) : ("unknown" as const)),
            }
      ),
    };
  }

  async bulkUpdateEntities<T extends TikTokEntityType>(
    entityType: T,
    items: Array<{ entityId: string; data: TikTokUpdateEntityInputMap[T] }>,
    context?: RequestContext
  ): Promise<{
    results: Array<{
      entityId: string;
      success: boolean;
      error?: string;
      outcome: BulkRowOutcome;
    }>;
  }> {
    const bulkResults = await executeBulkConcurrent(
      items,
      async (item) => {
        return this.updateEntity(entityType, item.entityId, item.data, context);
      },
      { logger: this.logger, classifyFailure: tiktokRowFailureOutcome }
    );

    return {
      results: bulkResults.map((r, i) =>
        r.success && (typeof r.entity !== "object" || r.entity === null)
          ? {
              entityId: items[i].entityId,
              success: false,
              error: ROW_NOT_CONFIRMED_MESSAGE,
              outcome: "unknown" as const,
            }
          : {
              entityId: items[i].entityId,
              success: r.success,
              error: r.error,
              outcome: r.outcome ?? (r.success ? ("applied" as const) : ("unknown" as const)),
            }
      ),
    };
  }

  async bulkUpdateStatus(
    entityType: TikTokEntityType,
    entityIds: string[],
    operationStatus: "ENABLE" | "DISABLE" | "DELETE",
    context?: RequestContext
  ): Promise<{
    results: Array<{
      entityId: string;
      success: boolean;
      error?: string;
      outcome: BulkRowOutcome;
    }>;
  }> {
    this.logger.debug(
      { entityType, count: entityIds.length, operationStatus },
      "Bulk status update"
    );

    try {
      const answer = await this.updateEntityStatus(entityType, entityIds, operationStatus, context);
      // `code: 0` with a data object is TikTok's confirmation of the whole batch.
      if (typeof answer !== "object" || answer === null) {
        return {
          results: entityIds.map((entityId) => ({
            entityId,
            success: false,
            error: ROW_NOT_CONFIRMED_MESSAGE,
            outcome: "unknown" as const,
          })),
        };
      }
      return {
        results: entityIds.map((entityId) => ({
          entityId,
          success: true,
          outcome: "applied" as const,
        })),
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      // One request carries the whole batch, so every row shares its outcome.
      const outcome = tiktokRowFailureOutcome(error);
      return {
        results: entityIds.map((entityId) => ({
          entityId,
          success: false,
          error: errorMessage,
          outcome,
        })),
      };
    }
  }

  // ─── Targeting ───────────────────────────────────────────────────

  async searchTargeting(
    criteria: Record<string, unknown>,
    context?: RequestContext
  ): Promise<unknown> {
    await consumeTikTokQuota(this.rateLimiter, this.httpClient);

    return this.httpClient.post(
      `/open_api/${this.apiVersion}/tool/targeting/search/`,
      criteria,
      context,
      // A targeting search reads; it writes nothing.
      { readOnly: true }
    );
  }

  async getTargetingOptions(
    optionType: string,
    params: Record<string, unknown>,
    context?: RequestContext
  ): Promise<unknown> {
    await consumeTikTokQuota(this.rateLimiter, this.httpClient);

    switch (optionType) {
      case "ACTION_CATEGORY":
        return this.httpClient.get(
          `/open_api/${this.apiVersion}/tool/action_category/`,
          this.stringifyParams(params),
          context
        );
      case "CARRIER":
        return this.httpClient.get(
          `/open_api/${this.apiVersion}/tool/carrier/`,
          this.stringifyParams(params),
          context
        );
      case "DEVICE_MODEL":
        return this.httpClient.get(
          `/open_api/${this.apiVersion}/tool/device_model/`,
          this.stringifyParams(params),
          context
        );
      case "INTEREST_CATEGORY":
        return this.httpClient.get(
          `/open_api/${this.apiVersion}/tool/interest_category/`,
          this.stringifyParams(params),
          context
        );
      case "INTEREST_KEYWORD":
        return this.httpClient.get(
          `/open_api/${this.apiVersion}/tool/interest_keyword/recommend/`,
          this.stringifyParams(params),
          context
        );
      case "LANGUAGE":
        return this.httpClient.get(
          `/open_api/${this.apiVersion}/tool/language/`,
          this.stringifyParams(params),
          context
        );
      case "LOCATION":
        return this.httpClient.get(
          `/open_api/${this.apiVersion}/tool/region/`,
          this.stringifyParams(params),
          context
        );
      case "LOCATION_INFO":
        // Ids to name, type and country: basis
        // business-api.tiktok.com/portal/docs/obtain-details-about-location-targeting-tags-by-id/v1.3
        return this.httpClient.post(
          `/open_api/${this.apiVersion}/tool/targeting/info/`,
          { ...params, scene: "GEO" },
          context,
          // A lookup by id; it writes nothing.
          { readOnly: true }
        );
      case "ISP":
        return this.httpClient.get(
          `/open_api/${this.apiVersion}/tool/targeting/list/`,
          this.stringifyParams(params),
          context
        );
      default:
        throw new McpError(
          JsonRpcErrorCode.InvalidParams,
          `Unsupported targeting option type: ${optionType}`
        );
    }
  }

  // ─── Media Uploads ──────────────────────────────────────────────

  /**
   * `POST file/image/ad/upload/` (multipart). One write's worth of tokens
   * (TIKTOK_WRITE_TOKENS) from the session's bucket, like every other write:
   * the upload used to go straight to the HTTP client and draw nothing (#236).
   *
   * basis: official SDK (tiktok/tiktok-business-api-sdk @ f809c39)
   * `python_sdk/business_api_client/api/file_api.py` `ad_image_upload` — POST
   * `/open_api/v1.3/file/image/ad/upload/`, multipart/form-data, file part
   * `image_file`.
   */
  async uploadImage(
    fields: Record<string, string>,
    file: MediaFile,
    context?: RequestContext
  ): Promise<unknown> {
    await consumeTikTokQuota(this.rateLimiter, this.httpClient, TIKTOK_WRITE_TOKENS);
    return this.httpClient.postMultipart(
      this.httpClient.versionedPath("file/image/ad/upload/"),
      fields,
      "image_file",
      file.buffer,
      file.filename,
      file.contentType,
      context
    );
  }

  /**
   * `POST file/video/ad/upload/` (multipart), TIKTOK_WRITE_TOKENS.
   *
   * basis: `file_api.py` `ad_video_upload` — POST
   * `/open_api/v1.3/file/video/ad/upload/`, multipart/form-data, file part
   * `video_file`.
   */
  async uploadVideo(
    fields: Record<string, string>,
    file: MediaFile,
    context?: RequestContext
  ): Promise<unknown> {
    await consumeTikTokQuota(this.rateLimiter, this.httpClient, TIKTOK_WRITE_TOKENS);
    return this.httpClient.postMultipart(
      this.httpClient.versionedPath("file/video/ad/upload/"),
      fields,
      "video_file",
      file.buffer,
      file.filename,
      file.contentType,
      context
    );
  }

  /**
   * `GET file/video/ad/info/` — one read (TIKTOK_READ_TOKENS) per call, so
   * every poll of an upload's processing status is counted.
   *
   * basis: `file_api.py` `ad_video_info` — GET
   * `/open_api/v1.3/file/video/ad/info/`, query `advertiser_id`, `video_ids`
   * (collection 'multi', which `api_client.py` encodes as `json.dumps(list)`).
   */
  async getVideoInfo(videoIds: string[], context?: RequestContext): Promise<unknown> {
    await consumeTikTokQuota(this.rateLimiter, this.httpClient);
    return this.httpClient.get(
      this.httpClient.versionedPath("file/video/ad/info/"),
      { video_ids: JSON.stringify(videoIds) },
      context
    );
  }

  /**
   * The videos or images of the ad account's asset library, one page.
   *
   * basis: business-api.tiktok.com/portal/docs/search-for-videos/v1.3 and
   * /search-for-images/v1.3, read 2027-01-02 — GET
   * `/open_api/v1.3/file/{video,image}/ad/search/`, query `advertiser_id`, `filtering`
   * (a JSON object, `video_ids` / `image_ids` max 100), `page`, `page_size` (1-100).
   */
  async searchAssets(
    kind: "video" | "image",
    ids: string[] | undefined,
    page: number,
    pageSize: number,
    context?: RequestContext
  ): Promise<{ assets: Record<string, unknown>[]; pageInfo: TikTokPageInfoShape }> {
    await consumeTikTokQuota(this.rateLimiter, this.httpClient);
    const result = (await this.httpClient.get(
      this.httpClient.versionedPath(`file/${kind}/ad/search/`),
      {
        page: String(page),
        page_size: String(pageSize),
        ...(ids?.length ? { filtering: JSON.stringify({ [`${kind}_ids`]: ids }) } : {}),
      },
      context
    )) as TikTokListData<Record<string, unknown>>;
    return {
      assets: result?.list ?? [],
      pageInfo: result?.page_info ?? { page, page_size: pageSize, total_number: 0, total_page: 0 },
    };
  }

  // ─── Audience Estimate ──────────────────────────────────────────

  /**
   * Audience size estimate. TikTok's own spec text names the endpoint
   * `/ad/audience_size/estimate/` (tool_targeting_list.yml and
   * tool_targeting_search.yml in the official SDK: "pass the returned ISP IDs
   * to isp_ids when calling /adgroup/create/, /adgroup/update/ or
   * /ad/audience_size/estimate/"). The previous `audience/estimate/` path
   * appears nowhere in the SDK. The SDK carries no request schema for this
   * endpoint, so the method and body shape are unchanged (unverified).
   */
  async getAudienceEstimate(
    targetingConfig: Record<string, unknown>,
    context?: RequestContext
  ): Promise<unknown> {
    await consumeTikTokQuota(this.rateLimiter, this.httpClient);

    return this.httpClient.post(
      `/open_api/${this.apiVersion}/ad/audience_size/estimate/`,
      targetingConfig,
      context,
      // An audience size estimate; it writes nothing.
      { readOnly: true }
    );
  }

  // ─── Ad Previews ────────────────────────────────────────────────

  /**
   * TikTok's official v1.3 SDK defines no ad-preview endpoint (the `ad/preview/`
   * path this used to GET is not in it), so previews are refused rather than
   * sent to a path that is not part of the API.
   */
  async getAdPreviews(
    _adId: string,
    _adFormat?: string,
    _context?: RequestContext
  ): Promise<never> {
    throw new McpError(JsonRpcErrorCode.InvalidRequest, TIKTOK_AD_PREVIEW_UNSUPPORTED_MESSAGE);
  }

  // ─── Internal Helpers ───────────────────────────────────────────

  private stringifyParams(params: Record<string, unknown>): Record<string, string> {
    return Object.fromEntries(
      Object.entries(params)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)])
    );
  }
}

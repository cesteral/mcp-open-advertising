// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { AmazonDspHttpClient } from "./amazon-dsp-http-client.js";
import type { RateLimiter } from "@cesteral/shared";
import {
  type RequestContext,
  executeBulkConcurrent,
  fetchWithTimeout,
  McpError,
  JsonRpcErrorCode,
  readErrorBody,
  buildReadChangedValues,
} from "@cesteral/shared";
import {
  getCanonicalEntityType,
  getEntityContract,
  type AmazonDspEntityType,
} from "../../mcp-server/tools/utils/entity-mapping.js";
import { unifiedEntityPath, type AmazonDspEntityContract } from "./amazon-dsp-api-contract.js";
import {
  AMAZON_ADS_PROFILES_PATH,
  AMAZON_ADS_V1_ADVERTISER_ACCOUNTS_QUERY_PATH,
  AMAZON_ADS_V1_HEADERS,
} from "./amazon-dsp-v1-api-contract.js";
import {
  buildDuplicatePayload,
  buildQueryBody,
  translateCreatePayload,
  translateUpdatePayload,
  type UnifiedPayloadIssue,
} from "./unified-payload.js";
import {
  AMAZON_ITEM_ERROR_CODE_KEY,
  AMAZON_ITEM_ERROR_CODES_KEY,
  AMAZON_MULTI_STATUS_KEY,
  outcomeOfRowError,
  runOutcomeRow,
} from "./write-outcome.js";
import type { BulkRowOutcome, ChangedValue } from "@cesteral/shared";
import type {
  WriteHooks,
  AmazonAdsProfile,
  AmazonDspAdvertiserAccount,
  AmazonDspAdvertiserAccountPage,
  AmazonDspApiError,
  AmazonDspUnifiedEntity,
  AmazonDspUnifiedErrorIndex,
  AmazonDspUnifiedPage,
} from "./types.js";

export type {
  AmazonDspAdvertiserAccount,
  AmazonDspAdvertiserAccountPage,
  AmazonDspApiError,
  AmazonDspUnifiedEntity,
  AmazonDspUnifiedPage,
};

/** `POST /dsp/v1/advertisedProductCategories/list` (see `listProductCategories`). */
export const AMAZON_DSP_PRODUCT_CATEGORIES_PATH = "/dsp/v1/advertisedProductCategories/list";

export interface AmazonDspProductCategory {
  id: string;
  name?: string;
  /** Absent on a top-level category. */
  parentId?: string | null;
}

export interface AmazonDspProductCategoryPage {
  categories: AmazonDspProductCategory[];
  nextToken?: string;
}

/**
 * Parse the `/assets/upload` response into the presigned upload URL. Amazon's
 * exact field casing is not confirmable from the auth-walled reference, so the
 * URL is the first field whose value is an http(s) string. Throws if none.
 */
export function extractAssetUploadUrl(response: Record<string, unknown>): string {
  for (const value of Object.values(response ?? {})) {
    if (typeof value === "string" && /^https?:\/\//i.test(value)) {
      return value;
    }
  }
  throw new McpError(
    JsonRpcErrorCode.InternalError,
    "Amazon did not return an upload URL from /assets/upload"
  );
}

/** Pages {@link AmazonDspService.getEntitiesByIds} follows before it gives up. */
const MAX_ID_QUERY_PAGES = 5;

function throwIssues(op: string, issues: UnifiedPayloadIssue[]): void {
  if (issues.length === 0) return;
  throw new McpError(
    JsonRpcErrorCode.InvalidParams,
    `Invalid ${op} payload: ${issues.map((i) => i.message).join("; ")}`,
    { issues }
  );
}

function unsupported(reason: string | undefined, what: string): void {
  if (reason) {
    throw new McpError(JsonRpcErrorCode.InvalidParams, `${what} is not supported: ${reason}`);
  }
}

/**
 * Unwrap a single-item 207 multi-status (`DSP<Entity>MultiStatusResponse`):
 * `success[].<itemKey>` on success, `error[].errors[]` surfaced as
 * `InvalidParams` with Amazon's codes and field locations.
 */
export function unwrapSingleMultiStatus(
  raw: unknown,
  contract: AmazonDspEntityContract,
  op: string
): AmazonDspUnifiedEntity {
  const r = (raw ?? {}) as {
    success?: Array<Record<string, unknown>>;
    error?: AmazonDspUnifiedErrorIndex[];
  };
  const success = Array.isArray(r.success) ? r.success : [];
  const errors = Array.isArray(r.error) ? r.error : [];
  // The request carried one item, so the entry that confirms it is the one at
  // index 0 (or one that states no index): an entry naming another index is
  // not this item's.
  const hit = success.find((s) => s?.index === 0 || s?.index === undefined);
  const item = hit?.[contract.unified.itemKey];
  if (errors.length === 0 && item && typeof item === "object") {
    return item as AmazonDspUnifiedEntity;
  }
  if (errors.length > 0 && !item) {
    const entries = errors.flatMap((e) => (Array.isArray(e?.errors) ? e.errors : []));
    const detail = entries
      .map(
        (e) =>
          `[${e.code ?? "ERROR"}] ${e.message ?? "rejected"}${e.fieldLocation ? ` (at ${e.fieldLocation})` : ""}`
      )
      .join("; ");
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Amazon DSP rejected the ${op} ${contract.displayName.toLowerCase()} request: ${detail || "no error detail"}`,
      {
        error: errors,
        // A 207 whose only entry for the item is an error: Amazon refused it
        // (write-outcome.ts reads this as `refused` with Amazon's code).
        httpStatus: 207,
        [AMAZON_ITEM_ERROR_CODE_KEY]: entries.find((e) => typeof e?.code === "string")?.code,
        [AMAZON_ITEM_ERROR_CODES_KEY]: entries
          .map((e) => e?.code)
          .filter((c): c is string => typeof c === "string"),
        [AMAZON_MULTI_STATUS_KEY]: "item_error",
      }
    );
  }
  throw new McpError(
    JsonRpcErrorCode.InternalError,
    `Amazon DSP returned an unexpected multi-status shape for a single-item ${op} (success=${success.length}, error=${errors.length})`,
    { raw, [AMAZON_MULTI_STATUS_KEY]: "unexpected_shape" }
  );
}

/**
 * AmazonDspService — entity CRUD over the Amazon Ads **Unified API**
 * (`/adsApi/v1/*`, #234) and the advertiser-account listing, plus the legacy
 * calls that have no Unified equivalent (ad preview, order/line-item archive).
 *
 * Unified patterns (basis: amzn/ads-advanced-tools-docs @ e25aace0,
 * unified-api-dsp.json; see amazon-dsp-api-contract.ts):
 * - Every call is `POST /adsApi/v1/{create|update|query|delete}/{resource}`
 *   with `Amazon-Ads-AccountId: <accountId>` and `Amazon-Ads-ClientId`.
 * - Writes are batch-shaped (`{ campaigns: [...] }`); this service sends one
 *   item per request and unwraps the 207 multi-status.
 * - Reads are `query/*` with `{ include: [...] }` filters and `nextToken`
 *   pagination.
 */
export class AmazonDspService {
  constructor(
    private readonly rateLimiter: RateLimiter,
    private readonly httpClient: AmazonDspHttpClient
  ) {}

  /** Expose the underlying HTTP client for direct use. */
  get client(): AmazonDspHttpClient {
    return this.httpClient;
  }

  /** POST a Unified entity operation with the account header. */
  private async unifiedPost(
    path: string,
    body: Record<string, unknown>,
    accountId: string,
    context?: RequestContext,
    retry?: { readOnly?: boolean }
  ): Promise<unknown> {
    const headers = { [AMAZON_ADS_V1_HEADERS.accountId]: accountId };
    return retry
      ? this.httpClient.post(path, body, context, "application/json", undefined, headers, retry)
      : this.httpClient.post(path, body, context, "application/json", undefined, headers);
  }

  // ─── Creative Asset Library Upload ──────────────────────────────
  //
  // Amazon's Creative Asset Library is the media-upload surface behind DSP
  // video creatives (a DSP video creative references an assetId from the
  // library). The documented three-step flow (Amazon Ads Creative Assets
  // OpenAPI, creative-asset-library-openapi.yaml):
  //   1. POST /assets/upload  { fileName }            → presigned upload URL (15-min TTL)
  //   2. PUT the raw bytes to that URL
  //   3. POST /assets/register { url, name, assetType, ... } → registered assetId
  //
  // VERIFICATION NOTE: /assets/* is the same Amazon Ads API host + Bearer/Scope
  // auth the legacy DSP endpoints use, so the existing httpClient carries it.
  // The step-1 response field holding the upload URL is parsed defensively
  // (`extractAssetUploadUrl`) because Amazon's exact casing is not confirmable
  // from the auth-walled reference; `assetType: "VIDEO"` and the DSP program
  // context are supplied by the caller in `registerFields`.

  /**
   * Upload a media asset to the Creative Asset Library and register it.
   * `registerFields` carries `name`, `assetType` (e.g. "VIDEO"), and any
   * optional metadata (asinList, tags, registrationContext, …).
   * Returns the raw registered-asset response (which carries the assetId).
   */
  async uploadCreativeAsset(
    accountId: string,
    fileName: string,
    buffer: Buffer,
    contentType: string,
    registerFields: Record<string, unknown>,
    context?: RequestContext
  ): Promise<{ uploadUrl: string; asset: Record<string, unknown> }> {
    await this.rateLimiter.consume("amazon_dsp:write", 3);
    // Without it the asset is scoped to the manager account, not the advertiser.
    const accountHeaders = { "Amazon-Ads-AccountId": accountId };

    // Step 1 — register an upload location.
    const uploadResponse = (await this.httpClient.post(
      "/assets/upload",
      { fileName },
      context,
      undefined,
      undefined,
      accountHeaders
    )) as Record<string, unknown>;
    const uploadUrl = extractAssetUploadUrl(uploadResponse);

    // Step 2 — PUT bytes to the presigned URL. No Amazon auth headers: presigned
    // storage URLs are self-signed and reject extra Authorization headers.
    const putResponse = await fetchWithTimeout(uploadUrl, 300_000, context, {
      method: "PUT",
      body: buffer,
      headers: { "Content-Type": contentType },
    });
    if (!putResponse.ok) {
      const errBody = await readErrorBody(putResponse);
      throw new McpError(
        JsonRpcErrorCode.InternalError,
        `Amazon asset upload failed: PUT to presigned URL returned HTTP ${putResponse.status}. ${errBody.substring(0, 200)}`
      );
    }

    // Step 3 — register the uploaded asset in the library.
    const asset = (await this.httpClient.post(
      "/assets/register",
      { url: uploadUrl, ...registerFields },
      context,
      undefined,
      undefined,
      accountHeaders
    )) as Record<string, unknown>;

    return { uploadUrl, asset };
  }

  // ─── Unified entity reads ───────────────────────────────────────

  /**
   * One page of `POST /adsApi/v1/query/{resource}` (DSPQuery<Entity>).
   * `filters` keys are mapped by the contract's `filterKeys` (legacy names
   * accepted); values may be comma-separated.
   */
  async listEntities(
    entityType: AmazonDspEntityType,
    accountId: string,
    params: { filters?: Record<string, string>; maxResults?: number; nextToken?: string } = {},
    context?: RequestContext
  ): Promise<AmazonDspUnifiedPage> {
    const contract = getEntityContract(entityType);
    const { item: body, issues } = buildQueryBody(
      getCanonicalEntityType(entityType),
      params,
      accountId
    );
    throwIssues("query", issues);

    await this.rateLimiter.consume("amazon_dsp:read");
    const result = (await this.unifiedPost(
      unifiedEntityPath("query", contract.unified.resource),
      body,
      accountId,
      context,
      // A query reads; it writes nothing.
      { readOnly: true }
    )) as Record<string, unknown> | undefined;

    const entities = Array.isArray(result?.[contract.unified.resource])
      ? (result![contract.unified.resource] as AmazonDspUnifiedEntity[])
      : [];
    const nextToken =
      typeof result?.nextToken === "string" && result.nextToken !== ""
        ? result.nextToken
        : undefined;
    return { entities, nextToken };
  }

  /**
   * Read one entity: `query/{resource}` with `{idFilter}: { include: [id] }`.
   * Targets are refused — `DSPQueryTargetRequest` has no targetId filter.
   */
  async getEntity(
    entityType: AmazonDspEntityType,
    accountId: string,
    entityId: string,
    context?: RequestContext
  ): Promise<AmazonDspUnifiedEntity> {
    const contract = getEntityContract(entityType);
    unsupported(contract.getUnsupportedReason, `Reading a single ${entityType} by ID`);
    const { item: body, issues } = buildQueryBody(
      getCanonicalEntityType(entityType),
      { ids: [entityId], maxResults: 1 },
      accountId
    );
    throwIssues("query", issues);
    await this.rateLimiter.consume("amazon_dsp:read");
    const result = (await this.unifiedPost(
      unifiedEntityPath("query", contract.unified.resource),
      body,
      accountId,
      context,
      // A query reads; it writes nothing.
      { readOnly: true }
    )) as Record<string, unknown> | undefined;
    const list = Array.isArray(result?.[contract.unified.resource])
      ? (result![contract.unified.resource] as AmazonDspUnifiedEntity[])
      : [];
    const found = list.find((e) => String(e?.[contract.unified.idField]) === entityId);
    if (!found) {
      throw new McpError(
        JsonRpcErrorCode.NotFound,
        `Amazon DSP ${entityType} ${entityId} was not found in account ${accountId} (Unified query ${contract.unified.resource} returned no match)`
      );
    }
    return found;
  }

  /**
   * The current entities of many ids in one `query/{resource}`, keyed by id: the
   * read behind a bulk dry run's `projectedRows` (#514). At most
   * `unified.maxResults` ids. A page may be short or empty and still carry a
   * `nextToken`, so the query is followed until every id is found or the pages
   * end; only then is an id absent from the map one Amazon does not return.
   */
  async getEntitiesByIds(
    entityType: AmazonDspEntityType,
    accountId: string,
    entityIds: string[],
    context?: RequestContext
  ): Promise<Map<string, AmazonDspUnifiedEntity>> {
    const contract = getEntityContract(entityType);
    const { resource, idField } = contract.unified;
    unsupported(contract.getUnsupportedReason, `Reading a ${entityType} by ID`);
    const found = new Map<string, AmazonDspUnifiedEntity>();
    let nextToken: string | undefined;
    for (let page = 0; page < MAX_ID_QUERY_PAGES; page++) {
      const { item: body, issues } = buildQueryBody(
        getCanonicalEntityType(entityType),
        { ids: entityIds, maxResults: entityIds.length, nextToken },
        accountId
      );
      throwIssues("query", issues);
      await this.rateLimiter.consume("amazon_dsp:read");
      const result = (await this.unifiedPost(
        unifiedEntityPath("query", resource),
        body,
        accountId,
        context,
        // A query reads; it writes nothing.
        { readOnly: true }
      )) as Record<string, unknown> | undefined;
      const list = Array.isArray(result?.[resource])
        ? (result[resource] as AmazonDspUnifiedEntity[])
        : [];
      for (const e of list) found.set(String(e?.[idField]), e);
      nextToken =
        typeof result?.nextToken === "string" && result.nextToken ? result.nextToken : undefined;
      if (!nextToken || entityIds.every((id) => found.has(id))) return found;
    }
    throw new McpError(
      JsonRpcErrorCode.ServiceUnavailable,
      `Amazon DSP did not finish answering the ${resource} query within ${MAX_ID_QUERY_PAGES} pages`
    );
  }

  // ─── Unified entity writes ──────────────────────────────────────

  /** `POST /adsApi/v1/create/{resource}` with a one-item batch. */
  async createEntity(
    entityType: AmazonDspEntityType,
    accountId: string,
    data: Record<string, unknown>,
    context?: RequestContext,
    hooks?: WriteHooks
  ): Promise<AmazonDspUnifiedEntity> {
    const contract = getEntityContract(entityType);
    unsupported(contract.createUnsupportedReason, `Creating a ${entityType}`);
    const { item, issues } = translateCreatePayload(
      getCanonicalEntityType(entityType),
      data,
      accountId
    );
    throwIssues("create", issues);

    hooks?.onDispatch?.();
    await this.rateLimiter.consume("amazon_dsp:write", 3);
    const raw = await this.unifiedPost(
      unifiedEntityPath("create", contract.unified.resource),
      { [contract.unified.resource]: [item] },
      accountId,
      context
    );
    return unwrapSingleMultiStatus(raw, contract, "create");
  }

  /** `POST /adsApi/v1/update/{resource}` with `[{ <idField>: id, ...patch }]`. */
  async updateEntity(
    entityType: AmazonDspEntityType,
    accountId: string,
    entityId: string,
    data: Record<string, unknown>,
    context?: RequestContext,
    hooks?: WriteHooks
  ): Promise<AmazonDspUnifiedEntity> {
    const contract = getEntityContract(entityType);
    unsupported(contract.updateUnsupportedReason, `Updating a ${entityType}`);
    const { item, issues } = translateUpdatePayload(
      getCanonicalEntityType(entityType),
      entityId,
      data,
      accountId
    );
    throwIssues("update", issues);

    hooks?.onDispatch?.();
    await this.rateLimiter.consume("amazon_dsp:write", 3);
    const raw = await this.unifiedPost(
      unifiedEntityPath("update", contract.unified.resource),
      { [contract.unified.resource]: [item] },
      accountId,
      context
    );
    return unwrapSingleMultiStatus(raw, contract, "update");
  }

  /** Status-only update (`DSPUpdateState`: ENABLED | PAUSED). */
  async updateEntityStatus(
    entityType: AmazonDspEntityType,
    accountId: string,
    entityId: string,
    state: string,
    context?: RequestContext,
    hooks?: WriteHooks
  ): Promise<AmazonDspUnifiedEntity> {
    return this.updateEntity(entityType, accountId, entityId, { state }, context, hooks);
  }

  /**
   * Remove one entity: target / creativeAssociation through
   * `POST /adsApi/v1/delete/{resource}` `{ targetIds | adAssociationIds: [id] }`
   * (DSPDeleteTarget / DSPDeleteAdAssociation). Every other type is refused
   * (`deleteUnsupportedReason`): Amazon has no way to remove a campaign, ad
   * group or ad.
   */
  async deleteEntity(
    entityType: AmazonDspEntityType,
    accountId: string,
    entityId: string,
    context?: RequestContext,
    hooks?: WriteHooks
  ): Promise<unknown> {
    const contract = getEntityContract(entityType);
    unsupported(contract.deleteUnsupportedReason, `Removing a ${entityType}`);

    const deleteIdsKey = contract.unified.deleteIdsKey;
    if (!deleteIdsKey) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `Removing a ${entityType} is not supported on the Unified DSP API`
      );
    }
    hooks?.onDispatch?.();
    await this.rateLimiter.consume("amazon_dsp:write", 3);
    const raw = await this.unifiedPost(
      unifiedEntityPath("delete", contract.unified.resource),
      { [deleteIdsKey]: [entityId] },
      accountId,
      context
    );
    return unwrapSingleMultiStatus(raw, contract, "delete");
  }

  // ─── Advertiser accounts ────────────────────────────────────────

  /**
   * One page of `POST /adsApi/v1/query/advertiserAccounts`
   * (`QueryAdvertiserAccount`), which replaces the deprecated
   * `GET /dsp/advertisers` (Amazon release note 2026-07-20).
   *
   * basis: AdvertiserAccounts API 3.0 (see AMAZON_ADS_V1_ADVERTISER_ACCOUNTS_QUERY_PATH).
   * The request is `{ advertiserAccountIdFilter?, isGlobalAccountFilter?,
   * maxResults (10..100, default 100), nextToken? }`; the call takes no
   * `Amazon-Ads-AccountId` header. Omitting `isGlobalAccountFilter` returns
   * only global accounts (the developer guide: "equivalent to include:
   * [true]"); non-global accounts need `isGlobalAccount: false`. A page can be
   * empty and still carry a `nextToken`.
   */
  async listAdvertisers(
    params: { isGlobalAccount?: boolean; maxResults?: number; nextToken?: string } = {},
    context?: RequestContext
  ): Promise<AmazonDspAdvertiserAccountPage> {
    const body: Record<string, unknown> = {};
    if (params.isGlobalAccount !== undefined) {
      body.isGlobalAccountFilter = { include: [params.isGlobalAccount] };
    }
    if (params.maxResults !== undefined) body.maxResults = params.maxResults;
    if (params.nextToken) body.nextToken = params.nextToken;

    await this.rateLimiter.consume("amazon_dsp:read");
    const result = (await this.httpClient.post(
      AMAZON_ADS_V1_ADVERTISER_ACCOUNTS_QUERY_PATH,
      body,
      context,
      undefined,
      undefined,
      undefined,
      // An account query reads; it writes nothing.
      { readOnly: true }
    )) as Record<string, unknown> | undefined;

    const accounts = Array.isArray(result?.advertiserAccounts)
      ? (result.advertiserAccounts as AmazonDspAdvertiserAccount[])
      : [];
    const nextToken =
      typeof result?.nextToken === "string" && result.nextToken !== ""
        ? result.nextToken
        : undefined;
    return { accounts, nextToken };
  }

  // ─── Profiles ──────────────────────────────────────────────────

  /**
   * `GET /v2/profiles`: the advertising profiles the credentials can see in
   * the host this server is configured for. The answer is a bare array and is
   * not paginated. No profile scope header goes with it (see
   * `AMAZON_ADS_PROFILES_PATH`), so it works before any profile is bound.
   */
  async listProfiles(context?: RequestContext): Promise<AmazonAdsProfile[]> {
    await this.rateLimiter.consume("amazon_dsp:read");
    const result = await this.httpClient.get(AMAZON_ADS_PROFILES_PATH, undefined, context);
    return Array.isArray(result) ? (result as AmazonAdsProfile[]) : [];
  }

  // ─── Advertised product categories ─────────────────────────────

  /**
   * One page of `POST /dsp/v1/advertisedProductCategories/list`: Amazon's
   * product category taxonomy, which a line-item create must name in
   * `advertisedProductCategoryIds`. The call takes the profile scope header
   * (it is not under `/adsApi/v1/`). Body `{ maxResults (1..1000, default 100),
   * nextToken }`; answer `{ categories: [{ id, name, parentId? }], nextToken }`.
   * basis: live 2026-12-11 (shape, maxResults and nextToken honoured; filter
   * keys ignored), and a third-party description of the endpoint, since
   * Amazon's public specs do not include it (`amazon_dsp.product_categories_api`).
   */
  async listProductCategories(
    params: { maxResults?: number; nextToken?: string } = {},
    context?: RequestContext
  ): Promise<AmazonDspProductCategoryPage> {
    const body: Record<string, unknown> = {};
    if (params.maxResults !== undefined) body.maxResults = params.maxResults;
    if (params.nextToken) body.nextToken = params.nextToken;

    await this.rateLimiter.consume("amazon_dsp:read");
    const result = (await this.httpClient.post(
      AMAZON_DSP_PRODUCT_CATEGORIES_PATH,
      body,
      context,
      undefined,
      undefined,
      undefined,
      // A taxonomy list reads; it writes nothing.
      { readOnly: true }
    )) as Record<string, unknown> | undefined;

    const categories = Array.isArray(result?.categories)
      ? (result.categories as AmazonDspProductCategory[])
      : [];
    const nextToken =
      typeof result?.nextToken === "string" && result.nextToken !== ""
        ? result.nextToken
        : undefined;
    return { categories, nextToken };
  }

  // ─── Duplicate ──────────────────────────────────────────────────

  /**
   * Duplicate via read → project → create (the Unified DSP API has no copy
   * operation). The source is projected onto the create schema (read-only
   * fields stripped, see `projectForDuplicate`); `options` override last.
   * Campaigns and ad groups are created PAUSED — the only create state Amazon
   * accepts for them — so an `options.state` other than PAUSED is refused by
   * the create translation rather than ignored.
   */
  async duplicateEntity(
    entityType: AmazonDspEntityType,
    accountId: string,
    entityId: string,
    options?: Record<string, unknown>,
    context?: RequestContext,
    hooks?: WriteHooks
  ): Promise<AmazonDspUnifiedEntity> {
    const source = await this.getEntity(entityType, accountId, entityId, context);
    const copy = buildDuplicatePayload(getCanonicalEntityType(entityType), source, options);
    return this.createEntity(entityType, accountId, copy, context, hooks);
  }

  // ─── Bid Adjustment ─────────────────────────────────────────────

  /**
   * Set an ad group's (line item's) `bid.baseBid`. Reads the ad group, then
   * `POST /adsApi/v1/update/adGroups` with `bid: { baseBid, maxAverageBid? }`
   * (DSPUpdateAdGroupBid — `currencyCode` is read-only and not sent).
   *
   * Each row states its write `outcome` (#444): a failed read, or a check
   * before the update, sent nothing and is `refused`; a failure from the update
   * request on is `unknown`.
   */
  async adjustBids(
    accountId: string,
    adjustments: Array<{ lineItemId: string; bidAmount: number }>,
    context?: RequestContext
  ): Promise<{
    results: Array<{
      lineItemId: string;
      success: boolean;
      outcome: BulkRowOutcome;
      previousBid?: number;
      newBid?: number;
      changed?: ChangedValue[];
      error?: string;
    }>;
  }> {
    const results: Array<{
      lineItemId: string;
      success: boolean;
      outcome: BulkRowOutcome;
      previousBid?: number;
      newBid?: number;
      changed?: ChangedValue[];
      error?: string;
    }> = [];

    for (const adjustment of adjustments) {
      try {
        const row = await runOutcomeRow(async (markDispatched) => {
          const entity = await this.getEntity(
            "lineItem",
            accountId,
            adjustment.lineItemId,
            context
          );
          const currentBid = (entity.bid ?? {}) as Record<string, unknown>;
          const previousBid =
            typeof currentBid.baseBid === "number" ? currentBid.baseBid : undefined;
          const bid: Record<string, unknown> = { baseBid: adjustment.bidAmount };
          if (typeof currentBid.maxAverageBid === "number") {
            bid.maxAverageBid = currentBid.maxAverageBid;
          }

          const answer = await this.updateEntity(
            "lineItem",
            accountId,
            adjustment.lineItemId,
            { bid },
            context,
            { onDispatch: markDispatched }
          );
          const answered = (answer.bid ?? {}) as Record<string, unknown>;
          return {
            previousBid,
            ...buildReadChangedValues(
              { bid: { baseBid: previousBid } },
              { bid: { baseBid: answered.baseBid ?? adjustment.bidAmount } },
              ["bid.baseBid"]
            ),
          };
        });

        results.push({
          lineItemId: adjustment.lineItemId,
          success: true,
          outcome: "applied",
          previousBid: row.previousBid,
          newBid: adjustment.bidAmount,
          changed: row.changed,
        });
      } catch (error) {
        results.push({
          lineItemId: adjustment.lineItemId,
          success: false,
          outcome: outcomeOfRowError(error),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return { results };
  }

  // ─── Bulk Operations ────────────────────────────────────────────
  //
  // Every row states its write `outcome` (#444): `applied` when its multi-status
  // answer names the item, `refused` when a check failed before its request,
  // otherwise `unknown`. Rows run concurrently, so no row takes an id from the
  // shared request recorder.

  async bulkCreateEntities(
    entityType: AmazonDspEntityType,
    accountId: string,
    items: Record<string, unknown>[],
    context?: RequestContext
  ): Promise<{
    results: Array<{
      success: boolean;
      outcome: BulkRowOutcome;
      entity?: AmazonDspUnifiedEntity;
      error?: string;
    }>;
  }> {
    const results = await executeBulkConcurrent(
      items,
      (data) =>
        runOutcomeRow((markDispatched) =>
          this.createEntity(entityType, accountId, data, context, { onDispatch: markDispatched })
        ),
      { classifyFailure: outcomeOfRowError }
    );
    return {
      results: results.map((r) => ({
        ...r,
        outcome: r.outcome ?? (r.success ? ("applied" as const) : ("unknown" as const)),
      })),
    };
  }

  async bulkUpdateEntities(
    entityType: AmazonDspEntityType,
    accountId: string,
    items: Array<{ entityId: string; data: Record<string, unknown> }>,
    context?: RequestContext
  ): Promise<{
    results: Array<{
      entityId: string;
      success: boolean;
      /** Amazon's answer to an applied update. */
      entity?: AmazonDspUnifiedEntity;
      outcome: BulkRowOutcome;
      error?: string;
    }>;
  }> {
    const bulkResults = await executeBulkConcurrent(
      items,
      (item) =>
        runOutcomeRow((markDispatched) =>
          this.updateEntity(entityType, accountId, item.entityId, item.data, context, {
            onDispatch: markDispatched,
          })
        ),
      { classifyFailure: outcomeOfRowError }
    );

    return {
      results: bulkResults.map((r, i) => ({
        entityId: items[i].entityId,
        success: r.success,
        ...(r.success ? { entity: r.entity } : {}),
        outcome: r.outcome ?? (r.success ? ("applied" as const) : ("unknown" as const)),
        error: r.error,
      })),
    };
  }

  async bulkUpdateStatus(
    entityType: AmazonDspEntityType,
    accountId: string,
    entityIds: string[],
    status: string,
    context?: RequestContext
  ): Promise<{
    results: Array<{
      entityId: string;
      success: boolean;
      /** Amazon's answer to an applied update. */
      entity?: AmazonDspUnifiedEntity;
      outcome: BulkRowOutcome;
      error?: string;
    }>;
  }> {
    const bulkResults = await executeBulkConcurrent(
      entityIds,
      (entityId) =>
        runOutcomeRow((markDispatched) =>
          this.updateEntityStatus(entityType, accountId, entityId, status, context, {
            onDispatch: markDispatched,
          })
        ),
      { classifyFailure: outcomeOfRowError }
    );

    return {
      results: bulkResults.map((r, i) => ({
        entityId: entityIds[i],
        success: r.success,
        ...(r.success ? { entity: r.entity } : {}),
        outcome: r.outcome ?? (r.success ? ("applied" as const) : ("unknown" as const)),
        error: r.error,
      })),
    };
  }
}

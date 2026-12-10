// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import type { Logger } from "pino";
import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
import { RateLimiter } from "@cesteral/shared";
import { getEntityConfigDynamic, getEntitySchemaForOperation } from "../domain/entity-mapping.js";
import { extractEntitiesFromListResponse } from "./entity-response-parser.js";
import { withDV360ApiSpan } from "../../utils/platform.js";
import { setSpanAttribute } from "@cesteral/shared";
import {
  type RequestContext,
  type BulkRowOutcome,
  executeBulkConcurrent,
  attachWriteFailureOutcome,
  writeOutcomeOf,
} from "@cesteral/shared";
import { dv360WriteOutcomeOptions, googleErrorFields } from "./write-outcome.js";
import { DV360HttpClient, DV360_CURRENCY_LOOKUP_RETRY } from "./dv360-http-client.js";
import type { BulkCapacityCheck } from "@cesteral/shared";
import { dv360BulkCapacityChecks } from "./bulk-capacity-checks.js";
import { consumeDv360Quota } from "./rate-limit-keys.js";

/**
 * How long a failed advertiser currency lookup is remembered. Long enough that
 * an outage is not paid for again by every governed write, short enough that a
 * recovered advertiser resolves on the next minute's write.
 */
const CURRENCY_FAILURE_MEMORY_MS = 60_000;

// ============================================================================
// Response Validation
// ============================================================================

const PaginatedListEnvelopeSchema = z
  .object({
    nextPageToken: z.string().optional(),
  })
  .catchall(z.unknown());

function parsePaginatedList<K extends string>(
  value: unknown,
  collectionKey: K,
  endpoint: string
): { nextPageToken?: string } & { [P in K]?: unknown[] } {
  const result = PaginatedListEnvelopeSchema.safeParse(value);
  if (!result.success) {
    throw new McpError(
      JsonRpcErrorCode.InternalError,
      `DV360 response from ${endpoint} did not match expected shape: ${result.error.message}`
    );
  }
  const collection = result.data[collectionKey];
  if (collection !== undefined && !Array.isArray(collection)) {
    throw new McpError(
      JsonRpcErrorCode.InternalError,
      `DV360 response from ${endpoint} has non-array "${collectionKey}" field`
    );
  }
  return { nextPageToken: result.data.nextPageToken, [collectionKey]: collection } as {
    nextPageToken?: string;
  } & { [P in K]?: unknown[] };
}

// ============================================================================
// Deep Merge Utility
// ============================================================================

/**
 * Check whether a value is a plain object (not an array, Date, RegExp, etc.)
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively deep-merge `source` into `target`.
 *
 * Rules:
 * - Plain objects are merged recursively.
 * - Arrays in `source` **replace** the corresponding array in `target`.
 * - `null` values in `source` **override** (do not skip).
 * - All other values in `source` override `target`.
 */
function deepMerge<T extends Record<string, unknown>>(
  target: T,
  source: Record<string, unknown>
): T {
  const result: Record<string, unknown> = { ...target };

  for (const key of Object.keys(source)) {
    const sourceVal = source[key];
    const targetVal = result[key];

    if (sourceVal === null) {
      // Null in source explicitly overrides
      result[key] = null;
    } else if (isPlainObject(sourceVal) && isPlainObject(targetVal)) {
      // Both are plain objects — recurse
      result[key] = deepMerge(targetVal as Record<string, unknown>, sourceVal);
    } else {
      // Everything else (arrays, primitives, Date, etc.) — replace
      result[key] = sourceVal;
    }
  }

  return result as T;
}

/**
 * Per-attempt timeout for DV360 methods that v4 Discovery flags as "regularly
 * experiences high latency" (used for `lineItems.duplicate`).
 */
export const DV360_HIGH_LATENCY_TIMEOUT_MS = 120_000;

/**
 * The generic create / patch / delete calls that v4 Discovery (revision
 * 20260928) flags "This method regularly experiences high latency. We
 * recommend increasing your default timeout": `advertisers.create`,
 * `advertisers.lineItems.patch` and `advertisers.campaigns.delete`. The 10s
 * default could abort one of these while it is still committing, and the
 * caller would then re-issue a write that already landed.
 *
 * `creatives.create` is not flagged by Discovery, but a hosted creative
 * processes its uploaded asset: a live attach exceeded the 10s default while
 * DV360 went on to create the creative (2026-12-10), so the write was reported
 * `unknown` for a creative that existed. It takes the same 120s the asset
 * upload itself uses.
 */
const HIGH_LATENCY_WRITES: Readonly<Record<"create" | "patch" | "delete", ReadonlySet<string>>> = {
  create: new Set(["advertiser", "creative"]),
  patch: new Set(["lineItem"]),
  delete: new Set(["campaign"]),
};

/** The trailing `overrides` argument for `DV360HttpClient.fetch`, or none. */
function writeTimeoutArgs(
  operation: keyof typeof HIGH_LATENCY_WRITES,
  entityType: string
): [] | [{ timeoutMs: number }] {
  return HIGH_LATENCY_WRITES[operation].has(entityType)
    ? [{ timeoutMs: DV360_HIGH_LATENCY_TIMEOUT_MS }]
    : [];
}

/**
 * Per-type asset size limits from v4 Discovery `advertisers.assets.upload`:
 * "no more than 10 MB for images, 200 MB for ZIP files, and 1 GB for videos".
 */
const MB = 1024 * 1024;
function assetUploadLimit(contentType: string): { bytes: number; label: string } {
  if (contentType.startsWith("image/")) return { bytes: 10 * MB, label: "10 MB for images" };
  if (contentType.startsWith("video/")) return { bytes: 1024 * MB, label: "1 GB for videos" };
  return { bytes: 200 * MB, label: "200 MB for ZIP and other files" };
}

/** Display name for a duplicate: the explicit override, else `Copy of {source}`. */
function copyDisplayName(override: string | undefined, sourceName: unknown): string | undefined {
  if (override) return override;
  return typeof sourceName === "string" && sourceName ? `Copy of ${sourceName}` : undefined;
}

// ============================================================================
// Custom Bidding Types
// ============================================================================

const ScriptErrorSchema = z.object({
  // Discovery `ScriptError.errorCode`.
  errorCode: z.enum([
    "ERROR_CODE_UNSPECIFIED",
    "SYNTAX_ERROR",
    "DEPRECATED_SYNTAX",
    "INTERNAL_ERROR",
  ]),
  line: z.string(),
  column: z.string(),
  errorMessage: z.string(),
});

const CustomBiddingScriptSchema = z
  .object({
    name: z.string(),
    customBiddingAlgorithmId: z.string(),
    customBiddingScriptId: z.string(),
    createTime: z.string().optional(),
    active: z.boolean().optional(),
    // Discovery `CustomBiddingScript.state`.
    state: z.enum(["STATE_UNSPECIFIED", "ACCEPTED", "REJECTED", "PENDING"]),
    errors: z.array(ScriptErrorSchema).optional(),
    script: z.object({ resourceName: z.string() }).optional(),
  })
  .passthrough();

const CustomBiddingAlgorithmRulesSchema = z
  .object({
    name: z.string(),
    customBiddingAlgorithmId: z.string(),
    customBiddingAlgorithmRulesId: z.string(),
    createTime: z.string().optional(),
    active: z.boolean().optional(),
    // Discovery `CustomBiddingAlgorithmRules.state`.
    state: z.enum(["STATE_UNSPECIFIED", "ACCEPTED", "REJECTED"]),
    // Discovery `CustomBiddingAlgorithmRulesError` has ONLY `errorCode` — no
    // message field — and the constraint value is `CONSTRAINT_VIOLATION_ERROR`.
    // Requiring `errorMessage` or pinning `CONSTRAINT_VIOLATION` made every
    // REJECTED rules resource throw a ZodError instead of reporting why.
    error: z
      .object({
        errorCode: z.enum([
          "ERROR_CODE_UNSPECIFIED",
          "SYNTAX_ERROR",
          "CONSTRAINT_VIOLATION_ERROR",
          "INTERNAL_ERROR",
        ]),
        errorMessage: z.string().optional(),
      })
      .passthrough()
      .optional(),
    rules: z.object({ resourceName: z.string() }).optional(),
  })
  .passthrough();

export type ScriptError = z.infer<typeof ScriptErrorSchema>;
export type CustomBiddingScript = z.infer<typeof CustomBiddingScriptSchema>;
export type CustomBiddingAlgorithmRules = z.infer<typeof CustomBiddingAlgorithmRulesSchema>;
export { CustomBiddingScriptSchema, CustomBiddingAlgorithmRulesSchema };

/**
 * Scope for custom-bidding sub-resource calls. DV360 requires either
 * partnerId or advertiserId on every scripts/rules endpoint (including the
 * upload variants) — otherwise it defaults to partner 0 and returns 403.
 */
export interface CustomBiddingOwnerScope {
  advertiserId?: string;
  partnerId?: string;
}

/** Build the `?advertiserId=…` / `?partnerId=…` suffix (no leading separator). */
function ownerScopeQueryParams(scope: CustomBiddingOwnerScope): string {
  const params = new URLSearchParams();
  if (scope.advertiserId) params.append("advertiserId", scope.advertiserId);
  if (scope.partnerId) params.append("partnerId", scope.partnerId);
  return params.toString();
}

/**
 * Build the query-param suffix for an entity type's `queryParamIds` (e.g.
 * `inventorySource` + `customBiddingAlgorithm` need scope IDs in the URL).
 * Returns the params string without a leading `?` / `&`.
 */
function entityScopeQueryParams(
  ids: Record<string, string>,
  queryParamIds: readonly string[]
): string {
  const params = new URLSearchParams();
  for (const key of queryParamIds) {
    if (ids[key]) params.append(key, ids[key]);
  }
  return params.toString();
}

/**
 * For a resource whose owner scope travels in the query on writes too
 * (`EntityConfig.writeScopeInQuery` — inventorySources, inventorySourceGroups),
 * the scope query string for create / patch / delete. Empty otherwise.
 */
function writeScopeQueryParams(
  config: { queryParamIds: readonly string[]; writeScopeInQuery?: boolean },
  ids: Record<string, string>
): string {
  return config.writeScopeInQuery ? entityScopeQueryParams(ids, config.queryParamIds) : "";
}

/**
 * Drop the owner-scope ids from a write body when they belong in the query:
 * they are not fields of `InventorySource` / `InventorySourceGroup`, and
 * Google's JSON transcoding rejects unknown field names.
 */
function withoutWriteScopeFields(
  config: { queryParamIds: readonly string[]; writeScopeInQuery?: boolean },
  body: Record<string, unknown>
): Record<string, unknown> {
  if (!config.writeScopeInQuery) return body;
  const out = { ...body };
  for (const key of config.queryParamIds) delete out[key];
  return out;
}

/**
 * Service for interacting with DV360 API
 * Provides generic entity operations (list, get, create, update, delete)
 */
export class DV360Service {
  constructor(
    private logger: Logger,
    private rateLimiter: RateLimiter,
    private httpClient: DV360HttpClient
  ) {}

  /**
   * Bulk-capacity projection inputs for a batch this service would run — see
   * {@link dv360BulkCapacityChecks}. `advertiserIds` has one entry per item;
   * `costPerItem` lists the token cost of each `consume` one item makes, in
   * order. Pass the result to `assertBulkCapacity` / `projectBulkCapacity`.
   */
  bulkCapacityChecks(
    toolName: string,
    advertiserIds: ReadonlyArray<string | undefined>,
    costPerItem: readonly number[]
  ): BulkCapacityCheck[] {
    return dv360BulkCapacityChecks(this.rateLimiter, toolName, advertiserIds, costPerItem);
  }

  /**
   * List entities with optional filtering and pagination
   */
  async listEntities(
    entityType: string,
    ids: Record<string, string>,
    filter?: string,
    pageToken?: string,
    pageSize?: number,
    context?: RequestContext
  ): Promise<{ entities: unknown[]; nextPageToken?: string }> {
    return withDV360ApiSpan("listEntities", entityType, async () => {
      const config = getEntityConfigDynamic(entityType);

      // Validate that all required parent IDs are present
      for (const requiredParentId of config.parentIds) {
        if (!ids[requiredParentId]) {
          throw new McpError(
            JsonRpcErrorCode.InvalidParams,
            `Missing required parent ID '${requiredParentId}' for listing ${entityType} entities`,
            {
              entityType,
              requiredParentIds: config.parentIds,
              providedIds: Object.keys(ids),
              requestId: context?.requestId,
            }
          );
        }
      }

      // Construct API path
      const basePath = typeof config.apiPath === "function" ? config.apiPath(ids) : config.apiPath;

      // Build query params
      const params = new URLSearchParams();

      // Add parent IDs that should be query parameters (e.g., partnerId for advertisers)
      for (const queryParamId of config.queryParamIds) {
        if (ids[queryParamId]) {
          params.append(queryParamId, ids[queryParamId]);
          setSpanAttribute(`dv360.${queryParamId}`, ids[queryParamId]);
        }
      }

      if (filter && config.supportsFilter) {
        params.append("filter", filter);
        setSpanAttribute("dv360.filter", filter);
      } else if (filter && !config.supportsFilter) {
        this.logger.warn(
          { entityType, filter, requestId: context?.requestId },
          "Filter parameter provided but entity type does not support filtering — filter will be ignored"
        );
      }
      if (pageToken) {
        params.append("pageToken", pageToken);
        setSpanAttribute("dv360.pageToken", "present");
      }
      if (pageSize) {
        params.append("pageSize", pageSize.toString());
        setSpanAttribute("dv360.pageSize", pageSize);
      }

      const path = `${basePath}${params.toString() ? `?${params.toString()}` : ""}`;
      setSpanAttribute("dv360.apiPath", basePath);

      // Rate limit by owner: the advertiser, else the partner (rate-limit-keys.ts)
      await consumeDv360Quota(this.rateLimiter, ids);
      if (ids.advertiserId) setSpanAttribute("dv360.advertiserId", ids.advertiserId);

      const response = await this.httpClient.fetch(path, context);

      // Validate response with generated schema
      const schema = getEntitySchemaForOperation(entityType, "list");
      const validated = schema.parse(response);

      const extracted = extractEntitiesFromListResponse(validated, entityType);
      setSpanAttribute("dv360.resultCount", extracted.entities.length);

      return extracted;
    });
  }

  /**
   * Advertiser currency lookups. A resolved code is kept for the session (it is
   * immutable); a failure is kept for {@link CURRENCY_FAILURE_MEMORY_MS}.
   */
  private readonly advertiserCurrencies = new Map<
    string,
    { promise: Promise<string>; failedAt?: number }
  >();

  /**
   * The advertiser's ISO 4217 currency code, which every micros amount on that
   * advertiser's entities is denominated in (a line item's `budget.maxAmount`,
   * an insertion order's `budgetAmountMicros`).
   *
   * One lookup per advertiser, shared by concurrent callers and bounded
   * ({@link DV360_CURRENCY_LOOKUP_RETRY}). A resolved code is kept for the
   * session. A failure is remembered for a short window, during which callers
   * get the same rejection without a request, so an outage costs one bounded
   * lookup per window rather than one per governed write, and the currency a
   * snapshot reports does not flip between the real code and "unknown" write
   * to write. After the window the next call asks again; nothing is carried
   * over from a failure.
   *
   * basis: `Advertiser.generalConfig.currencyCode` ("Required. Immutable.
   * Advertiser's currency in ISO 4217 format."), v4 Discovery
   * `schemas.AdvertiserGeneralConfig`, vendored in `src/generated/schemas`.
   * Read with `advertisers.get` (GET `v4/advertisers/{advertisersId}`).
   */
  getAdvertiserCurrency(advertiserId: string, context?: RequestContext): Promise<string> {
    const entry = this.advertiserCurrencies.get(advertiserId);
    if (entry) {
      if (
        entry.failedAt === undefined ||
        Date.now() - entry.failedAt < CURRENCY_FAILURE_MEMORY_MS
      ) {
        return entry.promise;
      }
      this.advertiserCurrencies.delete(advertiserId);
    }
    const fresh: { promise: Promise<string>; failedAt?: number } = {
      promise: this.fetchAdvertiserCurrency(advertiserId, context),
    };
    fresh.promise.catch(() => {
      fresh.failedAt = Date.now();
    });
    this.advertiserCurrencies.set(advertiserId, fresh);
    return fresh.promise;
  }

  private fetchAdvertiserCurrency(advertiserId: string, context?: RequestContext): Promise<string> {
    return withDV360ApiSpan("getAdvertiserCurrency", "advertiser", async () => {
      // Rate limit by owner, as every other advertiser-scoped call.
      await consumeDv360Quota(this.rateLimiter, { advertiserId });
      setSpanAttribute("dv360.advertiserId", advertiserId);
      const response = await this.httpClient.fetch(
        `/advertisers/${encodeURIComponent(advertiserId)}`,
        context,
        undefined,
        DV360_CURRENCY_LOOKUP_RETRY
      );
      const code = (response as { generalConfig?: { currencyCode?: unknown } } | undefined)
        ?.generalConfig?.currencyCode;
      if (typeof code !== "string" || code.length === 0) {
        throw new McpError(
          JsonRpcErrorCode.InternalError,
          `DV360 returned no generalConfig.currencyCode for advertiser ${advertiserId}`
        );
      }
      return code;
    });
  }

  /**
   * Get single entity by ID
   */
  async getEntity(
    entityType: string,
    ids: Record<string, string>,
    context?: RequestContext
  ): Promise<unknown> {
    return withDV360ApiSpan("getEntity", entityType, async () => {
      const config = getEntityConfigDynamic(entityType);

      // Construct full path including entity ID
      const basePath = typeof config.apiPath === "function" ? config.apiPath(ids) : config.apiPath;
      const entityId = ids[`${entityType}Id`];

      if (!entityId) {
        throw new McpError(
          JsonRpcErrorCode.InvalidParams,
          `Entity ID is required for ${entityType}`,
          { entityType, providedIds: Object.keys(ids) }
        );
      }

      const scopeQs = entityScopeQueryParams(ids, config.getQueryParamIds);
      const path = `${basePath}/${entityId}${scopeQs ? `?${scopeQs}` : ""}`;

      // Rate limit by owner: the advertiser, else the partner (rate-limit-keys.ts)
      await consumeDv360Quota(this.rateLimiter, ids);
      if (ids.advertiserId) setSpanAttribute("dv360.advertiserId", ids.advertiserId);

      setSpanAttribute("dv360.entityId", entityId);

      const response = await this.httpClient.fetch(path, context);

      // Validate with generated schema
      const schema = getEntitySchemaForOperation(entityType, "get");
      return schema.parse(response);
    });
  }

  /**
   * Create new entity
   */
  async createEntity(
    entityType: string,
    ids: Record<string, string>,
    data: Record<string, unknown>,
    context?: RequestContext,
    onDispatch?: () => void
  ): Promise<unknown> {
    return withDV360ApiSpan("createEntity", entityType, async () => {
      const config = getEntityConfigDynamic(entityType);

      if (!config.supportsCreate) {
        throw new McpError(
          JsonRpcErrorCode.InvalidParams,
          `Entity type ${entityType} does not support create operation`,
          { entityType }
        );
      }

      // Validate input data with generated schema
      const schema = getEntitySchemaForOperation(entityType, "create");
      const validated = schema.parse(data);

      const basePath = typeof config.apiPath === "function" ? config.apiPath(ids) : config.apiPath;
      setSpanAttribute("dv360.apiPath", basePath);

      // Every check that refuses before a request is behind us; from here a
      // failure is no longer shown not to have sent the write (#422).
      onDispatch?.();
      // Rate limit by owner: the advertiser, else the partner (rate-limit-keys.ts)
      await consumeDv360Quota(this.rateLimiter, ids);
      if (ids.advertiserId) setSpanAttribute("dv360.advertiserId", ids.advertiserId);

      const scopeQs = writeScopeQueryParams(config, ids);
      const response = await this.httpClient.fetch(
        `${basePath}${scopeQs ? `?${scopeQs}` : ""}`,
        context,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(withoutWriteScopeFields(config, validated)),
        },
        ...writeTimeoutArgs("create", entityType)
      );

      return schema.parse(response);
    });
  }

  /**
   * Update entity with updateMask.
   *
   * @param currentEntity - Optional pre-fetched entity data. When provided,
   *   the service skips the redundant GET and deep-merges updates into this
   *   object directly. Callers that already have the current entity (e.g. tool
   *   handlers that fetch it for previousValues) should pass it here to avoid
   *   a triple API call (GET in tool + GET in service + PATCH).
   */
  async updateEntity(
    entityType: string,
    ids: Record<string, string>,
    data: Record<string, unknown>,
    updateMask: string,
    context?: RequestContext,
    currentEntity?: Record<string, unknown>,
    onDispatch?: () => void
  ): Promise<unknown> {
    return withDV360ApiSpan("updateEntity", entityType, async () => {
      const config = getEntityConfigDynamic(entityType);

      if (!config.supportsUpdate) {
        throw new McpError(
          JsonRpcErrorCode.InvalidParams,
          `Entity type ${entityType} does not support update operation`,
          { entityType }
        );
      }

      setSpanAttribute("dv360.updateMask", updateMask);
      setSpanAttribute("dv360.updateFieldsCount", updateMask.split(",").length);

      // Use pre-fetched entity if provided, otherwise fetch current state
      const current =
        currentEntity ??
        ((await this.getEntity(entityType, ids, context)) as Record<string, unknown>);
      const merged = deepMerge(current, data);

      // Validate merged entity
      const schema = getEntitySchemaForOperation(entityType, "update");
      const validated = schema.parse(merged);

      const basePath = typeof config.apiPath === "function" ? config.apiPath(ids) : config.apiPath;
      const entityId = ids[`${entityType}Id`];

      if (!entityId) {
        throw new McpError(
          JsonRpcErrorCode.InvalidParams,
          `Entity ID is required for ${entityType}`,
          { entityType, providedIds: Object.keys(ids) }
        );
      }

      setSpanAttribute("dv360.entityId", entityId);
      // Note: for most types queryParamIds (e.g. partnerId/advertiserId for
      // customBiddingAlgorithm) are list/get-only — `customBiddingAlgorithms.patch`
      // takes only `updateMask`. inventorySources / inventorySourceGroups take the
      // owner scope on patch too (`writeScopeInQuery`).
      const scopeQs = writeScopeQueryParams(config, ids);
      const path = `${basePath}/${entityId}?updateMask=${encodeURIComponent(updateMask)}${
        scopeQs ? `&${scopeQs}` : ""
      }`;

      // The read of the current entity and every check that refuses before a
      // request are behind us; from here a failure is no longer shown not to
      // have sent the write (#422).
      onDispatch?.();
      // Rate limit by owner: the advertiser, else the partner (rate-limit-keys.ts)
      await consumeDv360Quota(this.rateLimiter, ids);
      if (ids.advertiserId) setSpanAttribute("dv360.advertiserId", ids.advertiserId);

      const response = await this.httpClient.fetch(
        path,
        context,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(withoutWriteScopeFields(config, validated)),
        },
        ...writeTimeoutArgs("patch", entityType)
      );

      return schema.parse(response);
    });
  }

  /**
   * Bulk create entities in parallel with concurrency=5.
   * Uses shared executeBulkConcurrent — runs items in batches of 5 via
   * Promise.allSettled so failed items never block remaining creates.
   *
   * @param entityType - DV360 entity type (e.g. "lineItem", "campaign")
   * @param items - Array of pre-processed items ready to pass to createEntity
   * @param context - Request context
   * @returns Per-item results preserving original array indices
   */
  async bulkCreateEntities(
    entityType: string,
    items: Array<{
      entityIds: Record<string, string>;
      mergedData: Record<string, unknown>;
    }>,
    context?: RequestContext
  ): Promise<
    Array<{ success: boolean; entity?: unknown; error?: string; outcome: BulkRowOutcome }>
  > {
    const results = await executeBulkConcurrent(
      items,
      async (item) => {
        // Rows run concurrently: each states its own outcome from its own
        // error, so no row borrows another's answer (#422).
        let dispatched = false;
        try {
          return await this.createEntity(
            entityType,
            item.entityIds,
            item.mergedData,
            context,
            () => {
              dispatched = true;
            }
          );
        } catch (error) {
          throw attachWriteFailureOutcome(error, {
            dispatched,
            upstream: dv360WriteOutcomeOptions,
          });
        }
      },
      {
        logger: this.logger,
        classifyFailure: (error) =>
          writeOutcomeOf(error)?.state === "refused" ? "refused" : "unknown",
      }
    );
    return results.map((r) => ({
      ...r,
      outcome: r.outcome ?? (r.success ? "applied" : "unknown"),
    }));
  }

  /**
   * Delete entity
   */
  async deleteEntity(
    entityType: string,
    ids: Record<string, string>,
    context?: RequestContext,
    onDispatch?: () => void
  ): Promise<void> {
    return withDV360ApiSpan("deleteEntity", entityType, async () => {
      const config = getEntityConfigDynamic(entityType);

      if (!config.supportsDelete) {
        throw new McpError(
          JsonRpcErrorCode.InvalidParams,
          `Entity type ${entityType} does not support delete operation`,
          { entityType }
        );
      }

      const basePath = typeof config.apiPath === "function" ? config.apiPath(ids) : config.apiPath;
      const entityId = ids[`${entityType}Id`];

      if (!entityId) {
        throw new McpError(
          JsonRpcErrorCode.InvalidParams,
          `Entity ID is required for ${entityType}`,
          { entityType, providedIds: Object.keys(ids) }
        );
      }

      // Note: `inventorySourceGroups.delete` takes the owner scope as query
      // params (`writeScopeInQuery`); the advertiser-scoped deletes take none,
      // and customBiddingAlgorithm has no delete endpoint at all (archive via
      // patch with entityStatus=ARCHIVED).
      const scopeQs = writeScopeQueryParams(config, ids);
      const path = `${basePath}/${entityId}${scopeQs ? `?${scopeQs}` : ""}`;
      setSpanAttribute("dv360.entityId", entityId);

      // Every check that refuses before a request is behind us (#422).
      onDispatch?.();
      // Rate limit by owner: the advertiser, else the partner (rate-limit-keys.ts)
      await consumeDv360Quota(this.rateLimiter, ids);
      if (ids.advertiserId) setSpanAttribute("dv360.advertiserId", ids.advertiserId);

      await this.httpClient.fetch(
        path,
        context,
        { method: "DELETE" },
        ...writeTimeoutArgs("delete", entityType)
      );
    });
  }

  // ============================================================================
  // Custom Bidding Algorithm Operations
  // ============================================================================

  /**
   * Upload a custom bidding script file and get a reference for creating script resource
   * @param customBiddingAlgorithmId - The algorithm ID to upload script for
   * @param scriptContent - The script content as a string
   * @param context - Request context
   * @returns Reference object containing resourceName for script creation
   */
  async uploadCustomBiddingScript(
    customBiddingAlgorithmId: string,
    scriptContent: string,
    scope: CustomBiddingOwnerScope,
    context?: RequestContext,
    onDispatch?: () => void
  ): Promise<{ resourceName: string }> {
    return withDV360ApiSpan("uploadCustomBiddingScript", customBiddingAlgorithmId, async () => {
      setSpanAttribute("dv360.customBiddingAlgorithmId", customBiddingAlgorithmId);
      setSpanAttribute("dv360.scriptLength", scriptContent.length);

      // DV360 custom-bidding upload is a two-step media flow — a single POST to
      // `:uploadScript` 404s, because the reservation verb is GET and the bytes
      // go to a separate, version-less media URI:
      //   1. GET `:uploadScript` (owner scope required) reserves an upload
      //      location and returns a CustomBiddingScriptRef.resourceName.
      //   2. POST the raw bytes to `/upload/media/{resourceName}?uploadType=media`.
      // The same resourceName is then handed to `scripts.create`.
      const scopeQs = ownerScopeQueryParams(scope);
      const refPath = `/customBiddingAlgorithms/${customBiddingAlgorithmId}:uploadScript${scopeQs ? `?${scopeQs}` : ""}`;
      await consumeDv360Quota(this.rateLimiter, scope);
      const ref = (await this.httpClient.fetch(refPath, context)) as { resourceName?: string };

      if (!ref?.resourceName) {
        throw new McpError(
          JsonRpcErrorCode.InternalError,
          "DV360 :uploadScript did not return an upload resourceName",
          { requestId: context?.requestId, customBiddingAlgorithmId }
        );
      }

      const uploadUrl = `${this.httpClient.getMediaUploadUrl(ref.resourceName)}?uploadType=media`;
      this.logger.debug(
        { uploadUrl, algorithmId: customBiddingAlgorithmId, requestId: context?.requestId },
        "Uploading custom bidding script bytes"
      );

      // The reservation above wrote nothing. From the byte upload on, a failure
      // is no longer shown not to have sent a write (#422).
      onDispatch?.();
      // `media.upload` is a DV360 API method of its own and draws its own token.
      await consumeDv360Quota(this.rateLimiter, scope);
      const response = await this.httpClient.fetchRaw(uploadUrl, 30000, context, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
        },
        body: scriptContent,
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => "");
        throw new McpError(
          response.status >= 500
            ? JsonRpcErrorCode.ServiceUnavailable
            : JsonRpcErrorCode.InvalidRequest,
          `Failed to upload custom bidding script: ${response.status} ${response.statusText}`,
          {
            requestId: context?.requestId,
            httpStatus: response.status,
            customBiddingAlgorithmId,
            errorBody: errorBody.substring(0, 500),
            ...googleErrorFields(response.status, errorBody),
          }
        );
      }

      setSpanAttribute("dv360.scriptResourceName", ref.resourceName);

      return { resourceName: ref.resourceName };
    });
  }

  /**
   * Create a custom bidding script resource (after uploading the script file)
   * @param customBiddingAlgorithmId - The algorithm ID
   * @param scriptResourceName - Resource name from uploadCustomBiddingScript
   * @param context - Request context
   * @returns Created script resource with state and details
   */
  async createCustomBiddingScript(
    customBiddingAlgorithmId: string,
    scriptResourceName: string,
    scope: CustomBiddingOwnerScope,
    context?: RequestContext
  ): Promise<CustomBiddingScript> {
    return withDV360ApiSpan("createCustomBiddingScript", customBiddingAlgorithmId, async () => {
      setSpanAttribute("dv360.customBiddingAlgorithmId", customBiddingAlgorithmId);

      const scopeQs = ownerScopeQueryParams(scope);
      const path = `/customBiddingAlgorithms/${customBiddingAlgorithmId}/scripts${scopeQs ? `?${scopeQs}` : ""}`;

      await consumeDv360Quota(this.rateLimiter, scope);
      const response = await this.httpClient.fetch(path, context, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          script: { resourceName: scriptResourceName },
        }),
      });

      return CustomBiddingScriptSchema.parse(response);
    });
  }

  /**
   * List all scripts for a custom bidding algorithm
   * @param customBiddingAlgorithmId - The algorithm ID
   * @param pageToken - Optional pagination token
   * @param pageSize - Optional page size
   * @param context - Request context
   * @returns List of scripts with pagination
   */
  async listCustomBiddingScripts(
    customBiddingAlgorithmId: string,
    pageToken: string | undefined,
    pageSize: number | undefined,
    scope: CustomBiddingOwnerScope,
    context?: RequestContext
  ): Promise<{ scripts: CustomBiddingScript[]; nextPageToken?: string }> {
    return withDV360ApiSpan("listCustomBiddingScripts", customBiddingAlgorithmId, async () => {
      setSpanAttribute("dv360.customBiddingAlgorithmId", customBiddingAlgorithmId);

      const params = new URLSearchParams();
      if (pageToken) params.append("pageToken", pageToken);
      if (pageSize) params.append("pageSize", pageSize.toString());
      if (scope.advertiserId) params.append("advertiserId", scope.advertiserId);
      if (scope.partnerId) params.append("partnerId", scope.partnerId);

      const path = `/customBiddingAlgorithms/${customBiddingAlgorithmId}/scripts${params.toString() ? `?${params}` : ""}`;

      await consumeDv360Quota(this.rateLimiter, scope);
      const raw = await this.httpClient.fetch(path, context);
      const response = parsePaginatedList(raw, "customBiddingScripts", `GET ${path}`);
      const scripts = (response.customBiddingScripts ?? []) as CustomBiddingScript[];

      setSpanAttribute("dv360.resultCount", scripts.length);

      return {
        scripts,
        nextPageToken: response.nextPageToken,
      };
    });
  }

  /**
   * Get a specific custom bidding script
   * @param customBiddingAlgorithmId - The algorithm ID
   * @param customBiddingScriptId - The script ID
   * @param context - Request context
   * @returns Script resource with state and details
   */
  async getCustomBiddingScript(
    customBiddingAlgorithmId: string,
    customBiddingScriptId: string,
    scope: CustomBiddingOwnerScope,
    context?: RequestContext
  ): Promise<CustomBiddingScript> {
    return withDV360ApiSpan("getCustomBiddingScript", customBiddingAlgorithmId, async () => {
      setSpanAttribute("dv360.customBiddingAlgorithmId", customBiddingAlgorithmId);
      setSpanAttribute("dv360.customBiddingScriptId", customBiddingScriptId);

      const scopeQs = ownerScopeQueryParams(scope);
      const path = `/customBiddingAlgorithms/${customBiddingAlgorithmId}/scripts/${customBiddingScriptId}${scopeQs ? `?${scopeQs}` : ""}`;

      await consumeDv360Quota(this.rateLimiter, scope);
      return CustomBiddingScriptSchema.parse(await this.httpClient.fetch(path, context));
    });
  }

  /**
   * Upload custom bidding rules file and get a reference for creating rules resource
   * @param customBiddingAlgorithmId - The algorithm ID to upload rules for
   * @param rulesContent - The rules content as a string (AlgorithmRules format)
   * @param context - Request context
   * @returns Reference object containing resourceName for rules creation
   */
  async uploadCustomBiddingRules(
    customBiddingAlgorithmId: string,
    rulesContent: string,
    scope: CustomBiddingOwnerScope,
    context?: RequestContext,
    onDispatch?: () => void
  ): Promise<{ resourceName: string }> {
    return withDV360ApiSpan("uploadCustomBiddingRules", customBiddingAlgorithmId, async () => {
      setSpanAttribute("dv360.customBiddingAlgorithmId", customBiddingAlgorithmId);
      setSpanAttribute("dv360.rulesLength", rulesContent.length);

      // Same two-step media flow as uploadCustomBiddingScript (see there): GET
      // `:uploadRules` to reserve a location, then POST the bytes to the
      // version-less `/upload/media/{resourceName}` URI. A single POST to
      // `:uploadRules` 404s.
      const scopeQs = ownerScopeQueryParams(scope);
      const refPath = `/customBiddingAlgorithms/${customBiddingAlgorithmId}:uploadRules${scopeQs ? `?${scopeQs}` : ""}`;
      await consumeDv360Quota(this.rateLimiter, scope);
      const ref = (await this.httpClient.fetch(refPath, context)) as { resourceName?: string };

      if (!ref?.resourceName) {
        throw new McpError(
          JsonRpcErrorCode.InternalError,
          "DV360 :uploadRules did not return an upload resourceName",
          { requestId: context?.requestId, customBiddingAlgorithmId }
        );
      }

      const uploadUrl = `${this.httpClient.getMediaUploadUrl(ref.resourceName)}?uploadType=media`;
      this.logger.debug(
        { uploadUrl, algorithmId: customBiddingAlgorithmId, requestId: context?.requestId },
        "Uploading custom bidding rules bytes"
      );

      // The reservation above wrote nothing. From the byte upload on, a failure
      // is no longer shown not to have sent a write (#422).
      onDispatch?.();
      // `media.upload` is a DV360 API method of its own and draws its own token.
      await consumeDv360Quota(this.rateLimiter, scope);
      const response = await this.httpClient.fetchRaw(uploadUrl, 30000, context, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
        },
        body: rulesContent,
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => "");
        throw new McpError(
          response.status >= 500
            ? JsonRpcErrorCode.ServiceUnavailable
            : JsonRpcErrorCode.InvalidRequest,
          `Failed to upload custom bidding rules: ${response.status} ${response.statusText}`,
          {
            requestId: context?.requestId,
            httpStatus: response.status,
            customBiddingAlgorithmId,
            errorBody: errorBody.substring(0, 500),
            ...googleErrorFields(response.status, errorBody),
          }
        );
      }

      setSpanAttribute("dv360.rulesResourceName", ref.resourceName);

      return { resourceName: ref.resourceName };
    });
  }

  /**
   * Create a custom bidding rules resource (after uploading the rules file)
   * @param customBiddingAlgorithmId - The algorithm ID
   * @param rulesResourceName - Resource name from uploadCustomBiddingRules
   * @param context - Request context
   * @returns Created rules resource with state and details
   */
  async createCustomBiddingRules(
    customBiddingAlgorithmId: string,
    rulesResourceName: string,
    scope: CustomBiddingOwnerScope,
    context?: RequestContext
  ): Promise<CustomBiddingAlgorithmRules> {
    return withDV360ApiSpan("createCustomBiddingRules", customBiddingAlgorithmId, async () => {
      setSpanAttribute("dv360.customBiddingAlgorithmId", customBiddingAlgorithmId);

      const scopeQs = ownerScopeQueryParams(scope);
      const path = `/customBiddingAlgorithms/${customBiddingAlgorithmId}/rules${scopeQs ? `?${scopeQs}` : ""}`;

      await consumeDv360Quota(this.rateLimiter, scope);
      const response = await this.httpClient.fetch(path, context, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rules: { resourceName: rulesResourceName },
        }),
      });

      return CustomBiddingAlgorithmRulesSchema.parse(response);
    });
  }

  /**
   * List all rules for a custom bidding algorithm
   * @param customBiddingAlgorithmId - The algorithm ID
   * @param pageToken - Optional pagination token
   * @param pageSize - Optional page size
   * @param context - Request context
   * @returns List of rules with pagination
   */
  async listCustomBiddingRules(
    customBiddingAlgorithmId: string,
    pageToken: string | undefined,
    pageSize: number | undefined,
    scope: CustomBiddingOwnerScope,
    context?: RequestContext
  ): Promise<{ rules: CustomBiddingAlgorithmRules[]; nextPageToken?: string }> {
    return withDV360ApiSpan("listCustomBiddingRules", customBiddingAlgorithmId, async () => {
      setSpanAttribute("dv360.customBiddingAlgorithmId", customBiddingAlgorithmId);

      const params = new URLSearchParams();
      if (pageToken) params.append("pageToken", pageToken);
      if (pageSize) params.append("pageSize", pageSize.toString());
      if (scope.advertiserId) params.append("advertiserId", scope.advertiserId);
      if (scope.partnerId) params.append("partnerId", scope.partnerId);

      const path = `/customBiddingAlgorithms/${customBiddingAlgorithmId}/rules${params.toString() ? `?${params}` : ""}`;

      await consumeDv360Quota(this.rateLimiter, scope);
      const raw = await this.httpClient.fetch(path, context);
      const response = parsePaginatedList(raw, "customBiddingAlgorithmRules", `GET ${path}`);
      const rules = (response.customBiddingAlgorithmRules ?? []) as CustomBiddingAlgorithmRules[];

      setSpanAttribute("dv360.resultCount", rules.length);

      return {
        rules,
        nextPageToken: response.nextPageToken,
      };
    });
  }

  /**
   * Upload an asset (image or video) to DV360 via the multipart upload endpoint.
   *
   * Uses the upload base URL: POST /upload/displayvideo/v4/advertisers/{advertiserId}/assets
   *
   * @param advertiserId - The advertiser to upload the asset for
   * @param fileBuffer - The raw file bytes
   * @param filename - Original filename (used in Content-Disposition)
   * @param contentType - MIME type of the file (e.g., image/png, video/mp4)
   * @param context - Request context
   * @returns The created asset resource with assetId
   */
  async uploadAsset(
    advertiserId: string,
    fileBuffer: Buffer,
    filename: string,
    contentType: string,
    context?: RequestContext,
    onDispatch?: () => void
  ): Promise<{
    asset: { mediaId: string; content?: string };
    assignedTargetingOptions?: unknown[];
  }> {
    return withDV360ApiSpan("uploadAsset", advertiserId, async () => {
      setSpanAttribute("dv360.advertiserId", advertiserId);
      setSpanAttribute("dv360.filename", filename);
      setSpanAttribute("dv360.contentType", contentType);
      setSpanAttribute("dv360.fileSize", fileBuffer.length);

      // Fail fast before buffering the multipart body. The limit depends on
      // the asset type (images 10 MB, ZIP 200 MB, videos 1 GB).
      const limit = assetUploadLimit(contentType);
      if (fileBuffer.length > limit.bytes) {
        throw new McpError(
          JsonRpcErrorCode.InvalidParams,
          `File size ${(fileBuffer.length / MB).toFixed(1)} MB exceeds DV360's asset upload limit (${limit.label})`,
          { advertiserId, filename, contentType, fileSize: fileBuffer.length }
        );
      }

      // Every check that refuses before a request is behind us (#422).
      onDispatch?.();
      await this.rateLimiter.consume(`dv360:${advertiserId}`, 1);

      // Google media-upload endpoints require uploadType in the query string —
      // multipart sends the JSON metadata + file bytes together in one POST.
      const uploadUrl = `${this.httpClient.getUploadBaseUrl()}/advertisers/${advertiserId}/assets?uploadType=multipart`;

      // DV360 asset upload uses multipart/related:
      // Part 1: JSON metadata
      // Part 2: Binary file data
      const boundary = `boundary_${Date.now()}_${Math.random().toString(36).substring(2)}`;

      const jsonPart = JSON.stringify({ filename });
      const bodyParts = [
        `--${boundary}\r\n`,
        `Content-Type: application/json; charset=UTF-8\r\n\r\n`,
        `${jsonPart}\r\n`,
        `--${boundary}\r\n`,
        `Content-Type: ${contentType}\r\n`,
        `Content-Transfer-Encoding: binary\r\n\r\n`,
      ];

      // Build the multipart body with binary data
      const headerBuffer = Buffer.from(bodyParts.join(""));
      const footerBuffer = Buffer.from(`\r\n--${boundary}--\r\n`);
      const body = Buffer.concat([headerBuffer, fileBuffer, footerBuffer]);

      this.logger.debug(
        { uploadUrl, advertiserId, filename, contentType, requestId: context?.requestId },
        "Uploading asset to DV360"
      );

      const response = await this.httpClient.fetchRaw(uploadUrl, 120_000, context, {
        method: "POST",
        headers: {
          "Content-Type": `multipart/related; boundary=${boundary}`,
        },
        body,
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => "");
        throw new McpError(
          response.status >= 500
            ? JsonRpcErrorCode.ServiceUnavailable
            : JsonRpcErrorCode.InvalidRequest,
          `Failed to upload asset to DV360: ${response.status} ${response.statusText}`,
          {
            requestId: context?.requestId,
            httpStatus: response.status,
            advertiserId,
            filename,
            errorBody: errorBody.substring(0, 500),
            ...googleErrorFields(response.status, errorBody),
          }
        );
      }

      return (await response.json()) as {
        asset: { mediaId: string; content?: string };
        assignedTargetingOptions?: unknown[];
      };
    });
  }

  /**
   * Duplicate a DV360 insertion order or line item. The copy never lands in a
   * running state.
   *
   * - **lineItem** uses DV360's native `POST advertisers/{a}/lineItems/{l}:duplicate`
   *   (v4 Discovery `advertisers.lineItems.duplicate`, request
   *   `DuplicateLineItemRequest{targetDisplayName, containsEuPoliticalAds}`,
   *   response `DuplicateLineItemResponse{duplicateLineItemId}`). The copy is
   *   made server-side, so the line item's assigned targeting sub-resources are
   *   not dropped the way a GET→POST copy drops them. The created copy is
   *   re-read; if it came back `ENTITY_STATUS_ACTIVE` it is patched to
   *   `ENTITY_STATUS_PAUSED` before returning.
   * - **insertionOrder** has no native duplicate method in v4, so it is copied
   *   GET → strip server-assigned fields → POST create, with `entityStatus`
   *   forced to `ENTITY_STATUS_DRAFT` — the only status `CreateInsertionOrder`
   *   accepts (Discovery `InsertionOrder.entityStatus`).
   *
   * @param entityType - Entity type to duplicate (insertionOrder, lineItem)
   * @param ids - Entity IDs including advertiserId and the entity ID
   * @param displayName - Optional override display name for the copy
   * @param context - Request context
   * @param onDispatch - Called just before the request that creates the copy,
   *   after the source read: a failure before it sent no write (#422)
   * @returns The newly created entity
   */
  async duplicateEntity(
    entityType: string,
    ids: Record<string, string>,
    displayName?: string,
    context?: RequestContext,
    onDispatch?: () => void
  ): Promise<unknown> {
    return withDV360ApiSpan("duplicateEntity", entityType, async () => {
      setSpanAttribute("dv360.entityType", entityType);

      if (entityType === "lineItem") {
        return this.duplicateLineItemNative(ids, displayName, context, onDispatch);
      }
      if (entityType !== "insertionOrder") {
        throw new McpError(
          JsonRpcErrorCode.InvalidParams,
          `Entity type ${entityType} cannot be duplicated (supported: insertionOrder, lineItem)`,
          { entityType }
        );
      }

      // Fetch the source entity
      const source = (await this.getEntity(entityType, ids, context)) as Record<string, unknown>;

      // Strip read-only / server-generated fields. entityStatus stays because
      // DV360's create schemas require it; it is forced to DRAFT below.
      const readOnlyFields = [
        "name", // resource name (e.g., advertisers/123/insertionOrders/456)
        `${entityType}Id`, // server-assigned ID
        "updateTime",
        "createTime",
      ];

      const copyData: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(source)) {
        if (!readOnlyFields.includes(key)) {
          copyData[key] = value;
        }
      }

      // CreateInsertionOrder accepts only ENTITY_STATUS_DRAFT, so the copy
      // always lands non-running; the caller activates it after review.
      copyData.entityStatus = "ENTITY_STATUS_DRAFT";
      copyData.displayName = copyDisplayName(displayName, source.displayName);
      if (copyData.displayName === undefined) delete copyData.displayName;

      // Create the copy using the parent IDs
      const parentIds: Record<string, string> = {};
      for (const [key, val] of Object.entries(ids)) {
        if (key !== `${entityType}Id`) {
          parentIds[key] = val;
        }
      }

      onDispatch?.();
      return this.createEntity(entityType, parentIds, copyData, context);
    });
  }

  /**
   * Native line-item duplicate (`lineItems:duplicate`). See {@link duplicateEntity}.
   */
  private async duplicateLineItemNative(
    ids: Record<string, string>,
    displayName: string | undefined,
    context?: RequestContext,
    onDispatch?: () => void
  ): Promise<unknown> {
    const { advertiserId, lineItemId } = ids;
    if (!advertiserId || !lineItemId) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        "advertiserId and lineItemId are required to duplicate a line item",
        { providedIds: Object.keys(ids) }
      );
    }

    // Read the source for the default copy name and its EU-political-ads
    // declaration, which DV360 requires on every new line item.
    const source = (await this.getEntity("lineItem", ids, context)) as Record<string, unknown>;

    const body: Record<string, unknown> = {};
    const targetDisplayName = copyDisplayName(displayName, source.displayName);
    if (targetDisplayName !== undefined) body.targetDisplayName = targetDisplayName;
    if (typeof source.containsEuPoliticalAds === "string") {
      body.containsEuPoliticalAds = source.containsEuPoliticalAds;
    }

    await this.rateLimiter.consume(`dv360:${advertiserId}`, 1);
    setSpanAttribute("dv360.advertiserId", advertiserId);

    onDispatch?.();
    const response = (await this.httpClient.fetch(
      `/advertisers/${advertiserId}/lineItems/${lineItemId}:duplicate`,
      context,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      // Discovery: "This method regularly experiences high latency. We
      // recommend increasing your default timeout".
      { timeoutMs: DV360_HIGH_LATENCY_TIMEOUT_MS }
    )) as { duplicateLineItemId?: string } | undefined;

    const newLineItemId = response?.duplicateLineItemId;
    if (!newLineItemId) {
      throw new McpError(
        JsonRpcErrorCode.InternalError,
        "DV360 lineItems:duplicate returned no duplicateLineItemId",
        { advertiserId, lineItemId, response }
      );
    }
    setSpanAttribute("dv360.duplicateLineItemId", newLineItemId);

    const copyIds = { advertiserId, lineItemId: String(newLineItemId) };
    try {
      const copy = (await this.getEntity("lineItem", copyIds, context)) as Record<string, unknown>;
      if (copy?.entityStatus === "ENTITY_STATUS_ACTIVE") {
        // Safety: a duplicate must never start spending without an explicit,
        // reviewed activation.
        return await this.updateEntity(
          "lineItem",
          copyIds,
          { entityStatus: "ENTITY_STATUS_PAUSED" },
          "entityStatus",
          context,
          copy
        );
      }
      return copy;
    } catch (error) {
      throw new McpError(
        JsonRpcErrorCode.InternalError,
        `DV360 created duplicate line item ${newLineItemId}, but its status could not be read back or made non-running: ${
          error instanceof Error ? error.message : String(error)
        }. Check it with dv360_get_entity before retrying — a retry creates another copy.`,
        { advertiserId, sourceLineItemId: lineItemId, duplicateLineItemId: String(newLineItemId) }
      );
    }
  }

  /**
   * Read a line item's delivery configuration and its assigned targeting, as
   * context for delivery planning.
   *
   * There is no advertiser-level default/forecast variant: the former
   * `lineItems:generateDefault` method is absent from DV360 v2, v3 and v4
   * Discovery, so a line item is required.
   *
   * @param advertiserId - The advertiser ID
   * @param lineItemId - Existing line item to read
   * @param context - Request context
   */
  async getDeliveryEstimate(
    advertiserId: string,
    lineItemId: string,
    context?: RequestContext
  ): Promise<Record<string, unknown>> {
    return withDV360ApiSpan("getDeliveryEstimate", advertiserId, async () => {
      setSpanAttribute("dv360.advertiserId", advertiserId);
      setSpanAttribute("dv360.lineItemId", lineItemId);

      // One token per DV360 call: the line item GET and the targeting GET each
      // draw their own (#236: this used to draw one for both).
      await consumeDv360Quota(this.rateLimiter, { advertiserId });

      // Fetch line item details including budget and targeting info
      const lineItem = (await this.httpClient.fetch(
        `/advertisers/${advertiserId}/lineItems/${lineItemId}`,
        context
      )) as Record<string, unknown>;

      // Fetch targeting assigned to this line item.
      // The v4 method is on the lineItems collection, not the resource:
      // GET /advertisers/{advertiserId}/lineItems:bulkListAssignedTargetingOptions?lineItemIds={id}
      await consumeDv360Quota(this.rateLimiter, { advertiserId });
      const targeting = (await this.httpClient.fetch(
        `/advertisers/${advertiserId}/lineItems:bulkListAssignedTargetingOptions?lineItemIds=${encodeURIComponent(lineItemId)}`,
        context
      )) as Record<string, unknown>;

      return {
        lineItem,
        assignedTargetingOptions: targeting,
        source: "lineItem",
      };
    });
  }

  /**
   * List custom bidding algorithms with partnerId/advertiserId as proper query params.
   *
   * The DV360 API requires partnerId and advertiserId as top-level query parameters,
   * not as filter expressions. Only one of the two may be specified per request.
   *
   * @param partnerId - Partner ID (mutually exclusive with advertiserId)
   * @param advertiserId - Advertiser ID (mutually exclusive with partnerId)
   * @param filter - Optional filter expression (valid fields: customBiddingAlgorithmType, displayName, entityStatus, advertiserId, sharedWith)
   * @param pageToken - Optional pagination token
   * @param pageSize - Optional page size
   * @param context - Request context
   */
  async listCustomBiddingAlgorithmsEntities(
    partnerId?: string,
    advertiserId?: string,
    filter?: string,
    pageToken?: string,
    pageSize?: number,
    context?: RequestContext
  ): Promise<{ entities: unknown[]; nextPageToken?: string }> {
    return withDV360ApiSpan(
      "listCustomBiddingAlgorithmsEntities",
      "customBiddingAlgorithm",
      async () => {
        const params = new URLSearchParams();
        if (partnerId) {
          params.append("partnerId", partnerId);
          setSpanAttribute("dv360.partnerId", partnerId);
        }
        if (advertiserId) {
          params.append("advertiserId", advertiserId);
          setSpanAttribute("dv360.advertiserId", advertiserId);
        }
        if (filter) params.append("filter", filter);
        if (pageToken) params.append("pageToken", pageToken);
        if (pageSize) params.append("pageSize", pageSize.toString());

        const path = `/customBiddingAlgorithms${params.toString() ? `?${params}` : ""}`;
        setSpanAttribute("dv360.apiPath", "/customBiddingAlgorithms");

        await consumeDv360Quota(this.rateLimiter, { advertiserId, partnerId });

        const raw = await this.httpClient.fetch(path, context);
        const response = parsePaginatedList(raw, "customBiddingAlgorithms", `GET ${path}`);
        const entities = response.customBiddingAlgorithms ?? [];
        setSpanAttribute("dv360.resultCount", entities.length);

        return {
          entities,
          nextPageToken: response.nextPageToken,
        };
      }
    );
  }

  /**
   * Get a specific custom bidding rules resource
   * @param customBiddingAlgorithmId - The algorithm ID
   * @param customBiddingAlgorithmRulesId - The rules ID
   * @param context - Request context
   * @returns Rules resource with state and details
   */
  async getCustomBiddingRules(
    customBiddingAlgorithmId: string,
    customBiddingAlgorithmRulesId: string,
    scope: CustomBiddingOwnerScope,
    context?: RequestContext
  ): Promise<CustomBiddingAlgorithmRules> {
    return withDV360ApiSpan("getCustomBiddingRules", customBiddingAlgorithmId, async () => {
      setSpanAttribute("dv360.customBiddingAlgorithmId", customBiddingAlgorithmId);
      setSpanAttribute("dv360.customBiddingAlgorithmRulesId", customBiddingAlgorithmRulesId);

      const scopeQs = ownerScopeQueryParams(scope);
      const path = `/customBiddingAlgorithms/${customBiddingAlgorithmId}/rules/${customBiddingAlgorithmRulesId}${scopeQs ? `?${scopeQs}` : ""}`;

      await consumeDv360Quota(this.rateLimiter, scope);
      return CustomBiddingAlgorithmRulesSchema.parse(await this.httpClient.fetch(path, context));
    });
  }
}

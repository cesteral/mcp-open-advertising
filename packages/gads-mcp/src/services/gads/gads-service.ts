// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { GAdsHttpClient } from "./gads-http-client.js";
import type { BulkCapacityCheck, RateLimiter } from "@cesteral/shared";
import { McpError, JsonRpcErrorCode, type RequestContext } from "@cesteral/shared";
import {
  getEntityConfig,
  buildMutateUrl,
  buildResourceName,
  assertMutateOpSupported,
  type GAdsEntityType,
  type MutateOp,
} from "../../mcp-server/tools/utils/entity-mapping.js";
import { buildListQuery, buildGetByIdQuery } from "../../mcp-server/tools/utils/gaql-helpers.js";
import {
  CAMPAIGN_BIDDING_SELECT_FIELDS,
  CAMPAIGN_DUPLICATE_BUDGET_SELECT_FIELDS,
} from "../../mcp-server/tools/utils/duplicate-copy.js";
import type { GoogleAdsQueryRow } from "./types.js";
import type { GAdsErrorDetail } from "./gads-http-client.js";
import { buildReadChangedValues, bulkRowOutcomeOfFailure } from "@cesteral/shared";
import type { BulkRowOutcome, ChangedValue, RowChangedValues } from "@cesteral/shared";
import {
  gadsRowFailureOutcome,
  mutateAnswerOutcome,
  mutateRowOutcome,
  partialFailureErrors,
} from "./write-outcome.js";

export type { GoogleAdsQueryRow };

/** One ad group of `adjustBids`; `outcome` is what its write did (#444). */
/** An ad group's bids as `gads_adjust_bids`' dry run reads them (#526). */
export interface AdGroupBids {
  adGroupId: string;
  name?: string;
  status?: string;
  cpcBidMicros?: string;
  cpmBidMicros?: string;
}

/**
 * The `adGroups:mutate` update operation `gads_adjust_bids` sends for one ad
 * group: only the bid fields given, masked by `updateMask`. The real call and
 * its dry run (#526) both build it here, so the dry run validates exactly what
 * the write would send.
 */
export function bidUpdateOperation(
  customerId: string,
  adjustment: { adGroupId: string; cpcBidMicros?: string; cpmBidMicros?: string }
): { update: Record<string, unknown>; updateMask: string } {
  const update: Record<string, unknown> = {};
  const maskFields: string[] = [];
  if (adjustment.cpcBidMicros !== undefined) {
    update.cpcBidMicros = adjustment.cpcBidMicros;
    maskFields.push("cpcBidMicros");
  }
  if (adjustment.cpmBidMicros !== undefined) {
    update.cpmBidMicros = adjustment.cpmBidMicros;
    maskFields.push("cpmBidMicros");
  }
  return {
    update: {
      ...update,
      resourceName: buildResourceName("adGroup", customerId, adjustment.adGroupId),
    },
    updateMask: maskFields.join(","),
  };
}

export interface AdjustBidsRow {
  adGroupId: string;
  adGroupName?: string;
  success: boolean;
  outcome: BulkRowOutcome;
  previousCpcBidMicros?: string;
  previousCpmBidMicros?: string;
  newCpcBidMicros?: string;
  newCpmBidMicros?: string;
  /** The bids this row changed (`cpcBidMicros`, `cpmBidMicros`), on an applied row (#514). */
  changed?: ChangedValue[];
  error?: string;
}

/**
 * The bids an adjustment changes from `before`. Only the ones it sends are
 * listed, and one Google did not return claims no previous value.
 */
export function changedBids(
  before: { cpcBidMicros?: string; cpmBidMicros?: string },
  sent: { cpcBidMicros?: string; cpmBidMicros?: string }
): RowChangedValues {
  return buildReadChangedValues(
    before,
    sent,
    (["cpcBidMicros", "cpmBidMicros"] as const).filter((field) => sent[field] !== undefined)
  );
}

/** The value of a GAQL field (`ad_group_ad.ad.id`) in a REST row, whose keys are lowerCamelCase. */
function gaqlValue(row: unknown, field: string): unknown {
  return field
    .replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())
    .split(".")
    .reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], row);
}

/**
 * A `validateOnly` verdict. `errors` holds one message per Google Ads error;
 * `issues` (when Google's error body was parsed) pairs each with the failing
 * field, relative to the entity (`entityFieldPath`), or "" when none is named.
 */
export interface GAdsValidationVerdict {
  valid: boolean;
  errors?: string[];
  issues?: Array<{ field: string; message: string }>;
  /**
   * On a refusal: whether the 400's body was the Google Ads error envelope
   * carrying a `GoogleAdsFailure` (the error Google documents for a rejected
   * request), as `googleAdsErrorFields` recognises it. A bare or unrecognised
   * 400 (a front end's or proxy's) is `false`.
   */
  googleAdsFailure?: boolean;
}

/**
 * A Google Ads request field path relative to the operation's entity:
 * `operations[0].create.ad.display_url` → `ad.display_url`. A path that does
 * not start at an operation is returned unchanged.
 */
export function entityFieldPath(fieldPath: string): string {
  return fieldPath.replace(/^operations(\[\d+\])?\.(create|update|remove)\.?/, "");
}

/**
 * A field path of the duplicate's `googleAds:mutate` relative to the campaign:
 * `mutate_operations[1].campaign_operation.create.name` → `name`, and the new
 * budget's `mutate_operations[0].campaign_budget_operation.create.amount_micros`
 * → `campaign_budget.amount_micros`. Anything else is returned unchanged.
 */
export function campaignWithBudgetFieldPath(fieldPath: string): string {
  return fieldPath
    .replace(/^mutate_operations(\[\d+\])?\.campaign_operation\.(create|update|remove)\.?/, "")
    .replace(
      /^mutate_operations(\[\d+\])?\.campaign_budget_operation\.(create|update|remove)\.?/,
      "campaign_budget."
    );
}

/**
 * The temporary resource name the duplicate's new budget is created under, so
 * the campaign create in the same `googleAds:mutate` can reference it.
 * basis: Google Ads API v26 Discovery (revision 20261208),
 * `customers.googleAds.mutate`: "if a campaign budget is created with
 * `resource_name` equal to `customers/123/campaignBudgets/-1`, that resource
 * name can be reused in the `Campaign.budget` field in the same request. …
 * To create a temp resource name, put a negative number in the part of the
 * name that the server would normally allocate."
 */
export function tempCampaignBudgetResourceName(customerId: string): string {
  return `customers/${customerId}/campaignBudgets/-1`;
}

/** One entity of `bulkUpdateStatus`; `outcome` is what its write did (#444). */
export interface BulkStatusRow {
  entityId: string;
  success: boolean;
  outcome: BulkRowOutcome;
  error?: string;
}

/**
 * Prefix marking a cursor this service minted (as opposed to a raw upstream
 * `next_page_token`, which is passed through unchanged).
 */
const GAQL_CURSOR_PREFIX = "gadsq1.";

interface GaqlCursor {
  /** Upstream page token of the page to (re-)read; undefined = first page. */
  pageToken?: string;
  /** Rows of that page already returned to the caller. */
  skip: number;
}

/** @internal Exported for tests. */
export function encodeGaqlCursor(cursor: GaqlCursor): string {
  if (cursor.skip === 0 && cursor.pageToken) return cursor.pageToken;
  const payload = JSON.stringify({ t: cursor.pageToken ?? null, s: cursor.skip });
  return GAQL_CURSOR_PREFIX + Buffer.from(payload, "utf8").toString("base64url");
}

/** @internal Exported for tests. */
export function decodeGaqlCursor(cursor: string | undefined): GaqlCursor {
  if (!cursor) return { skip: 0 };
  if (!cursor.startsWith(GAQL_CURSOR_PREFIX)) return { pageToken: cursor, skip: 0 };
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor.slice(GAQL_CURSOR_PREFIX.length), "base64url").toString("utf8")
    ) as { t?: unknown; s?: unknown };
    const skip = parsed.s;
    const token = parsed.t;
    if (
      typeof skip === "number" &&
      Number.isInteger(skip) &&
      skip >= 0 &&
      (token === null || typeof token === "string")
    ) {
      return { pageToken: token ?? undefined, skip };
    }
  } catch {
    // fall through
  }
  throw new McpError(
    JsonRpcErrorCode.InvalidParams,
    "Invalid pageToken: pass back the nextPageToken value from a previous response unchanged."
  );
}

/** An ad or keyword is named by `{adGroupId}~{id}`: its own id is unique only in its ad group. */
function hasCompositeId(entityType: GAdsEntityType): boolean {
  return entityType === "ad" || entityType === "keyword";
}

/** Whether `id` has the form {@link GAdsService.readStatuses} takes for this entity type. */
export function isStatusEntityId(entityType: GAdsEntityType, id: string): boolean {
  return (hasCompositeId(entityType) ? /^\d+~\d+$/ : /^\d+$/).test(id);
}

/**
 * Google Ads Service — GAQL queries, account listing, and generic CRUD
 * via the Google Ads REST API v26.
 *
 * Read operations use GAQL via POST /customers/{customerId}/googleAds:search
 * Write operations use POST /customers/{customerId}/{resources}:mutate
 */
export class GAdsService {
  constructor(
    private readonly logger: Logger,
    private readonly rateLimiter: RateLimiter,
    private readonly httpClient: GAdsHttpClient
  ) {}

  /** Customer time zone reads, one per customer per session. */
  private readonly customerTimeZones = new Map<string, Promise<string>>();

  /**
   * The customer account's IANA time zone, the one reporting dates are
   * evaluated in. Read once per customer and kept for the session; a failed
   * read is not kept.
   *
   * basis: `customer.time_zone` ("Immutable. The local timezone ID of the
   * customer."), Google Ads API v26 Discovery document, `Resources__Customer`.
   */
  getCustomerTimeZone(customerId: string, context?: RequestContext): Promise<string> {
    const cached = this.customerTimeZones.get(customerId);
    if (cached) return cached;
    const pending = this.gaqlSearch(
      customerId,
      "SELECT customer.time_zone FROM customer",
      1,
      undefined,
      context
    ).then(({ results }) => {
      const zone = (results[0] as Record<string, any> | undefined)?.customer?.timeZone;
      if (typeof zone !== "string" || zone.length === 0) {
        throw new McpError(
          JsonRpcErrorCode.InternalError,
          `Google Ads returned no time_zone for customer ${customerId}`
        );
      }
      return zone;
    });
    this.customerTimeZones.set(customerId, pending);
    pending.catch(() => this.customerTimeZones.delete(customerId));
    return pending;
  }

  /** Customer currency reads, one per customer per session. */
  private readonly customerCurrencies = new Map<string, Promise<string>>();

  /**
   * The customer account's ISO 4217 currency code, which every micros amount
   * on that customer is denominated in. Read once per customer and kept for
   * the session; a failed read is not kept, so the next call retries.
   *
   * basis: `Resources__Customer.currencyCode` ("Immutable. The currency in
   * which the account operates. A subset of the currency codes from the ISO
   * 4217 standard is supported."), Google Ads API v26 Discovery document
   * (googleads.googleapis.com/$discovery/rest?version=v26, revision 20261110;
   * also in tests/fixtures/google-ads-discovery-extract.json). Immutable, so
   * one read per customer is enough. Read with GAQL
   * `SELECT customer.currency_code FROM customer`.
   */
  getCustomerCurrency(customerId: string, context?: RequestContext): Promise<string> {
    const cached = this.customerCurrencies.get(customerId);
    if (cached) return cached;
    const pending = this.gaqlSearch(
      customerId,
      "SELECT customer.currency_code FROM customer",
      1,
      undefined,
      context
    ).then(({ results }) => {
      const customer = (results[0] as Record<string, any> | undefined)?.customer;
      const code = customer?.currencyCode ?? customer?.currency_code;
      if (typeof code !== "string" || code.length === 0) {
        throw new McpError(
          JsonRpcErrorCode.InternalError,
          `Google Ads returned no currency_code for customer ${customerId}`
        );
      }
      return code;
    });
    this.customerCurrencies.set(customerId, pending);
    pending.catch(() => this.customerCurrencies.delete(customerId));
    return pending;
  }

  /**
   * The bulk-capacity projection input for a batch this service would run
   * against one customer. Every call here consumes one token from
   * `gads:${customerId}`; `costPerItem` lists the token cost of each `consume`
   * one item makes, in order. Pass the result to `assertBulkCapacity` (execute)
   * or `projectBulkCapacity` (dry run).
   */
  bulkCapacityCheck(
    toolName: string,
    customerId: string,
    itemCount: number,
    costPerItem: readonly number[]
  ): BulkCapacityCheck {
    return {
      rateLimiter: this.rateLimiter,
      toolName,
      itemCount,
      buckets: [{ key: `gads:${customerId}`, costPerItem }],
    };
  }

  // ─── GAQL Search ──────────────────────────────────────────────────

  /**
   * Execute a GAQL query against the Google Ads API via `googleAds:search`.
   *
   * **Never sends `pageSize`.** The Discovery document (v23 through v26) for
   * `SearchGoogleAdsRequest.pageSize` reads: "Google Ads API returns a
   * `PAGE_SIZE_NOT_SUPPORTED` error if this field is set in the request body."
   * The API returns fixed pages of up to 10,000 rows, so `maxRows` is applied
   * client-side here, following `nextPageToken` until it is satisfied.
   *
   * The returned `nextPageToken` is a cursor for THIS method, not always a raw
   * upstream token. When `maxRows` falls on a page boundary it is the upstream
   * `next_page_token` itself; when it falls mid-page it encodes the page's
   * token plus how many of that page's rows were already returned, so the rows
   * between `maxRows` and the end of a 10,000-row page stay reachable. Either
   * form is accepted back as `pageToken`, as is any raw upstream token.
   *
   * @param maxRows Upper bound on rows returned. Omit to return exactly one
   *   upstream page (up to 10,000 rows).
   */
  async gaqlSearch(
    customerId: string,
    query: string,
    maxRows?: number,
    pageToken?: string,
    context?: RequestContext
  ): Promise<{ results: GoogleAdsQueryRow[]; nextPageToken?: string; totalResultsCount?: number }> {
    let { pageToken: upstreamToken, skip } = decodeGaqlCursor(pageToken);
    const limit = maxRows && maxRows > 0 ? maxRows : undefined;
    const results: GoogleAdsQueryRow[] = [];
    let nextPageToken: string | undefined;
    let totalResultsCount: number | undefined;

    for (;;) {
      const page = await this.searchPage(customerId, query, upstreamToken, context);
      totalResultsCount ??= page.totalResultsCount;

      const available = page.results.slice(skip);
      const taken = limit === undefined ? available : available.slice(0, limit - results.length);
      results.push(...taken);

      if (taken.length < available.length) {
        // Bound reached mid-page: resume from the next unreturned row of it.
        nextPageToken = encodeGaqlCursor({
          pageToken: upstreamToken,
          skip: skip + taken.length,
        });
        break;
      }
      if (!page.nextPageToken) break;
      if (limit === undefined || results.length >= limit || page.results.length === 0) {
        nextPageToken = page.nextPageToken;
        break;
      }
      upstreamToken = page.nextPageToken;
      skip = 0;
    }

    return { results, nextPageToken, totalResultsCount };
  }

  /** One raw `googleAds:search` call. The body carries only `query` and `pageToken`. */
  private async searchPage(
    customerId: string,
    query: string,
    pageToken: string | undefined,
    context?: RequestContext
  ): Promise<{ results: GoogleAdsQueryRow[]; nextPageToken?: string; totalResultsCount?: number }> {
    await this.rateLimiter.consume(`gads:${customerId}`);

    this.logger.debug({ customerId, query: query.substring(0, 200) }, "Executing GAQL search");

    const body: Record<string, unknown> = { query };
    if (pageToken) {
      body.pageToken = pageToken;
    }

    const result = (await this.httpClient.fetch(
      `/customers/${customerId}/googleAds:search`,
      context,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      // GAQL search reads; it carries no mutation, so a 429 or 5xx is safe to re-send.
      { readOnly: true }
    )) as Record<string, unknown>;

    return {
      results: ((result.results as unknown[]) || []) as GoogleAdsQueryRow[],
      nextPageToken: (result.nextPageToken as string | undefined) || undefined,
      totalResultsCount:
        result.totalResultsCount === undefined ? undefined : Number(result.totalResultsCount),
    };
  }

  // ─── Account Listing ──────────────────────────────────────────────

  /**
   * List all Google Ads accounts accessible to the authenticated user.
   * Uses the CustomerService:listAccessibleCustomers endpoint.
   */
  async listAccessibleCustomers(context?: RequestContext): Promise<{ resourceNames: string[] }> {
    await this.rateLimiter.consume("gads:global");

    // This endpoint doesn't require a customer ID in the path
    const result = (await this.httpClient.fetch("/customers:listAccessibleCustomers", context, {
      method: "GET",
    })) as Record<string, unknown>;

    return {
      resourceNames: (result.resourceNames as string[]) || [],
    };
  }

  // ─── Entity Read Operations ───────────────────────────────────────

  /**
   * Get a single entity by type and ID using a GAQL query.
   */
  async getEntity(
    entityType: GAdsEntityType,
    customerId: string,
    entityId: string,
    context?: RequestContext
  ): Promise<GoogleAdsQueryRow> {
    const query = buildGetByIdQuery(entityType, entityId);
    const { results } = await this.gaqlSearch(customerId, query, 1, undefined, context);

    if (results.length === 0) {
      throw new McpError(
        JsonRpcErrorCode.NotFound,
        `${entityType} with ID ${entityId} not found in customer ${customerId}`
      );
    }

    return results[0];
  }

  /**
   * Read a campaign for `gads_duplicate_entity`: the default fields plus its
   * bidding strategy type, portfolio strategy and standard-scheme parameters,
   * and whether its budget is explicitly shared (with what a new budget needs).
   * Kept separate from `getEntity` so `gads_get_entity` reads are unchanged.
   */
  async getCampaignForDuplicate(
    customerId: string,
    entityId: string,
    context?: RequestContext
  ): Promise<GoogleAdsQueryRow> {
    const query = buildGetByIdQuery("campaign", entityId, [
      ...CAMPAIGN_BIDDING_SELECT_FIELDS,
      ...CAMPAIGN_DUPLICATE_BUDGET_SELECT_FIELDS,
    ]);
    const { results } = await this.gaqlSearch(customerId, query, 1, undefined, context);

    if (results.length === 0) {
      throw new McpError(
        JsonRpcErrorCode.NotFound,
        `campaign with ID ${entityId} not found in customer ${customerId}`
      );
    }

    return results[0];
  }

  /**
   * List entities of a given type with optional GAQL filters.
   */
  async listEntities(
    entityType: GAdsEntityType,
    customerId: string,
    filters?: Record<string, string>,
    pageSize?: number,
    pageToken?: string,
    orderBy?: string,
    context?: RequestContext
  ): Promise<{
    entities: GoogleAdsQueryRow[];
    nextPageToken?: string;
    totalResultsCount?: number;
  }> {
    const query = buildListQuery(entityType, filters, orderBy);
    const result = await this.gaqlSearch(customerId, query, pageSize, pageToken, context);

    return {
      entities: result.results,
      nextPageToken: result.nextPageToken,
      totalResultsCount: result.totalResultsCount,
    };
  }

  // ─── Mutate Operations ────────────────────────────────────────────

  /**
   * Create a new entity using the :mutate endpoint.
   *
   * Google Ads mutate uses:
   *   POST /customers/{customerId}/{resource}:mutate
   *   Body: { operations: [{ create: { ...fields } }] }
   */
  async createEntity(
    entityType: GAdsEntityType,
    customerId: string,
    data: Record<string, unknown>,
    context?: RequestContext
  ): Promise<unknown> {
    assertMutateOpSupported(entityType, "create");
    await this.rateLimiter.consume(`gads:${customerId}`);

    this.logger.debug({ entityType, customerId }, "Creating Google Ads entity");

    const mutateUrl = buildMutateUrl(entityType, customerId);

    const result = await this.httpClient.fetch(mutateUrl, context, {
      method: "POST",
      body: JSON.stringify({
        operations: [{ create: data }],
      }),
    });

    return result;
  }

  /**
   * Update an existing entity using the :mutate endpoint with updateMask.
   *
   * Google Ads mutate update uses:
   *   POST /customers/{customerId}/{resource}:mutate
   *   Body: { operations: [{ update: { ...fields, resourceName }, updateMask: "field1,field2" }] }
   */
  async updateEntity(
    entityType: GAdsEntityType,
    customerId: string,
    entityId: string,
    data: Record<string, unknown>,
    updateMask: string,
    context?: RequestContext
  ): Promise<unknown> {
    assertMutateOpSupported(entityType, "update");
    await this.rateLimiter.consume(`gads:${customerId}`);

    this.logger.debug(
      { entityType, customerId, entityId, updateMask },
      "Updating Google Ads entity"
    );

    const resourceName = buildResourceName(entityType, customerId, entityId);
    const mutateUrl = buildMutateUrl(entityType, customerId);

    const result = await this.httpClient.fetch(mutateUrl, context, {
      method: "POST",
      body: JSON.stringify({
        operations: [
          {
            update: { ...data, resourceName },
            updateMask: updateMask,
          },
        ],
      }),
    });

    return result;
  }

  /**
   * Remove an entity using the :mutate endpoint.
   *
   * Google Ads mutate remove uses:
   *   POST /customers/{customerId}/{resource}:mutate
   *   Body: { operations: [{ remove: "customers/{id}/{resource}/{entityId}" }] }
   */
  async removeEntity(
    entityType: GAdsEntityType,
    customerId: string,
    entityId: string,
    context?: RequestContext
  ): Promise<unknown> {
    assertMutateOpSupported(entityType, "remove");
    await this.rateLimiter.consume(`gads:${customerId}`);

    this.logger.debug({ entityType, customerId, entityId }, "Removing Google Ads entity");

    const resourceName = buildResourceName(entityType, customerId, entityId);
    const mutateUrl = buildMutateUrl(entityType, customerId);

    const result = await this.httpClient.fetch(mutateUrl, context, {
      method: "POST",
      body: JSON.stringify({
        operations: [{ remove: resourceName }],
      }),
    });

    return result;
  }

  // ─── Validate (Dry-Run) ──────────────────────────────────────────

  /**
   * Validate an entity payload without creating or modifying it.
   *
   * Uses the Google Ads `validateOnly: true` flag on the :mutate endpoint
   * to perform server-side validation without side effects.
   *
   * - "create" mode: validates a create operation
   * - "update" mode: validates an update operation (requires entityId + updateMask)
   * - "remove" mode: validates a remove operation (requires entityId)
   */
  async validateEntity(
    entityType: GAdsEntityType,
    customerId: string,
    data: Record<string, unknown>,
    mode: "create" | "update" | "remove",
    entityId?: string,
    updateMask?: string,
    context?: RequestContext
  ): Promise<GAdsValidationVerdict> {
    try {
      assertMutateOpSupported(entityType, mode);
    } catch (err) {
      return { valid: false, errors: [(err as Error).message] };
    }
    await this.rateLimiter.consume(`gads:${customerId}`);

    this.logger.debug({ entityType, customerId, mode }, "Validating Google Ads entity (dry-run)");

    const mutateUrl = buildMutateUrl(entityType, customerId);

    let operations: Array<Record<string, unknown>>;

    if (mode === "update") {
      if (!entityId || !updateMask) {
        return {
          valid: false,
          errors: ["entityId and updateMask are required for update mode validation"],
        };
      }
      const resourceName = buildResourceName(entityType, customerId, entityId);
      operations = [
        {
          update: { ...data, resourceName },
          updateMask,
        },
      ];
    } else if (mode === "remove") {
      if (!entityId) {
        return { valid: false, errors: ["entityId is required for remove mode validation"] };
      }
      operations = [{ remove: buildResourceName(entityType, customerId, entityId) }];
    } else {
      operations = [{ create: data }];
    }

    try {
      await this.httpClient.fetch(mutateUrl, context, {
        method: "POST",
        body: JSON.stringify({
          operations,
          validateOnly: true,
        }),
      });
      return { valid: true };
    } catch (error: unknown) {
      return validationVerdictOf(error, entityFieldPath);
    }
  }

  /**
   * Create a campaign together with a new campaign budget for it, in one
   * atomic `googleAds:mutate`: the budget under a temporary resource name, then
   * the campaign referencing it. With `validateOnly` nothing is created.
   *
   * basis: Google Ads API v26 Discovery (revision 20261208),
   * `customers.googleAds.mutate` (POST `v26/customers/{+customerId}/googleAds:mutate`):
   * "This method supports atomic transactions with multiple types of resources
   * … you can atomically create a campaign and a campaign budget";
   * "Resources must be created with a temp name before the name can be
   * reused", so the budget operation comes first. `Services__MutateGoogleAdsRequest`
   * = { mutateOperations[], partialFailure, validateOnly, responseContentType };
   * `partialFailure` "If false, all operations will be carried out in one
   * transaction if and only if they are all valid. Default is false." It is
   * not sent, so a refused campaign create leaves no budget behind.
   * `Services__MutateOperation` carries `campaignBudgetOperation` /
   * `campaignOperation`; the answer's `mutateOperationResponses[]` carry
   * `campaignBudgetResult` / `campaignResult`, each with a `resourceName`.
   */
  async createCampaignWithNewBudget(
    customerId: string,
    budget: Record<string, unknown>,
    campaign: Record<string, unknown>,
    context?: RequestContext,
    validateOnly = false
  ): Promise<unknown> {
    await this.rateLimiter.consume(`gads:${customerId}`);
    this.logger.debug(
      { customerId, validateOnly },
      "Creating a Google Ads campaign with a new campaign budget"
    );
    const tempBudget = tempCampaignBudgetResourceName(customerId);
    return this.httpClient.fetch(`/customers/${customerId}/googleAds:mutate`, context, {
      method: "POST",
      body: JSON.stringify({
        mutateOperations: [
          { campaignBudgetOperation: { create: { ...budget, resourceName: tempBudget } } },
          { campaignOperation: { create: { ...campaign, campaignBudget: tempBudget } } },
        ],
        ...(validateOnly ? { validateOnly: true } : {}),
      }),
    });
  }

  /**
   * Validate {@link createCampaignWithNewBudget} with `validateOnly: true`.
   * A failing field is named relative to the campaign (the budget's as
   * `campaign_budget.<field>`).
   */
  async validateCampaignWithNewBudget(
    customerId: string,
    budget: Record<string, unknown>,
    campaign: Record<string, unknown>,
    context?: RequestContext
  ): Promise<GAdsValidationVerdict> {
    try {
      await this.createCampaignWithNewBudget(customerId, budget, campaign, context, true);
      return { valid: true };
    } catch (error: unknown) {
      return validationVerdictOf(error, campaignWithBudgetFieldPath);
    }
  }

  /**
   * The current status of the given entities, one GAQL query for all of them
   * (`gads_bulk_update_status` dry run, #514), keyed by the id each was asked
   * by. An id Google does not return is absent from the map. An ad or keyword
   * id is `{adGroupId}~{id}`; the ids must have that form, because they are
   * interpolated into GAQL.
   */
  async readStatuses(
    entityType: GAdsEntityType,
    customerId: string,
    entityIds: string[],
    context?: RequestContext
  ): Promise<Map<string, unknown>> {
    const { gaqlResource, idField, statusField } = getEntityConfig(entityType);
    if (!statusField) throw new Error(`readStatuses: ${entityType} has no status field`);
    if (entityIds.some((id) => !isStatusEntityId(entityType, id))) {
      throw new Error("readStatuses: malformed entity id");
    }
    const composite = hasCompositeId(entityType);
    const parts = entityIds.map((id) => id.split("~"));
    const list = (n: number) => [...new Set(parts.map((p) => p.at(n)!))].join(", ");
    const fields = [...(composite ? ["ad_group.id"] : []), idField, statusField];
    const where = [
      `${idField} IN (${list(-1)})`,
      ...(composite ? [`ad_group.id IN (${list(0)})`] : []),
    ];
    const query = `SELECT ${fields.join(", ")} FROM ${gaqlResource} WHERE ${where.join(" AND ")}`;
    const { results } = await this.gaqlSearch(customerId, query, undefined, undefined, context);

    const asked = new Set(entityIds);
    const statuses = new Map<string, unknown>();
    for (const row of results) {
      const id = gaqlValue(row, idField);
      const key = composite ? `${gaqlValue(row, "ad_group.id")}~${id}` : String(id);
      // The two IN lists also match pairs nobody asked for.
      if (asked.has(key)) statuses.set(key, gaqlValue(row, statusField));
    }
    return statuses;
  }

  /**
   * The current bids of the given ad groups, one GAQL query for all of them
   * (`gads_adjust_bids` dry run, #526). An id Google does not return is absent
   * from the map. The ids must be numeric (they are interpolated into GAQL).
   */
  async readAdGroupBids(
    customerId: string,
    adGroupIds: string[],
    context?: RequestContext
  ): Promise<Map<string, AdGroupBids>> {
    const ids = [...new Set(adGroupIds)];
    if (ids.some((id) => !/^\d+$/.test(id))) {
      throw new Error("readAdGroupBids: ad group ids must be numeric");
    }
    const query = `SELECT ad_group.id, ad_group.name, ad_group.status, ad_group.cpc_bid_micros, ad_group.cpm_bid_micros FROM ad_group WHERE ad_group.id IN (${ids.join(", ")})`;
    const { results } = await this.gaqlSearch(customerId, query, undefined, undefined, context);
    const bids = new Map<string, AdGroupBids>();
    for (const row of results as Array<Record<string, any>>) {
      const ag = row.adGroup ?? {};
      const id = ag.id?.toString();
      if (!id) continue;
      bids.set(id, {
        adGroupId: id,
        name: ag.name,
        status: ag.status,
        cpcBidMicros: ag.cpcBidMicros?.toString(),
        cpmBidMicros: ag.cpmBidMicros?.toString(),
      });
    }
    return bids;
  }

  /**
   * Google's verdict on a batch of bid updates: the operations the real
   * `gads_adjust_bids` would send (`bidUpdateOperation`), in one
   * `adGroups:mutate` with `validateOnly: true` (#526). The caller keeps at
   * most one update per ad group in a batch: Google refuses two operations on
   * one resource in one request (`ID_EXISTS_IN_MULTIPLE_MUTATES`). Issue field paths stay
   * as Google gave them (`operations[i]. …`), so each maps back to its row.
   * A 400 is a refusal (see `GAdsValidationVerdict.googleAdsFailure`); any
   * other failure is rethrown.
   */
  async validateBidAdjustments(
    customerId: string,
    adjustments: Array<{ adGroupId: string; cpcBidMicros?: string; cpmBidMicros?: string }>,
    context?: RequestContext
  ): Promise<GAdsValidationVerdict> {
    await this.rateLimiter.consume(`gads:${customerId}`);
    try {
      await this.httpClient.fetch(buildMutateUrl("adGroup", customerId), context, {
        method: "POST",
        body: JSON.stringify({
          operations: adjustments.map((a) => bidUpdateOperation(customerId, a)),
          validateOnly: true,
        }),
      });
      return { valid: true };
    } catch (error: unknown) {
      return validationVerdictOf(error, (fieldPath) => fieldPath);
    }
  }

  // ─── Bulk Operations ──────────────────────────────────────────────

  /**
   * Execute multiple mutate operations in a single API call.
   * Supports mixed create/update/remove operations.
   *
   * Each operation should be an object with one of: { create }, { update, updateMask }, or { remove }
   */
  async bulkMutate(
    entityType: GAdsEntityType,
    customerId: string,
    operations: Array<Record<string, unknown>>,
    partialFailure?: boolean,
    context?: RequestContext
  ): Promise<unknown> {
    for (const op of operations) {
      const kind: MutateOp | undefined =
        "create" in op
          ? "create"
          : "update" in op
            ? "update"
            : "remove" in op
              ? "remove"
              : undefined;
      if (!kind) {
        throw new McpError(
          JsonRpcErrorCode.InvalidParams,
          "Each bulk mutate operation must have one of: create, update, remove"
        );
      }
      assertMutateOpSupported(entityType, kind);
    }

    await this.rateLimiter.consume(`gads:${customerId}`);

    this.logger.debug(
      { entityType, customerId, operationCount: operations.length },
      "Executing bulk mutate"
    );

    const mutateUrl = buildMutateUrl(entityType, customerId);

    const body: Record<string, unknown> = { operations };
    if (partialFailure) {
      body.partialFailure = true;
    }

    const result = await this.httpClient.fetch(mutateUrl, context, {
      method: "POST",
      body: JSON.stringify(body),
    });

    return result;
  }

  // ─── Bid Adjustment ──────────────────────────────────────────────

  /**
   * Safe read-modify-write bid adjustment for ad groups.
   *
   * For each adjustment:
   * 1. Read: Fetch current ad group via GAQL to capture previous bid values
   * 2. Modify: Build update payload with new bid fields
   * 3. Write: Call :mutate with update operation and targeted updateMask
   *
   * Bid values are strings of micros (1,000,000 = $1.00 USD).
   */
  async adjustBids(
    customerId: string,
    adjustments: Array<{
      adGroupId: string;
      cpcBidMicros?: string;
      cpmBidMicros?: string;
    }>,
    context?: RequestContext
  ): Promise<{ results: AdjustBidsRow[] }> {
    const results: AdjustBidsRow[] = [];

    for (const adjustment of adjustments) {
      // The id is interpolated into GAQL and into the resource name, and an
      // ad group id is an int64 (Resources__AdGroup.id), so anything but
      // digits is refused before it can reach either.
      if (!/^\d+$/.test(adjustment.adGroupId)) {
        results.push({
          adGroupId: adjustment.adGroupId,
          success: false,
          outcome: "refused",
          error: `adGroupId must be a numeric ad group ID, got ${JSON.stringify(adjustment.adGroupId)}`,
        });
        continue;
      }
      // Set just before the update leaves; a failure before it is a refusal
      // (the read sent no write), a failure after it is classified by answer.
      let updateSent = false;
      try {
        // 1. Read — fetch current ad group to capture previous bids
        const readQuery = `SELECT ad_group.id, ad_group.name, ad_group.cpc_bid_micros, ad_group.cpm_bid_micros FROM ad_group WHERE ad_group.id = ${adjustment.adGroupId}`;
        const { results: rows } = await this.gaqlSearch(
          customerId,
          readQuery,
          1,
          undefined,
          context
        );

        if (rows.length === 0) {
          results.push({
            adGroupId: adjustment.adGroupId,
            success: false,
            outcome: "refused",
            error: `Ad group ${adjustment.adGroupId} not found in customer ${customerId}`,
          });
          continue;
        }

        const adGroupRow = rows[0] as Record<string, any>;
        const adGroup = adGroupRow.adGroup || {};
        const adGroupName = adGroup.name as string | undefined;
        const previousCpcBidMicros = adGroup.cpcBidMicros?.toString();
        const previousCpmBidMicros = adGroup.cpmBidMicros?.toString();

        // 2. Modify + 3. Write — only the bid fields being changed, the same
        // operation the dry run validates.
        const mutateUrl = buildMutateUrl("adGroup", customerId);

        updateSent = true;
        await this.rateLimiter.consume(`gads:${customerId}`);

        const answer = await this.httpClient.fetch(mutateUrl, context, {
          method: "POST",
          body: JSON.stringify({
            operations: [bidUpdateOperation(customerId, adjustment)],
          }),
        });

        // Only a result naming the ad group confirms the update.
        if (mutateAnswerOutcome(answer, 1).state !== "applied") {
          results.push({
            adGroupId: adjustment.adGroupId,
            adGroupName,
            success: false,
            outcome: "unknown",
            error:
              "Google Ads answered 2xx without a resource name for the update, so the bid change is not confirmed",
          });
          continue;
        }

        results.push({
          adGroupId: adjustment.adGroupId,
          adGroupName,
          success: true,
          outcome: "applied",
          previousCpcBidMicros,
          previousCpmBidMicros,
          newCpcBidMicros: adjustment.cpcBidMicros,
          newCpmBidMicros: adjustment.cpmBidMicros,
          ...changedBids(
            { cpcBidMicros: previousCpcBidMicros, cpmBidMicros: previousCpmBidMicros },
            adjustment
          ),
        });
      } catch (error: unknown) {
        const errorMessage = (error as { message?: string })?.message ?? String(error);
        this.logger.error(
          { adGroupId: adjustment.adGroupId, error: errorMessage },
          "Bid adjustment failed for ad group"
        );
        results.push({
          adGroupId: adjustment.adGroupId,
          success: false,
          outcome: updateSent
            ? gadsRowFailureOutcome(error)
            : bulkRowOutcomeOfFailure(error, { dispatched: false }),
          error: errorMessage,
        });
      }
    }

    return { results };
  }

  // ─── Bulk Operations ──────────────────────────────────────────────

  /**
   * Batch update the status for multiple entities of the same type.
   * Uses individual update operations combined into a single :mutate call.
   */
  async bulkUpdateStatus(
    entityType: GAdsEntityType,
    customerId: string,
    entityIds: string[],
    status: "ENABLED" | "PAUSED" | "REMOVED",
    context?: RequestContext
  ): Promise<{ results: BulkStatusRow[] }> {
    await this.rateLimiter.consume(`gads:${customerId}`);

    this.logger.debug(
      { entityType, customerId, count: entityIds.length, status },
      "Executing bulk status update"
    );

    const config = getEntityConfig(entityType);
    const mutateUrl = buildMutateUrl(entityType, customerId);

    // Reject entity types without a status field (e.g., campaignBudget, asset).
    // Decided locally, before any request: a refusal.
    if (!config.statusField && status !== "REMOVED") {
      return {
        results: entityIds.map((entityId) => ({
          entityId,
          success: false,
          outcome: "refused" as const,
          error: `Entity type "${entityType}" does not have a status field and cannot be set to ${status}`,
        })),
      };
    }

    // Determine the status field based on entity type
    const statusFieldParts = (config.statusField || "").split(".");
    const statusProperty = statusFieldParts[statusFieldParts.length - 1] || "status";

    // REMOVED uses remove operations; ENABLED/PAUSED use update operations.
    const operations =
      status === "REMOVED"
        ? entityIds.map((entityId) => ({
            remove: buildResourceName(entityType, customerId, entityId),
          }))
        : entityIds.map((entityId) => ({
            update: {
              resourceName: buildResourceName(entityType, customerId, entityId),
              [statusProperty]: status,
            },
            updateMask: statusProperty,
          }));

    try {
      // `partialFailure: true`: the 200 answer names each operation that failed,
      // so one row's failure never reads as the batch's.
      const result = (await this.httpClient.fetch(mutateUrl, context, {
        method: "POST",
        body: JSON.stringify({ operations, partialFailure: true }),
      })) as Record<string, unknown>;

      const partial = partialFailureErrors(result);
      return {
        results: entityIds.map((entityId, idx): BulkStatusRow => {
          const row = mutateRowOutcome(result, idx, partial);
          return row.outcome === "applied"
            ? { entityId, success: true, outcome: "applied" }
            : { entityId, success: false, outcome: row.outcome, error: row.error };
        }),
      };
    } catch (error: unknown) {
      const errorMessage = (error as { message?: string })?.message ?? String(error);
      // Sent with `partialFailure: true`: an error answer is never a refusal.
      const outcome = gadsRowFailureOutcome(error, true, true);
      return {
        results: entityIds.map((entityId) => ({
          entityId,
          success: false,
          outcome,
          error: errorMessage,
        })),
      };
    }
  }
}

/**
 * A thrown `validateOnly` mutate as a verdict. Only a 400 is Google Ads
 * judging the payload. A 401/403/429/5xx says nothing about validity, so it is
 * rethrown instead of being reported as "payload invalid" (the governed dry
 * runs already treat a thrown validate as a failure to validate, not a
 * verdict). One entry per Google Ads error, each naming the failing field
 * (through `fieldOf`) when Google gives one. Without the parsed errors, the
 * message carries parseGAdsErrors' summary ("[code] message (at path); …").
 */
function validationVerdictOf(
  error: unknown,
  fieldOf: (fieldPath: string) => string
): GAdsValidationVerdict {
  const httpStatus = (error as { data?: { httpStatus?: number } } | null)?.data?.httpStatus;
  if (httpStatus !== 400) {
    throw error;
  }
  const data = (error as { data?: { googleAdsErrors?: unknown; googleStatus?: unknown } }).data;
  const googleAdsFailure = typeof data?.googleStatus === "string";
  const details = data?.googleAdsErrors;
  if (Array.isArray(details) && details.length > 0) {
    const issues = (details as GAdsErrorDetail[]).map((d) => {
      const field = d.fieldPath ? fieldOf(d.fieldPath) : "";
      return {
        field,
        message: `[${d.code}] ${d.message}${d.fieldPath ? ` (at ${d.fieldPath})` : ""}`,
      };
    });
    return { valid: false, errors: issues.map((i) => i.message), issues, googleAdsFailure };
  }
  const errorMessage = (error as { message?: string })?.message ?? String(error);
  return { valid: false, errors: [errorMessage], googleAdsFailure };
}

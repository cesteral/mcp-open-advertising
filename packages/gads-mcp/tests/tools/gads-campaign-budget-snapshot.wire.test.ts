// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * A campaign's snapshot budget comes from the campaign budget it references.
 * Live, every campaign snapshot read `budget: { daily: null, lifetime: null }`
 * because the campaign read selected only the budget's resource name.
 *
 * basis: Google Ads API v26 field reference,
 * https://developers.google.com/google-ads/api/fields/v26/campaign —
 * `campaign_budget` is listed under "Attributed resources", so its fields are
 * selectable FROM campaign; and
 * https://developers.google.com/google-ads/api/fields/v26/campaign_budget —
 * `amount_micros` "The average daily amount to be spent by the campaign" (used
 * when `period` is DAILY, the default), `total_amount_micros` "The total amount
 * to be spent by the campaign over its entire duration" (used only when
 * `period` is CUSTOM_PERIOD), `period` "Defaults to DAILY if not specified".
 * The REST answer nests the attributed fields under `campaignBudget`.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  getEntityLogic,
  GetEntityInputSchema,
} from "../../src/mcp-server/tools/definitions/get-entity.tool.js";
import {
  createEntityLogic,
  CreateEntityInputSchema,
} from "../../src/mcp-server/tools/definitions/create-entity.tool.js";
import {
  updateEntityLogic,
  UpdateEntityInputSchema,
} from "../../src/mcp-server/tools/definitions/update-entity.tool.js";
import { buildGAdsSnapshot } from "../../src/mcp-server/tools/utils/capture-snapshot.js";
import {
  installFetchStub,
  createWireSession,
  acceptingSdkContext,
  GADS_HOST,
  type FetchStub,
  type WireRequest,
  type WireSession,
} from "../helpers/wire.js";

const CID = "1234567890";
const ctx = { requestId: "budget-wire" } as any;
const CURRENCY_QUERY = "SELECT customer.currency_code FROM customer";

let stub: FetchStub;
let session: WireSession;
let sdk: ReturnType<typeof acceptingSdkContext>;

beforeEach(() => {
  stub = installFetchStub();
  session = createWireSession("gads-budget-wire");
  sdk = acceptingSdkContext(session.sessionId);
});

afterEach(() => {
  session.dispose();
  stub.restore();
});

function queries(): string[] {
  return stub
    .to(GADS_HOST)
    .filter((r) => r.path.endsWith("/googleAds:search"))
    .map((r) => (r.body as { query: string }).query);
}

/** Answer searches by FROM resource; the currency read gets `currency`. */
function routeSearch(byResource: Record<string, unknown[]>, currency = "EUR") {
  stub.route({
    method: "POST",
    host: GADS_HOST,
    path: `/v26/customers/${CID}/googleAds:search`,
    response: (req: WireRequest) => {
      const query = (req.body as { query: string }).query;
      if (query === CURRENCY_QUERY) {
        return { results: [{ customer: { currencyCode: currency } }] };
      }
      const from = / FROM (\w+)/.exec(query)?.[1] ?? "";
      return { results: byResource[from] ?? [] };
    },
  });
}

const campaignRow = (budget: Record<string, unknown>) => ({
  campaign: {
    id: "555",
    name: "C",
    status: "PAUSED",
    campaignBudget: `customers/${CID}/campaignBudgets/444`,
  },
  campaignBudget: budget,
});

describe("campaign snapshot budget", () => {
  it("gads_get_entity selects the referenced budget and maps a DAILY amount", async () => {
    routeSearch({ campaign: [campaignRow({ amountMicros: "10000000", period: "DAILY" })] });

    const out = (await getEntityLogic(
      GetEntityInputSchema.parse({ entityType: "campaign", customerId: CID, entityId: "555" }),
      ctx,
      sdk
    )) as any;

    const [query] = queries();
    expect(query).toContain("campaign_budget.amount_micros");
    expect(query).toContain("campaign_budget.period");
    expect(query).toContain("campaign_budget.total_amount_micros");
    expect(out.budget).toEqual({ daily: { amountMinor: 1000, currency: "EUR" }, lifetime: null });
  });

  it("a CUSTOM_PERIOD budget is the lifetime amount", async () => {
    routeSearch({
      campaign: [
        campaignRow({ amountMicros: "0", totalAmountMicros: "250000000", period: "CUSTOM_PERIOD" }),
      ],
    });
    const out = (await getEntityLogic(
      GetEntityInputSchema.parse({ entityType: "campaign", customerId: CID, entityId: "555" }),
      ctx,
      sdk
    )) as any;
    expect(out.budget).toEqual({ daily: null, lifetime: { amountMinor: 25000, currency: "EUR" } });
  });

  it("a row with no attributed budget leaves the budget unknown (null)", () => {
    const snap = buildGAdsSnapshot("campaign", CID, "555", { id: "555", status: "PAUSED" }, "EUR");
    expect(snap?.budget).toEqual({ daily: null, lifetime: null });
  });

  it("an unknown period is not guessed", () => {
    const snap = buildGAdsSnapshot("campaign", CID, "555", { id: "555" }, "EUR", {
      amountMicros: "10000000",
      period: "UNKNOWN",
    });
    expect(snap?.budget).toEqual({ daily: null, lifetime: null });
  });

  it("create dry_run reads the budget data.campaignBudget names", async () => {
    routeSearch({
      campaign_budget: [
        { campaignBudget: { id: "444", amountMicros: "10000000", period: "DAILY" } },
      ],
    });
    const out = await createEntityLogic(
      CreateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        dry_run: true,
        data: {
          name: "C",
          status: "PAUSED",
          advertisingChannelType: "SEARCH",
          campaignBudget: `customers/${CID}/campaignBudgets/444`,
        },
      }),
      ctx,
      sdk
    );
    expect(
      queries().some((q) => /FROM campaign_budget WHERE campaign_budget\.id = 444/.test(q))
    ).toBe(true);
    expect(out.dryRun?.expectedPostState?.budget.daily).toEqual({
      amountMinor: 1000,
      currency: "EUR",
    });
  });

  it("create dry_run leaves the budget null when the named budget cannot be read", async () => {
    routeSearch({ campaign_budget: [] });
    const out = await createEntityLogic(
      CreateEntityInputSchema.parse({
        entityType: "campaign",
        customerId: CID,
        dry_run: true,
        data: { name: "C", campaignBudget: `customers/${CID}/campaignBudgets/444` },
      }),
      ctx,
      sdk
    );
    expect(out.dryRun?.expectedPostState?.budget).toEqual({ daily: null, lifetime: null });
  });

  it("update dry_run keeps the campaign's current budget, and update `after` carries it", async () => {
    routeSearch({ campaign: [campaignRow({ amountMicros: "10000000", period: "DAILY" })] });
    stub.route({
      method: "POST",
      host: GADS_HOST,
      path: `/v26/customers/${CID}/campaigns:mutate`,
      response: { results: [{ resourceName: `customers/${CID}/campaigns/555` }] },
    });
    const input = {
      entityType: "campaign",
      customerId: CID,
      entityId: "555",
      data: { name: "Renamed" },
      updateMask: "name",
    };

    const dry = await updateEntityLogic(
      UpdateEntityInputSchema.parse({ ...input, dry_run: true }),
      ctx,
      sdk
    );
    expect(dry.dryRun?.expectedPostState?.budget.daily).toEqual({
      amountMinor: 1000,
      currency: "EUR",
    });

    const real = await updateEntityLogic(UpdateEntityInputSchema.parse(input), ctx, sdk);
    expect(real.after?.budget.daily).toEqual({ amountMinor: 1000, currency: "EUR" });
    expect(real.before?.budget.daily).toEqual({ amountMinor: 1000, currency: "EUR" });
  });
});

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

// basis: Display & Video 360 API v4 Discovery, `advertisers.lineItems.patch`:
// the entity is in the path, and `LineItem` has `lineItemId`, `advertiserId`,
// `insertionOrderId` and `campaignId` body fields too.

import { afterEach, beforeEach } from "vitest";
import { describePayloadTargets } from "@cesteral/shared/testkit";
import { createEntityLogic } from "../../src/mcp-server/tools/definitions/create-entity.tool.js";
import { updateEntityLogic } from "../../src/mcp-server/tools/definitions/update-entity.tool.js";
import { bulkCreateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import { bulkUpdateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-update-entities.tool.js";
import {
  acceptingSdkContext,
  createWireSession,
  installFetchStub,
  type FetchStub,
  type WireSession,
} from "../helpers/wire.js";

const ADV = "123456";
const CAMPAIGN = {
  displayName: "Winter",
  entityStatus: "ENTITY_STATUS_PAUSED",
  campaignGoal: {
    campaignGoalType: "CAMPAIGN_GOAL_TYPE_BRAND_AWARENESS",
    performanceGoal: {
      performanceGoalType: "PERFORMANCE_GOAL_TYPE_CPM",
      performanceGoalAmountMicros: "1000000",
    },
  },
  campaignFlight: { plannedDates: { startDate: { year: 2027, month: 1, day: 1 } } },
  frequencyCap: { unlimited: true },
};

let stub: FetchStub;
let session: WireSession;
let sdkContext: ReturnType<typeof acceptingSdkContext>;

beforeEach(async () => {
  stub = installFetchStub([
    {
      method: "GET",
      path: /\/campaigns\/55$/,
      response: { ...CAMPAIGN, advertiserId: ADV, campaignId: "55", displayName: "Autumn" },
    },
    {
      method: "GET",
      path: /\/insertionOrders\/\d+$/,
      response: {
        advertiserId: ADV,
        campaignId: "55",
        insertionOrderId: "56",
        displayName: "Order",
        entityStatus: "ENTITY_STATUS_PAUSED",
        pacing: { pacingPeriod: "PACING_PERIOD_FLIGHT", pacingType: "PACING_TYPE_EVEN" },
        frequencyCap: { unlimited: true },
        kpi: { kpiType: "KPI_TYPE_CPM", kpiAmountMicros: "1000000" },
        budget: {
          budgetUnit: "BUDGET_UNIT_CURRENCY",
          budgetSegments: [
            {
              budgetAmountMicros: "1000000",
              dateRange: {
                startDate: { year: 2027, month: 1, day: 1 },
                endDate: { year: 2027, month: 2, day: 1 },
              },
            },
          ],
        },
      },
    },
    {
      method: "GET",
      path: /\/advertisers\/123456$/,
      response: {
        name: `advertisers/${ADV}`,
        advertiserId: ADV,
        partnerId: "7",
        displayName: "Advertiser",
        entityStatus: "ENTITY_STATUS_ACTIVE",
        updateTime: "2026-09-01T00:00:00Z",
        adServerConfig: { thirdPartyOnlyConfig: {} },
        billingConfig: { billingProfileId: "5" },
        creativeConfig: {},
        generalConfig: {
          currencyCode: "USD",
          domainUrl: "https://example.com",
          timeZone: "Etc/UTC",
        },
      },
    },
  ]);
  session = await createWireSession("dv360-payload-targets");
  sdkContext = acceptingSdkContext(session.sessionId);
});

afterEach(() => {
  session.dispose();
  stub.restore();
});

describePayloadTargets({
  session: () => ({ sdkContext, requests: stub.requests }),
  cases: [
    {
      tool: "dv360_update_entity",
      logic: updateEntityLogic,
      input: {
        entityType: "campaign",
        advertiserId: ADV,
        campaignId: "55",
        data: { displayName: "Winter" },
        updateMask: "displayName",
      },
      conflicts: { "data.campaignId": "77", "data.advertiserId": "888" },
      repeats: { "data.campaignId": "55", "data.advertiserId": ADV },
    },
    {
      tool: "dv360_bulk_update_entities",
      logic: bulkUpdateEntitiesLogic,
      input: {
        entityType: "campaign",
        advertiserId: ADV,
        items: [
          { entityId: "55", data: { displayName: "Winter" }, updateMask: "displayName" },
          { entityId: "55", data: { displayName: "Spring" }, updateMask: "displayName" },
        ],
      },
      conflicts: { "items.1.data.campaignId": "77", "items.1.data.advertiserId": "888" },
      repeats: { "items.1.data.campaignId": "55" },
    },
    {
      tool: "dv360_create_entity",
      logic: createEntityLogic,
      input: { entityType: "campaign", advertiserId: ADV, data: CAMPAIGN },
      conflicts: { "data.advertiserId": "888" },
      repeats: { "data.advertiserId": ADV },
    },
    {
      // A line item reads its advertiser before the create: refused before that.
      tool: "dv360_create_entity",
      logic: createEntityLogic,
      input: {
        entityType: "lineItem",
        advertiserId: ADV,
        insertionOrderId: "56",
        data: {
          displayName: "Boots",
          entityStatus: "ENTITY_STATUS_DRAFT",
          lineItemType: "LINE_ITEM_TYPE_DISPLAY_DEFAULT",
          flight: { flightDateType: "LINE_ITEM_FLIGHT_DATE_TYPE_INHERITED" },
          budget: {
            budgetAllocationType: "LINE_ITEM_BUDGET_ALLOCATION_TYPE_UNLIMITED",
            budgetUnit: "BUDGET_UNIT_CURRENCY",
          },
          pacing: { pacingPeriod: "PACING_PERIOD_FLIGHT", pacingType: "PACING_TYPE_ASAP" },
          frequencyCap: { unlimited: true },
          partnerRevenueModel: {
            markupType: "PARTNER_REVENUE_MODEL_MARKUP_TYPE_TOTAL_MEDIA_COST_MARKUP",
            markupAmount: "0",
          },
          bidStrategy: { fixedBid: { bidAmountMicros: "1500000" } },
        },
      },
      conflicts: { "data.insertionOrderId": "88" },
    },
    {
      tool: "dv360_bulk_create_entities",
      logic: bulkCreateEntitiesLogic,
      input: { entityType: "campaign", advertiserId: ADV, items: [CAMPAIGN, CAMPAIGN] },
      conflicts: { "items.1.advertiserId": "888" },
      repeats: { "items.1.advertiserId": ADV },
    },
  ],
});

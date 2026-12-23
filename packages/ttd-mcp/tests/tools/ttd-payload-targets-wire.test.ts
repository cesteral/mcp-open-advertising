// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

// basis: The Trade Desk v3 REST reference: PUT /v3/campaign and /v3/adgroup name
// the entity by a body field (`CampaignId`, `AdGroupId`), not in the URL; the
// GraphQL SeedUpdateInput names the seed by `id`.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describePayloadTargets } from "@cesteral/shared/testkit";
import { createEntityLogic } from "../../src/mcp-server/tools/definitions/create-entity.tool.js";
import { updateEntityLogic } from "../../src/mcp-server/tools/definitions/update-entity.tool.js";
import { bulkCreateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import { bulkUpdateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-update-entities.tool.js";
import { duplicateEntityLogic } from "../../src/mcp-server/tools/definitions/duplicate-entity.tool.js";
import { submitReportLogic } from "../../src/mcp-server/tools/definitions/submit-report.tool.js";
import { createReportScheduleLogic } from "../../src/mcp-server/tools/definitions/create-report-schedule.tool.js";
import { manageSeedLogic } from "../../src/mcp-server/tools/definitions/manage-seed.tool.js";
import { bidListLogic } from "../../src/mcp-server/tools/definitions/manage-bid-list.tool.js";
import { bidListBulkLogic } from "../../src/mcp-server/tools/definitions/bulk-manage-bid-lists.tool.js";
import {
  acceptingSdkContext,
  createWireSession,
  installFetchStub,
  type FetchStub,
  type WireSession,
} from "../helpers/wire.js";

let stub: FetchStub;
let session: WireSession;
let sdkContext: ReturnType<typeof acceptingSdkContext>;

beforeEach(() => {
  stub = installFetchStub([
    {
      method: "GET",
      path: /\/campaign\/55$/,
      response: { CampaignId: "55", AdvertiserId: "adv1", CampaignName: "Autumn" },
    },
    {
      method: "GET",
      path: /\/adgroup\/56$/,
      response: { AdGroupId: "56", CampaignId: "55", AdvertiserId: "adv1", AdGroupName: "Shoes" },
    },
  ]);
  session = createWireSession("ttd-payload-targets");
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
      tool: "ttd_update_entity",
      logic: updateEntityLogic,
      input: {
        entityType: "campaign",
        advertiserId: "adv1",
        entityId: "55",
        data: { CampaignName: "Winter" },
      },
      conflicts: { "data.CampaignId": "77", "data.campaignId": "77", "data.AdvertiserId": "adv8" },
      repeats: { "data.CampaignId": "55", "data.AdvertiserId": "adv1" },
    },
    {
      tool: "ttd_update_entity",
      logic: updateEntityLogic,
      input: {
        entityType: "adGroup",
        advertiserId: "adv1",
        campaignId: "55",
        entityId: "56",
        data: { AdGroupName: "Boots" },
      },
      conflicts: { "data.AdGroupId": "77", "data.CampaignId": "88" },
      repeats: { "data.CampaignId": "55" },
    },
    {
      tool: "ttd_bulk_update_entities",
      logic: bulkUpdateEntitiesLogic,
      input: {
        entityType: "campaign",
        advertiserId: "adv1",
        items: [
          { entityId: "55", data: { CampaignName: "Winter" } },
          { entityId: "55", data: { CampaignName: "Spring" } },
        ],
      },
      conflicts: { "items.1.data.CampaignId": "77", "items.1.data.AdvertiserId": "adv8" },
      repeats: { "items.1.data.CampaignId": "55" },
    },
    {
      tool: "ttd_create_entity",
      logic: createEntityLogic,
      input: {
        entityType: "adGroup",
        advertiserId: "adv1",
        campaignId: "55",
        data: { AdGroupName: "Boots" },
      },
      conflicts: { "data.CampaignId": "88", "data.AdvertiserId": "adv8" },
      repeats: { "data.CampaignId": "55" },
    },
    {
      tool: "ttd_bulk_create_entities",
      logic: bulkCreateEntitiesLogic,
      input: {
        entityType: "adGroup",
        advertiserId: "adv1",
        campaignId: "55",
        items: [{ AdGroupName: "Boots" }, { AdGroupName: "Shoes" }],
      },
      conflicts: { "items.1.CampaignId": "88", "items.1.AdvertiserId": "adv8" },
      repeats: { "items.1.CampaignId": "55" },
    },
    {
      tool: "ttd_duplicate_entity",
      logic: duplicateEntityLogic,
      input: { entityType: "campaign", entityId: "55", options: { CampaignName: "Copy" } },
      conflicts: { "options.CampaignId": "77" },
    },
    {
      tool: "ttd_submit_report",
      logic: submitReportLogic,
      input: {
        reportName: "Weekly",
        dateRange: "Last7Days",
        reportTemplateId: 11,
        fileFormat: "CSV",
        advertiserIds: ["adv1", "adv2"],
        additionalConfig: { TimeZone: "UTC" },
      },
      conflicts: {
        "additionalConfig.AdvertiserFilters": ["adv8"],
        "additionalConfig.ReportTemplateId": 12,
        "additionalConfig.ReportScheduleName": "Other",
      },
      repeats: { "additionalConfig.AdvertiserFilters": ["adv2", "adv1"] },
    },
    {
      tool: "ttd_create_report_schedule",
      logic: createReportScheduleLogic,
      input: {
        reportName: "Weekly",
        scheduleType: "Weekly",
        dateRange: "Last7Days",
        reportTemplateId: 11,
        fileFormat: "CSV",
        advertiserIds: ["adv1"],
        additionalConfig: { TimeZone: "UTC" },
      },
      conflicts: {
        "additionalConfig.AdvertiserFilters": ["adv1", "adv8"],
        "additionalConfig.ReportTemplateId": 12,
        "additionalConfig.ReportFrequency": "Daily",
      },
      repeats: { "additionalConfig.ReportTemplateId": 11 },
    },
    {
      tool: "ttd_manage_seed",
      logic: manageSeedLogic,
      input: { operation: "update", seedId: "seed1", data: { name: "Buyers" } },
      conflicts: { "data.id": "seed7", "data.seedId": "seed7" },
      repeats: { "data.id": "seed1" },
    },
    {
      tool: "ttd_manage_seed",
      logic: manageSeedLogic,
      input: { operation: "create", advertiserId: "adv1", data: { name: "Buyers" } },
      conflicts: { "data.advertiserId": "adv8" },
      repeats: { "data.advertiserId": "adv1" },
    },
    ...(["update", "set", "delete"] as const).map((operation) => ({
      tool: "ttd_manage_bid_list",
      logic: bidListLogic,
      input: { operation, bidListId: "bl1", data: { id: "bl1" } },
      conflicts: { "data.id": "bl7" },
      repeats: { "data.id": "bl1" },
    })),
    {
      tool: "ttd_bulk_manage_bid_lists",
      logic: bidListBulkLogic,
      input: {
        operation: "batch_update",
        bidListIds: ["bl1", "bl2"],
        items: [{ id: "bl1" }, { id: "bl2" }],
      },
      conflicts: { "items.1.id": "bl7" },
      repeats: { "items.1.id": "bl1" },
    },
  ],
});

describe("ttd_manage_seed", () => {
  it("sends the named seed next to the payload", async () => {
    stub.route({
      method: "POST",
      path: /graphql/,
      response: { data: { seedUpdate: { data: { id: "seed1" }, userErrors: [] } } },
    });
    await manageSeedLogic(
      { operation: "update", seedId: "seed1", data: { name: "Buyers", id: "seed1" } } as any,
      { requestId: "r" } as any,
      sdkContext as any
    );
    // basis: GraphQL SeedUpdateInput { id, name }.
    expect((stub.requests.at(-1)?.body as any).variables).toEqual({
      input: { name: "Buyers", id: "seed1" },
    });
  });
});

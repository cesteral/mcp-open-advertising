// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

// basis: MicrosoftDocs/Advertising bingads-13/campaign-management-service/
// updatecampaigns.md and deletecampaigns.md: the entity is named by `Id` inside
// each entity of an Update and by `CampaignIds` in a Delete, both body fields.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describePayloadTargets } from "@cesteral/shared/testkit";
import { updateEntityLogic } from "../../src/mcp-server/tools/definitions/update-entity.tool.js";
import { deleteEntityLogic } from "../../src/mcp-server/tools/definitions/delete-entity.tool.js";
import { bulkUpdateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-update-entities.tool.js";
import { bulkCreateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import { duplicateEntityLogic } from "../../src/mcp-server/tools/definitions/duplicate-entity.tool.js";
import { adjustBidsLogic } from "../../src/mcp-server/tools/definitions/adjust-bids.tool.js";
import {
  acceptingSdkContext,
  createWireSession,
  installFetchStub,
  TEST_CREDENTIALS,
  type FetchStub,
  type WireSession,
} from "../testkit/wire.js";

const ACCOUNT = TEST_CREDENTIALS.accountId;

let stub: FetchStub;
let session: WireSession;
let sdkContext: ReturnType<typeof acceptingSdkContext>;

beforeEach(async () => {
  stub = installFetchStub([
    {
      method: "POST",
      path: /\/Campaigns\/QueryByIds$/,
      response: { Campaigns: [{ Id: 55, Name: "Autumn", Status: "Active", DailyBudget: 50 }] },
    },
    {
      method: "POST",
      path: /\/AdGroups\/QueryByIds$/,
      response: { AdGroups: [{ Id: 56, Name: "Shoes", Status: "Active" }] },
    },
  ]);
  session = await createWireSession("msads-payload-targets");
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
      tool: "msads_update_entity",
      logic: updateEntityLogic,
      input: {
        entityType: "campaign",
        accountId: ACCOUNT,
        entityId: "55",
        data: { DailyBudget: 60 },
      },
      conflicts: { "data.Id": 77, "data.id": "77", "data.AccountId": "888" },
      repeats: { "data.Id": 55, "data.AccountId": ACCOUNT },
    },
    {
      tool: "msads_update_entity",
      logic: updateEntityLogic,
      input: { entityType: "adGroup", campaignId: "55", entityId: "56", data: { Name: "Boots" } },
      conflicts: { "data.Id": 77, "data.CampaignId": 88 },
      repeats: { "data.Id": "56", "data.CampaignId": 55 },
    },
    {
      tool: "msads_delete_entity",
      logic: deleteEntityLogic,
      input: {
        entityType: "campaign",
        entityIds: ["55", "56"],
        additionalParams: { AccountId: ACCOUNT },
      },
      conflicts: {
        "additionalParams.CampaignIds": [77],
        "additionalParams.campaignIds": [55, 56, 77],
      },
      repeats: { "additionalParams.CampaignIds": [55, 56] },
    },
    {
      tool: "msads_bulk_update_entities",
      logic: bulkUpdateEntitiesLogic,
      input: {
        entityType: "campaign",
        accountId: ACCOUNT,
        items: [
          { Id: 54, DailyBudget: 60 },
          { Id: 55, DailyBudget: 60 },
        ],
      },
      conflicts: { "items.1.id": "77", "items.1.AccountId": 888 },
      repeats: { "items.1.id": "55", "items.1.AccountId": ACCOUNT },
    },
    {
      tool: "msads_bulk_create_entities",
      logic: bulkCreateEntitiesLogic,
      input: { entityType: "adGroup", campaignId: "55", items: [{ Name: "A" }, { Name: "B" }] },
      conflicts: { "items.1.CampaignId": 88 },
      repeats: { "items.1.CampaignId": 55 },
    },
    {
      tool: "msads_duplicate_entity",
      logic: duplicateEntityLogic,
      input: {
        entityType: "campaign",
        accountId: ACCOUNT,
        entityId: "55",
        options: { Name: "Autumn copy" },
      },
      conflicts: { "options.AccountId": 888, "options.Id": 77 },
      repeats: { "options.AccountId": ACCOUNT },
    },
    {
      // `bidField` becomes a field name of the update, next to the entity's Id.
      tool: "msads_adjust_bids",
      logic: adjustBidsLogic,
      input: {
        entityType: "adGroup",
        scope: { campaignId: "55" },
        adjustments: [{ entityId: "56", bidField: "CpcBid", newBid: 2 }],
      },
      conflicts: { "adjustments.0.bidField": "Id" },
      repeats: { "adjustments.0.bidField": "CpmBid" },
      codes: ["INVALID_BID_FIELD"],
    },
  ],
});

describe("msads_bulk_update_entities", () => {
  it("refuses an item without an Id before the prompt, as its dry run does", async () => {
    const before = stub.requests.length;
    await expect(
      bulkUpdateEntitiesLogic(
        {
          entityType: "campaign",
          accountId: ACCOUNT,
          items: [{ DailyBudget: 60 }],
          dry_run: false,
        },
        { requestId: "r" } as any,
        sdkContext as any
      )
    ).rejects.toThrow(/items\[0\] must include an Id/);
    expect(stub.requests.length).toBe(before);
    expect(sdkContext.elicitInput).not.toHaveBeenCalled();
  });
});

describe("MsAdsService", () => {
  it("deletes the named ids whatever the extra parameters say", async () => {
    await session.services.msadsService.deleteEntity("campaign", ["55"], {
      AccountId: Number(ACCOUNT),
      CampaignIds: [77],
    });
    // basis: deletecampaigns.md Request JSON { AccountId, CampaignIds }.
    expect(stub.requests.at(-1)?.body).toEqual({ AccountId: Number(ACCOUNT), CampaignIds: [55] });
  });
});

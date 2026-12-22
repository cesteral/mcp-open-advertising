// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

// basis: Pinterest API v5 `campaigns/update`: PATCH /ad_accounts/{ad_account_id}/campaigns
// takes `CampaignBatchUpdateItem`, whose `id` names the campaign to change;
// `ad_account_id` is the path parameter.

import { afterEach, beforeEach, expect, it } from "vitest";
import { describePayloadTargets } from "@cesteral/shared/testkit";
import { createEntityLogic } from "../../src/mcp-server/tools/definitions/create-entity.tool.js";
import { updateEntityLogic } from "../../src/mcp-server/tools/definitions/update-entity.tool.js";
import { bulkCreateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import { bulkUpdateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-update-entities.tool.js";
import { duplicateEntityLogic } from "../../src/mcp-server/tools/definitions/duplicate-entity.tool.js";
import {
  acceptingSdkContext,
  createWireSession,
  installFetchStub,
  AD_ACCOUNT_ID,
  type FetchStub,
  type WireSession,
} from "../helpers/wire.js";

let stub: FetchStub;
let session: WireSession;
let sdkContext: ReturnType<typeof acceptingSdkContext>;

beforeEach(async () => {
  stub = installFetchStub([
    {
      method: "GET",
      path: `/v5/ad_accounts/${AD_ACCOUNT_ID}`,
      response: { id: AD_ACCOUNT_ID, currency: "USD" },
    },
    {
      method: "GET",
      path: `/v5/ad_accounts/${AD_ACCOUNT_ID}/campaigns/55`,
      response: {
        id: "55",
        ad_account_id: AD_ACCOUNT_ID,
        name: "Autumn",
        status: "PAUSED",
        objective_type: "AWARENESS",
      },
    },
  ]);
  session = await createWireSession();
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
      tool: "pinterest_update_entity",
      logic: updateEntityLogic,
      input: {
        entityType: "campaign",
        adAccountId: AD_ACCOUNT_ID,
        entityId: "55",
        data: { name: "Winter" },
      },
      conflicts: { "data.id": "77", "data.ad_account_id": "888" },
      repeats: { "data.id": 55, "data.ad_account_id": AD_ACCOUNT_ID },
    },
    {
      tool: "pinterest_bulk_update_entities",
      logic: bulkUpdateEntitiesLogic,
      input: {
        entityType: "campaign",
        adAccountId: AD_ACCOUNT_ID,
        items: [
          { entityId: "55", data: { name: "Winter" } },
          { entityId: "56", data: { name: "Spring" } },
        ],
      },
      conflicts: { "items.1.data.id": "77", "items.1.data.ad_account_id": "888" },
      repeats: { "items.1.data.id": "56" },
    },
    {
      tool: "pinterest_create_entity",
      logic: createEntityLogic,
      input: {
        entityType: "campaign",
        adAccountId: AD_ACCOUNT_ID,
        data: { name: "Winter", objective_type: "AWARENESS" },
      },
      conflicts: { "data.ad_account_id": "888" },
      repeats: { "data.ad_account_id": AD_ACCOUNT_ID },
    },
    {
      tool: "pinterest_bulk_create_entities",
      logic: bulkCreateEntitiesLogic,
      input: {
        entityType: "campaign",
        adAccountId: AD_ACCOUNT_ID,
        items: [
          { name: "Winter", objective_type: "AWARENESS" },
          { name: "Spring", objective_type: "AWARENESS" },
        ],
      },
      conflicts: { "items.1.ad_account_id": "888" },
    },
    {
      tool: "pinterest_duplicate_entity",
      logic: duplicateEntityLogic,
      input: {
        entityType: "campaign",
        adAccountId: AD_ACCOUNT_ID,
        entityId: "55",
        options: { name: "Copy" },
      },
      conflicts: { "options.id": "77", "options.ad_account_id": "888" },
    },
  ],
});

// A Pin is updated by path with the payload as the whole body, and has no dry run.
it("pinterest_update_entity refuses a Pin payload that names another Pin", async () => {
  const before = stub.requests.length;
  await expect(
    updateEntityLogic(
      {
        entityType: "creative",
        adAccountId: AD_ACCOUNT_ID,
        entityId: "813",
        data: { title: "Boots", id: "77" },
        dry_run: false,
      },
      { requestId: "payload-target" },
      sdkContext
    )
  ).rejects.toThrow(/data\.id \(77\) differs from entityId/);
  expect(stub.requests.slice(before)).toEqual([]);
});

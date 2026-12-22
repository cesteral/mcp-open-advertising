// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

// basis: tiktok-business-api-sdk python_sdk/business_api_client/models/
// campaign_update_body.py and adgroup_update_body.py: the entity id and
// `advertiser_id` are body fields, next to the fields an update changes.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describePayloadTargets } from "@cesteral/shared/testkit";
import { createEntityLogic } from "../../src/mcp-server/tools/definitions/create-entity.tool.js";
import { updateEntityLogic } from "../../src/mcp-server/tools/definitions/update-entity.tool.js";
import { bulkCreateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import { bulkUpdateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-update-entities.tool.js";
import { createSmartPlusEntityLogic } from "../../src/mcp-server/tools/definitions/create-smart-plus-entity.tool.js";
import { updateSmartPlusEntityLogic } from "../../src/mcp-server/tools/definitions/update-smart-plus-entity.tool.js";
import { duplicateEntityLogic } from "../../src/mcp-server/tools/definitions/duplicate-entity.tool.js";
import {
  acceptingSdkContext,
  createWireSession,
  installFetchStub,
  TEST_ADVERTISER_ID as ADV,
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
      path: /\/get\/$/,
      data: {
        list: [{ campaign_id: "55", adgroup_id: "56", smart_plus_ad_id: "57", budget: 50 }],
      },
    },
  ]);
  session = createWireSession("tiktok-payload-targets");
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
      tool: "tiktok_update_entity",
      logic: updateEntityLogic,
      input: { entityType: "campaign", advertiserId: ADV, entityId: "55", data: { budget: 60 } },
      conflicts: { "data.campaign_id": "77", "data.advertiser_id": "888" },
      repeats: { "data.campaign_id": "55", "data.advertiser_id": ADV },
    },
    {
      tool: "tiktok_update_entity",
      logic: updateEntityLogic,
      input: { entityType: "adGroup", advertiserId: ADV, entityId: "56", data: { budget: 60 } },
      conflicts: { "data.adgroup_id": "77" },
      repeats: { "data.adgroup_id": "56" },
    },
    {
      tool: "tiktok_update_entity",
      logic: updateEntityLogic,
      input: {
        entityType: "campaign",
        advertiserId: ADV,
        entityId: "55",
        data: { operation_status: "DISABLE" },
      },
      conflicts: { "data.advertiser_id": "888" },
    },
    {
      tool: "tiktok_bulk_update_entities",
      logic: bulkUpdateEntitiesLogic,
      input: {
        entityType: "campaign",
        advertiserId: ADV,
        items: [
          { entityId: "54", data: { budget: 60 } },
          { entityId: "55", data: { budget: 60 } },
        ],
      },
      conflicts: { "items.1.data.campaign_id": "77", "items.1.data.advertiser_id": "888" },
      repeats: { "items.1.data.campaign_id": "55" },
    },
    {
      tool: "tiktok_create_entity",
      logic: createEntityLogic,
      input: {
        entityType: "campaign",
        advertiserId: ADV,
        data: { campaign_name: "Autumn", objective_type: "TRAFFIC" },
      },
      conflicts: { "data.advertiser_id": "888" },
      repeats: { "data.advertiser_id": ADV },
    },
    {
      tool: "tiktok_bulk_create_entities",
      logic: bulkCreateEntitiesLogic,
      input: {
        entityType: "campaign",
        advertiserId: ADV,
        items: [{ campaign_name: "Autumn" }, { campaign_name: "Winter" }],
      },
      conflicts: { "items.1.advertiser_id": "888" },
      repeats: { "items.1.advertiser_id": ADV },
    },
    {
      tool: "tiktok_create_smart_plus_entity",
      logic: createSmartPlusEntityLogic,
      input: {
        entityType: "campaign",
        advertiserId: ADV,
        data: { campaign_name: "Autumn", objective_type: "WEB_CONVERSIONS" },
      },
      conflicts: { "data.advertiser_id": "888" },
      repeats: { "data.advertiser_id": ADV },
    },
    {
      tool: "tiktok_update_smart_plus_entity",
      logic: updateSmartPlusEntityLogic,
      input: { entityType: "campaign", advertiserId: ADV, entityId: "55", data: { budget: 60 } },
      conflicts: { "data.campaign_id": "77", "data.advertiser_id": "888" },
      repeats: { "data.campaign_id": "55" },
    },
    {
      // Any option that is not a copy setting is already refused by name.
      tool: "tiktok_duplicate_entity",
      logic: duplicateEntityLogic,
      input: { entityType: "campaign", advertiserId: ADV, entityId: "55", options: {} },
      conflicts: { "options.campaign_id": "77", "options.advertiser_id": "888" },
      codes: ["UNSUPPORTED_COPY_OPTION"],
    },
  ],
});

describe("TikTok services", () => {
  it("send the named entity and the session's advertiser whatever the payload says", async () => {
    await session.services.tiktokService.updateEntity("campaign", "55", {
      campaign_id: "77",
      advertiser_id: "888",
      budget: 60,
    } as any);
    // basis: campaign_update_body.py `campaign_id`, `advertiser_id`.
    expect(stub.requests.at(-1)?.body).toEqual({
      campaign_id: "55",
      advertiser_id: ADV,
      budget: 60,
    });
  });
});

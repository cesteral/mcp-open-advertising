// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

// basis: unverified (code-only): an update is a PUT of whole entities on the
// parent's collection, so the body's `id` names the entity and `ad_account_id`,
// `campaign_id` or `ad_squad_id` its parent.

import { afterEach, beforeEach } from "vitest";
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
  type FetchStub,
  type WireSession,
} from "../helpers/wire.js";

const ACCOUNT = "123456789";

let stub: FetchStub;
let session: WireSession;
let sdkContext: ReturnType<typeof acceptingSdkContext>;

beforeEach(async () => {
  stub = installFetchStub([
    {
      method: "GET",
      path: `/v1/adaccounts/${ACCOUNT}`,
      response: {
        request_status: "SUCCESS",
        adaccounts: [
          { sub_request_status: "SUCCESS", adaccount: { id: ACCOUNT, currency: "USD" } },
        ],
      },
    },
    {
      method: "GET",
      path: "/v1/campaigns/55",
      response: {
        request_status: "SUCCESS",
        campaigns: [
          {
            sub_request_status: "SUCCESS",
            campaign: { id: "55", ad_account_id: ACCOUNT, name: "Autumn", status: "PAUSED" },
          },
        ],
      },
    },
    {
      method: "GET",
      path: "/v1/adsquads/66",
      response: {
        request_status: "SUCCESS",
        adsquads: [
          {
            sub_request_status: "SUCCESS",
            adsquad: { id: "66", campaign_id: "55", name: "Squad", status: "PAUSED" },
          },
        ],
      },
    },
  ]);
  session = await createWireSession(stub, ACCOUNT, "snapchat-payload-targets");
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
      tool: "snapchat_update_entity",
      logic: updateEntityLogic,
      input: {
        entityType: "campaign",
        adAccountId: ACCOUNT,
        entityId: "55",
        data: { name: "Winter" },
      },
      conflicts: { "data.id": "77", "data.ad_account_id": "888" },
      repeats: { "data.id": "55", "data.ad_account_id": ACCOUNT },
    },
    {
      tool: "snapchat_update_entity",
      logic: updateEntityLogic,
      input: {
        entityType: "adGroup",
        adAccountId: ACCOUNT,
        campaignId: "55",
        entityId: "66",
        data: { name: "Winter" },
      },
      conflicts: { "data.campaign_id": "77" },
      repeats: { "data.campaign_id": "55" },
    },
    {
      tool: "snapchat_bulk_update_entities",
      logic: bulkUpdateEntitiesLogic,
      input: {
        entityType: "campaign",
        adAccountId: ACCOUNT,
        items: [
          { entityId: "55", data: { name: "Winter" } },
          { entityId: "56", data: { name: "Spring" } },
        ],
      },
      conflicts: { "items.1.data.id": "77", "items.1.data.ad_account_id": "888" },
      repeats: { "items.1.data.id": "56" },
    },
    {
      tool: "snapchat_create_entity",
      logic: createEntityLogic,
      input: {
        entityType: "ad",
        adAccountId: ACCOUNT,
        adSquadId: "66",
        data: { name: "Ad", creative_id: "99", type: "SNAP_AD", status: "PAUSED" },
      },
      conflicts: { "data.ad_squad_id": "88" },
      repeats: { "data.ad_squad_id": "66" },
    },
    {
      tool: "snapchat_bulk_create_entities",
      logic: bulkCreateEntitiesLogic,
      input: {
        entityType: "campaign",
        adAccountId: ACCOUNT,
        items: [
          { name: "Winter", status: "PAUSED" },
          { name: "Spring", status: "PAUSED" },
        ],
      },
      conflicts: { "items.1.ad_account_id": "888" },
      repeats: { "items.1.ad_account_id": ACCOUNT },
    },
    {
      tool: "snapchat_duplicate_entity",
      logic: duplicateEntityLogic,
      input: {
        entityType: "campaign",
        adAccountId: ACCOUNT,
        entityId: "55",
        options: { name: "Copy" },
      },
      conflicts: { "options.id": "77", "options.ad_account_id": "888" },
    },
  ],
});

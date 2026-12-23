// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

// basis: LinkedIn Marketing API, Campaigns: `POST
// /rest/adAccounts/{adAccountID}/adCampaigns/{campaignID}` (partial update)
// names the campaign in the path; the Campaign schema has `id` and `account` too.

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

const ACCOUNT = "urn:li:sponsoredAccount:123";
const OTHER_ACCOUNT = "urn:li:sponsoredAccount:888";
const CAMPAIGN = "urn:li:sponsoredCampaign:55";
const OTHER_CAMPAIGN = "urn:li:sponsoredCampaign:77";

let stub: FetchStub;
let session: WireSession;
let sdkContext: ReturnType<typeof acceptingSdkContext>;

beforeEach(() => {
  stub = installFetchStub([
    {
      method: "GET",
      path: /\/adCampaigns\/55$/,
      response: { id: 55, name: "Autumn", status: "PAUSED", account: ACCOUNT },
    },
  ]);
  session = createWireSession("linkedin-payload-targets");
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
      tool: "linkedin_update_entity",
      logic: updateEntityLogic,
      input: {
        entityType: "campaign",
        entityUrn: CAMPAIGN,
        adAccountUrn: ACCOUNT,
        data: { name: "Winter" },
      },
      conflicts: {
        "data.id": 77,
        "data.urn": OTHER_CAMPAIGN,
        "data.account": OTHER_ACCOUNT,
      },
      repeats: { "data.id": 55, "data.urn": CAMPAIGN, "data.account": ACCOUNT },
    },
    {
      tool: "linkedin_bulk_update_entities",
      logic: bulkUpdateEntitiesLogic,
      input: {
        entityType: "campaign",
        adAccountUrn: ACCOUNT,
        items: [
          { entityUrn: CAMPAIGN, data: { name: "Winter" } },
          { entityUrn: CAMPAIGN, data: { name: "Spring" } },
        ],
      },
      conflicts: { "items.1.data.id": 77, "items.1.data.account": OTHER_ACCOUNT },
      repeats: { "items.1.data.id": 55 },
    },
    {
      tool: "linkedin_create_entity",
      logic: createEntityLogic,
      input: { entityType: "campaign", adAccountUrn: ACCOUNT, data: { name: "Winter" } },
      conflicts: { "data.account": OTHER_ACCOUNT },
      repeats: { "data.account": "123" },
    },
    {
      tool: "linkedin_bulk_create_entities",
      logic: bulkCreateEntitiesLogic,
      input: {
        entityType: "campaign",
        adAccountUrn: ACCOUNT,
        items: [{ name: "Winter" }, { name: "Spring" }],
      },
      conflicts: { "items.1.account": OTHER_ACCOUNT },
      repeats: { "items.1.account": ACCOUNT },
    },
  ],
});

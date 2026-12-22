// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

// basis: Meta Marketing API v27: `POST /{campaign_id}` updates the node in the
// path and `POST /act_{ad_account_id}/campaigns` creates under it. The Graph API
// also reads request parameters from the form body, `method` among them (HTTP
// method override), so they are not entity fields.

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

let stub: FetchStub;
let session: WireSession;
let sdkContext: ReturnType<typeof acceptingSdkContext>;

beforeEach(async () => {
  stub = installFetchStub([
    {
      method: "GET",
      path: /\/55$/,
      response: { id: "55", name: "Autumn", status: "PAUSED", account_id: "123" },
    },
  ]);
  session = await createWireSession("meta-payload-targets");
  sdkContext = acceptingSdkContext(session.sessionId);
});

afterEach(() => {
  session.dispose();
  stub.restore();
});

const CREATE = {
  name: "Winter",
  objective: "OUTCOME_TRAFFIC",
  status: "PAUSED",
  special_ad_categories: [],
};

describePayloadTargets({
  session: () => ({ sdkContext, requests: stub.requests }),
  cases: [
    {
      tool: "meta_update_entity",
      logic: updateEntityLogic,
      input: { entityType: "campaign", entityId: "55", data: { name: "Winter" } },
      conflicts: {
        "data.id": "77",
        "data.method": "delete",
        "data.ids": "77",
        "data.batch": "[]",
        "data.access_token": "another-token",
      },
      repeats: { "data.id": "55" },
    },
    {
      tool: "meta_bulk_update_entities",
      logic: bulkUpdateEntitiesLogic,
      input: {
        entityType: "campaign",
        items: [
          { entityId: "55", data: { name: "Winter" } },
          { entityId: "56", data: { name: "Spring" } },
        ],
      },
      conflicts: { "items.1.data.id": "77", "items.1.data.method": "delete" },
      repeats: { "items.1.data.id": "56" },
    },
    {
      tool: "meta_create_entity",
      logic: createEntityLogic,
      input: { entityType: "campaign", adAccountId: "act_123", data: CREATE },
      conflicts: { "data.account_id": "888", "data.method": "delete" },
      repeats: { "data.account_id": "123" },
    },
    {
      tool: "meta_bulk_create_entities",
      logic: bulkCreateEntitiesLogic,
      input: { entityType: "campaign", adAccountId: "123", items: [CREATE, CREATE] },
      conflicts: { "items.1.account_id": "act_888", "items.1.method": "delete" },
      repeats: { "items.1.account_id": "act_123" },
    },
  ],
});

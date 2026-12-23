// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

// basis: Google Ads API v26 Discovery, `customers.campaigns.mutate`: the
// customer is in the URL and an update names its entity by `resourceName`
// (`customers/{customer_id}/campaigns/{campaign_id}`) in the operation.

import { afterEach, beforeEach } from "vitest";
import { describePayloadTargets } from "@cesteral/shared/testkit";
import { createEntityLogic } from "../../src/mcp-server/tools/definitions/create-entity.tool.js";
import { updateEntityLogic } from "../../src/mcp-server/tools/definitions/update-entity.tool.js";
import { duplicateEntityLogic } from "../../src/mcp-server/tools/definitions/duplicate-entity.tool.js";
import { bulkMutateLogic } from "../../src/mcp-server/tools/definitions/bulk-mutate.tool.js";
import { bulkCreateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import {
  acceptingSdkContext,
  createWireSession,
  installFetchStub,
  type FetchStub,
  type WireSession,
} from "../helpers/wire.js";

const CUSTOMER = "1234567890";
const NAME = `customers/${CUSTOMER}/campaigns/55`;
const OTHER_ENTITY = `customers/${CUSTOMER}/campaigns/77`;
const OTHER_CUSTOMER = "customers/9999999999/campaigns/55";

let stub: FetchStub;
let session: WireSession;
let sdkContext: ReturnType<typeof acceptingSdkContext>;

beforeEach(() => {
  stub = installFetchStub([
    {
      method: "POST",
      path: /googleAds:search$/,
      response: {
        results: [
          {
            campaign: {
              resourceName: NAME,
              id: "55",
              name: "Autumn",
              status: "ENABLED",
              biddingStrategyType: "MANUAL_CPC",
            },
          },
        ],
      },
    },
  ]);
  session = createWireSession("gads-payload-targets");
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
      tool: "gads_update_entity",
      logic: updateEntityLogic,
      input: {
        entityType: "campaign",
        customerId: CUSTOMER,
        entityId: "55",
        data: { name: "Winter" },
        updateMask: "name",
      },
      conflicts: {
        "data.resourceName": OTHER_ENTITY,
        "data.resource_name": OTHER_CUSTOMER,
        "data.id": "77",
      },
      repeats: { "data.resourceName": NAME, "data.id": 55 },
    },
    {
      tool: "gads_duplicate_entity",
      logic: duplicateEntityLogic,
      input: {
        entityType: "campaign",
        customerId: CUSTOMER,
        entityId: "55",
        options: { name: "Copy" },
      },
      conflicts: { "options.resourceName": OTHER_ENTITY, "options.id": "77" },
    },
    {
      tool: "gads_create_entity",
      logic: createEntityLogic,
      input: { entityType: "campaign", customerId: CUSTOMER, data: { name: "Winter" } },
      conflicts: { "data.resourceName": OTHER_CUSTOMER },
      repeats: { "data.resourceName": `customers/${CUSTOMER}/campaigns/-1` },
    },
    {
      tool: "gads_bulk_create_entities",
      logic: bulkCreateEntitiesLogic,
      input: {
        entityType: "campaign",
        customerId: CUSTOMER,
        items: [{ name: "Winter" }, { name: "Spring" }],
      },
      conflicts: { "items.1.resourceName": OTHER_CUSTOMER },
      repeats: { "items.1.resourceName": `customers/${CUSTOMER}/campaigns/-1` },
    },
    {
      tool: "gads_bulk_mutate",
      logic: bulkMutateLogic,
      input: {
        entityType: "campaign",
        customerId: CUSTOMER,
        operations: [
          { update: { resourceName: NAME, name: "Winter" }, updateMask: "name" },
          { remove: NAME },
        ],
      },
      conflicts: {
        "operations.0.update.resourceName": OTHER_CUSTOMER,
        "operations.1.remove": OTHER_CUSTOMER,
      },
      repeats: { "operations.1.remove": OTHER_ENTITY },
    },
  ],
});

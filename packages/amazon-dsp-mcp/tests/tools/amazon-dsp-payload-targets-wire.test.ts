// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

// basis: Amazon Ads Unified API, `DSPUpdateCampaign`: `campaignId` in the item
// names the campaign to change, and the account is the `Amazon-Ads-AccountId`
// header. This server's `accountId` and `entityId` name both.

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
  TEST_ACCOUNT_ID,
  TEST_PROFILE_ID,
  type FetchStub,
  type WireSession,
} from "../helpers/unified-wire.js";

const ORDER = { entityType: "order", profileId: TEST_PROFILE_ID, accountId: TEST_ACCOUNT_ID };
/** The Unified translation already refused another account, with its own code. */
const CODES = ["CONFLICTING_FIELDS", "ACCOUNT_MISMATCH"];

let stub: FetchStub;
let session: WireSession;
let sdkContext: ReturnType<typeof acceptingSdkContext>;

beforeEach(() => {
  stub = installFetchStub();
  session = createWireSession("amazon-dsp-payload-targets");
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
      tool: "amazon_dsp_update_entity",
      logic: updateEntityLogic,
      input: { ...ORDER, entityId: "55", data: { name: "Winter" } },
      conflicts: { "data.campaignId": "77", "data.advertiserId": "888" },
      repeats: { "data.campaignId": "55", "data.advertiserId": TEST_ACCOUNT_ID },
      codes: CODES,
    },
    {
      tool: "amazon_dsp_bulk_update_entities",
      logic: bulkUpdateEntitiesLogic,
      input: {
        ...ORDER,
        items: [
          { entityId: "55", data: { name: "Winter" } },
          { entityId: "56", data: { name: "Spring" } },
        ],
      },
      conflicts: { "items.1.data.campaignId": "77", "items.1.data.advertiserId": "888" },
      repeats: { "items.1.data.campaignId": "56" },
      codes: CODES,
    },
    {
      tool: "amazon_dsp_create_entity",
      logic: createEntityLogic,
      input: { ...ORDER, data: { name: "Winter" } },
      conflicts: { "data.advertiserId": "888" },
      repeats: { "data.advertiserId": TEST_ACCOUNT_ID },
      codes: CODES,
    },
    {
      tool: "amazon_dsp_bulk_create_entities",
      logic: bulkCreateEntitiesLogic,
      input: { ...ORDER, items: [{ name: "Winter" }, { name: "Spring" }] },
      conflicts: { "items.1.advertiserId": "888" },
      codes: CODES,
    },
    {
      tool: "amazon_dsp_duplicate_entity",
      logic: duplicateEntityLogic,
      input: { ...ORDER, entityId: "55", options: { name: "Copy" } },
      conflicts: { "options.campaignId": "77", "options.advertiserId": "888" },
      codes: CODES,
    },
  ],
});

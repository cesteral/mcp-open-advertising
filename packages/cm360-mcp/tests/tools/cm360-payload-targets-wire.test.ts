// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

// basis: dfareporting v5 Discovery, `campaigns.patch`: the profile is in the
// path, the entity in the required `id` query parameter, and `Campaign` has an
// `id` body field too. `Report.ownerProfileId` names a report's owner.

import { afterEach, beforeEach } from "vitest";
import { describePayloadTargets } from "@cesteral/shared/testkit";
import { createEntityLogic } from "../../src/mcp-server/tools/definitions/create-entity.tool.js";
import { updateEntityLogic } from "../../src/mcp-server/tools/definitions/update-entity.tool.js";
import { bulkCreateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import { bulkUpdateEntitiesLogic } from "../../src/mcp-server/tools/definitions/bulk-update-entities.tool.js";
import { submitReportLogic } from "../../src/mcp-server/tools/definitions/submit-report.tool.js";
import { createReportScheduleLogic } from "../../src/mcp-server/tools/definitions/create-report-schedule.tool.js";
import {
  acceptingSdkContext,
  createWireSession,
  installFetchStub,
  type FetchStub,
  type WireSession,
} from "../helpers/wire.js";

const PROFILE = "123456";

let stub: FetchStub;
let session: WireSession;
let sdkContext: ReturnType<typeof acceptingSdkContext>;

beforeEach(async () => {
  stub = installFetchStub([
    {
      method: "GET",
      path: /\/campaigns\/55$/,
      response: { id: "55", name: "Autumn", advertiserId: "9", accountId: "1" },
    },
  ]);
  session = await createWireSession("cm360-payload-targets");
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
      tool: "cm360_update_entity",
      logic: updateEntityLogic,
      input: {
        entityType: "campaign",
        profileId: PROFILE,
        entityId: "55",
        data: { name: "Winter" },
      },
      conflicts: { "data.id": "77", "data.profileId": "888" },
      repeats: { "data.id": 55 },
    },
    {
      tool: "cm360_bulk_update_entities",
      logic: bulkUpdateEntitiesLogic,
      input: {
        entityType: "campaign",
        profileId: PROFILE,
        items: [
          { entityId: "55", data: { name: "Winter" } },
          { entityId: "55", data: { name: "Spring" } },
        ],
      },
      conflicts: { "items.1.data.id": "77" },
      repeats: { "items.1.data.id": "55" },
    },
    {
      tool: "cm360_create_entity",
      logic: createEntityLogic,
      input: { entityType: "campaign", profileId: PROFILE, data: { name: "Winter" } },
      conflicts: { "data.profileId": "888" },
      repeats: { "data.profileId": PROFILE },
    },
    {
      tool: "cm360_bulk_create_entities",
      logic: bulkCreateEntitiesLogic,
      input: {
        entityType: "campaign",
        profileId: PROFILE,
        items: [{ name: "Winter" }, { name: "Spring" }],
      },
      conflicts: { "items.1.profileId": "888" },
      repeats: { "items.1.profileId": PROFILE },
    },
    {
      tool: "cm360_submit_report",
      logic: submitReportLogic,
      input: {
        profileId: PROFILE,
        name: "Weekly",
        type: "STANDARD",
        criteria: {},
        additionalConfig: { format: "CSV" },
      },
      conflicts: { "additionalConfig.ownerProfileId": "888" },
      repeats: { "additionalConfig.ownerProfileId": PROFILE },
    },
    {
      tool: "cm360_create_report_schedule",
      logic: createReportScheduleLogic,
      input: {
        profileId: PROFILE,
        name: "Weekly",
        type: "STANDARD",
        criteria: {},
        schedule: { active: true, repeats: "WEEKLY", every: 1 },
        additionalConfig: { format: "CSV" },
      },
      conflicts: { "additionalConfig.ownerProfileId": "888" },
      repeats: { "additionalConfig.ownerProfileId": PROFILE },
    },
  ],
});

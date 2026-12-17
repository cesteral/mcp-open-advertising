// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Meta's `execution_options: ["validate_only"]` is declared, by path, on the
 * write tools that pass it through to Graph (cesteral/cesteral-governance-layer
 * owner ruling, 5 Dec 2026; `validationOnlyControls`). The governance layer
 * refuses a call that turns it on. These tests pin that each declared path is
 * where the tool really puts the switch on the wire, with only `fetch` stubbed,
 * and that no other Meta tool declares one.
 *
 * basis: Meta Marketing API v27.0 reference (read 2026-12-05) and
 * facebook-business-sdk-codegen 5c1fa8a1 `api_specs/specs/AdAccount.json`
 * apis[POST campaigns|adsets|ads|adcreatives] and `{Campaign,AdSet,Ad}.json`
 * apis[POST — #update]: param `execution_options`
 * `list<…execution_options…>` whose enum holds `validate_only` and
 * `include_recommendations` (platform-facts `meta.execution_options_validate_only`).
 * The list travels JSON-encoded in the form body — encoding unverified
 * (code-only), as in meta-wire-requests.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  parseCesteralAnnotation,
  validationOnlyControlIsOn,
  type ValidationOnlyControl,
} from "@cesteral/contract-schema";
import { mcpConfig } from "../../src/config/index.js";
import { allTools } from "../../src/mcp-server/tools/definitions/index.js";
import {
  createEntityLogic,
  CreateEntityInputSchema,
} from "../../src/mcp-server/tools/definitions/create-entity.tool.js";
import {
  updateEntityLogic,
  UpdateEntityInputSchema,
} from "../../src/mcp-server/tools/definitions/update-entity.tool.js";
import {
  bulkCreateEntitiesLogic,
  BulkCreateEntitiesInputSchema,
} from "../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import {
  bulkUpdateEntitiesLogic,
  BulkUpdateEntitiesInputSchema,
} from "../../src/mcp-server/tools/definitions/bulk-update-entities.tool.js";
import { META_VALIDATE_ONLY_NAME } from "../../src/mcp-server/tools/utils/validation-only-controls.js";
import {
  installFetchStub,
  createWireSession,
  acceptingSdkContext,
  GRAPH_HOST,
  type FetchStub,
  type WireRequest,
  type WireSession,
} from "../helpers/wire.js";

const API = mcpConfig.metaApiBaseUrl;
const ACT = "act_1234567890";
const ctx = { requestId: "wire-validate-only" } as any;

let stub: FetchStub;
let session: WireSession;
let sdk: ReturnType<typeof acceptingSdkContext>;

beforeEach(async () => {
  stub = installFetchStub();
  session = await createWireSession();
  sdk = acceptingSdkContext(session.sessionId);
  stub.route({
    method: "GET",
    path: /^\/v[\d.]+\/\d+$/,
    response: (req: WireRequest) => ({ id: req.path.split("/").pop(), status: "PAUSED" }),
  });
  stub.route({ method: "POST", path: /\/act_\d+\/\w+$/, response: { id: "120200000000009" } });
  stub.route({ method: "POST", path: /^\/v[\d.]+\/\d+$/, response: { success: true } });
});

afterEach(() => {
  session.dispose();
  stub.restore();
});

function writes(): WireRequest[] {
  return stub.to(GRAPH_HOST).filter((r) => r.method !== "GET");
}

function declared(name: string): ValidationOnlyControl[] {
  const tool = allTools.find((t) => t.name === name);
  const cesteral = (tool?.annotations as { cesteral?: { validationOnlyControls?: unknown } })
    ?.cesteral;
  return (cesteral?.validationOnlyControls ?? []) as ValidationOnlyControl[];
}

const VALIDATE_ONLY = ["validate_only"];
const RECOMMENDATIONS_ONLY = ["include_recommendations"];

/** Each declared tool, a call that puts `options` where the tool sends it, and that call's run. */
const CASES: Array<{
  tool: string;
  path: string[];
  args: (options: unknown) => Record<string, unknown>;
  run: (args: Record<string, unknown>) => Promise<unknown>;
  url: string;
}> = [
  {
    tool: "meta_create_entity",
    path: ["data", "execution_options"],
    args: (options) => ({
      entityType: "campaign",
      adAccountId: ACT,
      data: {
        name: "Autumn",
        objective: "OUTCOME_TRAFFIC",
        special_ad_categories: ["NONE"],
        execution_options: options,
      },
    }),
    run: (args) => createEntityLogic(CreateEntityInputSchema.parse(args), ctx, sdk),
    url: `${API}/${ACT}/campaigns`,
  },
  {
    tool: "meta_update_entity",
    path: ["data", "execution_options"],
    args: (options) => ({
      entityType: "adSet",
      entityId: "120200000000002",
      data: { daily_budget: 3000, execution_options: options },
    }),
    run: (args) => updateEntityLogic(UpdateEntityInputSchema.parse(args), ctx, sdk),
    url: `${API}/120200000000002`,
  },
  {
    tool: "meta_bulk_create_entities",
    path: ["items", "*", "execution_options"],
    args: (options) => ({
      entityType: "ad",
      adAccountId: ACT,
      items: [
        {
          name: "Ad A",
          adset_id: "120200000000002",
          creative: { creative_id: "555" },
          status: "PAUSED",
          execution_options: options,
        },
      ],
    }),
    run: (args) => bulkCreateEntitiesLogic(BulkCreateEntitiesInputSchema.parse(args), ctx, sdk),
    url: `${API}/${ACT}/ads`,
  },
  {
    tool: "meta_bulk_update_entities",
    path: ["items", "*", "data", "execution_options"],
    args: (options) => ({
      entityType: "adSet",
      items: [
        { entityId: "120200000000003", data: { name: "Renamed", execution_options: options } },
      ],
    }),
    run: (args) => bulkUpdateEntitiesLogic(BulkUpdateEntitiesInputSchema.parse(args), ctx, sdk),
    url: `${API}/120200000000003`,
  },
];

describe("Meta validate_only: declared exactly where the tool sends it", () => {
  it("declares a control on these four tools and no other Meta tool", () => {
    const declaring = allTools.filter((t) => declared(t.name).length > 0).map((t) => t.name);
    expect(declaring.sort()).toEqual(CASES.map((c) => c.tool).sort());
  });

  it.each(CASES)("$tool declares the path it sends execution_options at", ({ tool, path }) => {
    expect(declared(tool)).toEqual([
      { name: META_VALIDATE_ONLY_NAME, path, arrayContains: "validate_only" },
    ]);
  });

  it.each(CASES)("$tool's annotation parses with the declaration kept", ({ tool }) => {
    const t = allTools.find((x) => x.name === tool)!;
    const parsed = parseCesteralAnnotation((t.annotations as { cesteral: unknown }).cesteral);
    expect(parsed.success).toBe(true);
    if (!parsed.success || parsed.data.kind !== "write") throw new Error("expected a write");
    expect(parsed.data.validationOnlyControls).toEqual(declared(tool));
  });

  it.each(CASES)(
    "$tool puts execution_options at the declared path into the Graph body",
    async ({ tool, args, run, url }) => {
      const call = args(VALIDATE_ONLY);
      expect(validationOnlyControlIsOn(call, declared(tool)[0]!)).toBe(true);

      await run(call);

      const sent = writes().find((r) => r.url === url);
      expect(sent?.form?.execution_options).toBe('["validate_only"]');
    }
  );

  it.each(CASES)(
    "$tool sends the array's JSON text the same, so it is matched too",
    async ({ tool, args, run, url }) => {
      const call = args('["validate_only"]');
      expect(validationOnlyControlIsOn(call, declared(tool)[0]!)).toBe(true);

      await run(call);

      expect(writes().find((r) => r.url === url)?.form?.execution_options).toBe(
        '["validate_only"]'
      );
    }
  );

  it.each(CASES)("$tool: other execution_options values leave it off", ({ tool, args }) => {
    expect(validationOnlyControlIsOn(args(RECOMMENDATIONS_ONLY), declared(tool)[0]!)).toBe(false);
  });
});

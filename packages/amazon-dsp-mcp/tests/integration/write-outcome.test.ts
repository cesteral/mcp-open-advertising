// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The Amazon DSP write tools state what their write did (#422, #444): applied,
 * refused with evidence, or unknown. Driven through the real HTTP transport,
 * the real `amazon-dsp-bearer` auth strategy, the real session services and the
 * real Amazon client; only `fetch` is replaced (tests/helpers/wire.ts), so the
 * test sees both the answer the client gets and how many requests left the
 * process.
 *
 * basis: the Unified write surface answers 207 `{ success: [{ index, <item> }],
 * error: [{ index, errors[] }] }` (platform-facts `amazon_dsp.unified_entity_api`,
 * unverified; unified-api-dsp.json). Amazon has no definitive-rejection set, so
 * no upstream 4xx is ever a refusal (docs/write-outcome.md).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { rateLimiter } from "../../src/utils/platform.js";
import { AMAZON_DSP_RETRY_CONFIG } from "../../src/services/amazon-dsp/amazon-dsp-http-client.js";
import { installFetchStub, type FetchStub } from "../helpers/wire.js";
import {
  ACCOUNT_ID,
  ADS_HOST,
  TEST_PROFILE_ID,
  callTool,
  multiStatus,
  outcomeOf,
  startServer,
  writeRequests,
} from "../helpers/outcome-harness.js";

const CAMPAIGN = "581234567890123";
const UPDATE_PATH = "/adsApi/v1/update/campaigns";
const scope = { profileId: TEST_PROFILE_ID, accountId: ACCOUNT_ID };

describe("Amazon DSP write outcome (#444)", () => {
  let stub: FetchStub;
  let app: any;
  let shutdown: () => Promise<void>;
  let priorElicit: string | undefined;
  const priorBackoff = AMAZON_DSP_RETRY_CONFIG.initialBackoffMs;

  beforeAll(() => {
    priorElicit = process.env.MCP_ELICIT_DESTRUCTIVE;
    process.env.MCP_ELICIT_DESTRUCTIVE = "skip";
    (AMAZON_DSP_RETRY_CONFIG as { initialBackoffMs: number }).initialBackoffMs = 1;
  });
  afterAll(() => {
    if (priorElicit === undefined) delete process.env.MCP_ELICIT_DESTRUCTIVE;
    else process.env.MCP_ELICIT_DESTRUCTIVE = priorElicit;
    (AMAZON_DSP_RETRY_CONFIG as { initialBackoffMs: number }).initialBackoffMs = priorBackoff;
  });

  beforeEach(() => {
    rateLimiter.clear();
    stub = installFetchStub();
    const server = startServer();
    app = server.app;
    shutdown = server.shutdown;
  });
  afterEach(async () => {
    await shutdown();
    stub.restore();
    rateLimiter.clear();
  });

  const route = (path: string | RegExp, r: Record<string, unknown>, method = "POST") =>
    stub.route({ method, host: ADS_HOST, path, ...r } as any);

  // ── a single entity write: amazon_dsp_update_entity ──────────────────────
  describe("amazon_dsp_update_entity (single entity write)", () => {
    const update = (data: Record<string, unknown> = { state: "PAUSED" }) =>
      callTool(app, "amazon_dsp_update_entity", {
        entityType: "order",
        ...scope,
        entityId: CAMPAIGN,
        data,
      });

    it("is applied when the 207 names the item, and the annotation declares the version", async () => {
      route(UPDATE_PATH, {
        status: 207,
        response: multiStatus("campaign", { campaignId: CAMPAIGN, state: "PAUSED" }),
      });
      const result = await update();
      expect(result.isError).toBeFalsy();
      expect(writeRequests(stub)).toHaveLength(1);
      expect(outcomeOf(result)).toEqual({ version: 1, state: "applied" });
      const { updateEntityTool } = await import(
        "../../src/mcp-server/tools/definitions/update-entity.tool.js"
      );
      expect((updateEntityTool.annotations.cesteral as any).writeOutcomeVersion).toBe(1);
    });

    it("refuses an empty payload before any Amazon write, with evidence", async () => {
      const result = await update({});
      expect(result.isError).toBe(true);
      expect(writeRequests(stub)).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
      expect(JSON.parse(result.content[0].text).writeOutcome).toEqual(outcome);
    });

    it("refuses a mismatched profile before any Amazon write", async () => {
      const result = await callTool(app, "amazon_dsp_update_entity", {
        entityType: "order",
        profileId: "9999999999",
        accountId: ACCOUNT_ID,
        entityId: CAMPAIGN,
        data: { state: "PAUSED" },
      });
      expect(writeRequests(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("refuses a missing required argument (SDK validation) as pre_dispatch", async () => {
      const result = await callTool(app, "amazon_dsp_update_entity", {
        entityType: "order",
        ...scope,
        data: { state: "PAUSED" },
      });
      expect(result.isError).toBe(true);
      expect(writeRequests(stub)).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    });

    it("is unknown, not refused, when the request times out, and is not re-sent", async () => {
      route(UPDATE_PATH, {
        response: () => {
          throw new DOMException("The operation was aborted", "AbortError");
        },
      });
      const result = await update();
      expect(result.isError).toBe(true);
      expect(writeRequests(stub)).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });

    it("is unknown when Amazon applies the write and the reply is lost", async () => {
      let applied = 0;
      route(UPDATE_PATH, {
        response: () => {
          applied++;
          throw new TypeError("fetch failed");
        },
      });
      const result = await update();
      expect(applied).toBe(1);
      expect(writeRequests(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown, never refused, for a 4xx in Amazon's own format (no grounded definitive set)", async () => {
      route(UPDATE_PATH, {
        status: 400,
        response: { code: "INVALID_ARGUMENT", message: "state is invalid" },
      });
      const result = await update();
      expect(result.isError).toBe(true);
      expect(writeRequests(stub)).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });

    it("is unknown for a 4xx that is not Amazon's format (a proxy's plain text)", async () => {
      route(UPDATE_PATH, {
        status: 400,
        rawBody: "Bad Request (proxy)",
        contentType: "text/plain",
      });
      const result = await update();
      expect(writeRequests(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("never re-sends a POST after a 5xx", async () => {
      route(UPDATE_PATH, { status: 503, response: { message: "unavailable" } });
      const result = await update();
      expect(writeRequests(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("never re-sends a POST after a 429, whatever would come next", async () => {
      let answers = 0;
      route(UPDATE_PATH, {
        status: 429,
        response: () => {
          answers++;
          return { message: "Too Many Requests" };
        },
      });
      const result = await update();
      expect(answers).toBe(1);
      expect(writeRequests(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown when a 2xx body is unreadable", async () => {
      route(UPDATE_PATH, {
        status: 207,
        rawBody: "<html>gateway</html>",
        contentType: "text/html",
      });
      const result = await update();
      expect(result.isError).toBe(true);
      expect(writeRequests(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is refused when the 207's only entry for the item is an error with Amazon's code", async () => {
      // basis: unified-api-dsp.json DSP<Entity>MultiStatusResponse { success[], error[] };
      // live 2026-12-11 a create Amazon answered this way created nothing.
      route(UPDATE_PATH, {
        status: 207,
        response: {
          success: [],
          error: [
            {
              index: 0,
              errors: [{ code: "INVALID_ARGUMENT", message: "bad", fieldLocation: "state" }],
            },
          ],
        },
      });
      const result = await update();
      expect(result.isError).toBe(true);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({
        kind: "upstream_envelope_rejection",
        httpStatus: 207,
        platformCode: "INVALID_ARGUMENT",
      });
    });

    it.each(["INTERNAL_ERROR", "CONFLICT", "TOO_MANY_REQUESTS"])(
      "is unknown, not refused, when the 207 error entry carries %s",
      async (code) => {
        // basis: the Amazon Ads API v1 spec's ErrorCode table describes these as
        // conditions on Amazon's side, not a verdict on the item.
        route(UPDATE_PATH, {
          status: 207,
          response: { success: [], error: [{ index: 0, errors: [{ code, message: "x" }] }] },
        });
        const result = await update();
        expect(result.isError).toBe(true);
        expect(writeRequests(stub)).toHaveLength(1);
        expect(outcomeOf(result).state).toBe("unknown");
      }
    );

    it("is unknown when any of the item's 207 error codes is ambiguous, not only the first", async () => {
      route(UPDATE_PATH, {
        status: 207,
        response: {
          success: [],
          error: [
            {
              index: 0,
              errors: [
                { code: "FIELD_VALUE_IS_INVALID", message: "bad", fieldLocation: "name" },
                { code: "INTERNAL_ERROR", message: "unexpected" },
              ],
            },
          ],
        },
      });
      expect(outcomeOf(await update()).state).toBe("unknown");
    });

    it("is unknown when the 207 error entry carries no code", async () => {
      route(UPDATE_PATH, {
        status: 207,
        response: { success: [], error: [{ index: 0, errors: [{ message: "bad" }] }] },
      });
      const outcome = outcomeOf(await update());
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });

    it("is unknown when the 207 has no success entry for the item", async () => {
      route(UPDATE_PATH, { status: 207, response: { success: [], error: [] } });
      expect(outcomeOf(await update()).state).toBe("unknown");
    });

    it("is unknown when the only success entry names another index", async () => {
      route(UPDATE_PATH, {
        status: 207,
        response: multiStatus("campaign", { campaignId: CAMPAIGN }, 3),
      });
      expect(outcomeOf(await update()).state).toBe("unknown");
    });

    it("a dry run states no outcome", async () => {
      const result = await callTool(app, "amazon_dsp_update_entity", {
        entityType: "order",
        ...scope,
        entityId: CAMPAIGN,
        data: { state: "PAUSED" },
        dry_run: true,
      });
      expect(result.structuredContent?.writeOutcome).toBeUndefined();
      expect(writeRequests(stub)).toHaveLength(0);
    });
  });

  // ── create / duplicate ───────────────────────────────────────────────────
  describe("amazon_dsp_create_entity and amazon_dsp_duplicate_entity", () => {
    const targetData = {
      adGroupId: "592345678901234",
      negative: false,
      state: "ENABLED",
      targetType: "KEYWORD",
      targetDetails: { keywordTarget: { keyword: "x", matchType: "BROAD" } },
    };
    const create = (data: Record<string, unknown> = targetData) =>
      callTool(app, "amazon_dsp_create_entity", { entityType: "target", ...scope, data });

    it("create is applied when the 207 names the created item with its id", async () => {
      route("/adsApi/v1/create/targets", {
        status: 207,
        response: multiStatus("target", { targetId: "t1", ...targetData }),
      });
      const result = await create();
      expect(result.isError).toBeFalsy();
      expect(outcomeOf(result).state).toBe("applied");
    });

    it("create is unknown when the created item carries no id", async () => {
      route("/adsApi/v1/create/targets", {
        status: 207,
        response: multiStatus("target", { ...targetData }),
      });
      const result = await create();
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("create refuses an empty payload before any write", async () => {
      const result = await create({});
      expect(writeRequests(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("create is unknown on a timeout and is not re-sent", async () => {
      route("/adsApi/v1/create/targets", {
        response: () => {
          throw new DOMException("aborted", "AbortError");
        },
      });
      const result = await create();
      expect(writeRequests(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    const duplicate = () =>
      callTool(app, "amazon_dsp_duplicate_entity", {
        entityType: "order",
        ...scope,
        entityId: CAMPAIGN,
      });

    it("duplicate refuses (pre_dispatch) when the source read fails: nothing was written", async () => {
      route("/adsApi/v1/query/campaigns", { status: 503, response: { message: "down" } });
      const result = await duplicate();
      expect(result.isError).toBe(true);
      expect(writeRequests(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("duplicate is unknown when the create's reply is lost", async () => {
      route("/adsApi/v1/query/campaigns", {
        response: {
          campaigns: [
            { campaignId: CAMPAIGN, name: "Src", state: "PAUSED", flights: [], optimizations: {} },
          ],
        },
      });
      route("/adsApi/v1/create/campaigns", {
        response: () => {
          throw new TypeError("fetch failed");
        },
      });
      const result = await duplicate();
      expect(writeRequests(stub)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });
  });

  // ── delete (unified) ─────────────────────────────────────────────────────
  describe("amazon_dsp_delete_entity", () => {
    const del = (entityType: string, entityIds = ["603456789012345"]) =>
      callTool(app, "amazon_dsp_delete_entity", { entityType, ...scope, entityIds });

    it("is applied for a unified delete the 207 names", async () => {
      route("/adsApi/v1/delete/targets", {
        status: 207,
        response: multiStatus("target", { targetId: "603456789012345" }),
      });
      const result = await del("target");
      expect(outcomeOf(result).state).toBe("applied");
      expect(result.structuredContent?.results[0].outcome).toBe("applied");
    });

    it("is unknown for a row whose request timed out", async () => {
      route("/adsApi/v1/delete/targets", {
        response: () => {
          throw new DOMException("aborted", "AbortError");
        },
      });
      const result = await del("target");
      expect(writeRequests(stub)).toHaveLength(1);
      expect(result.structuredContent?.results[0].outcome).toBe("unknown");
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("refuses an entity type it cannot delete (schema) as pre_dispatch", async () => {
      const result = await del("creative", ["a1"]);
      expect(writeRequests(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("refuses (pre_dispatch) when the confirmation cannot be obtained", async () => {
      const prior = process.env.MCP_ELICIT_DESTRUCTIVE;
      delete process.env.MCP_ELICIT_DESTRUCTIVE;
      try {
        const result = await del("target");
        expect(writeRequests(stub)).toHaveLength(0);
        const outcome = outcomeOf(result);
        expect(outcome.state).toBe("refused");
        expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
      } finally {
        process.env.MCP_ELICIT_DESTRUCTIVE = prior;
      }
    });
  });

  // ── bulk tools ───────────────────────────────────────────────────────────
  describe("bulk tools", () => {
    const updateStatus = (entityIds: string[]) =>
      callTool(app, "amazon_dsp_bulk_update_status", {
        entityType: "order",
        ...scope,
        entityIds,
        operationStatus: "PAUSED",
      });

    it("bulk_update_status is applied only when every row applied", async () => {
      route(UPDATE_PATH, {
        status: 207,
        response: (req: any) => {
          const id = req.body.campaigns[0].campaignId;
          return multiStatus("campaign", { campaignId: id, state: "PAUSED" });
        },
      });
      const result = await updateStatus(["c1", "c2"]);
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "applied",
        "applied",
      ]);
      expect(outcomeOf(result).state).toBe("applied");
    });

    it("a mixed batch (one applied, one lost reply) is unknown at batch level, rows say which", async () => {
      route(UPDATE_PATH, {
        status: 207,
        response: (req: any) => {
          const id = req.body.campaigns[0].campaignId;
          if (id === "c2") throw new TypeError("fetch failed");
          return multiStatus("campaign", { campaignId: id, state: "PAUSED" });
        },
      });
      const result = await updateStatus(["c1", "c2"]);
      const rows = result.structuredContent?.results;
      expect(rows[0].outcome).toBe("applied");
      expect(rows[1]).toMatchObject({ success: false, outcome: "unknown" });
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("a row whose 207 carries an error entry is refused; the batch stays unknown (evidence is per row)", async () => {
      route(UPDATE_PATH, {
        status: 207,
        response: { success: [], error: [{ index: 0, errors: [{ code: "X", message: "no" }] }] },
      });
      const result = await updateStatus(["c1"]);
      expect(result.structuredContent?.results[0].outcome).toBe("refused");
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("a row whose 207 error entry carries INTERNAL_ERROR is unknown, not refused", async () => {
      route(UPDATE_PATH, {
        status: 207,
        response: {
          success: [],
          error: [{ index: 0, errors: [{ code: "INTERNAL_ERROR", message: "unexpected" }] }],
        },
      });
      const result = await updateStatus(["c1"]);
      expect(result.structuredContent?.results[0].outcome).toBe("unknown");
    });

    it("a batch the rate limiter cannot admit is refused (pre_dispatch) before any write", async () => {
      const ids = Array.from({ length: 20 }, (_, i) => `c${i}`);
      const result = await updateStatus(ids);
      expect(result.isError).toBe(true);
      expect(writeRequests(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("bulk_update_status refuses a missing required argument as pre_dispatch", async () => {
      const result = await callTool(app, "amazon_dsp_bulk_update_status", {
        entityType: "order",
        ...scope,
        operationStatus: "PAUSED",
      });
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("bulk_update_entities states per-row outcomes", async () => {
      route(UPDATE_PATH, {
        status: 207,
        response: (req: any) =>
          multiStatus("campaign", { campaignId: req.body.campaigns[0].campaignId, name: "n" }),
      });
      const result = await callTool(app, "amazon_dsp_bulk_update_entities", {
        entityType: "order",
        ...scope,
        items: [
          { entityId: "c1", data: { name: "n" } },
          { entityId: "c2", data: { name: "n" } },
        ],
      });
      expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
        "applied",
        "applied",
      ]);
      expect(outcomeOf(result).state).toBe("applied");
    });

    it("bulk_update_entities refuses an invalid item before any write", async () => {
      const result = await callTool(app, "amazon_dsp_bulk_update_entities", {
        entityType: "order",
        ...scope,
        items: [{ entityId: "c1", data: { state: "ARCHIVED" } }],
      });
      expect(result.isError).toBe(true);
      expect(writeRequests(stub)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("bulk_create_entities: applied rows need the item's id; a 5xx row is unknown and not re-sent", async () => {
      let n = 0;
      route("/adsApi/v1/create/adAssociations", {
        status: 207,
        response: (req: any) => {
          n++;
          const item = req.body.adAssociations[0];
          if (item.adId === "bad") throw new TypeError("fetch failed");
          return multiStatus("adAssociation", { adAssociationId: `a-${item.adId}`, ...item });
        },
      });
      const result = await callTool(app, "amazon_dsp_bulk_create_entities", {
        entityType: "creativeAssociation",
        ...scope,
        items: [
          { adGroupId: "g1", adId: "ad1", state: "ENABLED" },
          { adGroupId: "g1", adId: "bad", state: "ENABLED" },
        ],
      });
      expect(n).toBe(2);
      const rows = result.structuredContent?.results;
      expect(rows[0].outcome).toBe("applied");
      expect(rows[1].outcome).toBe("unknown");
      expect(outcomeOf(result).state).toBe("unknown");
    });
  });

  // ── adjust_bids ──────────────────────────────────────────────────────────
  describe("amazon_dsp_adjust_bids", () => {
    const adjust = () =>
      callTool(app, "amazon_dsp_adjust_bids", {
        ...scope,
        adjustments: [{ lineItemId: "g1", bidAmount: 1.5 }],
      });

    it("is applied when the read and the update both confirm", async () => {
      route("/adsApi/v1/query/adGroups", {
        response: { adGroups: [{ adGroupId: "g1", bid: { baseBid: 1 } }] },
      });
      route("/adsApi/v1/update/adGroups", {
        status: 207,
        response: multiStatus("adGroup", { adGroupId: "g1", bid: { baseBid: 1.5 } }),
      });
      const result = await adjust();
      expect(result.structuredContent?.results[0]).toMatchObject({
        success: true,
        outcome: "applied",
      });
      expect(outcomeOf(result).state).toBe("applied");
    });

    it("a failed read is a refused row (nothing was written)", async () => {
      route("/adsApi/v1/query/adGroups", { status: 503, response: { message: "down" } });
      const result = await adjust();
      expect(writeRequests(stub)).toHaveLength(0);
      expect(result.structuredContent?.results[0].outcome).toBe("refused");
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("an update that times out is an unknown row", async () => {
      route("/adsApi/v1/query/adGroups", {
        response: { adGroups: [{ adGroupId: "g1", bid: { baseBid: 1 } }] },
      });
      route("/adsApi/v1/update/adGroups", {
        response: () => {
          throw new DOMException("aborted", "AbortError");
        },
      });
      const result = await adjust();
      expect(writeRequests(stub)).toHaveLength(1);
      expect(result.structuredContent?.results[0].outcome).toBe("unknown");
      expect(outcomeOf(result).state).toBe("unknown");
    });
  });
});

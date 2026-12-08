// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The other Amazon DSP write tools that declare `writeOutcomeVersion` (#444):
 * commitments (they move money), report submission and the multi-step video
 * upload. See write-outcome.test.ts for the harness and the rules.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { rateLimiter } from "../../src/utils/platform.js";
import { installFetchStub, type FetchStub } from "../helpers/wire.js";
import {
  ACCOUNT_ID,
  ADS_HOST,
  TEST_PROFILE_ID,
  callTool,
  outcomeOf,
  startServer,
} from "../helpers/outcome-harness.js";

const CREATE = "/adsApi/v1/create/commitments/dsp";
const UPDATE = "/adsApi/v1/update/commitments/dsp";
const data = {
  commitmentName: "Q3 Upfront",
  committedSpend: 100,
  currencyCode: "USD",
  endDateTime: "2027-01-01T00:00:00+00:00",
  fulfillmentLevel: "LEVEL_5",
  spendCalculationMode: "CAMPAIGN",
  startDateTime: "2026-01-01T00:00:00+00:00",
};
const commitment = (id: string) => ({ commitmentId: id, ...data });
const ok = (item: unknown) => ({ success: [{ index: 0, commitment: item }], error: [] });

describe("Amazon DSP money, report and upload writes state their outcome (#444)", () => {
  let stub: FetchStub;
  let app: any;
  let shutdown: () => Promise<void>;
  let priorElicit: string | undefined;

  beforeAll(() => {
    priorElicit = process.env.MCP_ELICIT_DESTRUCTIVE;
    process.env.MCP_ELICIT_DESTRUCTIVE = "skip";
  });
  afterAll(() => {
    if (priorElicit === undefined) delete process.env.MCP_ELICIT_DESTRUCTIVE;
    else process.env.MCP_ELICIT_DESTRUCTIVE = priorElicit;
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

  const route = (
    host: string | undefined,
    path: string | RegExp,
    r: Record<string, unknown>,
    method = "POST"
  ) => stub.route({ method, host, path, ...r } as any);
  const amazonWrites = (path: string | RegExp) =>
    stub.requests.filter(
      (r) =>
        r.host === ADS_HOST &&
        r.method !== "GET" &&
        (typeof path === "string" ? r.path === path : path.test(r.path))
    );

  describe("amazon_dsp_create_commitment", () => {
    const create = (profileId = TEST_PROFILE_ID) =>
      callTool(app, "amazon_dsp_create_commitment", { profileId, data });

    it("is applied only on a confirmed commitmentId, and declares the version", async () => {
      route(ADS_HOST, CREATE, { status: 207, response: ok(commitment("c-new")) });
      const result = await create();
      expect(result.isError).toBeFalsy();
      expect(outcomeOf(result)).toEqual({ version: 1, state: "applied" });
      const { createCommitmentTool } = await import(
        "../../src/mcp-server/tools/definitions/create-commitment.tool.js"
      );
      expect((createCommitmentTool.annotations.cesteral as any).writeOutcomeVersion).toBe(1);
    });

    it("is unknown when the 2xx names no commitmentId (an empty id)", async () => {
      route(ADS_HOST, CREATE, {
        status: 207,
        response: ok({ ...commitment(""), commitmentId: "" }),
      });
      const result = await create();
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown when the 2xx does not parse as a commitment answer", async () => {
      route(ADS_HOST, CREATE, { status: 207, response: { success: "yes" } });
      const result = await create();
      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown when the 207 carries an error entry", async () => {
      route(ADS_HOST, CREATE, {
        status: 207,
        response: {
          success: [],
          error: [{ index: 0, errors: [{ code: "INVALID_ARGUMENT", message: "no" }] }],
        },
      });
      const result = await create();
      expect(result.isError).toBe(true);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("refuses a mismatched profile before any request", async () => {
      const result = await create("9999999999");
      expect(amazonWrites(CREATE)).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    });

    it("refuses a missing required argument as pre_dispatch", async () => {
      const result = await callTool(app, "amazon_dsp_create_commitment", {
        profileId: TEST_PROFILE_ID,
      });
      expect(amazonWrites(CREATE)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });

    it("is unknown on a timeout, a lost reply, a 5xx and any 4xx; none is re-sent", async () => {
      const cases: Array<Record<string, unknown>> = [
        {
          response: () => {
            throw new DOMException("aborted", "AbortError");
          },
        },
        {
          response: () => {
            throw new TypeError("fetch failed");
          },
        },
        { status: 503, response: { message: "down" } },
        { status: 429, response: { message: "Too Many Requests" } },
        { status: 400, response: { code: "INVALID_ARGUMENT", message: "bad" } },
        { status: 400, rawBody: "Bad Request (proxy)", contentType: "text/plain" },
      ];
      for (const c of cases) {
        stub.requests.length = 0;
        route(ADS_HOST, CREATE, c);
        const result = await create();
        expect(amazonWrites(CREATE)).toHaveLength(1);
        const outcome = outcomeOf(result);
        expect(outcome.state).toBe("unknown");
        expect(outcome.evidence).toBeUndefined();
      }
    });
  });

  describe("amazon_dsp_update_commitment", () => {
    const update = () =>
      callTool(app, "amazon_dsp_update_commitment", {
        profileId: TEST_PROFILE_ID,
        commitmentId: "c-1",
        data: { committedSpend: 150 },
      });
    const retrieve = () =>
      route(ADS_HOST, "/adsApi/v1/retrieve/commitments/dsp", {
        status: 207,
        response: ok(commitment("c-1")),
      });

    it("is applied only when the answer names the commitment asked to change", async () => {
      retrieve();
      route(ADS_HOST, UPDATE, {
        status: 207,
        response: ok({ ...commitment("c-1"), committedSpend: 150 }),
      });
      const result = await update();
      expect(result.isError).toBeFalsy();
      expect(outcomeOf(result).state).toBe("applied");
      expect(result.structuredContent?.updated).toBe(true);
      const { updateCommitmentTool } = await import(
        "../../src/mcp-server/tools/definitions/update-commitment.tool.js"
      );
      expect((updateCommitmentTool.annotations.cesteral as any).writeOutcomeVersion).toBe(1);
    });

    it("is unknown when the answer names a different commitment", async () => {
      retrieve();
      route(ADS_HOST, UPDATE, { status: 207, response: ok(commitment("c-OTHER")) });
      const result = await update();
      expect(outcomeOf(result).state).toBe("unknown");
      expect(result.structuredContent?.updated).toBe(false);
    });

    it("is unknown on a timeout and is not re-sent", async () => {
      retrieve();
      route(ADS_HOST, UPDATE, {
        response: () => {
          throw new DOMException("aborted", "AbortError");
        },
      });
      const result = await update();
      expect(amazonWrites(UPDATE)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for a 4xx, a 5xx and an unreadable 2xx body", async () => {
      retrieve();
      for (const c of [
        { status: 422, response: { code: "INVALID_ARGUMENT", message: "no" } },
        { status: 502, response: { message: "bad gateway" } },
        { status: 207, rawBody: "<html/>", contentType: "text/html" },
      ] as Array<Record<string, unknown>>) {
        stub.requests.length = 0;
        route(ADS_HOST, UPDATE, c);
        const result = await update();
        expect(amazonWrites(UPDATE)).toHaveLength(1);
        expect(outcomeOf(result).state).toBe("unknown");
      }
    });

    it("refuses a mismatched profile and a missing argument before any request", async () => {
      const mismatch = await callTool(app, "amazon_dsp_update_commitment", {
        profileId: "9999999999",
        commitmentId: "c-1",
        data: { committedSpend: 150 },
      });
      const missing = await callTool(app, "amazon_dsp_update_commitment", {
        profileId: TEST_PROFILE_ID,
        data: {},
      });
      expect(amazonWrites(UPDATE)).toHaveLength(0);
      expect(outcomeOf(mismatch).state).toBe("refused");
      expect(outcomeOf(missing).state).toBe("refused");
    });
  });

  describe("amazon_dsp_submit_report", () => {
    const REPORTS = `/accounts/${ACCOUNT_ID}/dsp/reports`;
    const submit = () =>
      callTool(app, "amazon_dsp_submit_report", {
        accountId: ACCOUNT_ID,
        startDate: "2026-03-01",
        endDate: "2026-03-04",
        type: "CAMPAIGN",
      });

    it("is applied when the answer names the report, carrying its id", async () => {
      route(ADS_HOST, REPORTS, {
        status: 202,
        response: { reportId: "rep-1", status: "IN_PROGRESS" },
      });
      const result = await submit();
      expect(result.isError).toBeFalsy();
      expect(outcomeOf(result)).toEqual({ version: 1, state: "applied", operationId: "rep-1" });
      const { submitReportTool } = await import(
        "../../src/mcp-server/tools/definitions/submit-report.tool.js"
      );
      expect((submitReportTool.annotations.cesteral as any).writeOutcomeVersion).toBe(1);
    });

    it("is unknown when the 2xx names no reportId", async () => {
      route(ADS_HOST, REPORTS, { status: 202, response: {} });
      const result = await submit();
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent?.taskId).toBeUndefined();
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown on a timeout, a lost reply, a 429, a 5xx and a 4xx; none is re-sent", async () => {
      const cases: Array<Record<string, unknown>> = [
        {
          response: () => {
            throw new DOMException("aborted", "AbortError");
          },
        },
        {
          response: () => {
            throw new TypeError("fetch failed");
          },
        },
        { status: 429, response: { message: "Too Many Requests" } },
        { status: 500, response: { message: "oops" } },
        { status: 422, response: { code: "INVALID_ARGUMENT", message: "metrics" } },
        { status: 200, rawBody: "not json", contentType: "text/plain" },
      ];
      for (const c of cases) {
        stub.requests.length = 0;
        route(ADS_HOST, REPORTS, c);
        const result = await submit();
        expect(amazonWrites(REPORTS)).toHaveLength(1);
        expect(outcomeOf(result).state).toBe("unknown");
      }
    });

    it("refuses a missing required argument as pre_dispatch", async () => {
      const result = await callTool(app, "amazon_dsp_submit_report", { type: "CAMPAIGN" });
      expect(amazonWrites(REPORTS)).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("refused");
    });
  });

  describe("amazon_dsp_upload_video (three requests)", () => {
    const MEDIA_HOST = "media.example.com";
    const S3_HOST = "uploads.s3.amazonaws.com";
    const upload = () =>
      callTool(app, "amazon_dsp_upload_video", {
        accountId: ACCOUNT_ID,
        name: "Promo",
        mediaUrl: `https://${MEDIA_HOST}/promo.mp4`,
      });
    const media = () =>
      route(
        MEDIA_HOST,
        "/promo.mp4",
        { rawBody: Buffer.from("video-bytes"), contentType: "video/mp4" },
        "GET"
      );
    const step1 = (
      r: Record<string, unknown> = { response: { uploadUrl: `https://${S3_HOST}/put?sig=1` } }
    ) => route(ADS_HOST, "/assets/upload", r);
    const step2 = (
      r: Record<string, unknown> = { status: 200, rawBody: "", contentType: "text/plain" }
    ) => route(S3_HOST, "/put", r, "PUT");
    const step3 = (r: Record<string, unknown>) => route(ADS_HOST, "/assets/register", r);
    const sent = (host: string) =>
      stub.requests.filter((r) => r.host === host && r.method !== "GET");

    it("is applied only when the registration names the asset, carrying its id", async () => {
      media();
      step1();
      step2();
      step3({ response: { assetId: "amzn1.asset.abc", versionId: "v1" } });
      const result = await upload();
      expect(result.isError).toBeFalsy();
      expect(outcomeOf(result)).toEqual({
        version: 1,
        state: "applied",
        operationId: "amzn1.asset.abc",
      });
      const { uploadVideoTool } = await import(
        "../../src/mcp-server/tools/definitions/upload-video.tool.js"
      );
      expect((uploadVideoTool.annotations.cesteral as any).writeOutcomeVersion).toBe(1);
    });

    it("refuses (pre_dispatch) when the media cannot be fetched: nothing reached Amazon", async () => {
      route(
        MEDIA_HOST,
        "/promo.mp4",
        { status: 404, rawBody: "gone", contentType: "text/plain" },
        "GET"
      );
      const result = await upload();
      expect(result.isError).toBe(true);
      expect(sent(ADS_HOST).filter((r) => r.path.startsWith("/assets"))).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    });

    it("is unknown when the first request times out, and is not re-sent", async () => {
      media();
      step1({
        response: () => {
          throw new DOMException("aborted", "AbortError");
        },
      });
      const result = await upload();
      expect(sent(ADS_HOST).filter((r) => r.path === "/assets/upload")).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown when the first request gets a 4xx in Amazon's format (no grounded set)", async () => {
      media();
      step1({ status: 400, response: { code: "INVALID_ARGUMENT", message: "fileName" } });
      const result = await upload();
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown when the PUT of the bytes fails, after the first request left", async () => {
      media();
      step1();
      step2({ status: 500, rawBody: "boom", contentType: "text/plain" });
      const result = await upload();
      expect(result.isError).toBe(true);
      expect(sent(ADS_HOST).filter((r) => r.path === "/assets/register")).toHaveLength(0);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown when the registration is answered with a 4xx", async () => {
      media();
      step1();
      step2();
      step3({ status: 400, response: { code: "INVALID_ARGUMENT", message: "no" } });
      const result = await upload();
      expect(sent(S3_HOST)).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown when the registration reply is lost, or answers 2xx without an assetId", async () => {
      media();
      step1();
      step2();
      step3({
        response: () => {
          throw new TypeError("fetch failed");
        },
      });
      expect(outcomeOf(await upload()).state).toBe("unknown");
      step3({ response: { versionId: "v1" } });
      const noId = await upload();
      expect(noId.isError).toBe(true);
      expect(outcomeOf(noId).state).toBe("unknown");
    });

    it("is unknown when the registration answer is not JSON", async () => {
      media();
      step1();
      step2();
      step3({ rawBody: "<html/>", contentType: "text/html" });
      expect(outcomeOf(await upload()).state).toBe("unknown");
    });

    it("refuses a missing required argument as pre_dispatch", async () => {
      const result = await callTool(app, "amazon_dsp_upload_video", { accountId: ACCOUNT_ID });
      expect(outcomeOf(result).state).toBe("refused");
    });
  });
});

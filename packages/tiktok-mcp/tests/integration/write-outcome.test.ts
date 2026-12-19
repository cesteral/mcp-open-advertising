// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * `tiktok_update_entity` states what its write did (#422, #444): applied,
 * refused with evidence, or unknown. See write-outcome-harness.ts for the
 * transport. The same cases run for the status endpoint a pause or resume takes.
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.TIKTOK_RATE_LIMIT_PER_MINUTE = "1000";
});

import { UNTRUSTED_RESULT_META_KEY } from "@cesteral/shared";
import { TIKTOK_RATE_LIMIT_CODES } from "../../src/services/tiktok/tiktok-http-client.js";
import {
  TIKTOK_DEFINITIVE_REJECTION_CODES,
  TIKTOK_ENVELOPE_REJECTION_CODES,
} from "../../src/services/tiktok/write-outcome.js";
import {
  V,
  REQUEST_ID,
  TEST_ADVERTISER_ID,
  envelopeError,
  httpEnvelopeError,
  lostReply,
  okAnswer,
  outcomeOf,
  plainAnswer,
  timeout,
  unreadableAnswer,
  useHarness,
} from "../helpers/write-outcome-harness.js";

const CAMPAIGN = "1800000000000001";
const UPDATE_PATH = `${V}/campaign/update/`;

describe("tiktok_update_entity write outcome (#422)", () => {
  const h = useHarness();
  const update = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    h.call("tiktok_update_entity", {
      entityType: "campaign",
      advertiserId: TEST_ADVERTISER_ID,
      entityId: CAMPAIGN,
      data,
      ...extra,
    });
  const updateRoute = (respond: () => Response) =>
    h.route({ method: "POST", path: UPDATE_PATH, respond });

  it("refuses an invalid payload before any TikTok write, with evidence", async () => {
    const result = await update({});

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    expect(outcome.evidence?.message).toContain("at least one field");
    // The text answer carries the same outcome beside the error.
    expect(JSON.parse(result.content[0].text).writeOutcome).toEqual(outcome);
  });

  it("refuses a mismatched account before any TikTok write", async () => {
    const result = await update({ budget: 200 }, { advertiserId: "999" });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument before any TikTok write (SDK validation)", async () => {
    const result = await h.call("tiktok_update_entity", {
      entityType: "campaign",
      advertiserId: TEST_ADVERTISER_ID,
      data: { budget: 200 },
    });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("is unknown, with no refusal claimed, when the request times out", async () => {
    updateRoute(timeout);

    const result = await update({ budget: 200 });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1); // a timeout is never re-sent
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("is unknown when TikTok applies the write and the reply is lost", async () => {
    const applied = { n: 0 };
    updateRoute(lostReply(applied));

    const result = await update({ budget: 200 });

    expect(applied.n).toBe(1);
    expect(h.writes()).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a 5xx, which is never re-sent, and keeps TikTok's request id", async () => {
    updateRoute(httpEnvelopeError(503, 50000, "Service unavailable"));

    const result = await update({ budget: 200 });

    expect(h.writes()).toHaveLength(1); // a POST is not re-sent after a 5xx
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.operationId).toBe(REQUEST_ID);
  });

  it("is unknown for a plain-text proxy 502, which is never re-sent", async () => {
    updateRoute(plainAnswer(502));

    const result = await update({ budget: 200 });

    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("refuses on HTTP 200 exactly the codes the client re-sends as throttles (#506)", () => {
    // A throttle the client re-sends without marking the re-send as possibly
    // applied must also be a refusal, and nothing else is refused on HTTP 200.
    expect([...TIKTOK_ENVELOPE_REJECTION_CODES].sort()).toEqual(
      [...TIKTOK_RATE_LIMIT_CODES].sort()
    );
    for (const code of TIKTOK_ENVELOPE_REJECTION_CODES) {
      expect(TIKTOK_DEFINITIVE_REJECTION_CODES.has(code)).toBe(true);
    }
  });

  it.each([
    [40016, "Requests made too frequently"],
    [40100, "Too frequent"],
    [40132, "Request QPS is limited by pixel_code's value"],
    // basis: Return codes appendix, "Rate limit or quota related": 40133 is the
    // advertiser-level QPS limit, "thus your request is throttled" (#506).
    [
      40133,
      "Advertiser's QPS reaches QPS limit for current path, request is temporarily restricted",
    ],
  ])(
    "is refused, with envelope evidence, for throttle code %i TikTok answers as HTTP 200 (#493)",
    async (code, message) => {
      // TikTok answers most errors as HTTP 200 with a non-zero envelope code, and
      // its docs say a throttled request was not served. Every attempt here is
      // throttled, so no attempt ran.
      updateRoute(envelopeError(code, message));

      const result = await update({ budget: 200 });

      expect(result.isError).toBe(true);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.operationId).toBe(REQUEST_ID);
      expect(outcome.evidence).toEqual({
        kind: "upstream_envelope_rejection",
        httpStatus: 200,
        platformCode: code,
        message,
      });
      // The evidence carries TikTok's own text: the error result marks it untrusted.
      const marker = (result._meta as any)?.[UNTRUSTED_RESULT_META_KEY];
      expect(marker.structuredPaths).toContain("$.writeOutcome.evidence");
    }
  );

  it.each([
    [40102, "Access token has expired"],
    [40104, "Access token is empty"],
    [40105, "Invalid access token"],
  ])(
    "is unknown for token code %i TikTok answers as HTTP 200: refused on a real 4xx only (#508)",
    async (code, message) => {
      // The docs class these as unsuccessful calls but do not show the endpoint
      // rejected the whole write, so the HTTP-200 path leaves them unknown.
      updateRoute(envelopeError(code, message));

      const result = await update({ budget: 200 });

      expect(result.isError).toBe(true);
      expect(h.writes()).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.operationId).toBe(REQUEST_ID);
      expect(outcome.evidence).toBeUndefined();
    }
  );

  it.each([40000, 40001, 40002, 40003, 40013, 40101, 40130, 40300, 40301, 50000, 51065])(
    "is unknown for code %i TikTok answers as HTTP 200: no cited basis says it changed nothing",
    async (code) => {
      updateRoute(envelopeError(code));

      const result = await update({ budget: 200 });

      expect(result.isError).toBe(true);
      expect(h.writes()).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.operationId).toBe(REQUEST_ID);
      expect(outcome.evidence).toBeUndefined();
    }
  );

  it.each([
    [40001, "No permission to operate advertiser", "advertiser_role_insufficient"],
    [
      40001,
      "Advertiser does not grant you the permission for /open_api/v1.3/campaign/update/",
      "app_scope_not_granted",
    ],
    [40130, "Scope not authorized", "app_scope_not_granted"],
  ])(
    "types %i %j as %s, sends the write once, and leaves its outcome unknown (#502)",
    async (code, message, errorType) => {
      // The typed error changes the error's type, message and retry, not the
      // outcome: nothing cited says TikTok rejected the whole write (#508).
      updateRoute(envelopeError(code, message));

      const result = await update({ budget: 200 });

      expect(result.isError).toBe(true);
      expect(h.writes()).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.operationId).toBe(REQUEST_ID);
      expect(outcome.evidence).toBeUndefined();

      const payload = JSON.parse(result.content[0].text);
      expect(payload.code).toBe(-32005);
      expect(payload.data).toMatchObject({
        tiktokErrorType: errorType,
        tiktokCode: code,
        retryable: false,
      });
      expect(payload.data.nextAction).toContain("marketing-api-authorization-faqs");
    }
  );

  it.each([
    [429, 40130, "Scope not authorized", "app_scope_not_granted"],
    [503, 40130, "Scope not authorized", "app_scope_not_granted"],
    [429, 40001, "No permission to operate advertiser", "advertiser_role_insufficient"],
    [503, 40001, "No permission to operate advertiser", "advertiser_role_insufficient"],
  ])(
    "sends the write once and leaves it unknown for HTTP %i carrying %i (#502, owner review of #522)",
    async (status, code, message, errorType) => {
      updateRoute(httpEnvelopeError(status, code, message));

      const result = await update({ budget: 200 });

      expect(result.isError).toBe(true);
      expect(h.writes()).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
      const payload = JSON.parse(result.content[0].text);
      expect(payload.data).toMatchObject({
        tiktokErrorType: errorType,
        tiktokCode: code,
        httpStatus: status,
        retryable: false,
      });
    }
  );

  it("is refused, with TikTok's error body as evidence, on a real 4xx in its own envelope", async () => {
    updateRoute(httpEnvelopeError(401, 40105, "Invalid access token"));

    const result = await update({ budget: 200 });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.operationId).toBe(REQUEST_ID);
    expect(outcome.evidence).toMatchObject({
      kind: "upstream_rejection",
      httpStatus: 401,
      platformCode: 40105,
    });
    expect((outcome.evidence as { body?: string }).body).toContain("Invalid access token");
    // The evidence carries TikTok's own text: the error result marks it untrusted.
    const marker = (result._meta as any)?.[UNTRUSTED_RESULT_META_KEY];
    expect(marker.structuredPaths).toContain("$.writeOutcome.evidence");
    expect(marker.contentBlocks).toContain(0);
  });

  it("is unknown for a 4xx whose code is not in the definitive set", async () => {
    updateRoute(httpEnvelopeError(400, 40002, "Parameter error"));

    const result = await update({ budget: 200 });

    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a 4xx that is not TikTok's own format", async () => {
    updateRoute(plainAnswer(400, "Bad Request"));

    const result = await update({ budget: 200 });

    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is refused when every attempt of a re-sent write is throttled (#493)", async () => {
    // The client re-sends a write only after a throttle that is not app-wide
    // (40132, 40133), which TikTok documents as a throttled call, so no attempt ran.
    updateRoute(envelopeError(40132, "Too frequent"));

    const result = await update({ budget: 200 });

    expect(h.writes().length).toBeGreaterThan(1);
    expect(h.writes().length).toBeLessThanOrEqual(4);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({
      kind: "upstream_envelope_rejection",
      httpStatus: 200,
      platformCode: 40132,
    });
  });

  it.each([40100, 40016])(
    "sends once and is refused on app-level throttle %i: TikTok suspends the endpoint (#503)",
    async (code) => {
      updateRoute(envelopeError(code, "Too frequent"));

      const result = await update({ budget: 200 });

      expect(h.writes()).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({
        kind: "upstream_envelope_rejection",
        httpStatus: 200,
        platformCode: code,
      });
    }
  );

  it("is refused when every attempt is throttled at the advertiser level, 40133 (#506)", async () => {
    updateRoute(envelopeError(40133, "request is temporarily restricted"));

    const result = await update({ budget: 200 });

    // Re-sent, and the re-send is not marked as possibly applied.
    expect(h.writes().length).toBeGreaterThan(1);
    expect(h.writes().length).toBeLessThanOrEqual(4);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({
      kind: "upstream_envelope_rejection",
      httpStatus: 200,
      platformCode: 40133,
    });
  });

  it("is unknown when a write re-sent after a 40133 throttle ends in a code with no basis", async () => {
    let n = 0;
    updateRoute(() => (n++ === 0 ? envelopeError(40133)() : envelopeError(40002)()));

    const result = await update({ budget: 200 });

    expect(h.writes()).toHaveLength(2);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when a write re-sent after a throttle ends in a code with no basis", async () => {
    let n = 0;
    updateRoute(() =>
      n++ === 0 ? envelopeError(40132, "Too frequent")() : envelopeError(40002)()
    );

    const result = await update({ budget: 200 });

    expect(h.writes()).toHaveLength(2);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when a write re-sent after a throttle times out", async () => {
    let n = 0;
    updateRoute(() => (n++ === 0 ? envelopeError(40132, "Too frequent")() : timeout()));

    const result = await update({ budget: 200 });

    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("sends once after a real 429: the shared layer does not re-send a POST on an unconfirmed 429", async () => {
    updateRoute(httpEnvelopeError(429, 40100, "Too frequent"));

    const result = await update({ budget: 200 });

    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ httpStatus: 429, platformCode: 40100 });
  });

  it("is unknown when the 200 body is not readable", async () => {
    updateRoute(unreadableAnswer);

    const result = await update({ budget: 200 });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when TikTok answers code 0 without a data object", async () => {
    updateRoute(() => Response.json({ code: 0, message: "OK" }));

    const result = await update({ budget: 200 });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.updated).toBe(false);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is applied on a confirmed success", async () => {
    updateRoute(okAnswer({ campaign_id: CAMPAIGN }));

    const result = await update({ budget: 200 });

    expect(result.isError).toBeFalsy();
    expect(h.writes()).toHaveLength(1);
    expect(result.structuredContent?.updated).toBe(true);
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied" });
  });

  it("returns no outcome on a dry run", async () => {
    const result = await update({ budget: 200 }, { dry_run: true });

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });

  describe("a status change, sent to the status endpoint", () => {
    const STATUS_PATH = `${V}/campaign/status/update/`;
    const pause = () => update({ operation_status: "DISABLE" });

    it("is unknown on a timeout and applied on a confirmed success", async () => {
      h.route({ method: "POST", path: STATUS_PATH, respond: timeout });
      expect(outcomeOf(await pause()).state).toBe("unknown");
      expect(h.writes()).toHaveLength(1);

      h.route({ method: "POST", path: STATUS_PATH, respond: okAnswer({}) });
      const result = await pause();
      expect(outcomeOf(result)).toEqual({ version: 1, state: "applied" });
      expect(result.structuredContent?.updated).toBe(true);
    });

    it("is refused on a real 4xx and unknown when code 0 carries no data", async () => {
      h.route({ method: "POST", path: STATUS_PATH, respond: httpEnvelopeError(401, 40102) });
      expect(outcomeOf(await pause()).state).toBe("refused");

      h.route({
        method: "POST",
        path: STATUS_PATH,
        respond: () => Response.json({ code: 0, message: "OK" }),
      });
      const result = await pause();
      expect(outcomeOf(result).state).toBe("unknown");
      expect(result.structuredContent?.updated).toBe(false);
    });
  });
});

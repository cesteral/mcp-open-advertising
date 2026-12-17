// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * TTD's one definitive rejection (#493): an HTTP 429 answered, without a
 * redirect, from one of TTD's API origins is `refused`. TTD documents that on a rate limit "the response returns an HTTP
 * 429 error code and the API blocks further execution of the request"
 * (GraphQL API rate limits, "429 error code"; its FAQ applies the same limits
 * to REST). Everything else stays `unknown`. Through the real transport, with
 * only `fetch` replaced.
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.TTD_RATE_LIMIT_PER_MINUTE = "1000";
});

import {
  isTtdApiOrigin,
  isTtdDefinitiveRejection,
  isTtdRejectedWithoutProcessing,
  TTD_API_ORIGINS,
  TTD_LATER_UPLOAD_STEP,
} from "../../src/services/ttd/write-outcome.js";
import {
  outcomeOf,
  plain,
  redirectedTo,
  sequence,
  status,
  throttledNow,
  ok,
  TTD_API,
  TTD_API_HOST,
  useHarness,
} from "../helpers/write-outcome-harness.js";

const PREFIX = new URL(TTD_API).pathname;
const base = { entityType: "campaign", advertiserId: "adv1" };
const REQUEST = "https://api.thetradedesk.com/v3/campaign";
const TTD_ORIGIN = "https://api.thetradedesk.com";

describe("the TTD definitive-rejection rule", () => {
  it("is a 429 whose final response origin is a TTD API origin, not redirected", () => {
    for (const responseOrigin of [
      "https://api.thetradedesk.com",
      "https://ext-api.sb.thetradedesk.com",
      "https://desk.thetradedesk.com",
    ]) {
      expect(isTtdDefinitiveRejection({ httpStatus: 429, url: REQUEST, responseOrigin })).toBe(
        true
      );
    }
  });

  it("reads the response origin, never the request URL", () => {
    // The request went to TTD; the answer came from somewhere else.
    expect(
      isTtdDefinitiveRejection({
        httpStatus: 429,
        url: REQUEST,
        responseOrigin: "https://proxy.example.test",
      })
    ).toBe(false);
    // No response origin recorded: nothing shows who answered.  A full URL in
    // place of an origin is not one either.
    expect(
      isTtdDefinitiveRejection({ httpStatus: 429, url: REQUEST, responseOrigin: REQUEST })
    ).toBe(false);
    expect(isTtdDefinitiveRejection({ httpStatus: 429, url: REQUEST })).toBe(false);
  });

  it("is never a redirected answer, even one that ends on a TTD origin", () => {
    expect(
      isTtdDefinitiveRejection({
        httpStatus: 429,
        url: REQUEST,
        responseOrigin: TTD_ORIGIN,
        responseRedirected: true,
      })
    ).toBe(false);
  });

  it("is not any other status, origin or scheme", () => {
    for (const httpStatus of [400, 401, 403, 404, 409, 410, 408, 500, 503]) {
      expect(
        isTtdDefinitiveRejection({ httpStatus, url: REQUEST, responseOrigin: TTD_ORIGIN })
      ).toBe(false);
    }
    for (const finalUrl of [
      "https://api.example.test/v3",
      "https://thetradedesk.com.evil.test/v3",
      "http://api.thetradedesk.com/v3",
      // On TTD's domain, but not an API origin the client calls.
      "https://reports.thetradedesk.com/x",
      "https://api.thetradedesk.com:8443/v3",
    ]) {
      const responseOrigin = new URL(finalUrl).origin;
      expect(isTtdDefinitiveRejection({ httpStatus: 429, url: REQUEST, responseOrigin })).toBe(
        false
      );
    }
    expect(isTtdApiOrigin("not a url")).toBe(false);
    expect(isTtdApiOrigin("")).toBe(false);
  });

  it("is not a later step of an upload", () => {
    expect(
      isTtdDefinitiveRejection({
        httpStatus: 429,
        url: REQUEST,
        responseOrigin: TTD_ORIGIN,
        [TTD_LATER_UPLOAD_STEP]: true,
      })
    ).toBe(false);
  });

  it("the retry hook applies the same origin and redirect rule to the Response", () => {
    const answer = (url: string, redirected = false) => {
      const r = new Response("", { status: 429 });
      Object.defineProperty(r, "url", { value: url });
      Object.defineProperty(r, "redirected", { value: redirected });
      return r;
    };
    expect(isTtdRejectedWithoutProcessing(429, "", answer(REQUEST))).toBe(true);
    expect(isTtdRejectedWithoutProcessing(429, "", answer(REQUEST, true))).toBe(false);
    expect(isTtdRejectedWithoutProcessing(429, "", answer("https://proxy.example.test/x"))).toBe(
      false
    );
    expect(isTtdRejectedWithoutProcessing(503, "", answer(REQUEST))).toBe(false);
    expect([...TTD_API_ORIGINS].every((o) => isTtdApiOrigin(`${o}/x`))).toBe(true);
  });
});

describe("ttd writes answered 429 by TTD's own host", () => {
  const h = useHarness({ apiUrl: TTD_API });
  const at = (path: string, method: string, respond: any) =>
    h.route({ method, host: TTD_API_HOST, path: `${PREFIX}${path}`, respond });

  const writes = [
    {
      tool: "ttd_create_entity",
      method: "POST",
      args: { ...base, data: { CampaignName: "A" } },
    },
    {
      tool: "ttd_update_entity",
      method: "PUT",
      args: { ...base, entityId: "c1", data: { CampaignName: "B" } },
    },
    { tool: "ttd_delete_entity", method: "PUT", args: { ...base, entityId: "c1" } },
  ];

  for (const w of writes) {
    describe(w.tool, () => {
      it("is refused with upstream evidence, sent once", async () => {
        at("/campaign", w.method, status(429, { Message: "Rate limit exceeded" }));
        const result = await h.call(w.tool, w.args);
        expect(result.isError).toBe(true);
        expect(h.writes()).toHaveLength(1);
        const outcome = outcomeOf(result);
        expect(outcome.state).toBe("refused");
        expect(outcome.evidence).toMatchObject({ kind: "upstream_rejection", httpStatus: 429 });
      });

      it("is refused for a plain-text 429: TTD documents no 429 body", async () => {
        at("/campaign", w.method, plain(429, "Too Many Requests"));
        const result = await h.call(w.tool, w.args);
        expect(outcomeOf(result).state).toBe("refused");
      });

      it("stays unknown for any other 4xx from TTD", async () => {
        at("/campaign", w.method, status(400, { Message: "Validation failed" }));
        const result = await h.call(w.tool, w.args);
        const outcome = outcomeOf(result);
        expect(outcome.state).toBe("unknown");
        expect(outcome.evidence).toBeUndefined();
      });
    });
  }

  it("a PUT re-sent after a 503 and then answered 429 is unknown (the first attempt may have applied)", async () => {
    at("/campaign", "PUT", sequence(status(503), status(429, { Message: "Rate limit exceeded" })));
    const result = await h.call("ttd_update_entity", {
      ...base,
      entityId: "c1",
      data: { CampaignName: "B" },
    });
    expect(h.writes()).toHaveLength(2);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  describe("a PUT re-sent after a 429 (Retry-After: 0, so the client re-sends)", () => {
    const update = () =>
      h.call("ttd_update_entity", { ...base, entityId: "c1", data: { CampaignName: "B" } });

    it("429 then 429, both TTD's own: refused (neither attempt ran)", async () => {
      at("/campaign", "PUT", throttledNow());
      const result = await update();
      expect(h.writes().length).toBeGreaterThan(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
    });

    it("an unconfirmed 429 (a redirected one), then TTD's own 429: unknown", async () => {
      at(
        "/campaign",
        "PUT",
        sequence(
          redirectedTo("https://edge.example.test/v3/campaign", throttledNow()),
          throttledNow()
        )
      );
      const result = await update();
      // Re-sent until the retries run out; every later attempt is TTD's own 429.
      expect(h.writes().length).toBeGreaterThan(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });
  });

  it("a redirected 429 is unknown, even when the redirect ends on TTD's origin", async () => {
    at(
      "/campaign",
      "POST",
      redirectedTo(`${TTD_API}/campaign`, status(429, { Message: "Rate limit exceeded" }))
    );
    const result = await h.call("ttd_create_entity", { ...base, data: { CampaignName: "A" } });
    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("a 429 from a redirect target on another origin is unknown", async () => {
    at(
      "/campaign",
      "POST",
      redirectedTo(
        "https://cdn.example.test/blocked/path?sig=s3cretSig",
        plain(429, "Too Many Requests")
      )
    );
    const result = await h.call("ttd_create_entity", { ...base, data: { CampaignName: "A" } });
    expect(outcomeOf(result).state).toBe("unknown");
    // The tool answer names where the 429 came from by origin only: the
    // redirect target's path and query (a signature here) never reach it.
    const answer = JSON.stringify(result);
    expect(answer).toContain("https://cdn.example.test");
    for (const leaked of ["s3cretSig", "sig=", "/blocked/path"]) {
      expect(answer).not.toContain(leaked);
    }
  });

  describe("ttd_duplicate_entity", () => {
    const args = { entityType: "campaign", entityId: "src-1" };
    it("is refused when TTD answers the create 429", async () => {
      h.route({
        method: "GET",
        host: TTD_API_HOST,
        path: `${PREFIX}/campaign/src-1`,
        respond: ok({ CampaignId: "src-1", AdvertiserId: "adv1", CampaignName: "S" }),
      });
      at("/campaign", "POST", status(429, { Message: "Rate limit exceeded" }));
      const result = await h.call("ttd_duplicate_entity", args);
      expect(h.writes()).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("refused");
    });
  });
});

describe("a 429 from an origin that is not TTD's (the request itself went there)", () => {
  const h = useHarness();
  it("is unknown", async () => {
    h.route({
      method: "POST",
      host: "api.example.test",
      path: "/v3/campaign",
      respond: status(429, { Message: "Rate limit exceeded" }),
    });
    const result = await h.call("ttd_create_entity", { ...base, data: { CampaignName: "A" } });
    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });
});

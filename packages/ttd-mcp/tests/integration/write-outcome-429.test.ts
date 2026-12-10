// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * TTD's one definitive rejection (#493): an HTTP 429 from TTD's own API host is
 * `refused`. TTD documents that on a rate limit "the response returns an HTTP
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
  isTtdApiUrl,
  isTtdDefinitiveRejection,
  TTD_LATER_UPLOAD_STEP,
} from "../../src/services/ttd/write-outcome.js";
import {
  outcomeOf,
  plain,
  sequence,
  status,
  ok,
  TTD_API,
  TTD_API_HOST,
  useHarness,
} from "../helpers/write-outcome-harness.js";

const PREFIX = new URL(TTD_API).pathname;
const base = { entityType: "campaign", advertiserId: "adv1" };

describe("the TTD definitive-rejection rule", () => {
  it("is a 429 on an https TTD host only", () => {
    const url = "https://api.thetradedesk.com/v3/campaign";
    expect(isTtdDefinitiveRejection({ httpStatus: 429, url })).toBe(true);
    expect(
      isTtdDefinitiveRejection({
        httpStatus: 429,
        url: "https://ext-api.sb.thetradedesk.com/v3/campaign",
      })
    ).toBe(true);
    expect(
      isTtdDefinitiveRejection({ httpStatus: 429, url: "https://desk.thetradedesk.com/graphql" })
    ).toBe(true);
  });

  it("is not any other status, host or scheme", () => {
    const url = "https://api.thetradedesk.com/v3/campaign";
    for (const httpStatus of [400, 401, 403, 404, 409, 410, 408, 500, 503]) {
      expect(isTtdDefinitiveRejection({ httpStatus, url })).toBe(false);
    }
    expect(isTtdDefinitiveRejection({ httpStatus: 429, url: "https://api.example.test/v3" })).toBe(
      false
    );
    expect(
      isTtdDefinitiveRejection({ httpStatus: 429, url: "https://thetradedesk.com.evil.test/v3" })
    ).toBe(false);
    expect(
      isTtdDefinitiveRejection({ httpStatus: 429, url: "http://api.thetradedesk.com/v3" })
    ).toBe(false);
    expect(isTtdDefinitiveRejection({ httpStatus: 429 })).toBe(false);
    expect(isTtdApiUrl("not a url")).toBe(false);
  });

  it("is not a later step of an upload", () => {
    expect(
      isTtdDefinitiveRejection({
        httpStatus: 429,
        url: "https://api.thetradedesk.com/v3/creative",
        [TTD_LATER_UPLOAD_STEP]: true,
      })
    ).toBe(false);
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

describe("a 429 from a host that is not TTD's", () => {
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

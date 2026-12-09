// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * TikTok answers code 40001 (as an HTTP 200 envelope) for three different
 * problems (#502): the authorizing user's role on the advertiser is too low,
 * the app scope was not granted, or a permission refusal that says neither.
 * Each is a typed Forbidden refusal with a stable `data.reason` and a fix
 * hint, and none is ever re-sent, on a write or a read.
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.TIKTOK_RATE_LIMIT_PER_MINUTE = "1000";
});

import { JsonRpcErrorCode } from "@cesteral/shared";
import {
  V,
  TEST_ADVERTISER_ID,
  envelopeError,
  outcomeOf,
  useHarness,
} from "../helpers/write-outcome-harness.js";

const CAMPAIGN = "1800000000000001";
const FAKE_ADVERTISER = "123";

const CASES = [
  {
    name: "role too low",
    message: `No permission to operate advertiser ${FAKE_ADVERTISER}`,
    reason: "advertiser_role_insufficient",
    hint: /Business Center admin.*higher role/,
  },
  {
    name: "role too low (FAQ wording)",
    message: `You don't have permission to operate advertiser ${FAKE_ADVERTISER}`,
    reason: "advertiser_role_insufficient",
    hint: /Business Center admin.*higher role/,
  },
  {
    name: "role too low (insufficient permission wording)",
    message: "Insufficient advertiser permission",
    reason: "advertiser_role_insufficient",
    hint: /Business Center admin.*higher role/,
  },
  {
    name: "app scope not granted",
    message: "Advertiser does not grant you the permission for Ads Management",
    reason: "app_scope_not_granted",
    hint: /Re-authorize \(Reconnect\)/,
  },
  {
    name: "unmatched message",
    message: "Something else about access",
    reason: "permission_denied",
    hint: /not permitted \(code 40001\)/,
  },
] as const;

function expectTypedRefusal(
  result: { isError?: boolean; content: { text: string }[] },
  c: (typeof CASES)[number]
) {
  expect(result.isError).toBe(true);
  const payload = JSON.parse(result.content[0].text);
  expect(payload.code).toBe(JsonRpcErrorCode.Forbidden);
  expect(payload.data).toMatchObject({
    tiktokCode: 40001,
    reason: c.reason,
    retryable: false,
  });
  expect(payload.data.nextAction).toMatch(c.hint);
}

describe("TikTok 40001 is a typed refusal and is never retried (#502)", () => {
  const h = useHarness();

  describe.each(CASES)("$name", (c) => {
    it("refuses a write once, without re-sending it", async () => {
      h.route({
        method: "POST",
        path: `${V}/campaign/update/`,
        respond: envelopeError(40001, c.message),
      });

      const result = await h.call("tiktok_update_entity", {
        entityType: "campaign",
        advertiserId: TEST_ADVERTISER_ID,
        entityId: CAMPAIGN,
        data: { budget: 200 },
      });

      expectTypedRefusal(result, c);
      expect(h.writes()).toHaveLength(1);
      // The HTTP answer was 200, so the write outcome stays `unknown`
      // (see docs/write-outcome.md): the typed refusal is not a 4xx evidence.
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("refuses a read once, without re-sending it", async () => {
      h.route({
        method: "POST",
        path: `${V}/tool/targeting/search/`,
        respond: envelopeError(40001, c.message),
      });

      const result = await h.call("tiktok_search_targeting", {
        advertiserId: TEST_ADVERTISER_ID,
        query: "stockholm",
        placements: ["PLACEMENT_TIKTOK"],
        objectiveType: "TRAFFIC",
        promotionType: "WEBSITE",
      });

      expectTypedRefusal(result, c);
      expect(
        h.stub.requests.filter((r) => r.path?.endsWith("/tool/targeting/search/"))
      ).toHaveLength(1);
    });
  });
});

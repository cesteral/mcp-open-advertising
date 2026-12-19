// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The app-wide limiter end to end (#503): a TikTok app-level throttle holds the
 * endpoint for every session, and a governed write the hold stops is `refused`
 * (`pre_dispatch`), not `unknown`, because nothing left the process.
 *
 * basis: TikTok "Rate limits" (https://business-api.tiktok.com/portal/docs/rate-limits/v1.3,
 * read 2026-12-19): on code 40100 suspend calls to that interface; after a QPM
 * limit wait 5 minutes.
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.TIKTOK_RATE_LIMIT_PER_MINUTE = "1000";
  // The package's vitest config switches the process limiter off; this file is
  // where it runs for real, with the in-process store.
  process.env.TIKTOK_APP_QUOTA_STORE = "memory";
});

import {
  V,
  TEST_ADVERTISER_ID,
  envelopeError,
  okAnswer,
  outcomeOf,
  useHarness,
} from "../helpers/write-outcome-harness.js";
import { appRateLimiter } from "../../src/utils/platform.js";

describe("TikTok app-wide throttle hold (#503)", () => {
  const h = useHarness();

  it("is on in this file", () => {
    expect(appRateLimiter).toBeDefined();
  });

  it("holds an endpoint after 40100, so the next write sends nothing and is refused before dispatch", async () => {
    let throttled = true;
    h.route({
      method: "POST",
      path: `${V}/campaign/update/`,
      respond: () =>
        throttled
          ? envelopeError(40100, "Too frequent")()
          : okAnswer({ campaign_id: "1800000000000001" })(),
    });
    const update = () =>
      h.call("tiktok_update_entity", {
        entityType: "campaign",
        advertiserId: TEST_ADVERTISER_ID,
        entityId: "1800000000000001",
        data: { budget: 200 },
      });

    // TikTok's own throttle: sent once (no short re-send), refused on its envelope.
    const first = await update();
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(first)).toMatchObject({
      state: "refused",
      evidence: { kind: "upstream_envelope_rejection", platformCode: 40100 },
    });

    // Even once TikTok would answer, the endpoint stays held for the documented window.
    throttled = false;
    const second = await update();
    expect(h.writes()).toHaveLength(1);
    expect(second.isError).toBe(true);
    const outcome = outcomeOf(second);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence.kind).toBe("pre_dispatch");
    expect(outcome.evidence.message).toMatch(/held/);
  });

  it("refuses every row of a bulk write the hold stops", async () => {
    // campaign/update/ is still held from the case above.
    const result = await h.call("tiktok_bulk_update_entities", {
      entityType: "campaign",
      advertiserId: TEST_ADVERTISER_ID,
      items: [
        { entityId: "1800000000000001", data: { budget: 100 } },
        { entityId: "1800000000000002", data: { budget: 200 } },
      ],
    });
    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.results.map((r: any) => r.outcome)).toEqual([
      "refused",
      "refused",
    ]);
  });

  it("holds only the throttled endpoint", async () => {
    h.route({
      method: "POST",
      path: `${V}/adgroup/update/`,
      respond: okAnswer({ adgroup_id: "1700000000000001" }),
    });
    const result = await h.call("tiktok_update_entity", {
      entityType: "adGroup",
      advertiserId: TEST_ADVERTISER_ID,
      entityId: "1700000000000001",
      data: { budget: 50 },
    });
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("applied");
  });
});

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * TTD's definitive 429 (#493) under the caller's time budget
 * (`cesteral/timeBudgetMs`, governance-layer#3689), through the real transport
 * with only `fetch` replaced.
 *
 * The budget only shortens the retry loop. With time to spare, TTD's own
 * 429-then-429 stays `refused`. A stop before any request is `refused`
 * (`pre_dispatch`). A stop after a 429, even TTD's own, is `unknown`: the budget
 * never turns a write that left into a refusal.
 *
 * basis: TTD "GraphQL API rate limits", "429 error code" (the rule itself is
 * cited in src/services/ttd/write-outcome.ts).
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.TTD_RATE_LIMIT_PER_MINUTE = "1000";
});

import { TIME_BUDGET_META_KEY } from "@cesteral/shared";
import { TTD_RETRY_CONFIG } from "../../src/services/ttd/ttd-http-client.js";
import {
  outcomeOf,
  status,
  throttledNow,
  TTD_API,
  TTD_API_HOST,
  useHarness,
} from "../helpers/write-outcome-harness.js";

const PREFIX = new URL(TTD_API).pathname;
const update = {
  entityType: "campaign",
  advertiserId: "adv1",
  entityId: "c1",
  data: { CampaignName: "B" },
};
const budget = (ms: number) => ({ [TIME_BUDGET_META_KEY]: ms });

describe("ttd_update_entity: TTD's 429 under a time budget", () => {
  const h = useHarness({ apiUrl: TTD_API });
  const at = (respond: any) =>
    h.route({ method: "PUT", host: TTD_API_HOST, path: `${PREFIX}/campaign`, respond });

  it("429 then 429 from TTD, with time to spare: refused, as without a budget", async () => {
    at(throttledNow());
    const result = await h.call("ttd_update_entity", update, budget(60_000));
    expect(h.writes().length).toBeGreaterThan(1);
    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "upstream_rejection", httpStatus: 429 },
    });
  });

  it("a budget too small for one request: nothing sent, refused before dispatch", async () => {
    at(status(429, { Message: "Rate limit exceeded" }));
    const result = await h.call("ttd_update_entity", update, budget(1_000));
    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("TTD's 429 with a Retry-After the budget cannot cover: one request, unknown", async () => {
    const savedMax = TTD_RETRY_CONFIG.maxBackoffMs;
    // Let the client honour a 1 s Retry-After, so the budget, not the cap, stops it.
    TTD_RETRY_CONFIG.maxBackoffMs = 10_000;
    try {
      at(
        () =>
          new Response(JSON.stringify({ Message: "Rate limit exceeded" }), {
            status: 429,
            headers: { "content-type": "application/json", "Retry-After": "1" },
          })
      );
      const started = Date.now();
      const result = await h.call("ttd_update_entity", update, budget(2_500));
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(h.writes()).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
      expect(JSON.stringify(result)).toContain("deadline_after_dispatch");
    } finally {
      TTD_RETRY_CONFIG.maxBackoffMs = savedMax;
    }
  });
});

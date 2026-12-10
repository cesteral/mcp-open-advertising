// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it, vi } from "vitest";
import { TargetingService } from "../../src/services/targeting/targeting-service.js";

// basis: DV360 API v4 `advertisers.lineItems.targetingTypes.assignedTargetingOptions.list`
// returns `assignedTargetingOptions[]` and a `nextPageToken` while more pages remain
// (pageSize 1..5000). Live 2026-12-10: a line item with 100+ GEO_REGION options was
// counted as exactly 100 because validateTargetingConfig read the first page only.
function service(pages: Array<{ n: number; next?: string }>) {
  const fetch = vi.fn();
  for (const p of pages) {
    fetch.mockResolvedValueOnce({
      assignedTargetingOptions: Array.from({ length: p.n }, (_, i) => ({ id: String(i) })),
      nextPageToken: p.next,
    });
  }
  const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } as any;
  const limiter = { consume: vi.fn().mockResolvedValue(undefined) } as any;
  return { svc: new TargetingService(logger, limiter, { fetch } as any), fetch };
}

describe("TargetingService.validateTargetingConfig paging", () => {
  it("follows nextPageToken so options past the first page are counted", async () => {
    const { svc, fetch } = service([{ n: 100, next: "tok-2" }, { n: 47 }]);
    const result = await svc.validateTargetingConfig("1472139", { lineItem: ["21796378030"] }, [
      "TARGETING_TYPE_GEO_REGION",
    ] as any);
    expect(result.summary.totalTargetingOptionsFound).toBe(147);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][0]).not.toContain("pageToken");
    expect(fetch.mock.calls[1][0]).toContain("pageToken=tok-2");
    expect(result.valid).toBe(true);
  });

  it("does not warn about missing geo targeting when only a later page has options", async () => {
    const { svc } = service([{ n: 0, next: "tok-2" }, { n: 3 }]);
    const result = await svc.validateTargetingConfig("1", { lineItem: ["2"] }, [
      "TARGETING_TYPE_GEO_REGION",
    ] as any);
    expect(result.issues).toEqual([]);
    expect(result.summary.totalTargetingOptionsFound).toBe(3);
  });
});

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The single-entity TTD writes state what their write did (#422, #444): applied,
 * refused with evidence, or unknown. See write-outcome-harness.ts for the
 * transport. This harness talks to a host that is not TTD's, so no upstream 4xx
 * here is a refusal; only a check before any request is. TTD's one definitive
 * rejection, a 429 from its own host (#493), is in write-outcome-429.test.ts.
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.TTD_RATE_LIMIT_PER_MINUTE = "1000";
});

import { allTools } from "../../src/mcp-server/tools/index.js";
import {
  API_HOST,
  API_PREFIX,
  lostReply,
  ok,
  outcomeOf,
  plain,
  sequence,
  status,
  timeout,
  unreadable,
  useHarness,
} from "../helpers/write-outcome-harness.js";

const declared = (name: string) =>
  (allTools as any[]).find((t) => t.name === name)?.annotations?.cesteral?.writeOutcomeVersion;

const base = { entityType: "campaign", advertiserId: "adv1" };

describe("ttd single-entity write outcomes", () => {
  const h = useHarness();
  const at = (path: string, method: string, respond: any) =>
    h.route({ method, host: API_HOST, path: `${API_PREFIX}${path}`, respond });

  const writes: Array<{
    tool: string;
    method: "POST" | "PUT";
    path: string;
    args: Record<string, unknown>;
    missing: Record<string, unknown>;
    confirmed: Record<string, unknown>;
    empty: Record<string, unknown>;
  }> = [
    {
      tool: "ttd_create_entity",
      method: "POST",
      path: "/campaign",
      args: { ...base, data: { CampaignName: "A" } },
      missing: { advertiserId: "adv1", data: { CampaignName: "A" } },
      confirmed: { CampaignId: "c-new" },
      empty: { ...base, data: {} },
    },
    {
      tool: "ttd_update_entity",
      method: "PUT",
      path: "/campaign",
      args: { ...base, entityId: "c1", data: { CampaignName: "B" } },
      missing: { ...base, data: { CampaignName: "B" } },
      confirmed: { CampaignId: "c1" },
      empty: { ...base, entityId: "c1", data: {} },
    },
    {
      tool: "ttd_delete_entity",
      method: "PUT",
      path: "/campaign",
      args: { ...base, entityId: "c1" },
      missing: { ...base },
      confirmed: { CampaignId: "c1" },
      empty: { ...base, entityId: "c1", dry_run: "yes" },
    },
  ];

  for (const w of writes) {
    describe(w.tool, () => {
      it("declares the write outcome version", () => {
        expect(declared(w.tool)).toBe(1);
      });

      it("is applied when TTD answers with the written entity", async () => {
        at(w.path, w.method, ok(w.confirmed));
        const result = await h.call(w.tool, w.args);
        expect(result.isError).toBeFalsy();
        expect(outcomeOf(result)).toMatchObject({ version: 1, state: "applied" });
        expect(h.writes()).toHaveLength(1);
      });

      it("refuses a missing required argument before any request (SDK validation)", async () => {
        const result = await h.call(w.tool, w.missing);
        expect(result.isError).toBe(true);
        expect(h.writes()).toHaveLength(0);
        const outcome = outcomeOf(result);
        expect(outcome.state).toBe("refused");
        expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
      });

      it("is unknown when the request times out, and does not re-send", async () => {
        at(w.path, w.method, timeout);
        const result = await h.call(w.tool, w.args);
        expect(result.isError).toBe(true);
        expect(h.writes()).toHaveLength(1);
        const outcome = outcomeOf(result);
        expect(outcome.state).toBe("unknown");
        expect(outcome.evidence).toBeUndefined();
      });

      it("is unknown when TTD applied the write and the reply was lost", async () => {
        const applied = { n: 0 };
        at(w.path, w.method, lostReply(applied));
        const result = await h.call(w.tool, w.args);
        expect(applied.n).toBe(1);
        expect(result.isError).toBe(true);
        expect(outcomeOf(result).state).toBe("unknown");
      });

      it("is unknown for a 4xx in TTD's own body other than a 429", async () => {
        at(w.path, w.method, status(400, { Message: "Validation failed", ErrorCode: "X" }));
        const result = await h.call(w.tool, w.args);
        expect(result.isError).toBe(true);
        expect(h.writes()).toHaveLength(1);
        const outcome = outcomeOf(result);
        expect(outcome.state).toBe("unknown");
        expect(outcome.evidence).toBeUndefined();
      });

      it("is unknown for a non-platform 4xx", async () => {
        at(w.path, w.method, plain(400, "Bad Request"));
        const result = await h.call(w.tool, w.args);
        expect(outcomeOf(result).state).toBe("unknown");
      });

      it("is unknown for an unreadable 200 body", async () => {
        at(w.path, w.method, unreadable);
        const result = await h.call(w.tool, w.args);
        expect(result.isError).toBe(true);
        expect(outcomeOf(result).state).toBe("unknown");
      });

      it("is unknown, not applied, for a 200 that does not carry the entity", async () => {
        at(w.path, w.method, ok({}));
        const result = await h.call(w.tool, w.args);
        expect(result.isError).toBeFalsy();
        expect(outcomeOf(result).state).toBe("unknown");
      });
    });
  }

  it("refuses an empty create payload before any request, with evidence", async () => {
    const result = await h.call("ttd_create_entity", { ...base, data: {} });
    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    expect(JSON.parse(result.content[0].text).writeOutcome).toEqual(outcome);
  });

  it("refuses an empty update payload before any request", async () => {
    const result = await h.call("ttd_update_entity", { ...base, entityId: "c1", data: {} });
    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).state).toBe("refused");
  });

  it("does not claim an answer for another entity's id as the update", async () => {
    at("/campaign", "PUT", ok({ CampaignId: "someone-else" }));
    const result = await h.call("ttd_update_entity", {
      ...base,
      entityId: "c1",
      data: { CampaignName: "B" },
    });
    expect(outcomeOf(result).state).toBe("unknown");
  });

  describe("a PUT the client re-sends after an ambiguous answer", () => {
    it("is unknown when the re-send ends in a 404 (the first attempt may have applied)", async () => {
      at("/campaign", "PUT", sequence(status(503), status(404, { Message: "Not found" })));
      const result = await h.call("ttd_update_entity", {
        ...base,
        entityId: "c1",
        data: { CampaignName: "B" },
      });
      expect(result.isError).toBe(true);
      expect(h.writes()).toHaveLength(2);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is applied when the re-send is answered with the entity", async () => {
      at("/campaign", "PUT", sequence(status(503), ok({ CampaignId: "c1" })));
      const result = await h.call("ttd_update_entity", {
        ...base,
        entityId: "c1",
        data: { CampaignName: "B" },
      });
      expect(h.writes()).toHaveLength(2);
      expect(outcomeOf(result).state).toBe("applied");
    });
  });

  describe("a POST is never re-sent after a 5xx", () => {
    it("create answers a 503 once, as unknown", async () => {
      at("/campaign", "POST", status(503));
      const result = await h.call("ttd_create_entity", { ...base, data: { CampaignName: "A" } });
      expect(h.writes()).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("create answers a plain-text 502 once, as unknown", async () => {
      at("/campaign", "POST", plain(502));
      const result = await h.call("ttd_create_entity", { ...base, data: { CampaignName: "A" } });
      expect(h.writes()).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("create answers a throttle once (a 429 with a documented wait is not re-sent early); from a host that is not TTD's it is unknown", async () => {
      at("/campaign", "POST", status(429));
      const result = await h.call("ttd_create_entity", { ...base, data: { CampaignName: "A" } });
      expect(h.writes()).toHaveLength(1);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    });
  });

  describe("ttd_duplicate_entity", () => {
    const args = { entityType: "campaign", entityId: "src-1" };
    const get = (respond: any) =>
      h.route({ method: "GET", host: API_HOST, path: `${API_PREFIX}/campaign/src-1`, respond });

    it("declares the write outcome version", () => {
      expect(declared("ttd_duplicate_entity")).toBe(1);
    });

    it("is applied when TTD answers the create with the new campaign", async () => {
      get(ok({ CampaignId: "src-1", AdvertiserId: "adv1", CampaignName: "S" }));
      at("/campaign", "POST", ok({ CampaignId: "copy-1", AdvertiserId: "adv1" }));
      const result = await h.call("ttd_duplicate_entity", args);
      expect(result.isError).toBeFalsy();
      expect(outcomeOf(result).state).toBe("applied");
      expect(h.writes()).toHaveLength(1);
    });

    it("refuses, with evidence, when reading the source fails: nothing was written", async () => {
      get(status(404, { Message: "no such campaign" }));
      const result = await h.call("ttd_duplicate_entity", args);
      expect(result.isError).toBe(true);
      expect(h.writes()).toHaveLength(0);
      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("refused");
      expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    });

    it("is unknown when the create times out", async () => {
      get(ok({ CampaignId: "src-1", AdvertiserId: "adv1", CampaignName: "S" }));
      at("/campaign", "POST", timeout);
      const result = await h.call("ttd_duplicate_entity", args);
      expect(h.writes()).toHaveLength(1);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("is unknown for a 4xx on the create", async () => {
      get(ok({ CampaignId: "src-1", AdvertiserId: "adv1", CampaignName: "S" }));
      at("/campaign", "POST", status(409, { Message: "exists" }));
      const result = await h.call("ttd_duplicate_entity", args);
      expect(outcomeOf(result).state).toBe("unknown");
    });

    it("refuses a missing required argument", async () => {
      const result = await h.call("ttd_duplicate_entity", { entityType: "campaign" });
      expect(result.isError).toBe(true);
      expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
    });
  });
});

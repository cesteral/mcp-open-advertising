// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The single-entity write tools state what their write did (#422, #444):
 * `snapchat_update_entity`, `snapchat_create_entity` and
 * `snapchat_duplicate_entity`. See write-outcome-harness.ts for the transport.
 *
 * There is no grounded definitive-rejection set for Snapchat (see
 * docs/write-outcome.md), so no upstream 4xx is `refused`: every case below that
 * reaches Snapchat and fails is `unknown`.
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.SNAPCHAT_RATE_LIMIT_PER_MINUTE = "1000";
  process.env.SNAPCHAT_VIDEO_UPLOAD_POLL_INTERVAL_MS = "1";
  process.env.SNAPCHAT_IMAGE_UPLOAD_POLL_INTERVAL_MS = "1";
});

import {
  ACCOUNT,
  CAMP,
  REQUEST_ID,
  campaignEntity,
  confirmedEntity,
  lostReply,
  okAnswer,
  outcomeOf,
  plainAnswer,
  snapError,
  timeout,
  unreadableAnswer,
  useHarness,
} from "../helpers/write-outcome-harness.js";

const CAMPAIGNS_PATH = `/v1/adaccounts/${ACCOUNT}/campaigns`;

describe("snapchat_update_entity write outcome (#422)", () => {
  const h = useHarness();
  const update = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    h.call("snapchat_update_entity", {
      entityType: "campaign",
      adAccountId: ACCOUNT,
      entityId: CAMP,
      data,
      ...extra,
    });
  const putRoute = (respond: () => Response) =>
    h.route({ method: "PUT", path: CAMPAIGNS_PATH, respond });
  const confirmed = confirmedEntity("campaigns", "campaign", {
    ...campaignEntity(CAMP),
    name: "N",
  });

  it("refuses an invalid payload before any Snapchat write, with evidence", async () => {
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

  it("refuses a mismatched account before any Snapchat write", async () => {
    const result = await update({ name: "N" }, { adAccountId: "someone-elses-account" });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument before any Snapchat write (SDK validation)", async () => {
    const result = await h.call("snapchat_update_entity", {
      entityType: "campaign",
      adAccountId: ACCOUNT,
      data: { name: "N" },
    });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("is unknown, with no refusal claimed, when the request times out", async () => {
    putRoute(timeout);

    const result = await update({ name: "N" });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1); // a timeout is never re-sent
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("is unknown when Snapchat applies the write and the reply is lost", async () => {
    const applied = { n: 0 };
    putRoute(lostReply(applied));

    const result = await update({ name: "N" });

    expect(applied.n).toBe(1);
    expect(h.writes()).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a Snapchat 4xx: no rejection code is grounded, so none is a refusal", async () => {
    putRoute(snapError(400, "Invalid parameter", "E1001"));

    const result = await update({ name: "N" });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
    expect(outcome.operationId).toBe(REQUEST_ID);
  });

  it("is unknown for a 4xx that is not Snapchat's (a proxy's plain-text 400)", async () => {
    putRoute(plainAnswer(400, "Bad Request: upstream proxy refused the request"));

    const result = await update({ name: "N" });

    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("is unknown for a 5xx, and a re-sent PUT is marked: its final 404 does not show a refusal", async () => {
    let answers = 0;
    putRoute(() => {
      answers++;
      return answers === 1 ? snapError(503, "Unavailable")() : snapError(404, "Not found")();
    });

    const result = await update({ name: "N" });

    // PUT is idempotent, so the client re-sends it after a 5xx; the second
    // answer describes the state after the first attempt.
    expect(h.writes()).toHaveLength(2);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("is unknown when a 200 carries a failed envelope", async () => {
    putRoute(
      okAnswer({ request_status: "ERROR", request_id: REQUEST_ID, display_message: "No budget" })
    );

    const result = await update({ name: "N" });

    expect(result.isError).toBe(true);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.operationId).toBe(REQUEST_ID);
    expect(outcome.evidence).toBeUndefined();
  });

  it.each([
    [
      "a sub-request that is not SUCCESS",
      { sub_request_status: "ERROR", sub_request_error_reason: "x" },
    ],
    ["a sub-request with no status", { campaign: { id: CAMP } }],
    ["a SUCCESS with no entity", { sub_request_status: "SUCCESS" }],
  ])("is unknown when a 200 holds %s", async (_name, item) => {
    putRoute(okAnswer({ request_status: "SUCCESS", request_id: REQUEST_ID, campaigns: [item] }));

    const result = await update({ name: "N" });

    expect(result.isError).toBe(true);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.operationId).toBe(REQUEST_ID);
  });

  it("is unknown when a 200 holds no sub-request at all", async () => {
    putRoute(okAnswer({ request_status: "SUCCESS", campaigns: [] }));

    const result = await update({ name: "N" });

    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when the 200 body is unreadable", async () => {
    putRoute(unreadableAnswer);

    const result = await update({ name: "N" });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is applied on a confirmed success, with Snapchat's request id", async () => {
    putRoute(confirmed);

    const result = await update({ name: "N" });

    expect(result.isError).toBeFalsy();
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied", operationId: REQUEST_ID });
  });

  it("is applied when a re-sent PUT, after a 5xx, is confirmed", async () => {
    let answers = 0;
    putRoute(() => (++answers === 1 ? snapError(503, "Unavailable")() : confirmed()));

    const result = await update({ name: "N" });

    expect(h.writes()).toHaveLength(2);
    expect(outcomeOf(result).state).toBe("applied");
  });

  it("states no outcome on a dry run", async () => {
    const result = await update({ name: "N" }, { dry_run: true });

    expect(result.isError).toBeFalsy();
    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("snapchat_create_entity write outcome (#422)", () => {
  const h = useHarness();
  const data = {
    name: "Summer",
    status: "PAUSED",
    start_time: "2026-11-01T00:00:00.000Z",
    objective_v2_properties: { objective_v2_type: "TRAFFIC" },
    daily_budget_micro: 10_000_000,
  };
  const create = (extra: Record<string, unknown> = {}) =>
    h.call("snapchat_create_entity", {
      entityType: "campaign",
      adAccountId: ACCOUNT,
      data,
      ...extra,
    });
  const postRoute = (respond: () => Response) =>
    h.route({ method: "POST", path: CAMPAIGNS_PATH, respond });

  it("refuses an empty payload before any Snapchat write, with evidence", async () => {
    const result = await create({ data: {} });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a mismatched account before any Snapchat write", async () => {
    const result = await create({ adAccountId: "someone-elses-account" });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument before any Snapchat write (SDK validation)", async () => {
    const result = await h.call("snapchat_create_entity", { entityType: "campaign", data });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("is unknown when the request times out, and a create is never re-sent", async () => {
    postRoute(timeout);

    const result = await create();

    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("is unknown when Snapchat applies the create and the reply is lost", async () => {
    const applied = { n: 0 };
    postRoute(lostReply(applied));

    const result = await create();

    expect(applied.n).toBe(1);
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("never re-sends a create after a 5xx: a re-sent POST could duplicate the campaign", async () => {
    let answers = 0;
    postRoute(() => {
      answers++;
      return snapError(503, "Unavailable")();
    });

    const result = await create();

    expect(answers).toBe(1);
    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.operationId).toBe(REQUEST_ID);
  });

  it("is unknown for a Snapchat 4xx and for a proxy's plain-text 4xx", async () => {
    for (const answer of [snapError(400, "Invalid parameter"), plainAnswer(400, "Bad Request")]) {
      postRoute(answer);

      const result = await create();

      const outcome = outcomeOf(result);
      expect(outcome.state).toBe("unknown");
      expect(outcome.evidence).toBeUndefined();
    }
  });

  it("is unknown when the 200 body is unreadable", async () => {
    postRoute(unreadableAnswer);

    const result = await create();

    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when the 200 does not confirm the create", async () => {
    postRoute(
      okAnswer({
        request_status: "SUCCESS",
        request_id: REQUEST_ID,
        campaigns: [{ sub_request_status: "ERROR", sub_request_error_reason: "Budget too low" }],
      })
    );

    const result = await create();

    expect(result.isError).toBe(true);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.operationId).toBe(REQUEST_ID);
  });

  it("is applied on a confirmed success, with Snapchat's request id", async () => {
    postRoute(confirmedEntity("campaigns", "campaign", { id: "new-1", ...data }));

    const result = await create();

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.entity).toMatchObject({ id: "new-1" });
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied", operationId: REQUEST_ID });
  });

  it("states no outcome on a dry run", async () => {
    const result = await create({ dry_run: true });

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("snapchat_duplicate_entity write outcome (#422)", () => {
  const h = useHarness();
  const duplicate = (extra: Record<string, unknown> = {}) =>
    h.call("snapchat_duplicate_entity", {
      entityType: "campaign",
      adAccountId: ACCOUNT,
      entityId: CAMP,
      ...extra,
    });
  const postRoute = (respond: () => Response) =>
    h.route({ method: "POST", path: CAMPAIGNS_PATH, respond });

  it("refuses a mismatched account before any Snapchat request", async () => {
    const result = await duplicate({ adAccountId: "someone-elses-account" });

    expect(h.writes()).toHaveLength(0);
    expect(h.trail().filter((t) => !t.endsWith("/v1/me"))).toEqual([]);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument before any Snapchat request (SDK validation)", async () => {
    const result = await h.call("snapchat_duplicate_entity", {
      entityType: "campaign",
      adAccountId: ACCOUNT,
    });

    expect(result.isError).toBe(true);
    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("is refused when the source cannot be read: nothing was written", async () => {
    h.route({
      method: "GET",
      path: `/v1/campaigns/${CAMP}`,
      respond: () => new Response("nope", { status: 404 }),
    });

    const result = await duplicate();

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result)).toMatchObject({
      state: "refused",
      evidence: { kind: "pre_dispatch" },
    });
  });

  it("is unknown when the create times out or its reply is lost", async () => {
    for (const respond of [timeout, lostReply({ n: 0 })]) {
      postRoute(respond);

      const result = await duplicate();

      expect(outcomeOf(result).state).toBe("unknown");
    }
    expect(h.writes()).toHaveLength(2); // one per answer: never re-sent
  });

  it("never re-sends the create after a 5xx, and a 4xx is unknown", async () => {
    postRoute(snapError(502, "Bad gateway"));
    const bad = await duplicate();
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(bad).state).toBe("unknown");

    postRoute(snapError(400, "Invalid"));
    expect(outcomeOf(await duplicate()).state).toBe("unknown");
  });

  it("is unknown when the 200 body is unreadable", async () => {
    postRoute(unreadableAnswer);

    expect(outcomeOf(await duplicate()).state).toBe("unknown");
  });

  it("is applied on a confirmed create, and the copy is created PAUSED", async () => {
    postRoute(confirmedEntity("campaigns", "campaign", { id: "copy-1", status: "PAUSED" }));

    const result = await duplicate();

    expect(result.isError).toBeFalsy();
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied", operationId: REQUEST_ID });
    expect(h.writes()).toHaveLength(1);
  });
});

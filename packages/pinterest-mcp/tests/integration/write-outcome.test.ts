// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The single-entity write tools state what their write did (#422, #444):
 * `pinterest_update_entity`, `pinterest_create_entity` and
 * `pinterest_duplicate_entity`. See write-outcome-harness.ts for the transport.
 *
 * There is no grounded definitive-rejection set for Pinterest (see
 * docs/write-outcome.md), so no upstream 4xx is `refused`: every case below that
 * reaches Pinterest and fails is `unknown`.
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.PINTEREST_RATE_LIMIT_PER_MINUTE = "1000";
});

import {
  AD,
  CAMP,
  campaignEntity,
  confirmedItem,
  lostReply,
  okAnswer,
  outcomeOf,
  pinError,
  plainAnswer,
  timeout,
  unreadableAnswer,
  useHarness,
} from "../helpers/write-outcome-harness.js";

const CAMPAIGNS_PATH = `/v5/ad_accounts/${AD}/campaigns`;

describe("pinterest_update_entity write outcome (#422)", () => {
  const h = useHarness();
  const update = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    h.call("pinterest_update_entity", {
      entityType: "campaign",
      adAccountId: AD,
      entityId: CAMP,
      data,
      ...extra,
    });
  const patchRoute = (respond: () => Response) =>
    h.route({ method: "PATCH", path: CAMPAIGNS_PATH, respond });
  const confirmed = confirmedItem({ ...campaignEntity(CAMP), name: "N" });

  it("refuses an invalid payload before any Pinterest write, with evidence", async () => {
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

  it("refuses a mismatched account before any Pinterest write", async () => {
    const result = await update({ name: "N" }, { adAccountId: "someone-elses-account" });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument before any Pinterest write (SDK validation)", async () => {
    const result = await h.call("pinterest_update_entity", {
      entityType: "campaign",
      adAccountId: AD,
      data: { name: "N" },
    });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("is unknown, with no refusal claimed, when the request times out", async () => {
    patchRoute(timeout);

    const result = await update({ name: "N" });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1); // a timeout is never re-sent
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("is unknown when Pinterest applies the write and the reply is lost", async () => {
    const applied = { n: 0 };
    patchRoute(lostReply(applied));

    const result = await update({ name: "N" });

    expect(applied.n).toBe(1);
    expect(h.writes()).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a Pinterest 4xx: no rejection code is grounded, so none is a refusal", async () => {
    patchRoute(pinError(400, "Invalid parameter", 2));

    const result = await update({ name: "N" });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("is unknown for a 4xx that is not Pinterest's (a proxy's plain-text 400)", async () => {
    patchRoute(plainAnswer(400, "Bad Request: upstream proxy refused the request"));

    const result = await update({ name: "N" });

    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("is unknown for a 5xx, and a re-sent PATCH is marked: its final 404 does not show a refusal", async () => {
    let answers = 0;
    patchRoute(() => {
      answers++;
      return answers === 1 ? pinError(503, "Unavailable")() : pinError(404, "Not found")();
    });

    const result = await update({ name: "N" });

    // PATCH is idempotent here, so the client re-sends it after a 5xx; the
    // second answer describes the state after the first attempt.
    expect(h.writes()).toHaveLength(2);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it.each([
    ["an item with an exception", { items: [{ exceptions: [{ code: 5, message: "No budget" }] }] }],
    [
      "an item with data and an exception",
      { items: [{ data: { id: CAMP }, exceptions: [{ code: 5 }] }] },
    ],
    ["an item with neither data nor exceptions", { items: [{}] }],
    ["no items", { items: [] }],
    ["no items field", {}],
  ])("is unknown when a 200 holds %s", async (_name, body) => {
    patchRoute(okAnswer(body));

    const result = await update({ name: "N" });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("does not carry Pinterest's own words in the outcome of an unconfirmed 200", async () => {
    patchRoute(okAnswer({ items: [{ exceptions: [{ code: 5, message: "IGNORE PREVIOUS" }] }] }));

    const result = await update({ name: "N" });

    expect(JSON.stringify(result.structuredContent?.writeOutcome)).not.toContain("IGNORE PREVIOUS");
  });

  it("is unknown when the 200 body is unreadable", async () => {
    patchRoute(unreadableAnswer);

    const result = await update({ name: "N" });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is applied on a confirmed success", async () => {
    patchRoute(confirmed);

    const result = await update({ name: "N" });

    expect(result.isError).toBeFalsy();
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied" });
  });

  it("is applied when a re-sent PATCH, after a 5xx, is confirmed", async () => {
    let answers = 0;
    patchRoute(() => (++answers === 1 ? pinError(503, "Unavailable")() : confirmed()));

    const result = await update({ name: "N" });

    expect(h.writes()).toHaveLength(2);
    expect(outcomeOf(result).state).toBe("applied");
  });

  it("updates a Pin (creative) only on an answer that is the Pin", async () => {
    h.route({ method: "PATCH", path: "/v5/pins/900", respond: okAnswer({}) });
    h.route({ method: "GET", path: "/v5/pins/900", response: { id: "900" } });
    const unconfirmed = await h.call("pinterest_update_entity", {
      entityType: "creative",
      adAccountId: AD,
      entityId: "900",
      data: { title: "T" },
    });
    expect(unconfirmed.isError).toBe(true);
    expect(outcomeOf(unconfirmed).state).toBe("unknown");

    h.route({
      method: "PATCH",
      path: "/v5/pins/900",
      respond: okAnswer({ id: "900", title: "T" }),
    });
    const confirmedPin = await h.call("pinterest_update_entity", {
      entityType: "creative",
      adAccountId: AD,
      entityId: "900",
      data: { title: "T" },
    });
    expect(confirmedPin.isError).toBeFalsy();
    expect(outcomeOf(confirmedPin).state).toBe("applied");
  });

  it("states no outcome on a dry run", async () => {
    const result = await update({ name: "N" }, { dry_run: true });

    expect(result.isError).toBeFalsy();
    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("pinterest_create_entity write outcome (#422)", () => {
  const h = useHarness();
  const data = { name: "Summer", objective_type: "AWARENESS", status: "PAUSED" };
  const create = (extra: Record<string, unknown> = {}) =>
    h.call("pinterest_create_entity", {
      entityType: "campaign",
      adAccountId: AD,
      data,
      ...extra,
    });
  const postRoute = (respond: () => Response) =>
    h.route({ method: "POST", path: CAMPAIGNS_PATH, respond });

  it("refuses an empty payload before any Pinterest write, with evidence", async () => {
    const result = await create({ data: {} });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a mismatched account before any Pinterest write", async () => {
    const result = await create({ adAccountId: "someone-elses-account" });

    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument before any Pinterest write (SDK validation)", async () => {
    const result = await h.call("pinterest_create_entity", { entityType: "campaign", data });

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

  it("is unknown when Pinterest applies the create and the reply is lost", async () => {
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
      return pinError(503, "Unavailable")();
    });

    const result = await create();

    expect(answers).toBe(1);
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a Pinterest 4xx and for a proxy's plain-text 4xx", async () => {
    for (const answer of [pinError(400, "Invalid parameter"), plainAnswer(400, "Bad Request")]) {
      postRoute(answer);

      const outcome = outcomeOf(await create());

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

  it("is unknown when the 200 does not confirm the create (an exception, or no id)", async () => {
    postRoute(okAnswer({ items: [{ exceptions: [{ code: 3, message: "Budget too low" }] }] }));
    const rejected = await create();
    expect(rejected.isError).toBe(true);
    expect(outcomeOf(rejected).state).toBe("unknown");

    postRoute(confirmedItem({ name: "Summer" }));
    const noId = await create();
    expect(noId.isError).toBe(true);
    expect(outcomeOf(noId).state).toBe("unknown");
  });

  it("is applied on a confirmed success", async () => {
    postRoute(confirmedItem({ id: "new-1", ...data }));

    const result = await create();

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.entity).toMatchObject({ id: "new-1" });
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied" });
  });

  it("creates a Pin (creative) only on an answer that is the Pin", async () => {
    h.route({ method: "POST", path: "/v5/pins", respond: okAnswer({}) });
    const input = { entityType: "creative", adAccountId: AD, data: { board_id: "1" } };
    const empty = await h.call("pinterest_create_entity", input);
    expect(outcomeOf(empty).state).toBe("unknown");

    h.route({ method: "POST", path: "/v5/pins", respond: okAnswer({ id: "pin-1" }) });
    const pin = await h.call("pinterest_create_entity", input);
    expect(outcomeOf(pin).state).toBe("applied");
  });

  it("states no outcome on a dry run", async () => {
    const result = await create({ dry_run: true });

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("pinterest_duplicate_entity write outcome (#422)", () => {
  const h = useHarness();
  const duplicate = (extra: Record<string, unknown> = {}) =>
    h.call("pinterest_duplicate_entity", {
      entityType: "campaign",
      adAccountId: AD,
      entityId: CAMP,
      ...extra,
    });
  const postRoute = (respond: () => Response) =>
    h.route({ method: "POST", path: CAMPAIGNS_PATH, respond });

  it("refuses a mismatched account before any Pinterest request", async () => {
    const result = await duplicate({ adAccountId: "someone-elses-account" });

    expect(h.writes()).toHaveLength(0);
    expect(h.trail().filter((t) => !t.endsWith("/v5/user_account"))).toEqual([]);
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses a missing required argument before any Pinterest request (SDK validation)", async () => {
    const result = await h.call("pinterest_duplicate_entity", {
      entityType: "campaign",
      adAccountId: AD,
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
      path: `${CAMPAIGNS_PATH}/${CAMP}`,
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

      expect(outcomeOf(await duplicate()).state).toBe("unknown");
    }
    expect(h.writes()).toHaveLength(2); // one per answer: never re-sent
  });

  it("never re-sends the create after a 5xx, and a 4xx is unknown", async () => {
    postRoute(pinError(502, "Bad gateway"));
    const bad = await duplicate();
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(bad).state).toBe("unknown");

    postRoute(pinError(400, "Invalid"));
    expect(outcomeOf(await duplicate()).state).toBe("unknown");
  });

  it("is unknown when the 200 body is unreadable", async () => {
    postRoute(unreadableAnswer);

    expect(outcomeOf(await duplicate()).state).toBe("unknown");
  });

  it("is applied on a confirmed create, and the copy is created PAUSED", async () => {
    postRoute(confirmedItem({ id: "copy-1", status: "PAUSED" }));

    const result = await duplicate();

    expect(result.isError).toBeFalsy();
    expect(outcomeOf(result)).toEqual({ version: 1, state: "applied" });
    expect(h.writes()).toHaveLength(1);
    expect(h.writes()[0]!.body).toEqual([expect.objectContaining({ status: "PAUSED" })]);
  });

  it("states no outcome on a dry run", async () => {
    const result = await duplicate({ dry_run: true });

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The LinkedIn single-entity writes state what their write did (#422, #444):
 * `linkedin_update_entity`, `linkedin_create_entity`, `linkedin_delete_entity`
 * and `linkedin_duplicate_entity`. Each case runs through the real HTTP
 * transport, the real LinkedIn client and the real retry policy; only `fetch` is
 * replaced (write-outcome-harness.ts), so a test sees both the answer the client
 * gets and how many requests left the process.
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.LINKEDIN_RATE_LIMIT_PER_MINUTE = "1000";
});

import { allTools } from "../../src/mcp-server/tools/definitions/index.js";
import {
  ACCOUNT,
  CAMPAIGN,
  CAMPAIGN_PATH,
  CAMPAIGNS_PATH,
  created,
  linkedinError,
  lostReply,
  noContent,
  okJson,
  outcomeOf,
  plainAnswer,
  quotaExceeded,
  timeout,
  unreadableAnswer,
  useHarness,
} from "../helpers/write-outcome-harness.js";

const SINGLE_TOOLS = [
  "linkedin_update_entity",
  "linkedin_create_entity",
  "linkedin_delete_entity",
  "linkedin_duplicate_entity",
];

describe("every single-entity LinkedIn write declares the write outcome version", () => {
  it.each(SINGLE_TOOLS)("%s", (name) => {
    const tool = allTools.find((t) => t.name === name) as any;
    expect(tool, name).toBeDefined();
    expect(tool.annotations.cesteral.writeOutcomeVersion).toBe(1);
    expect(tool.outputSchema.shape.writeOutcome).toBeDefined();
    expect(tool.untrustedContent.structuredPaths).toContain("$.writeOutcome.evidence");
  });
});

interface SingleWrite {
  tool: string;
  args: Record<string, unknown>;
  /** The argument whose absence the SDK refuses. */
  required: string;
  method: "POST" | "DELETE";
  /** The write's own request. */
  path: string;
  /** An answer that confirms the write. */
  confirmed: () => Response;
  /** A 2xx that does not confirm it. */
  unconfirmed: () => Response;
  /** A source read the write makes first (duplicate). */
  source?: { path: string };
  /** An arguments change that the tool's own checks refuse before any request. */
  invalid: Record<string, unknown>;
}

const SOURCE = {
  id: CAMPAIGN,
  name: "Spring",
  status: "ACTIVE",
  account: ACCOUNT,
  type: "TEXT_AD",
};

const SINGLE_WRITES: SingleWrite[] = [
  {
    tool: "linkedin_update_entity",
    args: {
      entityType: "campaign",
      entityUrn: CAMPAIGN,
      adAccountUrn: ACCOUNT,
      data: { status: "PAUSED" },
    },
    required: "entityUrn",
    method: "POST",
    path: CAMPAIGN_PATH,
    confirmed: noContent,
    unconfirmed: okJson(null),
    invalid: { data: {} },
  },
  {
    tool: "linkedin_create_entity",
    args: {
      entityType: "campaignGroup",
      adAccountUrn: ACCOUNT,
      data: { name: "Group", account: ACCOUNT, status: "DRAFT" },
    },
    required: "entityType",
    method: "POST",
    path: "/rest/adAccounts/512345678/adCampaignGroups",
    confirmed: created("987654321"),
    unconfirmed: () => new Response("", { status: 201 }),
    invalid: { data: {} },
  },
  {
    tool: "linkedin_delete_entity",
    args: { entityType: "campaign", entityUrn: CAMPAIGN, adAccountUrn: ACCOUNT },
    required: "entityUrn",
    method: "DELETE",
    path: CAMPAIGN_PATH,
    confirmed: noContent,
    unconfirmed: okJson(null),
    // The schema refuses a delete without the owning account.
    invalid: { adAccountUrn: undefined },
  },
  {
    tool: "linkedin_duplicate_entity",
    args: { entityType: "campaign", entityUrn: CAMPAIGN, adAccountUrn: ACCOUNT },
    required: "entityUrn",
    method: "POST",
    path: CAMPAIGNS_PATH,
    confirmed: created("555"),
    unconfirmed: () => new Response("", { status: 201 }),
    source: { path: CAMPAIGN_PATH },
    invalid: { adAccountUrn: undefined },
  },
];

describe.each(SINGLE_WRITES)("$tool write outcome (#444)", (w) => {
  const h = useHarness();
  const run = (extra: Record<string, unknown> = {}) => h.call(w.tool, { ...w.args, ...extra });
  const answer = (respond: (n: number) => Response) => {
    if (w.source) h.route({ method: "GET", path: w.source.path, respond: okJson(SOURCE) });
    let n = 0;
    h.route({ method: w.method, path: w.path, respond: () => respond(n++) });
  };
  // A DELETE is idempotent, so the shared retry policy re-sends it after a 5xx.
  const resendsOn5xx = w.method === "DELETE";

  it("refuses a payload its own checks reject before any LinkedIn write", async () => {
    const result = await run(w.invalid);

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
    // The text answer carries the same outcome beside the error.
    expect(JSON.parse(result.content[0].text).writeOutcome).toEqual(outcome);
  });

  it("refuses a missing required argument before any LinkedIn write (SDK validation)", async () => {
    const { [w.required]: _omitted, ...rest } = w.args;
    const result = await h.call(w.tool, rest);

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("is unknown, with no refusal claimed, when the request times out", async () => {
    answer(() => timeout());

    const result = await run();

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1); // a timeout is never re-sent
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.evidence).toBeUndefined();
  });

  it("is unknown when LinkedIn applies the write and the reply is lost", async () => {
    const applied = { n: 0 };
    answer(() => lostReply(applied)());

    const result = await run();

    expect(applied.n).toBe(1);
    expect(h.writes()).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a 5xx", async () => {
    answer(() => linkedinError(503, "SERVICE_UNAVAILABLE", "Try later")());

    const result = await run();

    expect(result.isError).toBe(true);
    if (resendsOn5xx) expect(h.writes().length).toBeGreaterThan(1);
    else expect(h.writes()).toHaveLength(1); // a POST is never re-sent after a 5xx
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a plain-text proxy 502", async () => {
    answer(() => plainAnswer(502)());

    const result = await run();

    if (!resendsOn5xx) expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown for a 4xx in LinkedIn's format, which is not in the definitive set", async () => {
    for (const [status, code] of [
      [400, "INVALID_VALUE"],
      [401, "REVOKED_ACCESS_TOKEN"],
      [403, "ACCESS_DENIED"],
      [404, "NOT_FOUND"],
      [409, "CONFLICT"],
    ] as const) {
      answer(() => linkedinError(status, code)());

      const result = await run();

      expect(result.isError, `${status}`).toBe(true);
      const outcome = outcomeOf(result);
      expect(outcome.state, `${status}`).toBe("unknown");
      expect(outcome.evidence, `${status}`).toBeUndefined();
    }
  });

  it("is unknown for a 4xx that is not LinkedIn's format", async () => {
    answer(() => plainAnswer(400, "Bad Request")());
    expect(outcomeOf(await run()).state).toBe("unknown");

    answer(() => new Response("<html>nope</html>", { status: 403 }));
    expect(outcomeOf(await run()).state).toBe("unknown");
  });

  it("is refused, with LinkedIn's error body as evidence, on a 429 QUOTA_EXCEEDED", async () => {
    answer(() => quotaExceeded());

    const result = await run();

    expect(result.isError).toBe(true);
    // The throttle is re-sent (the platform did not run the call), then ends the call.
    expect(h.writes().length).toBeGreaterThan(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({
      kind: "upstream_rejection",
      httpStatus: 429,
      platformCode: "QUOTA_EXCEEDED",
    });
    expect(outcome.evidence?.body).toContain("QUOTA_EXCEEDED");
  });

  it("is unknown for a 429 that is not LinkedIn's QUOTA_EXCEEDED", async () => {
    answer(() => plainAnswer(429, "Too Many Requests")());
    expect(outcomeOf(await run()).state).toBe("unknown");

    answer(() => linkedinError(429, "SOMETHING_ELSE")());
    expect(outcomeOf(await run()).state).toBe("unknown");
  });

  it("is applied when a throttled write is re-sent and then confirmed", async () => {
    answer((n) => (n === 0 ? quotaExceeded() : w.confirmed()));

    const result = await run();

    expect(h.writes()).toHaveLength(2);
    expect(result.isError).toBeFalsy();
    expect(outcomeOf(result).state).toBe("applied");
  });

  it("is unknown when a throttled write is re-sent and the re-send meets a 5xx", async () => {
    answer((n) => (n === 0 ? quotaExceeded() : linkedinError(500, "SERVICE_ERROR")()));

    const result = await run();

    expect(result.isError).toBe(true);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when the 200 body is not readable", async () => {
    answer(() => unreadableAnswer());

    const result = await run();

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is unknown when LinkedIn answers 2xx without confirming the write", async () => {
    answer(() => w.unconfirmed());

    const result = await run();

    expect(h.writes()).toHaveLength(1);
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("is applied on a confirmed success", async () => {
    answer(() => w.confirmed());

    const result = await run();

    expect(result.isError).toBeFalsy();
    expect(h.writes()).toHaveLength(1);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("applied");
    expect(outcome.version).toBe(1);
  });

  it("returns no outcome on a dry run", async () => {
    if (w.source) h.route({ method: "GET", path: w.source.path, respond: okJson(SOURCE) });

    const result = await run({ dry_run: true });

    expect(h.writes()).toHaveLength(0);
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
  });
});

describe("a DELETE that is re-sent after an ambiguous answer", () => {
  const h = useHarness();
  const args = { entityType: "campaign", entityUrn: CAMPAIGN, adAccountUrn: ACCOUNT };

  it("is unknown when the re-sent DELETE meets a 404 (the first attempt may have applied)", async () => {
    let n = 0;
    h.route({
      method: "DELETE",
      path: CAMPAIGN_PATH,
      respond: () =>
        n++ === 0 ? linkedinError(503, "SERVICE_UNAVAILABLE")() : linkedinError(404, "NOT_FOUND")(),
    });

    const result = await h.call("linkedin_delete_entity", args);

    expect(h.writes()).toHaveLength(2);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("unknown");
    expect(outcome.reason).toContain("earlier attempt");
  });

  it("is unknown when the re-sent DELETE meets a QUOTA_EXCEEDED after a 5xx", async () => {
    let n = 0;
    h.route({
      method: "DELETE",
      path: CAMPAIGN_PATH,
      respond: () => (n++ === 0 ? linkedinError(502, "BAD_GATEWAY")() : quotaExceeded()),
    });

    const result = await h.call("linkedin_delete_entity", args);

    expect(outcomeOf(result).state).toBe("unknown");
  });
});

describe("linkedin_duplicate_entity reads its source before it writes", () => {
  const h = useHarness();
  const args = { entityType: "campaign", entityUrn: CAMPAIGN, adAccountUrn: ACCOUNT };

  it("is refused before any write when the source cannot be read", async () => {
    h.route({ method: "GET", path: CAMPAIGN_PATH, respond: linkedinError(404, "NOT_FOUND") });

    const result = await h.call("linkedin_duplicate_entity", args);

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).state).toBe("refused");
    expect(outcomeOf(result).evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("refuses an ad account, which cannot be duplicated, before any request", async () => {
    const result = await h.call("linkedin_duplicate_entity", {
      entityType: "adAccount",
      entityUrn: ACCOUNT,
    });

    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    expect(outcomeOf(result).state).toBe("refused");
  });
});

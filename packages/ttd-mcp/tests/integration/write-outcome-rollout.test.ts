// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The rest of the TTD write tools state a write outcome (#422, #444): every one
 * declares the version, the bulk tools state one per row and a batch outcome
 * that follows from the rows, and the GraphQL tools never call a 200 an
 * application. See write-outcome-harness.ts for the transport.
 */

import { vi, describe, expect, it } from "vitest";

vi.hoisted(() => {
  process.env.TTD_RATE_LIMIT_PER_MINUTE = "1000";
});

import { allTools } from "../../src/mcp-server/tools/index.js";
import {
  API_HOST,
  API_PREFIX,
  GQL_HOST,
  PRODUCTION_GQL,
  gql,
  json,
  ok,
  outcomeOf,
  status,
  timeout,
  useHarness,
} from "../helpers/write-outcome-harness.js";

const DECLARED = [
  "ttd_create_entity",
  "ttd_update_entity",
  "ttd_delete_entity",
  "ttd_duplicate_entity",
  "ttd_archive_entities",
  "ttd_adjust_bids",
  "ttd_bulk_create_entities",
  "ttd_bulk_update_entities",
  "ttd_bulk_update_status",
  "ttd_bulk_manage_bid_lists",
  "ttd_manage_bid_list",
  "ttd_manage_seed",
  "ttd_upload_video",
  "ttd_submit_report",
  "ttd_execute_entity_report",
  "ttd_cancel_report_execution",
  "ttd_rerun_report_schedule",
  "ttd_create_report_schedule",
  "ttd_update_report_schedule",
  "ttd_delete_report_schedule",
  "ttd_create_report_template",
  "ttd_update_report_template",
  "ttd_create_template_schedule",
  "ttd_graphql_query",
  "ttd_graphql_query_bulk",
  "ttd_graphql_mutation_bulk",
  "ttd_graphql_cancel_bulk_job",
];

const tool = (name: string) => (allTools as any[]).find((t) => t.name === name);

describe("every listed ttd write tool declares the write outcome version", () => {
  for (const name of DECLARED) {
    it(name, () => {
      expect(tool(name)?.annotations?.cesteral?.writeOutcomeVersion).toBe(1);
    });
  }
});

describe("ttd bulk writes", () => {
  const h = useHarness();
  const campaign = (method: string, respond: any) =>
    h.route({ method, host: API_HOST, path: `${API_PREFIX}/campaign`, respond });
  const echo = (idField: string) => (req: any) => json(200, { [idField]: "id-1", ...req.body });

  it("bulk create: every row applied, so the batch is applied", async () => {
    campaign("POST", echo("CampaignId"));
    const result = await h.call("ttd_bulk_create_entities", {
      entityType: "campaign",
      advertiserId: "adv1",
      items: [{ CampaignName: "A" }, { CampaignName: "B" }],
    });
    expect(result.isError).toBeFalsy();
    expect(outcomeOf(result).state).toBe("applied");
    expect(result.structuredContent!.results.map((r: any) => r.outcome)).toEqual([
      "applied",
      "applied",
    ]);
  });

  it("bulk create: a failing row is unknown, and the batch is unknown", async () => {
    let n = 0;
    campaign("POST", (req: any) =>
      ++n === 1 ? json(200, { CampaignId: "c1", ...req.body }) : status(400)(req)
    );
    const result = await h.call("ttd_bulk_create_entities", {
      entityType: "campaign",
      advertiserId: "adv1",
      items: [{ CampaignName: "A" }, { CampaignName: "B" }],
    });
    expect(outcomeOf(result).state).toBe("unknown");
    const states = result.structuredContent!.results.map((r: any) => r.outcome).sort();
    expect(states).toEqual(["applied", "unknown"]);
  });

  it("bulk create: a timed-out row is unknown", async () => {
    campaign("POST", timeout);
    const result = await h.call("ttd_bulk_create_entities", {
      entityType: "campaign",
      advertiserId: "adv1",
      items: [{ CampaignName: "A" }],
    });
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("bulk create: an invalid batch is refused before any request, with evidence", async () => {
    const result = await h.call("ttd_bulk_create_entities", {
      entityType: "adGroup",
      advertiserId: "adv1",
      items: [{ AdGroupName: "A" }],
    });
    expect(result.isError).toBe(true);
    expect(h.writes()).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
  });

  it("bulk update: every row applied", async () => {
    campaign("PUT", (req: any) => json(200, { CampaignId: (req.body as any).CampaignId }));
    const result = await h.call("ttd_bulk_update_entities", {
      entityType: "campaign",
      advertiserId: "adv1",
      items: [{ entityId: "c1", data: { CampaignName: "A" } }],
    });
    expect(outcomeOf(result).state).toBe("applied");
  });

  it("bulk update: a 4xx row is unknown, never refused", async () => {
    campaign("PUT", status(400));
    const result = await h.call("ttd_bulk_update_entities", {
      entityType: "campaign",
      advertiserId: "adv1",
      items: [{ entityId: "c1", data: { CampaignName: "A" } }],
    });
    expect(outcomeOf(result).state).toBe("unknown");
  });

  it("bulk status: a 200 that does not carry the entity is unknown", async () => {
    h.route({ method: "PUT", host: API_HOST, path: `${API_PREFIX}/adgroup`, respond: ok({}) });
    const result = await h.call("ttd_bulk_update_status", {
      entityType: "adGroup",
      advertiserId: "adv1",
      entityIds: ["a1"],
      status: "Paused",
    });
    expect(outcomeOf(result).state).toBe("unknown");
  });
});

describe("ttd GraphQL writes", () => {
  const h = useHarness();
  const graphql = (operation: string, respond: any) =>
    h.route({ method: "POST", host: GQL_HOST, path: "/graphql", match: gql(operation), respond });

  const mutation =
    "mutation M($input: CampaignCreateInput!) { campaignCreate(input: $input) { data { id } errors { __typename } } }";

  it("mutation_bulk: an accepted job is never applied", async () => {
    process.env.TTD_ALLOW_UNVERIFIED_MUTATION_BULK = "true";
    try {
      graphql(
        "createMutationBulk|mutationBulk",
        ok({ data: { campaignCreateBulk: { id: "job-1", status: "PENDING" } } })
      );
      const result = await h.call("ttd_graphql_mutation_bulk", {
        mutation,
        inputs: [{ name: "A" }],
      });
      expect(outcomeOf(result).state).not.toBe("applied");
    } finally {
      delete process.env.TTD_ALLOW_UNVERIFIED_MUTATION_BULK;
    }
  });

  it("query tool: a read-only query states no outcome", async () => {
    graphql("advertisers|partner|query", ok({ data: { advertisers: [] } }));
    const result = await h.call("ttd_graphql_query", { query: "{ advertisers { nodes { id } } }" });
    expect(result.structuredContent?.writeOutcome).toBeUndefined();
    expect(h.writes().filter((w) => w.host === GQL_HOST)).toHaveLength(1);
  });
});

describe("ttd_graphql_mutation_bulk against production", () => {
  const h = useHarness({ graphqlUrl: PRODUCTION_GQL });

  it("is refused before any request, with evidence, without the operator opt-in", async () => {
    const result = await h.call("ttd_graphql_mutation_bulk", {
      mutation:
        "mutation M($input: CampaignCreateInput!) { campaignCreate(input: $input) { data { id } } }",
      inputs: [{ name: "A" }],
    });
    expect(result.isError).toBe(true);
    expect(
      h.writes().filter((w) => w.path === "/graphql" && (w.body as any)?.variables)
    ).toHaveLength(0);
    const outcome = outcomeOf(result);
    expect(outcome.state).toBe("refused");
    expect(outcome.evidence).toMatchObject({ kind: "pre_dispatch" });
  });
});

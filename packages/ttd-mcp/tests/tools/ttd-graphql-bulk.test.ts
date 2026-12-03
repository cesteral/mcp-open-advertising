import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

import {
  graphqlQueryBulkLogic,
  graphqlQueryBulkTool,
  GraphqlQueryBulkInputSchema,
} from "../../src/mcp-server/tools/definitions/graphql-query-bulk.tool.js";
import {
  graphqlMutationBulkLogic,
  graphqlMutationBulkTool,
  graphqlMutationBulkResponseFormatter,
  GraphqlMutationBulkInputSchema,
} from "../../src/mcp-server/tools/definitions/graphql-mutation-bulk.tool.js";
import {
  graphqlBulkJobLogic,
  graphqlBulkJobTool,
  graphqlBulkJobResponseFormatter,
  GraphqlBulkJobOutputSchema,
} from "../../src/mcp-server/tools/definitions/graphql-bulk-job.tool.js";
import {
  graphqlCancelBulkJobLogic,
  graphqlCancelBulkJobResponseFormatter,
} from "../../src/mcp-server/tools/definitions/graphql-cancel-bulk-job.tool.js";
import { graphqlQueryLogic } from "../../src/mcp-server/tools/definitions/graphql-query.tool.js";
import {
  MAX_MUTATION_BULK_INPUTS,
  bulkJobSubmissionFields,
  classifyBulkJobStatus,
  countGraphqlLexicalTokens,
  describePayloadErrors,
  mutationBulkProductionRefusal,
  normalizeGqlErrors,
} from "../../src/mcp-server/tools/utils/graphql-bulk-job.js";

const SANDBOX_GRAPHQL = "https://ext-api.sb.thetradedesk.com/graphql";
const PRODUCTION_GRAPHQL = "https://desk.thetradedesk.com/graphql";

function createMockContext() {
  return {
    requestId: "req-123",
    timestamp: new Date().toISOString(),
    operation: "test",
  } as any;
}

/** A client that accepts every confirmation, so a terminal operation goes ahead. */
function createMockSdkContext(sessionId = "session-123") {
  return {
    sessionId,
    elicitInput: async () => ({ action: "accept", content: { confirm: true } }),
  } as any;
}

describe("ttd graphql bulk tools", () => {
  let mockTtdService: { graphqlQuery: ReturnType<typeof vi.fn>; graphqlEndpoint: string };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();

    mockTtdService = {
      graphqlQuery: vi.fn(),
      graphqlEndpoint: SANDBOX_GRAPHQL,
    };

    mockResolveSessionServices.mockReturnValue({
      ttdService: mockTtdService,
    });
  });

  // ── createQueryBulk ──

  describe("graphqlQueryBulkLogic", () => {
    it("passes query + JSON-encoded queryVariables and returns jobId + status", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({
        data: {
          createQueryBulk: { data: { id: "2989826", status: "QUEUED" }, errors: [] },
        },
      });

      const result = await graphqlQueryBulkLogic(
        {
          query: "query Adv($id: ID!) { advertiser(id: $id) { name } }",
          variables: [{ id: "adv1" }, { id: "adv2" }],
        },
        createMockContext(),
        createMockSdkContext()
      );

      expect(result.jobId).toBe("2989826");
      expect(result.status).toBe("QUEUED");
      expect(result.timestamp).toBeDefined();
      expect(mockTtdService.graphqlQuery).toHaveBeenCalledWith(
        expect.stringContaining("createQueryBulk"),
        {
          input: {
            query: "query Adv($id: ID!) { advertiser(id: $id) { name } }",
            queryVariables: JSON.stringify([{ id: "adv1" }, { id: "adv2" }]),
          },
        },
        expect.any(Object),
        { betaFeatures: undefined }
      );
    });

    it("validates non-empty variables array", () => {
      const result = GraphqlQueryBulkInputSchema.safeParse({
        query: "query { foo }",
        variables: [],
      });

      expect(result.success).toBe(false);
    });

    it("throws when TTD returns top-level GraphQL errors", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({
        errors: [{ message: "RESOURCE_LIMIT_EXCEEDED" }],
      });

      await expect(
        graphqlQueryBulkLogic(
          {
            query: "query Adv($id: ID!) { advertiser(id: $id) { name } }",
            variables: [{ id: "adv1" }],
          },
          createMockContext(),
          createMockSdkContext()
        )
      ).rejects.toThrow("TTD GraphQL bulk request failed");
    });

    it("selects MutationError and BulkJobQueryValidationError messages (TTD sample shape)", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({
        data: { createQueryBulk: { data: { id: "1", status: "QUEUED" }, errors: [] } },
      });
      await graphqlQueryBulkLogic(
        { query: "query { me { id } }", variables: [{}] },
        createMockContext(),
        createMockSdkContext()
      );
      const doc = mockTtdService.graphqlQuery.mock.calls[0][0] as string;
      expect(doc).toMatch(/\.\.\. on MutationError \{\s*field\s*message\s*\}/);
      expect(doc).toMatch(
        /\.\.\. on BulkJobQueryValidationError \{\s*field\s*message\s*queryErrors\s*\}/
      );
    });

    it("surfaces payload error message, field and queryErrors instead of only __typename", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({
        data: {
          createQueryBulk: {
            data: null,
            errors: [
              {
                __typename: "BulkJobQueryValidationError",
                message: "The query is invalid",
                field: ["input", "query"],
                queryErrors: ["Unknown field 'foo' on type 'Advertiser'"],
              },
            ],
          },
        },
      });

      const err = await graphqlQueryBulkLogic(
        { query: "query { advertiser(id: 1) { foo } }", variables: [{}] },
        createMockContext(),
        createMockSdkContext()
      ).catch((e) => e);

      expect(err.message).toContain("The query is invalid");
      expect(err.message).toContain("field: input.query");
      expect(err.message).toContain("Unknown field 'foo'");
      expect(err.message).not.toMatch(/failed: BulkJobQueryValidationError$/);
    });

    it("stringifies a numeric job id", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({
        data: { createQueryBulk: { data: { id: 2989826, status: "QUEUED" }, errors: null } },
      });
      const result = await graphqlQueryBulkLogic(
        { query: "query { me { id } }", variables: [{}] },
        createMockContext(),
        createMockSdkContext()
      );
      expect(result.jobId).toBe("2989826");
    });
  });

  // ── createMutationBulk ──

  describe("graphqlMutationBulkLogic", () => {
    it("passes mutation + mutationVariables (JSON strings keyed by the variable name) and returns jobId + status", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({
        data: {
          createMutationBulk: { data: { id: "2989900", status: "QUEUED" }, errors: [] },
        },
      });

      const result = await graphqlMutationBulkLogic(
        {
          mutation: "mutation Update($input: UpdateInput!) { update(input: $input) { id } }",
          inputs: [{ id: "c1", name: "New" }],
        },
        createMockContext(),
        createMockSdkContext()
      );

      expect(result.jobId).toBe("2989900");
      expect(result.status).toBe("QUEUED");
      expect(mockTtdService.graphqlQuery).toHaveBeenCalledWith(
        expect.stringContaining("createMutationBulk"),
        {
          mutation: expect.any(String),
          mutationVariables: [JSON.stringify({ input: { id: "c1", name: "New" } })],
        },
        expect.any(Object)
      );
    });

    it("accepts 25 inputs and rejects 26 with a message citing #231 (the cap while the operation is unverified)", () => {
      expect(MAX_MUTATION_BULK_INPUTS).toBe(25);
      const inputs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `e${i}` }));
      expect(
        GraphqlMutationBulkInputSchema.safeParse({
          mutation: "mutation ($input: X!) { foo(input: $input) { id } }",
          inputs: inputs(25),
        }).success
      ).toBe(true);
      const result = GraphqlMutationBulkInputSchema.safeParse({
        mutation: "mutation ($input: X!) { foo(input: $input) { id } }",
        inputs: inputs(26),
      });
      expect(result.success).toBe(false);
      const issue = result.error?.issues.find((i) => i.code === "too_big");
      expect(issue?.path).toEqual(["inputs"]);
      expect(issue?.message).toMatch(/at most 25 inputs per call \(TTD allows 1000\)/);
      expect(issue?.message).toMatch(/cannot be cancelled/);
      expect(issue?.message).toContain("#231");
    });

    it("publishes the cap as maxItems and in the description", () => {
      const json = z.toJSONSchema(GraphqlMutationBulkInputSchema) as any;
      expect(json.properties.inputs.maxItems).toBe(25);
      expect(graphqlMutationBulkTool.description).toContain("capped at 25 inputs per call");
    });

    it("counts the 15,000-token limit in GraphQL tokens, not characters", () => {
      // 16,000 tokens in 32,000 characters: the old 60,000-character proxy passed this.
      const punctuatorHeavy = "mutation ($input: X!) { a" + "()".repeat(8_000) + " }";
      expect(punctuatorHeavy.length).toBeLessThan(60_000);
      const tooMany = GraphqlMutationBulkInputSchema.safeParse({
        mutation: punctuatorHeavy,
        inputs: [{ id: "e1" }],
      });
      expect(tooMany.success).toBe(false);
      expect(tooMany.error?.issues[0].message).toMatch(/16011 GraphQL lexical tokens.*15000/);

      // 60,001 characters but only 4 tokens: the old proxy rejected this.
      const longName = "mutation ($input: X!) { " + "x".repeat(60_001) + " }";
      expect(
        GraphqlMutationBulkInputSchema.safeParse({ mutation: longName, inputs: [{ id: "e1" }] })
          .success
      ).toBe(true);
    });

    it("response formatter includes non-cancelable warning", () => {
      const text = graphqlMutationBulkResponseFormatter({
        jobId: "2989900",
        status: "QUEUED",
        timestamp: new Date().toISOString(),
      })[0].text;

      expect(text).toContain("NON-CANCELABLE");
      expect(text).toContain("2989900");
    });

    it("throws when TTD returns top-level GraphQL errors", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({
        errors: [{ message: "VALIDATION_FAILURE" }],
      });

      await expect(
        graphqlMutationBulkLogic(
          {
            mutation: "mutation Update($input: UpdateInput!) { update(input: $input) { id } }",
            inputs: [{ id: "c1", name: "New" }],
          },
          createMockContext(),
          createMockSdkContext()
        )
      ).rejects.toThrow("TTD GraphQL bulk mutation failed");
    });

    it("requests and surfaces MutationError.message on payload errors", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({
        data: {
          createMutationBulk: {
            data: null,
            errors: [
              { __typename: "MutationError", message: "Too many active bulk jobs", field: null },
            ],
          },
        },
      });

      const err = await graphqlMutationBulkLogic(
        {
          mutation:
            "mutation U($input: BidListUpdateInput!) { bidListUpdate(input: $input) { data { id } } }",
          inputs: [{ id: "bl1" }],
        },
        createMockContext(),
        createMockSdkContext()
      ).catch((e) => e);

      expect(err.message).toContain("Too many active bulk jobs");
      const doc = mockTtdService.graphqlQuery.mock.calls[0][0] as string;
      expect(doc).toMatch(/\.\.\. on MutationError \{\s*field\s*message\s*\}/);
    });

    it("examples use TTD's entity-then-verb mutation names, not updateCampaign/updateAdGroup", () => {
      const docs = [
        graphqlMutationBulkTool.description,
        ...graphqlMutationBulkTool.inputExamples.map((e) => e.input.mutation as string),
      ];
      for (const doc of docs) {
        // Operation fields invoked in the document: `name(input:`
        const invoked = [...doc.matchAll(/\b([a-zA-Z]+)\(input:/g)].map((m) => m[1]);
        for (const field of invoked) {
          if (field === "createMutationBulk") continue;
          expect(field).not.toMatch(/^(update|create|delete|set)[A-Z]/);
        }
      }
      for (const example of graphqlMutationBulkTool.inputExamples) {
        expect(example.input.mutation).toContain("bidListUpdate(input: $input)");
      }
    });
  });

  // ── bulkJob ──

  describe("graphqlMutationBulkLogic production gate (#231)", () => {
    const call = (dry_run = false) =>
      graphqlMutationBulkLogic(
        {
          mutation:
            "mutation U($input: BidListUpdateInput!) { bidListUpdate(input: $input) { data { id } } }",
          inputs: [{ id: "bl1" }, { id: "bl2" }],
          dry_run,
        },
        createMockContext(),
        createMockSdkContext()
      );
    const queued = {
      data: { createMutationBulk: { data: { id: "77", status: "QUEUED" }, errors: [] } },
    };

    it("refuses production without the opt-in, before calling TTD", async () => {
      mockTtdService.graphqlEndpoint = PRODUCTION_GRAPHQL;
      await expect(call()).rejects.toThrow(
        /disabled against production TTD.*TTD_ALLOW_UNVERIFIED_MUTATION_BULK/s
      );
      expect(mockTtdService.graphqlQuery).not.toHaveBeenCalled();
    });

    it("runs against production when the operator opts in", async () => {
      mockTtdService.graphqlEndpoint = PRODUCTION_GRAPHQL;
      vi.stubEnv("TTD_ALLOW_UNVERIFIED_MUTATION_BULK", "true");
      mockTtdService.graphqlQuery.mockResolvedValueOnce(queued);
      expect((await call()).jobId).toBe("77");
    });

    it.each(["false", "1", "TRUE", ""])("treats the opt-in value %j as not set", async (value) => {
      mockTtdService.graphqlEndpoint = PRODUCTION_GRAPHQL;
      vi.stubEnv("TTD_ALLOW_UNVERIFIED_MUTATION_BULK", value);
      await expect(call()).rejects.toThrow(/disabled against production/);
    });

    it("runs against the sandbox with no opt-in", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce(queued);
      expect((await call()).jobId).toBe("77");
    });

    it("the dry run predicts the production refusal instead of promising success", async () => {
      mockTtdService.graphqlEndpoint = PRODUCTION_GRAPHQL;
      const result = await call(true);
      expect(result.dryRun).toMatchObject({
        wouldSucceed: false,
        validationErrors: [{ code: "production_not_enabled" }],
        expectedEffect: { effectKind: "bulk_job_submitted", summary: { inputs: 2 } },
      });
      expect(graphqlMutationBulkResponseFormatter(result)[0].text).toMatch(
        /would be REFUSED[\s\S]*disabled against production/
      );
      expect(mockTtdService.graphqlQuery).not.toHaveBeenCalled();
    });

    it("the dry run reports success against the sandbox", async () => {
      const result = await call(true);
      expect(result.dryRun).toMatchObject({ wouldSucceed: true, validationErrors: [] });
    });

    it.each([
      ["the sandbox", SANDBOX_GRAPHQL, undefined],
      ["a local mock", "http://localhost:4000/graphql", undefined],
      ["production", PRODUCTION_GRAPHQL, "disabled"],
      ["a non-URL", "not a url", "not a URL"],
    ])("mutationBulkProductionRefusal: %s", (_label, url, expected) => {
      const refusal = mutationBulkProductionRefusal(url, {});
      if (expected === undefined) expect(refusal).toBeUndefined();
      else expect(refusal).toContain(expected);
    });
  });

  describe("no bulk mutation job around ttd_graphql_mutation_bulk's guards (#231)", () => {
    const BULK_MUTATION_DOC = `mutation ($m: String!, $v: [String!]!) {
  createMutationBulk(input: { mutation: $m, mutationVariables: $v }) { data { id status } }
}`;

    it("ttd_graphql_query refuses a createMutationBulk document before confirming or calling TTD", async () => {
      const elicitInput = vi.fn(async () => ({ action: "accept", content: { confirm: true } }));
      await expect(
        graphqlQueryLogic(
          { query: BULK_MUTATION_DOC, variables: { m: "mutation { x }", v: ["{}"] } },
          createMockContext(),
          { sessionId: "s", elicitInput } as any
        )
      ).rejects.toThrow(
        /does not submit bulk jobs \(createMutationBulk\).*ttd_graphql_mutation_bulk.*#231/s
      );
      expect(elicitInput).not.toHaveBeenCalled();
      expect(mockTtdService.graphqlQuery).not.toHaveBeenCalled();
    });

    it("ttd_graphql_query refuses it against the sandbox too, and under an alias", async () => {
      await expect(
        graphqlQueryLogic(
          { query: "mutation { job: createMutationBulk(input: {}) { data { id } } }" },
          createMockContext(),
          createMockSdkContext()
        )
      ).rejects.toThrow(/does not submit bulk jobs/);
      expect(mockTtdService.graphqlQuery).not.toHaveBeenCalled();
    });

    it("ttd_graphql_query refuses createQueryBulk, which has its own tool", async () => {
      await expect(
        graphqlQueryLogic(
          {
            query: 'mutation { createQueryBulk(input: { query: "query { x }" }) { data { id } } }',
          },
          createMockContext(),
          createMockSdkContext()
        )
      ).rejects.toThrow(/\(createQueryBulk\).*ttd_graphql_query_bulk/s);
      expect(mockTtdService.graphqlQuery).not.toHaveBeenCalled();
    });

    it("finds the field outside strings and comments only", () => {
      expect(bulkJobSubmissionFields(BULK_MUTATION_DOC)).toEqual(["createMutationBulk"]);
      expect(
        bulkJobSubmissionFields(
          '# createMutationBulk\nquery { advertiser(id: "createQueryBulk") { name } }'
        )
      ).toEqual([]);
    });

    it("ttd_graphql_query still runs an ordinary query", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({ data: { advertiser: { id: "a1" } } });
      const result = await graphqlQueryLogic(
        { query: 'query { advertiser(id: "a1") { id } }' },
        createMockContext(),
        createMockSdkContext()
      );
      expect(result.data).toEqual({ advertiser: { id: "a1" } });
    });

    it("ttd_graphql_query_bulk refuses a mutation document, so it cannot run one per variable set", () => {
      const result = GraphqlQueryBulkInputSchema.safeParse({
        query: "mutation ($input: X!) { campaignUpdate(input: $input) { data { id } } }",
        variables: [{ input: { id: "c1" } }],
      });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0].path).toEqual(["query"]);
      expect(result.error?.issues[0].message).toMatch(/runs queries only.*#231/s);
    });

    it("ttd_graphql_query_bulk still accepts a query that mentions mutation in a string or field", () => {
      expect(
        GraphqlQueryBulkInputSchema.safeParse({
          query: 'query { advertiser(id: "mutation") { mutation } }',
        }).success
      ).toBe(true);
    });
  });

  describe("countGraphqlLexicalTokens", () => {
    it.each([
      ["mutation { a }", 4],
      ["query Q($id: ID!) { a(id: $id) { b } }", 21],
      ["{ ...Frag }", 4],
      ["# comment\n{ a, b ,c }", 5],
      ['{ a(s: "x \\" y") }', 8],
      ['{ a(s: """one\n\\""" two""") }', 8],
      ["{ a(n: -1.5e3, m: 0) }", 11],
    ])("%j has %i tokens", (source, expected) => {
      expect(countGraphqlLexicalTokens(source)).toBe(expected);
    });

    it("counts a character it does not recognise as one token rather than skipping it", () => {
      expect(countGraphqlLexicalTokens("{ a ~ }")).toBe(4);
    });
  });

  describe("graphqlQueryBulkLogic submission shape (#231)", () => {
    const queued = {
      data: { createQueryBulk: { data: { id: "9", status: "QUEUED" }, errors: [] } },
    };

    it("without variables sends TTD's documented input, { query } only", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce(queued);
      const query = 'query { partner(id: "p1") { id } }';
      const result = await graphqlQueryBulkLogic(
        { query } as any,
        createMockContext(),
        createMockSdkContext()
      );
      expect(mockTtdService.graphqlQuery.mock.calls[0][1]).toEqual({ input: { query } });
      expect(result.effect?.summary.variable_sets).toBe(0);
    });

    it("accepts a call with no variables", () => {
      expect(GraphqlQueryBulkInputSchema.safeParse({ query: "query { a }" }).success).toBe(true);
    });

    it("the documented-shape example parses and has no variables", () => {
      const documented = graphqlQueryBulkTool.inputExamples[0].input;
      expect(documented).not.toHaveProperty("variables");
      expect(GraphqlQueryBulkInputSchema.safeParse(documented).success).toBe(true);
    });
  });

  describe("graphqlBulkJobLogic", () => {
    it("queries by id and returns full job status with url", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({
        data: {
          bulkJob: {
            __typename: "BulkJob",
            id: "2989826",
            status: "SUCCESS",
            createdAt: "2026-04-14T10:49:55.64Z",
            completedAt: "2026-04-14T10:49:56.266Z",
            url: "https://results.example/job.json",
            runtimeErrors: null,
          },
        },
      });

      const result = await graphqlBulkJobLogic(
        { jobId: "2989826" },
        createMockContext(),
        createMockSdkContext()
      );

      expect(result.jobId).toBe("2989826");
      expect(result.status).toBe("SUCCESS");
      expect(result.outcome).toBe("success");
      expect(result.terminal).toBe(true);
      expect(result.jobType).toBe("BulkJob");
      expect(result.resultUrl).toBe("https://results.example/job.json");
      expect(result.runtimeErrors).toBeUndefined();
      expect(result.mutationGqlErrors).toBeUndefined();
      expect(mockTtdService.graphqlQuery).toHaveBeenCalledWith(
        expect.stringContaining("bulkJob(id: 2989826)"),
        undefined,
        expect.any(Object)
      );
      expect(GraphqlBulkJobOutputSchema.safeParse(result).success).toBe(true);
    });

    it.each([["QUEUED"], ["IN_PROGRESS"]])("reports %s as non-terminal", async (status) => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({
        data: { bulkJob: { id: "2989827", status } },
      });

      const result = await graphqlBulkJobLogic(
        { jobId: "2989827" },
        createMockContext(),
        createMockSdkContext()
      );

      expect(result.status).toBe(status);
      expect(result.terminal).toBe(false);
      expect(result.resultUrl).toBeUndefined();
      expect(graphqlBulkJobResponseFormatter(result)[0].text).toContain("Poll again");
    });

    it("treats PARTIAL_SUCCESS as terminal and surfaces per-input errors with a no-rollback warning", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({
        data: {
          bulkJob: {
            id: "2989900",
            status: "PARTIAL_SUCCESS",
            url: "https://results.example/job.json",
            mutationGqlErrors: [
              { error: "bid list bl-17 not found", index: 17 },
              { error: "UNAUTHORIZED", index: 42 },
            ],
          },
        },
      });

      const result = await graphqlBulkJobLogic(
        { jobId: "2989900" },
        createMockContext(),
        createMockSdkContext()
      );

      expect(result.outcome).toBe("partial_success");
      expect(result.terminal).toBe(true);
      expect(result.mutationGqlErrors).toEqual([
        { error: "bid list bl-17 not found", index: 17 },
        { error: "UNAUTHORIZED", index: 42 },
      ]);

      const text = graphqlBulkJobResponseFormatter(result)[0].text;
      expect(text).toContain("PARTIAL SUCCESS");
      expect(text).toContain("(terminal)");
      expect(text).toContain("input #17: bid list bl-17 not found");
      expect(text).toMatch(/cannot be cancelled or rolled back/);
    });

    it("treats FAILURE with no url as terminal and prints the runtime errors", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({
        data: {
          bulkJob: {
            id: "2989901",
            status: "FAILURE",
            url: null,
            runtimeErrors: ["AUTHENTICATION_FAILURE"],
          },
        },
      });

      const result = await graphqlBulkJobLogic(
        { jobId: "2989901" },
        createMockContext(),
        createMockSdkContext()
      );

      expect(result.outcome).toBe("failure");
      expect(result.terminal).toBe(true);
      expect(result.resultUrl).toBeUndefined();
      const text = graphqlBulkJobResponseFormatter(result)[0].text;
      expect(text).toContain("FAILED");
      expect(text).toContain("AUTHENTICATION_FAILURE");
    });

    it("response formatter points at a JSON fetch, not the CSV report downloader", () => {
      const text = graphqlBulkJobResponseFormatter({
        jobId: "2989826",
        status: "SUCCESS",
        outcome: "success",
        terminal: true,
        resultUrl: "https://results.example/job.json",
        timestamp: new Date().toISOString(),
      })[0].text;

      expect(text).toContain("Result URL");
      expect(text).toContain("expires");
      expect(text).toContain("JSON");
      expect(text).not.toMatch(/use `?ttd_download_report/i);
    });
  });

  // ── status classification ──

  describe("classifyBulkJobStatus", () => {
    it.each([
      ["QUEUED", "queued", false],
      ["IN_PROGRESS", "in_progress", false],
      ["SUCCESS", "success", true],
      ["PARTIAL_SUCCESS", "partial_success", true],
      ["FAILURE", "failure", true],
      ["CANCELLED", "cancelled", true],
      // Workflows SDK wire spellings (bulkjobstatus.py) classify identically.
      ["Queued", "queued", false],
      ["InProgress", "in_progress", false],
      ["PartialSuccess", "partial_success", true],
      ["Failure", "failure", true],
      ["Success", "success", true],
      ["Cancelled", "cancelled", true],
    ] as const)("%s -> %s (terminal=%s)", (status, outcome, terminal) => {
      expect(classifyBulkJobStatus(status)).toEqual({ outcome, terminal });
    });

    it("an unknown status is terminal and unrecognized (TTD samples poll only while QUEUED/IN_PROGRESS)", () => {
      expect(classifyBulkJobStatus("RUNNING")).toEqual({ outcome: "unrecognized", terminal: true });
      expect(classifyBulkJobStatus(undefined)).toEqual({ outcome: "unrecognized", terminal: true });
    });

    it("normalizeGqlErrors accepts arrays, scalars and objects", () => {
      expect(normalizeGqlErrors(null)).toBeUndefined();
      expect(normalizeGqlErrors([])).toBeUndefined();
      expect(normalizeGqlErrors("boom")).toEqual(["boom"]);
      expect(normalizeGqlErrors([{ message: "x" }, "y"])).toEqual(['{"message":"x"}', "y"]);
    });

    it("describePayloadErrors falls back to __typename only when message is absent", () => {
      expect(describePayloadErrors([{ __typename: "SomeError" }])).toBe("SomeError");
      expect(
        describePayloadErrors([{ __typename: "MutationError", message: "m", field: "f" }])
      ).toBe("m (field: f)");
    });
  });

  // ── published tool text ──

  describe("bulk tool descriptions", () => {
    const tools = [graphqlQueryBulkTool, graphqlMutationBulkTool, graphqlBulkJobTool];

    it.each(tools.map((t) => [t.name, t] as const))(
      "%s lists TTD's statuses (no RUNNING) and does not route bulk results to ttd_download_report",
      (_name, tool) => {
        expect(tool.description).not.toContain("RUNNING");
        expect(tool.description).toContain("PARTIAL_SUCCESS");
        expect(tool.description).not.toMatch(/via `ttd_download_report`/);
        expect(tool.description).toMatch(/not (a )?CSV/);
        const outputShape = JSON.stringify(
          (tool.outputSchema as any).shape.status._def.description ??
            (tool.outputSchema as any).shape.status.description
        );
        expect(outputShape).not.toContain("RUNNING");
      }
    );

    it("bulk job description lists all six statuses and says which are terminal", () => {
      for (const s of [
        "QUEUED",
        "IN_PROGRESS",
        "SUCCESS",
        "PARTIAL_SUCCESS",
        "FAILURE",
        "CANCELLED",
      ]) {
        expect(graphqlBulkJobTool.description).toContain(`**${s}**`);
      }
      expect(graphqlBulkJobTool.description).toContain("terminal");
    });
  });

  // ── cancelBulkJob ──

  describe("graphqlCancelBulkJobLogic", () => {
    it("writes the job id into TTD's inline input and reads the status back", async () => {
      mockTtdService.graphqlQuery
        .mockResolvedValueOnce({
          data: { cancelBulkJob: { data: { id: "2989826" }, errors: [] } },
        })
        .mockResolvedValueOnce({
          data: { bulkJob: { __typename: "BulkQueryJob", id: "2989826", status: "CANCELLED" } },
        });

      const result = await graphqlCancelBulkJobLogic(
        { jobId: "2989826" },
        createMockContext(),
        createMockSdkContext()
      );

      expect(result.jobId).toBe("2989826");
      expect(result.status).toBe("CANCELLED");
      expect(mockTtdService.graphqlQuery).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining("cancelBulkJob(input: { jobId: 2989826 })"),
        undefined,
        expect.any(Object)
      );
      expect(mockTtdService.graphqlQuery).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining("bulkJob(id: 2989826)"),
        undefined,
        expect.any(Object)
      );
    });

    it("still reports the cancel when the status read afterwards fails", async () => {
      mockTtdService.graphqlQuery
        .mockResolvedValueOnce({
          data: { cancelBulkJob: { data: { id: "2989826" }, errors: [] } },
        })
        .mockRejectedValueOnce(new Error("network"));

      const result = await graphqlCancelBulkJobLogic(
        { jobId: "2989826" },
        createMockContext(),
        createMockSdkContext()
      );

      expect(result.jobId).toBe("2989826");
      expect(result.status).toBeUndefined();
      expect(result.effect).toEqual({
        effectKind: "bulk_job_cancelled",
        summary: { job_id: "2989826" },
      });
      expect(graphqlCancelBulkJobResponseFormatter(result)[0].text).toContain("not reported");
    });

    it("throws when payload.errors is populated (non-cancelable mutation job)", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({
        data: {
          cancelBulkJob: {
            data: null,
            errors: [{ __typename: "BulkJobNotCancelableError" }],
          },
        },
      });

      await expect(
        graphqlCancelBulkJobLogic({ jobId: "job-m1" }, createMockContext(), createMockSdkContext())
      ).rejects.toThrow("Cannot cancel bulk job");
    });

    it("surfaces MutationError.message when cancel is rejected", async () => {
      mockTtdService.graphqlQuery.mockResolvedValueOnce({
        data: {
          cancelBulkJob: {
            data: null,
            errors: [{ __typename: "MutationError", message: "Mutation jobs cannot be cancelled" }],
          },
        },
      });

      await expect(
        graphqlCancelBulkJobLogic({ jobId: "job-m1" }, createMockContext(), createMockSdkContext())
      ).rejects.toThrow("Cannot cancel bulk job: Mutation jobs cannot be cancelled");
      const doc = mockTtdService.graphqlQuery.mock.calls[0][0] as string;
      expect(doc).toMatch(/\.\.\. on MutationError \{\s*field\s*message\s*\}/);
    });

    it("response formatter shows cancellation info", () => {
      const text = graphqlCancelBulkJobResponseFormatter({
        jobId: "2989826",
        status: "CANCELLED",
        timestamp: new Date().toISOString(),
      })[0].text;

      expect(text).toContain("cancelled");
      expect(text).toContain("2989826");
    });
  });

  // ── Session resolution ──

  describe("session resolution", () => {
    it("all 4 tools throw when resolveSessionServices fails", async () => {
      mockResolveSessionServices.mockImplementation(() => {
        throw new Error("No session ID available");
      });

      const ctx = createMockContext();

      await expect(
        graphqlQueryBulkLogic({ query: "query { foo }", variables: [{ id: "1" }] }, ctx)
      ).rejects.toThrow("No session ID available");

      await expect(
        graphqlMutationBulkLogic(
          {
            mutation: "mutation ($input: X!) { foo(input: $input) { id } }",
            inputs: [{ id: "1" }],
          },
          ctx
        )
      ).rejects.toThrow("No session ID available");

      await expect(graphqlBulkJobLogic({ jobId: "job-1" }, ctx)).rejects.toThrow(
        "No session ID available"
      );

      await expect(graphqlCancelBulkJobLogic({ jobId: "job-1" }, ctx)).rejects.toThrow(
        "No session ID available"
      );
    });
  });
});

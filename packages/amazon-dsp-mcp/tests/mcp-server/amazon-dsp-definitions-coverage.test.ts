import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return {
    ...actual,
    downloadFileToBuffer: vi.fn(async () => ({
      buffer: Buffer.from("fake-file-content"),
      contentType: "video/mp4",
      filename: "test-video.mp4",
    })),
  };
});

const amazonDspService = {
  listEntities: vi.fn(async () => ({
    entities: [{ campaignId: "cmp_123" }],
    nextToken: undefined,
  })),
  getEntity: vi.fn(async () => ({ campaignId: "cmp_123" })),
  createEntity: vi.fn(async () => ({ campaignId: "cmp_new" })),
  updateEntity: vi.fn(async () => ({})),
  deleteEntity: vi.fn(async () => ({})),
  listProductCategories: vi.fn(async () => ({
    categories: [{ id: "351221714828292141", name: "Accessories", parentId: "358205388281561617" }],
    nextToken: undefined,
  })),
  listAdvertisers: vi.fn(async () => ({
    accounts: [
      {
        advertiserAccountId: "amzn1.ads-account.g.adv123",
        displayName: "Test Advertiser",
        alternateIds: [{ dspAdvertiserId: "123", region: "NA" }],
      },
    ],
    nextToken: undefined,
  })),
  bulkUpdateStatus: vi.fn(async (_entityType: string, _accountId: string, entityIds: string[]) => ({
    results: entityIds.map((entityId) => ({ entityId, success: true, outcome: "applied" })),
  })),
  bulkCreateEntities: vi.fn(async (_entityType: string, _accountId: string, items: unknown[]) => ({
    results: items.map(() => ({ success: true, outcome: "applied", entity: { id: "new" } })),
  })),
  bulkUpdateEntities: vi.fn(
    async (_entityType: string, _accountId: string, items: Array<{ entityId: string }>) => ({
      results: items.map((item) => ({
        entityId: item.entityId,
        success: true,
        outcome: "applied",
      })),
    })
  ),
  adjustBids: vi.fn(async (_accountId: string, adjustments: Array<{ lineItemId: string }>) => ({
    results: adjustments.map((a) => ({
      lineItemId: a.lineItemId,
      success: true,
      outcome: "applied",
      newBid: 1,
    })),
  })),
  searchAudienceSegments: vi.fn(async () => ({
    audienceSegments: [{ id: "seg-1", name: "Gamers" }],
  })),
  duplicateEntity: vi.fn(async () => ({ campaignId: "cmp_copy" })),
  uploadCreativeAsset: vi.fn(async () => ({
    uploadUrl: "https://s3.example/u",
    asset: { assetId: "asset_new" },
  })),
  listProfiles: vi.fn(async () => [
    { profileId: 123456789, countryCode: "US", accountInfo: { type: "seller", id: "ENTITY1" } },
  ]),
  client: {
    postMultipart: vi.fn(async (path: string) => {
      if (path.includes("image")) {
        return { image_id: "img-test-123", image_url: "https://example.com/img.jpg", size: 1000 };
      }
      return { video_id: "vid-test-123", video_name: "Test Video" };
    }),
    post: vi.fn(async () => ({
      list: [
        {
          video_id: "vid-test-123",
          video_status: "bind_success",
          video_name: "Test Video",
          duration: 15,
        },
      ],
    })),
  },
};

const sampleV1Commitment = {
  commitmentId: "c-001",
  commitmentName: "Q3 Upfront",
  committedSpend: 100000,
  currencyCode: "USD",
  endDateTime: "2027-01-01T00:00:00+00:00",
  fulfillmentLevel: "LEVEL_5" as const,
  spendCalculationMode: "CAMPAIGN" as const,
  startDateTime: "2026-01-01T00:00:00+00:00",
};

const amazonDspV1Service = {
  listCommitments: vi.fn(async () => ({
    commitments: [sampleV1Commitment],
    nextToken: undefined,
  })),
  retrieveCommitments: vi.fn(async () => ({
    success: [{ commitment: sampleV1Commitment, index: 0 }],
    error: [],
  })),
  getCommitment: vi.fn(async () => sampleV1Commitment),
  createCommitment: vi.fn(async () => sampleV1Commitment),
  updateCommitment: vi.fn(async () => ({ ...sampleV1Commitment, committedSpend: 150000 })),
  retrieveCampaignForecast: vi.fn(async () => ({ success: [], error: [] })),
  retrieveCommitmentSpend: vi.fn(async () => ({ success: [], error: [] })),
};

const amazonDspReportingService = {
  getReport: vi.fn(async () => ({
    headers: ["date", "impressions"],
    rows: [["2026-03-01", "100"]],
    totalRows: 1,
    taskId: "task-123",
  })),
  getReportBreakdowns: vi.fn(async () => ({
    headers: ["date", "impressions", "country"],
    rows: [["2026-03-01", "100", "US"]],
    totalRows: 1,
    taskId: "task-456",
  })),
  submitReport: vi.fn(async () => ({ taskId: "task-submit-1" })),
  checkReportStatus: vi.fn(async () => ({
    taskId: "task-check-1",
    status: "PROCESSING",
    downloadUrl: "https://example.com/report.csv",
  })),
  downloadReport: vi.fn(async () => ({
    headers: ["date", "impressions"],
    rows: [["2026-03-01", "100"]],
    totalRows: 1,
  })),
};

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: () => ({
    amazonDspService,
    amazonDspReportingService,
    amazonDspV1Service,
    boundProfileId: "1234567890",
    apiBaseUrl: "https://advertising-api.amazon.com",
  }),
}));

import { allTools } from "../../src/mcp-server/tools/definitions/index.js";
import { allResources } from "../../src/mcp-server/resources/definitions/index.js";
import {
  getAllPrompts,
  getPromptDefinition,
  promptRegistry,
} from "../../src/mcp-server/prompts/index.js";

describe("Amazon DSP MCP definitions coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("exposes expected definitions", () => {
    const conformanceEnabled = process.env.MCP_INCLUDE_CONFORMANCE_TOOLS === "true";
    // 30 = 18 entity tools + amazon_dsp_get_pacing_status +
    // amazon_dsp_list_product_categories + amazon_dsp_list_profiles +
    // amazon_dsp_upload_video + amazon_dsp_search_tools + 7 v1 commitment tools
    // (list/get-batch/get-singular/create/update + get-campaign-forecast +
    // get-commitment-spend).
    // +6 conformance when MCP_INCLUDE_CONFORMANCE_TOOLS=true.
    expect(allTools).toHaveLength(conformanceEnabled ? 36 : 30);
    expect(allResources.length).toBeGreaterThan(4);
    // 10: the TikTok-copied targeting-discovery prompt was removed (#235) — Amazon DSP
    // has no targeting search, options or audience-estimate tool for it to call.
    expect(getAllPrompts()).toHaveLength(10);
    expect(promptRegistry.size).toBe(10);
    expect(getPromptDefinition("amazon_dsp_campaign_setup_workflow")).toBeDefined();
  });

  // amazon-dsp #23: profileId is the profile (Amazon-Advertising-API-Scope)
  // id the session is bound to, not an advertiser id.
  it("never describes profileId as an advertiser ID", () => {
    const misdescribed = allTools
      .map((tool) => {
        const shape = (tool.inputSchema as { shape?: Record<string, { description?: string }> })
          .shape;
        return { name: tool.name, description: shape?.profileId?.description };
      })
      .filter((t) => t.description !== undefined && /advertiser/i.test(t.description))
      .map((t) => t.name);
    expect(misdescribed).toEqual([]);
  });

  it("registers the 7 v1 commitment tools and update_commitment carries its contractId", () => {
    const v1ToolNames = [
      "amazon_dsp_list_commitments",
      "amazon_dsp_get_commitments",
      "amazon_dsp_get_commitment",
      "amazon_dsp_create_commitment",
      "amazon_dsp_update_commitment",
      "amazon_dsp_get_campaign_forecast",
      "amazon_dsp_get_commitment_spend",
    ];
    for (const name of v1ToolNames) {
      const tool = allTools.find((t) => t.name === name);
      expect(tool, `${name} should be registered`).toBeDefined();
    }
    const update = allTools.find((t) => t.name === "amazon_dsp_update_commitment");
    const cesteral = (update?.annotations as { cesteral?: { contractId?: string } }).cesteral;
    expect(cesteral?.contractId).toBe("amazon_dsp.update_commitment.v1");
  });

  it("publishes contract-backed resources for new DSP entities and reporting v3", () => {
    const schemaResources = allResources.filter((resource) =>
      resource.uri.startsWith("entity-schema://amazon_dsp/")
    );
    const hierarchyResource = allResources.find(
      (resource) => resource.uri === "entity-hierarchy://amazon_dsp"
    );
    const reportingResource = allResources.find(
      (resource) => resource.uri === "reporting-reference://amazon_dsp"
    );

    expect(schemaResources.some((resource) => resource.uri.endsWith("/target"))).toBe(true);
    expect(schemaResources.some((resource) => resource.uri.endsWith("/creativeAssociation"))).toBe(
      true
    );
    expect(hierarchyResource?.getContent()).toContain("Creative Association");
    expect(reportingResource?.getContent()).toContain("POST /accounts/{accountId}/dsp/reports");
    expect(reportingResource?.getContent()).toContain("IN_PROGRESS");
  });

  it("executes every tool logic and formatter using example inputs", async () => {
    const sdkContext = { sessionId: "test-session" } as any;
    const requestContext = { requestId: "req-123" } as any;

    for (const tool of allTools) {
      const example = tool.inputExamples?.[0]?.input;
      expect(example, `${tool.name} should have at least one input example`).toBeDefined();

      const parsedInput = tool.inputSchema.parse(example);
      // Run logic concurrently with timer advancement to handle any sleep() calls in upload polling
      const [result] = await Promise.all([
        tool.logic(parsedInput as never, requestContext, sdkContext),
        vi.runAllTimersAsync(),
      ]);

      if (tool.outputSchema) {
        const parsedOutput = tool.outputSchema.parse(result);
        expect(parsedOutput).toBeDefined();
      }

      if (tool.responseFormatter) {
        const formatted = tool.responseFormatter(result as never, parsedInput as never);
        expect(Array.isArray(formatted)).toBe(true);
      }
    }

    expect(amazonDspService.listEntities).toHaveBeenCalled();
    expect(amazonDspService.createEntity).toHaveBeenCalled();
    expect(amazonDspService.adjustBids).toHaveBeenCalled();
    expect(amazonDspReportingService.getReport).toHaveBeenCalled();
    expect(amazonDspReportingService.getReportBreakdowns).toHaveBeenCalled();
  });

  it("generates prompt messages", () => {
    const campaignPrompt = getPromptDefinition("amazon_dsp_campaign_setup_workflow");
    const bulkPrompt = getPromptDefinition("amazon_dsp_bulk_operations_workflow");

    expect(campaignPrompt?.generateMessage({ profileId: "123" })).toContain("Amazon DSP");
    expect(bulkPrompt?.generateMessage({ entityType: "order" })).toContain("bulk");
  });
});

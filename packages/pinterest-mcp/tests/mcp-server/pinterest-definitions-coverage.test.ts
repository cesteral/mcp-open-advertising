import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return {
    ...actual,
    downloadFileToBuffer: vi.fn(async () => ({
      buffer: Buffer.from("fake-file-content"),
      contentType: "image/jpeg",
      filename: "test-image.jpg",
    })),
  };
});

const pinterestService = {
  quotaScope: { quotaUser: "u-1" },
  listEntities: vi.fn(async () => ({
    entities: [{ id: "123", name: "Campaign A" }],
    pageInfo: { bookmark: null },
  })),
  getEntity: vi.fn(async () => ({ id: "123", name: "Campaign A" })),
  createEntity: vi.fn(async () => ({ id: "new", name: "New Campaign" })),
  updateEntity: vi.fn(async () => ({ id: "123" })),
  deleteEntity: vi.fn(async () => ({
    removal: "archived",
    results: [{ entityId: "1800123456789", success: true, outcome: "applied" }],
  })),
  listAdAccounts: vi.fn(async () => ({ entities: [{ id: "123" }], nextCursor: undefined })),
  bulkUpdateStatus: vi.fn(async (_entityType: string, _filters: unknown, entityIds: string[]) => ({
    results: entityIds.map((entityId) => ({ entityId, success: true, outcome: "applied" })),
  })),
  bulkCreateEntities: vi.fn(async (_entityType: string, _filters: unknown, items: unknown[]) => ({
    results: items.map(() => ({ success: true, entity: { id: "new" }, outcome: "applied" })),
  })),
  bulkUpdateEntities: vi.fn(
    async (_entityType: string, _filters: unknown, items: Array<{ entityId: string }>) => ({
      results: items.map((item) => ({
        entityId: item.entityId,
        success: true,
        outcome: "applied",
      })),
    })
  ),
  adjustBids: vi.fn(async (_filters: unknown, adjustments: Array<{ adGroupId: string }>) => ({
    results: adjustments.map((a) => ({
      adGroupId: a.adGroupId,
      success: true,
      newBid: 1,
      outcome: "applied",
    })),
  })),
  searchTargeting: vi.fn(async () => [{ id: "US", name: "United States" }]),
  getTargetingOptions: vi.fn(async () => ({
    targeting_type: "AGE_BUCKET",
    options: [{ "18-24": "18-24" }],
  })),
  duplicateEntity: vi.fn(async () => ({ id: "copy" })),
  getAudienceEstimate: vi.fn(async () => ({
    audience_size_lower_bound: 1000,
    audience_size_upper_bound: 2000,
  })),
  getAdPreviews: vi.fn(async () => ({
    pinId: "987",
    preview: { url: "https://ads.pinterest.com/ad-preview/abc/" },
  })),
  client: {
    post: vi.fn(async (path: string) => {
      if (path === "/v5/media") {
        return {
          media_id: "media-test-123",
          media_type: "video",
          upload_url: "https://s3.example.com/upload",
          upload_parameters: { key: "value" },
        };
      }
      return {
        list: [
          {
            video_id: "vid-test-123",
            video_status: "bind_success",
            video_name: "Test Video",
            duration: 15,
          },
        ],
      };
    }),
    uploadToS3: vi.fn(async () => undefined),
    get: vi.fn(async () => ({
      media_id: "media-test-123",
      media_type: "video",
      status: "succeeded",
    })),
  },
  // The metered media methods upload_video calls (PinterestService), routed to
  // the client mocks above.
  registerMediaUpload: vi.fn(async (_filters: unknown, ctx: unknown) =>
    pinterestService.client.post("/v5/media", { media_type: "video" }, ctx)
  ),
  uploadMediaFile: vi.fn(async () => undefined),
  getMediaStatus: vi.fn(async (_filters: unknown, mediaId: string) =>
    pinterestService.client.get(`/v5/media/${mediaId}`)
  ),
};

const pinterestReportingService = {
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
  submitReport: vi.fn(async () => ({ task_id: "task-submit-1" })),
  checkReportStatus: vi.fn(async () => ({
    taskId: "task-check-1",
    status: "DONE",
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
    pinterestService,
    pinterestReportingService,
    boundAdAccountId: "1234567890",
  }),
}));

import { allTools } from "../../src/mcp-server/tools/definitions/index.js";
import { allResources } from "../../src/mcp-server/resources/definitions/index.js";
import {
  getAllPrompts,
  getPromptDefinition,
  promptRegistry,
} from "../../src/mcp-server/prompts/index.js";

describe("Pinterest MCP definitions coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("exposes expected definitions", () => {
    const conformanceEnabled = process.env.MCP_INCLUDE_CONFORMANCE_TOOLS === "true";
    expect(allTools).toHaveLength(conformanceEnabled ? 30 : 24); // 23 business + 1 dynamic search_tools + 6 conformance when enabled
    expect(allResources.length).toBeGreaterThan(4);
    expect(getAllPrompts()).toHaveLength(11);
    expect(promptRegistry.size).toBe(11);
    expect(getPromptDefinition("pinterest_campaign_setup_workflow")).toBeDefined();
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

    expect(pinterestService.listEntities).toHaveBeenCalled();
    expect(pinterestService.createEntity).toHaveBeenCalled();
    expect(pinterestService.duplicateEntity).toHaveBeenCalled();
    expect(pinterestReportingService.getReport).toHaveBeenCalled();
    expect(pinterestReportingService.getReportBreakdowns).toHaveBeenCalled();
  });

  it("generates prompt messages", () => {
    const campaignPrompt = getPromptDefinition("pinterest_campaign_setup_workflow");
    const bulkPrompt = getPromptDefinition("pinterest_bulk_operations_workflow");

    expect(campaignPrompt?.generateMessage({ adAccountId: "123" })).toContain("Pinterest");
    expect(bulkPrompt?.generateMessage({ entityType: "campaign" })).toContain("bulk");
  });
});

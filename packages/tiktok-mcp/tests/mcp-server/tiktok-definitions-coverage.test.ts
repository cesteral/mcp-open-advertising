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

const tiktokService = {
  bulkCapacityBucket: (costPerItem: readonly number[]) => ({
    key: "tiktok:token:test",
    costPerItem,
  }),
  listEntities: vi.fn(async () => ({
    entities: [{ campaign_id: "123" }],
    pageInfo: { page: 1, page_size: 10, total_number: 1, total_page: 1 },
  })),
  getEntity: vi.fn(async () => ({ campaign_id: "123" })),
  createEntity: vi.fn(async () => ({ campaign_id: "new" })),
  getSmartPlusEntity: vi.fn(async () => ({ campaign_id: "123", operation_status: "ENABLE" })),
  createSmartPlusEntity: vi.fn(async () => ({ campaign_id: "new", operation_status: "ENABLE" })),
  updateSmartPlusEntity: vi.fn(async () => ({})),
  updateSmartPlusStatus: vi.fn(async () => ({})),
  updateEntity: vi.fn(async () => ({})),
  deleteEntity: vi.fn(async () => ({})),
  listAdvertisers: vi.fn(async () => ({ list: [{ advertiser_id: "123" }] })),
  bulkUpdateStatus: vi.fn(async (_entityType: string, entityIds: string[]) => ({
    results: entityIds.map((entityId) => ({
      entityId,
      success: true,
      outcome: "applied" as const,
    })),
  })),
  bulkCreateEntities: vi.fn(async (_entityType: string, items: unknown[]) => ({
    results: items.map(() => ({
      success: true,
      entity: { id: "new" },
      outcome: "applied" as const,
    })),
  })),
  bulkUpdateEntities: vi.fn(async (_entityType: string, items: Array<{ entityId: string }>) => ({
    results: items.map((item) => ({
      entityId: item.entityId,
      success: true,
      outcome: "applied" as const,
    })),
  })),
  adjustBids: vi.fn(async (adjustments: Array<{ adGroupId: string }>) => ({
    results: adjustments.map((a) => ({
      adGroupId: a.adGroupId,
      success: true,
      newBid: 1,
      outcome: "applied" as const,
    })),
  })),
  searchTargeting: vi.fn(async () => ({ targeting_tag_list: [{ name: "Stockholm" }] })),
  searchAssets: vi.fn(async () => ({
    assets: [{ video_id: "v1" }],
    pageInfo: { page: 1, page_size: 20, total_number: 1, total_page: 1 },
  })),
  getTargetingOptions: vi.fn(async () => ({ list: [{ id: "targeting-option-1" }] })),
  duplicateEntity: vi.fn(async () => ({
    campaign: {
      campaign_id: "1800000000000099",
      campaign_name: "COPIED_c",
      status: "CAMPAIGN_STATUS_DISABLE",
    },
    copy: { taskId: "1", taskStatus: "SUCCESS", totalAdCount: 1, successAdCount: 1, warnings: [] },
  })),
  getAudienceEstimate: vi.fn(async () => ({ audience_size: 1000 })),
  getAdPreviews: vi.fn(async () => ({ previews: [{ html: "<div></div>" }] })),
  uploadImage: vi.fn(async () => ({
    image_id: "img-test-123",
    image_url: "https://example.com/img.jpg",
    size: 1000,
  })),
  uploadVideo: vi.fn(async () => [{ video_id: "vid-test-123" }]),
  getVideoInfo: vi.fn(async () => ({
    list: [
      {
        video_id: "vid-test-123",
        file_name: "Test Video",
        duration: 15,
      },
    ],
  })),
};

const tiktokReportingService = {
  getReport: vi.fn(async () => ({
    headers: ["date", "impressions"],
    rows: [["2026-03-01", "100"]],
    totalRows: 1,
  })),
  getReportBreakdowns: vi.fn(async () => ({
    headers: ["date", "impressions", "country"],
    rows: [["2026-03-01", "100", "US"]],
    totalRows: 1,
  })),
  submitReport: vi.fn(async () => ({ task_id: "task-submit-1" })),
  checkReportStatus: vi.fn(async () => ({
    taskId: "task-check-1",
    status: "SUCCESS",
  })),
  getReportDownloadUrl: vi.fn(async () => ({
    downloadUrl: "https://ads.tiktok.com/wsos_v2/statistics/object/wsos1?expire=1&sign=2",
  })),
  downloadReport: vi.fn(async () => ({
    headers: ["date", "impressions"],
    rows: [["2026-03-01", "100"]],
    totalRows: 1,
  })),
};

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: () => ({
    tiktokService,
    tiktokReportingService,
    boundAdvertiserId: "1234567890",
  }),
}));

import { allTools } from "../../src/mcp-server/tools/definitions/index.js";
import { allResources } from "../../src/mcp-server/resources/definitions/index.js";
import {
  getAllPrompts,
  getPromptDefinition,
  promptRegistry,
} from "../../src/mcp-server/prompts/index.js";

const REFUSING_TOOLS = new Set(["tiktok_get_ad_preview"]);

describe("TikTok MCP definitions coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("exposes expected definitions", () => {
    const conformanceEnabled = process.env.MCP_INCLUDE_CONFORMANCE_TOOLS === "true";
    expect(allTools).toHaveLength(conformanceEnabled ? 37 : 31); // 28 business + 1 dynamic search_tools + 6 conformance when enabled
    expect(allResources.length).toBeGreaterThan(4);
    expect(getAllPrompts()).toHaveLength(11);
    expect(promptRegistry.size).toBe(11);
    expect(getPromptDefinition("tiktok_campaign_setup_workflow")).toBeDefined();
  });

  it("executes every tool logic and formatter using example inputs", async () => {
    const sdkContext = { sessionId: "test-session" } as any;
    const requestContext = { requestId: "req-123" } as any;

    for (const tool of allTools) {
      const example = tool.inputExamples?.[0]?.input;
      expect(example, `${tool.name} should have at least one input example`).toBeDefined();

      const parsedInput = tool.inputSchema.parse(example);

      // TikTok v1.3 has no ad-preview endpoint; this tool refuses with
      // InvalidRequest instead of calling a path that does not exist.
      if (REFUSING_TOOLS.has(tool.name)) {
        await expect(
          tool.logic(parsedInput as never, requestContext, sdkContext)
        ).rejects.toMatchObject({ code: -32600 });
        continue;
      }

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

    expect(tiktokService.listEntities).toHaveBeenCalled();
    expect(tiktokService.createEntity).toHaveBeenCalled();
    expect(tiktokService.adjustBids).toHaveBeenCalled();
    expect(tiktokReportingService.getReport).toHaveBeenCalled();
    expect(tiktokReportingService.getReportBreakdowns).toHaveBeenCalled();
    expect(tiktokService.duplicateEntity).toHaveBeenCalled();
    expect(tiktokService.getAdPreviews).not.toHaveBeenCalled();
  });

  it("generates prompt messages", () => {
    const campaignPrompt = getPromptDefinition("tiktok_campaign_setup_workflow");
    const bulkPrompt = getPromptDefinition("tiktok_bulk_operations_workflow");

    expect(campaignPrompt?.generateMessage({ advertiserId: "123" })).toContain("TikTok");
    expect(bulkPrompt?.generateMessage({ entityType: "campaign" })).toContain("bulk");
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

import {
  submitReportLogic,
  submitReportResponseFormatter,
  SubmitReportOutputSchema,
} from "../../src/mcp-server/tools/definitions/submit-report.tool.js";
import { EffectResultSchema, EffectDryRunResultSchema } from "@cesteral/shared";

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

const baseInput = {
  reportName: "Daily Performance",
  dateRange: "Yesterday",
  reportTemplateId: 16353,
  fileFormat: "CSV",
  advertiserIds: ["adv-1"],
};

describe("ttd_submit_report governance contract (effect class)", () => {
  let svc: { createReportSchedule: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    svc = {
      createReportSchedule: vi.fn().mockResolvedValue({ reportScheduleId: "sched-1" }),
    };
    mockResolveSessionServices.mockReturnValue({ ttdReportingService: svc });
  });

  it("dry_run returns a symbolic effect preview, no API call", async () => {
    const result = await submitReportLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(svc.createReportSchedule).not.toHaveBeenCalled();
    expect(result.reportScheduleId).toBeUndefined();
    expect(result.dryRun?.expectedEffect).toEqual({
      effectKind: "report_requested",
      summary: { report_type: "templated" },
    });
    expect(result.dryRun?.validationSource).toBe("symbolic");
    expect(result.dispatchedCapability).toEqual({
      operation: "submit_report",
      canonicalEntityKind: null,
    });
    expect(() => SubmitReportOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectDryRunResultSchema.parse(result.dryRun)).not.toThrow();
  });

  it("dry_run flags a non-positive template id", async () => {
    const result = await submitReportLogic(
      { ...baseInput, reportTemplateId: 0, dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors[0]?.code).toBe("INVALID_TEMPLATE_ID");
  });

  it("dry_run flags a request whose additionalConfig strips the advertiser scope", async () => {
    const result = await submitReportLogic(
      { ...baseInput, additionalConfig: { AdvertiserFilters: [] }, dry_run: true } as any,
      ctx,
      sdk
    );
    expect(result.dryRun?.wouldSucceed).toBe(false);
    expect(result.dryRun?.validationErrors.map((e) => e.code)).toContain(
      "MISSING_ADVERTISER_FILTERS"
    );
  });

  it("execute refuses an unpollable (advertiser-less) report before creating anything", async () => {
    await expect(
      submitReportLogic(
        { ...baseInput, additionalConfig: { AdvertiserFilters: [] } } as any,
        ctx,
        sdk
      )
    ).rejects.toThrow(/at least one advertiser/);
    expect(svc.createReportSchedule).not.toHaveBeenCalled();
  });

  it("execute returns the effect identity + null-kind capability", async () => {
    const result = await submitReportLogic({ ...baseInput } as any, ctx, sdk);
    expect(svc.createReportSchedule).toHaveBeenCalledOnce();
    expect(result.reportScheduleId).toBe("sched-1");
    expect(result.effect).toEqual({
      effectKind: "report_requested",
      summary: { report_type: "templated", report_handle: "sched-1" },
    });
    expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
    expect(() => SubmitReportOutputSchema.parse(result)).not.toThrow();
    expect(() => EffectResultSchema.parse(result.effect)).not.toThrow();
  });

  it("formatter renders a dry-run message without a false success", () => {
    const content = submitReportResponseFormatter({
      timestamp: "2026-06-03T00:00:00.000Z",
      dispatchedCapability: { operation: "submit_report", canonicalEntityKind: null },
      dryRun: {
        wouldSucceed: true,
        validationErrors: [],
        validationSource: "symbolic",
        expectedEffectSource: "symbolic",
        expectedEffect: {
          effectKind: "report_requested",
          summary: { report_type: "templated" },
        },
      },
    } as any);
    expect(content[0].text).toContain(
      "Preview complete. No changes were sent.\nPreviewed: submitting a templated report."
    );
    expect(content[0].text).toContain("Outcome: would succeed.");
    expect(content[0].text).not.toContain("Report submitted:");
  });
});

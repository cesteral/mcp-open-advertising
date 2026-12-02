import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return {
    ...actual,
    downloadFileToBuffer: vi.fn(),
  };
});

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

import { downloadFileToBuffer } from "@cesteral/shared";
import {
  uploadVideoLogic,
  UploadVideoInputSchema,
} from "../../src/mcp-server/tools/definitions/upload-video.tool.js";
import { parseVideoUploadResponse } from "../../src/services/ttd/ttd-service.js";

const mockDownload = vi.mocked(downloadFileToBuffer);
const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

const baseInput = {
  advertiserId: "adv1",
  mediaUrl: "https://x.test/v.mp4",
  creativeName: "Promo",
  clickThroughUrl: "https://x.test/click",
  landingPageUrl: "https://x.test/landing",
};

describe("ttd_upload_video", () => {
  let mockUpload: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockUpload = vi.fn();
    mockResolveSessionServices.mockReturnValue({ ttdService: { uploadVideoCreative: mockUpload } });
  });

  it("downloads the video and creates a hosted video creative", async () => {
    mockDownload.mockResolvedValue({
      buffer: Buffer.from("vid"),
      contentType: "video/mp4",
      filename: "v.mp4",
    } as any);
    mockUpload.mockResolvedValue({ CreativeId: "cr-99" });

    const result = await uploadVideoLogic(baseInput as any, ctx, sdk);

    expect(mockUpload).toHaveBeenCalledOnce();
    const [advertiserId, filename, buffer, creative] = mockUpload.mock.calls[0];
    expect(advertiserId).toBe("adv1");
    expect(filename).toBe("v.mp4");
    expect(buffer).toEqual(Buffer.from("vid"));
    expect(creative).toEqual({
      creativeName: "Promo",
      clickThroughUrl: "https://x.test/click",
      landingPageUrl: "https://x.test/landing",
    });
    expect(result.creativeId).toBe("cr-99");
    expect(result.effect?.effectKind).toBe("asset_uploaded");
    expect(result.effect?.summary.asset_type).toBe("video");
    expect(result.dispatchedCapability).toEqual({ operation: "upload", canonicalEntityKind: null });
  });

  it("dry_run validates without downloading or uploading", async () => {
    const result = await uploadVideoLogic({ ...baseInput, dry_run: true } as any, ctx, sdk);
    expect(mockDownload).not.toHaveBeenCalled();
    expect(mockUpload).not.toHaveBeenCalled();
    expect(result.dryRun?.wouldSucceed).toBe(true);
    expect(result.creativeId).toBeUndefined();
  });

  it("requires the click-through and landing page URLs", () => {
    const { landingPageUrl: _l, ...noLanding } = baseInput;
    const { clickThroughUrl: _c, ...noClick } = baseInput;
    expect(UploadVideoInputSchema.safeParse(noLanding).success).toBe(false);
    expect(UploadVideoInputSchema.safeParse(noClick).success).toBe(false);
  });

  it("adds an extension from the content type when the name has none", async () => {
    mockDownload.mockResolvedValue({
      buffer: Buffer.from("vid"),
      contentType: "video/mp4",
      filename: "download",
    } as any);
    mockUpload.mockResolvedValue({ CreativeId: "cr-1" });
    await uploadVideoLogic(baseInput as any, ctx, sdk);
    expect(mockUpload.mock.calls[0][1]).toBe("download.mp4");
  });

  it("refuses an unrecognised format before any TTD call", async () => {
    mockDownload.mockResolvedValue({
      buffer: Buffer.from("x"),
      contentType: "text/html",
      filename: "page.php",
    } as any);
    await expect(uploadVideoLogic(baseInput as any, ctx, sdk)).rejects.toThrow(/video format/);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it("requires a valid mediaUrl", () => {
    expect(UploadVideoInputSchema.safeParse({ ...baseInput, mediaUrl: "not-a-url" }).success).toBe(
      false
    );
  });
});

describe("parseVideoUploadResponse", () => {
  it("reads the documented fields", () => {
    expect(
      parseVideoUploadResponse({
        VideoUploadUrl: "https://s3.example/upload?sig=abc",
        VideoContentType: "video/mp4",
        VideoUploadAttributes: { VideoCreativeId: "d41" },
      })
    ).toEqual({
      uploadUrl: "https://s3.example/upload?sig=abc",
      contentType: "video/mp4",
      uploadAttributes: { VideoCreativeId: "d41" },
    });
  });

  it("throws when a documented field is missing", () => {
    expect(() => parseVideoUploadResponse({ UploadUrl: "https://s3.example/u" })).toThrow(
      /VideoUploadUrl/
    );
  });
});

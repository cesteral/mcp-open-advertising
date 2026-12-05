import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return {
    ...actual,
    downloadFileToBuffer: vi.fn().mockResolvedValue({
      buffer: Buffer.from("x"),
      contentType: "image/jpeg",
      filename: "f.jpg",
    }),
    pollUntilComplete: vi.fn().mockResolvedValue({
      video_id: "vid-1",
      file_name: "n",
      duration: 10,
    }),
  };
});

import { createSpiedTikTokRateLimiter } from "../helpers/spied-limiter.js";
import {
  uploadImageLogic,
  uploadImageResponseFormatter,
  UploadImageOutputSchema,
} from "../../src/mcp-server/tools/definitions/upload-image.tool.js";
import {
  uploadVideoLogic,
  uploadVideoResponseFormatter,
  UploadVideoOutputSchema,
} from "../../src/mcp-server/tools/definitions/upload-video.tool.js";
import { EffectResultSchema, EffectDryRunResultSchema } from "@cesteral/shared";
import { TikTokService } from "../../src/services/tiktok/tiktok-service.js";
import { createHash } from "node:crypto";

// md5("x") — the mocked downloadFileToBuffer returns Buffer.from("x").
const MD5_OF_X = createHash("md5").update(Buffer.from("x")).digest("hex");

const ctx = { requestId: "r" } as any;
const sdk = { sessionId: "s" } as any;

describe("tiktok uploads governance contract (effect class)", () => {
  let client: {
    quotaClient: string;
    versionedPath: ReturnType<typeof vi.fn>;
    postMultipart: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    client = {
      quotaClient: "0123456789abcdef",
      versionedPath: vi.fn((p: string) => p),
      postMultipart: vi.fn(),
      get: vi.fn().mockResolvedValue({ list: [{ video_id: "vid-1" }] }),
    };
    // A real TikTokService over the fake HTTP client, so the upload calls go
    // through the service methods that draw limiter tokens.
    const limiter = createSpiedTikTokRateLimiter();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    mockResolveSessionServices.mockReturnValue({
      tiktokService: new TikTokService(limiter as any, client as any, logger as any),
      boundAdvertiserId: "1",
    });
  });

  describe("tiktok_upload_image", () => {
    const input = { advertiserId: "1", mediaUrl: "https://x.com/a.jpg" };

    it("dry_run returns a symbolic effect preview, no download or API call", async () => {
      const result = await uploadImageLogic({ ...input, dry_run: true } as any, ctx, sdk);
      expect(client.postMultipart).not.toHaveBeenCalled();
      expect(result.imageId).toBeUndefined();
      expect(result.dryRun?.expectedEffect).toEqual({
        effectKind: "asset_uploaded",
        summary: { asset_type: "image" },
      });
      expect(result.dispatchedCapability).toEqual({
        operation: "upload",
        canonicalEntityKind: null,
      });
      expect(() => UploadImageOutputSchema.parse(result)).not.toThrow();
      expect(() => EffectDryRunResultSchema.parse(result.dryRun)).not.toThrow();
    });

    it("dry_run flags a non-http(s) mediaUrl", async () => {
      const result = await uploadImageLogic(
        { ...input, mediaUrl: "ftp://x.com/a", dry_run: true } as any,
        ctx,
        sdk
      );
      expect(result.dryRun?.wouldSucceed).toBe(false);
      expect(result.dryRun?.validationErrors[0]?.code).toBe("INVALID_MEDIA_URL");
    });

    it("execute returns the effect identity + null-kind capability", async () => {
      client.postMultipart.mockResolvedValueOnce({
        image_id: "img-1",
        image_url: "https://x/p.jpg",
      });
      const result = await uploadImageLogic({ ...input } as any, ctx, sdk);
      expect(client.postMultipart).toHaveBeenCalledOnce();
      expect(result.imageId).toBe("img-1");
      expect(result.effect).toEqual({
        effectKind: "asset_uploaded",
        summary: { asset_type: "image", asset_handle: "img-1" },
      });
      expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
      expect(() => UploadImageOutputSchema.parse(result)).not.toThrow();
      expect(() => EffectResultSchema.parse(result.effect)).not.toThrow();
    });

    // TikTok FileImageAdUpload spec: image_signature (MD5) is required for UPLOAD_BY_FILE.
    it("sends upload_type UPLOAD_BY_FILE with the image's MD5 as image_signature", async () => {
      client.postMultipart.mockResolvedValueOnce({ image_id: "img-1" });
      await uploadImageLogic({ ...input } as any, ctx, sdk);
      const [path, fields, fileField] = client.postMultipart.mock.calls[0];
      expect(path).toBe("file/image/ad/upload/");
      expect(fileField).toBe("image_file");
      expect(fields).toEqual({ upload_type: "UPLOAD_BY_FILE", image_signature: MD5_OF_X });
    });

    it("formatter renders a dry-run message without a false success", () => {
      const content = uploadImageResponseFormatter({
        uploadedAt: "2026-06-03T00:00:00.000Z",
        dispatchedCapability: { operation: "upload", canonicalEntityKind: null },
        dryRun: {
          wouldSucceed: true,
          validationErrors: [],
          validationSource: "symbolic",
          expectedEffectSource: "symbolic",
          expectedEffect: { effectKind: "asset_uploaded", summary: { asset_type: "image" } },
        },
      } as any);
      expect(content[0].text).toContain(
        "Preview complete. No changes were sent.\nPreviewed: uploading an image."
      );
      expect(content[0].text).toContain("Outcome: would succeed.");
      expect(content[0].text).not.toContain("Image uploaded to TikTok");
    });
  });

  describe("tiktok_upload_video", () => {
    const input = { advertiserId: "1", mediaUrl: "https://x.com/a.mp4" };

    it("dry_run returns a symbolic effect preview, no download or API call", async () => {
      const result = await uploadVideoLogic({ ...input, dry_run: true } as any, ctx, sdk);
      expect(client.postMultipart).not.toHaveBeenCalled();
      expect(result.videoId).toBeUndefined();
      expect(result.dryRun?.expectedEffect).toEqual({
        effectKind: "asset_uploaded",
        summary: { asset_type: "video" },
      });
      expect(result.dispatchedCapability).toEqual({
        operation: "upload",
        canonicalEntityKind: null,
      });
      expect(() => UploadVideoOutputSchema.parse(result)).not.toThrow();
      expect(() => EffectDryRunResultSchema.parse(result.dryRun)).not.toThrow();
    });

    it("execute returns the effect identity + null-kind capability", async () => {
      client.postMultipart.mockResolvedValueOnce([{ video_id: "vid-1" }]);
      const result = await uploadVideoLogic({ ...input } as any, ctx, sdk);
      expect(client.postMultipart).toHaveBeenCalledOnce();
      expect(result.videoId).toBe("vid-1");
      expect(result.effect).toEqual({
        effectKind: "asset_uploaded",
        summary: { asset_type: "video", asset_handle: "vid-1" },
      });
      expect(result.dispatchedCapability.canonicalEntityKind).toBeNull();
      expect(() => UploadVideoOutputSchema.parse(result)).not.toThrow();
      expect(() => EffectResultSchema.parse(result.effect)).not.toThrow();
    });

    // TikTok AdUploadBody spec: video_signature (MD5) is required for UPLOAD_BY_FILE and the
    // name field is file_name (no video_name request field exists).
    it("sends video_signature (MD5) and the name as file_name", async () => {
      client.postMultipart.mockResolvedValueOnce([{ video_id: "vid-1" }]);
      await uploadVideoLogic({ ...input, videoName: "Spring Promo" } as any, ctx, sdk);
      const [path, fields, fileField] = client.postMultipart.mock.calls[0];
      expect(path).toBe("file/video/ad/upload/");
      expect(fileField).toBe("video_file");
      expect(fields).toEqual({
        upload_type: "UPLOAD_BY_FILE",
        video_signature: MD5_OF_X,
        file_name: "Spring Promo",
      });
      expect(fields).not.toHaveProperty("video_name");
    });

    it("formatter renders a dry-run message without a false success", () => {
      const content = uploadVideoResponseFormatter({
        uploadedAt: "2026-06-03T00:00:00.000Z",
        dispatchedCapability: { operation: "upload", canonicalEntityKind: null },
        dryRun: {
          wouldSucceed: true,
          validationErrors: [],
          validationSource: "symbolic",
          expectedEffectSource: "symbolic",
          expectedEffect: { effectKind: "asset_uploaded", summary: { asset_type: "video" } },
        },
      } as any);
      expect(content[0].text).toContain(
        "Preview complete. No changes were sent.\nPreviewed: uploading a video."
      );
      expect(content[0].text).toContain("Outcome: would succeed.");
      expect(content[0].text).not.toContain("Video uploaded to TikTok");
    });
  });
});

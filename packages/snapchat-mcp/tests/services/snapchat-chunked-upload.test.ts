import { afterEach, describe, expect, it, vi } from "vitest";
import { SnapchatHttpClient } from "../../src/services/snapchat/snapchat-http-client.js";
import {
  SnapchatService,
  SNAPCHAT_UPLOAD_CHUNK_BYTES,
} from "../../src/services/snapchat/snapchat-service.js";

// basis: Snap "Upload Large Media (Chunked)" (developers.snap.com/marketing-api/
// Ads-API/media): multipart-upload-v2 INIT { file_name, file_size,
// number_of_parts } → { upload_id, add_path, finalize_path }; ADD { upload_id,
// file, part_number }; FINALIZE { upload_id }; both paths are appended to the
// API host.
const HOST = "https://adsapi.snapchat.com";
const ADD = "/us/v1/media/m1/multipart-upload-v2?action=ADD";
const FINALIZE = "/v1/media/m1/multipart-upload-v2?action=FINALIZE";

function setup(initResponse: Record<string, unknown>) {
  const calls: Array<{ url: string; body: string; bytes: number }> = [];
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const body = init!.body as Buffer;
    calls.push({ url: String(url), body: body.subarray(0, 600).toString(), bytes: body.length });
    const json = String(url).endsWith("action=INIT") ? initResponse : {};
    return new Response(JSON.stringify({ request_status: "SUCCESS", ...json }), { status: 200 });
  });
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;
  const auth = { getAccessToken: async () => "t", quotaPrincipal: "u" } as any;
  const limiter = { consume: vi.fn(async () => {}) };
  const client = new SnapchatHttpClient(auth, HOST, logger);
  const service = new SnapchatService(client, "org", "acct", limiter as any);
  return { calls, limiter, service };
}

const file = (size: number) => ({
  buffer: Buffer.alloc(size),
  filename: "big.mp4",
  contentType: "video/mp4",
});

afterEach(() => vi.unstubAllGlobals());

describe("Snapchat chunked upload", () => {
  it("sends INIT, one ADD per chunk, then FINALIZE above 32MB", async () => {
    const { calls, limiter, service } = setup({
      upload_id: "up1",
      add_path: ADD,
      finalize_path: FINALIZE,
    });

    await service.uploadMediaFile("m1", file(SNAPCHAT_UPLOAD_CHUNK_BYTES + 1000));

    expect(calls.map((c) => c.url)).toEqual([
      `${HOST}/v1/media/m1/multipart-upload-v2?action=INIT`,
      `${HOST}${ADD}`,
      `${HOST}${ADD}`,
      `${HOST}${FINALIZE}`,
    ]);
    const [init, first, second, finalize] = calls;
    expect(init!.body).toContain('name="file_name"\r\n\r\nbig.mp4\r\n');
    expect(init!.body).toContain(`name="file_size"\r\n\r\n${SNAPCHAT_UPLOAD_CHUNK_BYTES + 1000}`);
    expect(init!.body).toContain('name="number_of_parts"\r\n\r\n2\r\n');
    expect(first!.body).toContain('name="upload_id"\r\n\r\nup1\r\n');
    expect(first!.body).toContain('name="part_number"\r\n\r\n1\r\n');
    expect(first!.body).toContain('name="file"; filename="big.mp4"');
    expect(first!.bytes).toBeGreaterThan(SNAPCHAT_UPLOAD_CHUNK_BYTES);
    expect(second!.body).toContain('name="part_number"\r\n\r\n2\r\n');
    expect(second!.bytes).toBeLessThan(2000);
    expect(finalize!.body).toContain('name="upload_id"\r\n\r\nup1\r\n');
    expect(finalize!.body).not.toContain('name="file"');
    expect(limiter.consume).toHaveBeenCalledTimes(4);
  });

  it("refuses an INIT response whose paths are not paths", async () => {
    const { calls, service } = setup({
      upload_id: "up1",
      add_path: "@elsewhere.example/add",
      finalize_path: FINALIZE,
    });
    await expect(
      service.uploadMediaFile("m1", file(SNAPCHAT_UPLOAD_CHUNK_BYTES + 1))
    ).rejects.toThrow(/add_path/);
    expect(calls).toHaveLength(1);
  });
});

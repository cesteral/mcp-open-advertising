import { describe, it, expect, vi, beforeEach } from "vitest";
import pino from "pino";

vi.mock("@cesteral/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cesteral/shared")>();
  return { ...actual, fetchWithTimeout: vi.fn() };
});

import { fetchWithTimeout } from "@cesteral/shared";
import { AmazonDspHttpClient } from "../../src/services/amazon-dsp/amazon-dsp-http-client.js";
import { AmazonDspV1Service } from "../../src/services/amazon-dsp/amazon-dsp-v1-service.js";

const mockFetch = vi.mocked(fetchWithTimeout);
const answer = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Retry-After": "0" } });
const logger = pino({ level: "silent" });

describe("Amazon DSP POST reads are re-sent after a 5xx (readOnly)", () => {
  const client = () =>
    new AmazonDspHttpClient(
      { getAccessToken: async () => "t", validate: () => undefined, clientId: "c" } as never,
      "profile_1",
      "https://advertising-api.amazon.com",
      logger
    );
  beforeEach(() => mockFetch.mockReset());

  it("re-sends retrieve/commitments (a POST read) after a 503", async () => {
    mockFetch
      .mockResolvedValueOnce(answer(503, { message: "unavailable" }))
      .mockResolvedValueOnce(answer(200, { success: [], error: [] }));

    await new AmazonDspV1Service(client(), logger).retrieveCommitments({ commitmentIds: ["c1"] });

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("does not re-send a create POST after the same 503", async () => {
    mockFetch.mockResolvedValue(answer(503, { message: "unavailable" }));

    await expect(client().post("/adsApi/v1/create/commitments/dsp", {})).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

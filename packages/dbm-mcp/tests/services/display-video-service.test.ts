import { describe, it, expect, vi } from "vitest";
import { JsonRpcErrorCode } from "@cesteral/shared";
import { DisplayVideoService } from "../../src/services/display-video/DisplayVideoService.js";
import { AccountListingError } from "../../src/utils/errors/bid-manager-errors.js";

const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } as any;

function serviceWith(client: Record<string, unknown>, rateLimiter?: { consume: any }) {
  return new DisplayVideoService(logger, client as any, rateLimiter as any);
}

/** A gaxios-shaped error, as googleapis throws it. */
function gaxiosError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status, response: { status } });
}

describe("DisplayVideoService.listPartners", () => {
  it("flattens partners to id, name, status and currency, and passes the page cursor", async () => {
    const list = vi.fn().mockResolvedValue({
      data: {
        partners: [
          {
            partnerId: "123456789",
            displayName: "Example Partner",
            entityStatus: "ENTITY_STATUS_ACTIVE",
            generalConfig: { currencyCode: "XTS", timeZone: "Etc/UTC" },
          },
          { displayName: "no id, skipped" },
        ],
        nextPageToken: "next-1",
      },
    });
    const consume = vi.fn().mockResolvedValue(undefined);
    const service = serviceWith({ partners: { list } }, { consume });

    const page = await service.listPartners({ pageSize: 50, pageToken: "prev" });

    expect(list).toHaveBeenCalledWith({ pageSize: 50, pageToken: "prev" });
    expect(consume).toHaveBeenCalledWith("bidmanager:displayvideo");
    expect(page).toEqual({
      items: [
        {
          partnerId: "123456789",
          displayName: "Example Partner",
          entityStatus: "ENTITY_STATUS_ACTIVE",
          currencyCode: "XTS",
        },
      ],
      nextPageToken: "next-1",
    });
  });

  it("returns no cursor on the last page", async () => {
    const service = serviceWith({ partners: { list: vi.fn().mockResolvedValue({ data: {} }) } });
    expect(await service.listPartners()).toEqual({ items: [], nextPageToken: undefined });
  });
});

describe("DisplayVideoService.listAdvertisers", () => {
  it("lists a partner's advertisers with their currency", async () => {
    const list = vi.fn().mockResolvedValue({
      data: {
        advertisers: [
          {
            advertiserId: "987654321",
            partnerId: "123456789",
            displayName: "Example Advertiser",
            entityStatus: "ENTITY_STATUS_PAUSED",
            generalConfig: { currencyCode: "XTS", domainUrl: "https://example.com" },
          },
        ],
      },
    });
    const service = serviceWith({ advertisers: { list } });

    const page = await service.listAdvertisers("123456789");

    expect(list).toHaveBeenCalledWith({
      partnerId: "123456789",
      pageSize: undefined,
      pageToken: undefined,
    });
    expect(page.items).toEqual([
      {
        advertiserId: "987654321",
        partnerId: "123456789",
        displayName: "Example Advertiser",
        entityStatus: "ENTITY_STATUS_PAUSED",
        currencyCode: "XTS",
      },
    ]);
  });

  it("falls back to the requested partner when DV360 omits partnerId", async () => {
    const list = vi.fn().mockResolvedValue({ data: { advertisers: [{ advertiserId: "1" }] } });
    const page = await serviceWith({ advertisers: { list } }).listAdvertisers("123456789");
    expect(page.items[0]?.partnerId).toBe("123456789");
  });

  it("tells the caller to re-authorize when the token lacks the display-video scope", async () => {
    const list = vi
      .fn()
      .mockRejectedValue(gaxiosError(403, "Request had insufficient authentication scopes."));
    const error = await serviceWith({ advertisers: { list } })
      .listAdvertisers("123456789")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AccountListingError);
    expect((error as AccountListingError).code).toBe(JsonRpcErrorCode.Forbidden);
    expect((error as AccountListingError).message).toContain(
      "https://www.googleapis.com/auth/display-video"
    );
    expect((error as AccountListingError).data).toMatchObject({
      httpStatus: 403,
      nextAction: expect.stringContaining("re-authorize"),
    });
  });

  it("maps another upstream failure by its HTTP status, without a scope hint", async () => {
    const list = vi.fn().mockRejectedValue(gaxiosError(404, "Partner not found."));
    const error = (await serviceWith({ advertisers: { list } })
      .listAdvertisers("123456789")
      .catch((e: unknown) => e)) as AccountListingError;

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toEqual({ httpStatus: 404 });
  });

  it("lets a local rate-limit refusal through unwrapped", async () => {
    const refusal = new Error("rate limited");
    const list = vi.fn();
    const service = serviceWith(
      { advertisers: { list } },
      { consume: vi.fn().mockRejectedValue(refusal) }
    );

    await expect(service.listAdvertisers("123456789")).rejects.toBe(refusal);
    expect(list).not.toHaveBeenCalled();
  });
});

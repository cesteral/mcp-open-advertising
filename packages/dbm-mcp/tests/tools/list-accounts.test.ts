import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

import { isAccountFreeTool } from "@cesteral/shared";
import {
  ListPartnersInputSchema,
  listPartnersLogic,
  listPartnersResponseFormatter,
} from "../../src/mcp-server/tools/definitions/list-partners.tool.js";
import {
  ListAdvertisersInputSchema,
  listAdvertisersLogic,
  listAdvertisersResponseFormatter,
} from "../../src/mcp-server/tools/definitions/list-advertisers.tool.js";

const context = { requestId: "req-1", timestamp: new Date().toISOString() } as any;

const displayVideoService = {
  listPartners: vi.fn(),
  listAdvertisers: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  mockResolveSessionServices.mockReturnValue({ displayVideoService });
});

describe("dbm_list_partners", () => {
  it("returns a page of partners with a pageToken cursor", async () => {
    displayVideoService.listPartners.mockResolvedValue({
      items: [{ partnerId: "123456789", displayName: "Example Partner", currencyCode: "XTS" }],
      nextPageToken: "next-1",
    });

    const result = await listPartnersLogic(
      ListPartnersInputSchema.parse({ pageSize: 10 }),
      context
    );

    expect(displayVideoService.listPartners).toHaveBeenCalledWith({
      pageSize: 10,
      pageToken: undefined,
    });
    expect(result.partners).toHaveLength(1);
    expect(result.count).toBe(1);
    expect(result.pagination).toEqual({
      nextCursor: "next-1",
      hasMore: true,
      pageSize: 1,
      nextPageInputKey: "pageToken",
    });
    const text = listPartnersResponseFormatter(result)[0]!.text;
    expect(text).toContain("partnerId 123456789 — Example Partner, XTS");
    expect(text).toContain('Call again with pageToken: "next-1"');
  });

  it("rejects a page size DV360 does not accept", () => {
    expect(ListPartnersInputSchema.safeParse({ pageSize: 201 }).success).toBe(false);
  });
});

describe("dbm_list_advertisers", () => {
  it("lists the partner's advertisers, ending pagination on the last page", async () => {
    displayVideoService.listAdvertisers.mockResolvedValue({
      items: [
        {
          advertiserId: "987654321",
          partnerId: "123456789",
          displayName: "Example Advertiser",
          entityStatus: "ENTITY_STATUS_ACTIVE",
          currencyCode: "XTS",
        },
      ],
    });

    const result = await listAdvertisersLogic(
      ListAdvertisersInputSchema.parse({ partnerId: "123456789", pageToken: "prev" }),
      context
    );

    expect(displayVideoService.listAdvertisers).toHaveBeenCalledWith("123456789", {
      pageSize: undefined,
      pageToken: "prev",
    });
    expect(result.partnerId).toBe("123456789");
    expect(result.pagination.hasMore).toBe(false);
    expect(result.pagination.nextCursor).toBeNull();
    expect(listAdvertisersResponseFormatter(result)[0]!.text).toContain(
      "advertiserId 987654321 — Example Advertiser (ENTITY_STATUS_ACTIVE), XTS"
    );
  });

  it("requires a numeric partnerId", () => {
    expect(ListAdvertisersInputSchema.safeParse({}).success).toBe(false);
    expect(ListAdvertisersInputSchema.safeParse({ partnerId: "partners/1" }).success).toBe(false);
  });
});

describe("account listing is exempt from the account allowlist", () => {
  it("names both dbm listing tools account-free", () => {
    expect(isAccountFreeTool("dbm_list_partners")).toBe(true);
    expect(isAccountFreeTool("dbm_list_advertisers")).toBe(true);
    expect(isAccountFreeTool("dbm_get_campaign_delivery")).toBe(false);
  });
});

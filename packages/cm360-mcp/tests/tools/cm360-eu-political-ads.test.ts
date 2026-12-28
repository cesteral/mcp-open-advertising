// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * A campaign create without `euPoliticalAdsDeclaration` is warned about and
 * never refused: Google's v5 release notes require the field, its `Campaign`
 * resource calls it optional (see tools/utils/eu-political-ads.ts).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const { service } = vi.hoisted(() => ({
  service: { quotaUser: "user", createEntity: vi.fn(), bulkCreateEntities: vi.fn() },
}));
vi.mock("../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: vi.fn(() => ({ cm360Service: service })),
}));

import {
  CreateEntityInputSchema,
  createEntityLogic,
  createEntityResponseFormatter,
} from "../../src/mcp-server/tools/definitions/create-entity.tool.js";
import {
  BulkCreateEntitiesInputSchema,
  bulkCreateEntitiesLogic,
  bulkCreateEntitiesResponseFormatter,
} from "../../src/mcp-server/tools/definitions/bulk-create-entities.tool.js";
import { validateEntityLogic } from "../../src/mcp-server/tools/definitions/validate-entity.tool.js";

const ctx = { requestId: "r" } as any;
const FIELD = "euPoliticalAdsDeclaration";
const campaign = {
  name: "Campaign",
  advertiserId: "789012",
  startDate: "2027-01-15",
  endDate: "2027-03-31",
};
const VALUES = ["CONTAINS_EU_POLITICAL_ADS", "DOES_NOT_CONTAIN_EU_POLITICAL_ADS"];

const createInput = (data: Record<string, unknown>, entityType = "campaign", dry_run = true) =>
  CreateEntityInputSchema.parse({ profileId: "123456", entityType, data, dry_run });
const bulkInput = (items: Record<string, unknown>[], entityType = "campaign") =>
  BulkCreateEntitiesInputSchema.parse({ profileId: "123456", entityType, items, dry_run: true });

beforeEach(() => vi.clearAllMocks());

describe("campaign create without euPoliticalAdsDeclaration", () => {
  it("create dry run: warns in the text and still would succeed", async () => {
    const input = createInput(campaign);
    const result = await createEntityLogic(input, ctx);
    expect(result.dryRun).toMatchObject({ wouldSucceed: true, validationErrors: [] });
    const text = createEntityResponseFormatter(result, input)[0]!.text;
    expect(text).toContain("would succeed");
    expect(text).toContain(`Warning: \`${FIELD}\` is not set to one`);
    // Text only: a consumer of the structured result sees no new entry.
    expect(JSON.stringify(result)).not.toContain(FIELD);
  });

  it("warns about a value that is not a declaration, such as the example's placeholder", async () => {
    const input = createInput({ ...campaign, [FIELD]: "EU_POLITICAL_ADS_DECLARATION" });
    const result = await createEntityLogic(input, ctx);
    expect(result.dryRun?.wouldSucceed).toBe(true);
    expect(createEntityResponseFormatter(result, input)[0]!.text).toContain("Warning");
  });

  it("bulk create dry run: names the items it applies to", async () => {
    const input = bulkInput([campaign, { ...campaign, [FIELD]: VALUES[0] }, campaign]);
    const result = await bulkCreateEntitiesLogic(input, ctx);
    expect(result.dryRun).toMatchObject({ wouldSucceed: true, validationErrors: [] });
    expect(bulkCreateEntitiesResponseFormatter(result, input)[0]!.text).toContain(
      `Warning (items 0, 2): \`${FIELD}\` is not set to one`
    );
  });

  it("validate_entity: a warning, and the payload stays valid", async () => {
    const result = await validateEntityLogic(
      { entityType: "campaign", mode: "create", data: campaign },
      ctx
    );
    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([
      expect.objectContaining({ field: FIELD, code: "missing", severity: "warning" }),
    ]);
  });

  it("the real create sends the payload unchanged, with no value filled in", async () => {
    service.createEntity.mockResolvedValue({ id: "1", ...campaign });
    await createEntityLogic(createInput(campaign, "campaign", false), ctx);
    expect(service.createEntity.mock.calls[0]![2]).toEqual(campaign);
  });
});

describe("no warning", () => {
  it.each(VALUES)("when the campaign declares %s", async (value) => {
    const data = { ...campaign, [FIELD]: value };
    const input = createInput(data);
    const result = await createEntityLogic(input, ctx);
    expect(createEntityResponseFormatter(result, input)[0]!.text).not.toContain("Warning");
    const validated = await validateEntityLogic(
      { entityType: "campaign", mode: "create", data },
      ctx
    );
    expect(validated.issues).toEqual([]);
  });

  it("for another entity type, or an update", async () => {
    const input = createInput({ name: "Placement", campaignId: "1" }, "placement");
    const result = await createEntityLogic(input, ctx);
    expect(createEntityResponseFormatter(result, input)[0]!.text).not.toContain("Warning");
    const validated = await validateEntityLogic(
      { entityType: "campaign", mode: "update", data: { id: "1", name: "Renamed" } },
      ctx
    );
    expect(validated.issues).toEqual([]);
  });
});

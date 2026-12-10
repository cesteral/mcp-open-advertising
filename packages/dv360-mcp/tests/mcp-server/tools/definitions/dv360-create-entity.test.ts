import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";

// ── Hoisted mocks ──────────────────────────────────────────────────────
const { mockResolveSessionServices } = vi.hoisted(() => ({
  mockResolveSessionServices: vi.fn(),
}));

vi.mock("../../../../src/mcp-server/tools/utils/resolve-session.js", () => ({
  resolveSessionServices: mockResolveSessionServices,
}));

vi.mock("../../../../src/mcp-server/tools/utils/entity-mapping-dynamic.js", () => ({
  getSupportedEntityTypesDynamic: vi
    .fn()
    .mockReturnValue([
      "adGroup",
      "adGroupAd",
      "advertiser",
      "campaign",
      "creative",
      "customBiddingAlgorithm",
      "insertionOrder",
      "inventorySource",
      "inventorySourceGroup",
      "lineItem",
      "locationList",
      "partner",
    ]),
  getEntityConfigDynamic: vi.fn().mockReturnValue({
    parentIds: ["advertiserId"],
    filterParamIds: [],
    queryParamIds: [],
    supportsFilter: true,
    supportsCreate: true,
    supportsUpdate: true,
    supportsDelete: true,
    apiPath: "/advertisers/{advertiserId}/campaigns",
    relationships: [
      {
        parentEntityType: "advertiser",
        parentFieldName: "advertiserId",
        required: true,
        description: "Campaign must belong to an advertiser",
      },
    ],
  }),
  generateRelationshipDescription: vi.fn().mockReturnValue("campaign requires advertiserId"),
  validateEntityRelationships: vi.fn().mockReturnValue([]),
  getEntityHierarchyPath: vi.fn().mockReturnValue(["advertiser", "campaign"]),
  getEntitySchemaForOperation: vi.fn().mockReturnValue(z.record(z.string(), z.any())),
  getRequiredFieldsFromSchema: vi.fn().mockReturnValue(["displayName", "entityStatus"]),
}));

vi.mock("../../../../src/mcp-server/tools/utils/entity-id-extraction.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../../../src/mcp-server/tools/utils/entity-id-extraction.js")
  >("../../../../src/mcp-server/tools/utils/entity-id-extraction.js");
  return {
    ...actual,
    extractParentIds: vi.fn().mockImplementation((input: Record<string, unknown>) => {
      const ids: Record<string, string> = {};
      for (const key of [
        "partnerId",
        "advertiserId",
        "campaignId",
        "insertionOrderId",
        "lineItemId",
        "adGroupId",
      ]) {
        if (input[key] && typeof input[key] === "string") {
          ids[key] = input[key] as string;
        }
      }
      return ids;
    }),
    extractEntityIds: vi.fn(),
  };
});

vi.mock("../../../../src/mcp-server/tools/utils/parent-id-validation.js", () => ({
  addIdValidationIssues: vi.fn(),
  mergeIdsIntoData: vi
    .fn()
    .mockImplementation(
      (_entityType: string, data: Record<string, unknown>, input: Record<string, unknown>) => {
        const merged = { ...data };
        for (const key of ["partnerId", "advertiserId", "campaignId", "insertionOrderId"]) {
          if (input[key]) {
            merged[key] = input[key];
          }
        }
        return merged;
      }
    ),
}));

vi.mock("../../../../src/mcp-server/tools/utils/simplified-schemas.js", () => ({
  createSimplifiedCreateEntityInputSchema: vi.fn().mockReturnValue(
    z.object({
      entityType: z.enum([
        "adGroup",
        "adGroupAd",
        "advertiser",
        "campaign",
        "creative",
        "customBiddingAlgorithm",
        "insertionOrder",
        "inventorySource",
        "inventorySourceGroup",
        "lineItem",
        "locationList",
        "partner",
      ]),
      partnerId: z.string().optional(),
      advertiserId: z.string().optional(),
      campaignId: z.string().optional(),
      insertionOrderId: z.string().optional(),
      lineItemId: z.string().optional(),
      data: z.record(z.string(), z.any()),
    })
  ),
}));

// ── Import AFTER mocks ─────────────────────────────────────────────────
import {
  createEntityLogic,
  createEntityResponseFormatter,
  CreateEntityInputSchema,
} from "../../../../src/mcp-server/tools/definitions/create-entity.tool.js";

// ── Helpers ─────────────────────────────────────────────────────────────
function createMockContext() {
  return {
    requestId: "req-789",
    timestamp: new Date().toISOString(),
    operation: "test",
  } as any;
}

function createMockSdkContext(sessionId = "session-123") {
  return { sessionId } as any;
}

// ── Tests ───────────────────────────────────────────────────────────────
describe("dv360_create_entity", () => {
  let mockDv360Service: {
    createEntity: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();

    mockDv360Service = {
      createEntity: vi.fn().mockResolvedValue({
        displayName: "New Campaign",
        entityStatus: "ENTITY_STATUS_ACTIVE",
        campaignId: "camp-new-1",
        advertiserId: "adv-1",
      }),
    };

    mockResolveSessionServices.mockReturnValue({
      dv360Service: mockDv360Service,
    });
  });

  describe("createEntityLogic", () => {
    it("creates an entity and returns it", async () => {
      const result = await createEntityLogic(
        {
          entityType: "campaign",
          advertiserId: "adv-1",
          data: {
            displayName: "New Campaign",
            entityStatus: "ENTITY_STATUS_ACTIVE",
            advertiserId: "adv-1",
          },
        } as any,
        createMockContext(),
        createMockSdkContext()
      );

      expect(result.entity).toEqual({
        displayName: "New Campaign",
        entityStatus: "ENTITY_STATUS_ACTIVE",
        campaignId: "camp-new-1",
        advertiserId: "adv-1",
      });
      expect(result.timestamp).toBeDefined();
    });

    it("passes data payload to the service", async () => {
      const inputData = {
        displayName: "Test Campaign",
        entityStatus: "ENTITY_STATUS_DRAFT",
        advertiserId: "adv-1",
      };

      await createEntityLogic(
        {
          entityType: "campaign",
          advertiserId: "adv-1",
          data: inputData,
        } as any,
        createMockContext(),
        createMockSdkContext()
      );

      expect(mockDv360Service.createEntity).toHaveBeenCalledWith(
        "campaign",
        expect.objectContaining({ advertiserId: "adv-1" }),
        expect.objectContaining({ displayName: "Test Campaign" }),
        expect.any(Object),
        expect.any(Function) // onDispatch
      );
    });

    it("throws when session services cannot be resolved", async () => {
      mockResolveSessionServices.mockImplementation(() => {
        throw new Error("No session found for sessionId: gone");
      });

      await expect(
        createEntityLogic(
          {
            entityType: "campaign",
            advertiserId: "adv-1",
            data: { displayName: "X", advertiserId: "adv-1" },
          } as any,
          createMockContext(),
          createMockSdkContext("gone")
        )
      ).rejects.toThrow("No session found");
    });

    it("rejects insertion order creates without optimizationObjective (API v4 requirement)", async () => {
      await expect(
        createEntityLogic(
          {
            entityType: "insertionOrder",
            advertiserId: "adv-1",
            campaignId: "camp-1",
            data: { displayName: "IO", entityStatus: "ENTITY_STATUS_DRAFT" },
          } as any,
          createMockContext(),
          createMockSdkContext()
        )
      ).rejects.toThrow(/optimizationObjective/);

      expect(mockDv360Service.createEntity).not.toHaveBeenCalled();
    });

    describe("containsEuPoliticalAds on line item create", () => {
      const lineItemInput = (data: Record<string, unknown> = {}) => ({
        entityType: "lineItem",
        advertiserId: "adv-1",
        insertionOrderId: "io-1",
        data: { displayName: "LI", entityStatus: "ENTITY_STATUS_DRAFT", ...data },
      });
      const advertiserDeclares = (value: string | undefined) => {
        (mockDv360Service as any).getEntity = vi
          .fn()
          .mockImplementation(async (entityType: string) =>
            entityType === "advertiser"
              ? { advertiserId: "adv-1", ...(value ? { containsEuPoliticalAds: value } : {}) }
              : {}
          );
      };
      const advertiserReads = () =>
        ((mockDv360Service as any).getEntity as ReturnType<typeof vi.fn>).mock.calls.filter(
          (c) => c[0] === "advertiser"
        );

      it("requires the field when the advertiser does not declare DOES_NOT_CONTAIN", async () => {
        for (const advertiserValue of [undefined, "CONTAINS_EU_POLITICAL_ADVERTISING"]) {
          advertiserDeclares(advertiserValue);
          await expect(
            createEntityLogic(lineItemInput() as any, createMockContext(), createMockSdkContext())
          ).rejects.toThrow(/containsEuPoliticalAds.*advertiser/s);
          expect(mockDv360Service.createEntity).not.toHaveBeenCalled();
        }
      });

      it("reports the missing field as a failed dry run when the advertiser does not supply it", async () => {
        advertiserDeclares(undefined);
        const result = await createEntityLogic(
          { ...lineItemInput(), dry_run: true } as any,
          createMockContext(),
          createMockSdkContext()
        );
        expect(result.dryRun?.wouldSucceed).toBe(false);
        expect(result.dryRun?.validationErrors.map((e) => e.code)).toContain(
          "EU_POLITICAL_ADS_REQUIRED"
        );
        expect(mockDv360Service.createEntity).not.toHaveBeenCalled();
      });

      it("lets the line item omit the field when the advertiser declares DOES_NOT_CONTAIN", async () => {
        advertiserDeclares("DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING");
        mockDv360Service.createEntity.mockResolvedValueOnce({ lineItemId: "li-new" });
        await createEntityLogic(
          lineItemInput() as any,
          createMockContext(),
          createMockSdkContext()
        );
        expect(mockDv360Service.createEntity).toHaveBeenCalledOnce();
        const dry = await createEntityLogic(
          { ...lineItemInput(), dry_run: true } as any,
          createMockContext(),
          createMockSdkContext()
        );
        expect(dry.dryRun?.validationErrors.map((e) => e.code)).not.toContain(
          "EU_POLITICAL_ADS_REQUIRED"
        );
      });

      it("does not read the advertiser when the line item sets the field itself", async () => {
        advertiserDeclares(undefined);
        mockDv360Service.createEntity.mockResolvedValueOnce({ lineItemId: "li-new" });
        await createEntityLogic(
          lineItemInput({
            containsEuPoliticalAds: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
          }) as any,
          createMockContext(),
          createMockSdkContext()
        );
        expect(mockDv360Service.createEntity).toHaveBeenCalledOnce();
        expect(advertiserReads()).toHaveLength(0);
      });
    });

    it("accepts insertion order creates with optimizationObjective", async () => {
      mockDv360Service.createEntity.mockResolvedValueOnce({
        displayName: "IO",
        entityStatus: "ENTITY_STATUS_DRAFT",
        insertionOrderId: "io-new-1",
        advertiserId: "adv-1",
      });

      const result = await createEntityLogic(
        {
          entityType: "insertionOrder",
          advertiserId: "adv-1",
          campaignId: "camp-1",
          data: {
            displayName: "IO",
            entityStatus: "ENTITY_STATUS_DRAFT",
            optimizationObjective: "NO_OBJECTIVE",
          },
        } as any,
        createMockContext(),
        createMockSdkContext()
      );

      expect(mockDv360Service.createEntity).toHaveBeenCalledOnce();
      expect(result.entity.insertionOrderId).toBe("io-new-1");
    });

    it("propagates service errors", async () => {
      mockDv360Service.createEntity.mockRejectedValueOnce(new Error("API quota exceeded"));

      await expect(
        createEntityLogic(
          {
            entityType: "campaign",
            advertiserId: "adv-1",
            data: { displayName: "X", advertiserId: "adv-1" },
          } as any,
          createMockContext(),
          createMockSdkContext()
        )
      ).rejects.toThrow("API quota exceeded");
    });
  });

  describe("createEntityResponseFormatter", () => {
    it("includes the created entity in the response", () => {
      const result = createEntityResponseFormatter({
        entity: {
          displayName: "New Campaign",
          campaignId: "camp-1",
        },
        timestamp: "2025-01-01T00:00:00.000Z",
        dispatchedCapability: { operation: "create", canonicalEntityKind: "campaign" },
      });

      expect(result).toHaveLength(1);
      expect(result[0].type).toBe("text");
      expect(result[0].text).toContain("Entity created successfully");
      expect(result[0].text).toContain('"displayName": "New Campaign"');
    });

    it("includes the timestamp", () => {
      const result = createEntityResponseFormatter({
        entity: { displayName: "X" },
        timestamp: "2025-03-15T08:30:00.000Z",
        dispatchedCapability: { operation: "create", canonicalEntityKind: "campaign" },
      });

      expect(result[0].text).toContain("2025-03-15T08:30:00.000Z");
    });
  });

  describe("CreateEntityInputSchema", () => {
    it("accepts valid input with entityType, advertiserId, and data", () => {
      const parsed = CreateEntityInputSchema.safeParse({
        entityType: "campaign",
        advertiserId: "adv-1",
        data: { displayName: "Test" },
      });

      expect(parsed.success).toBe(true);
    });

    it("rejects unknown entity types", () => {
      const parsed = CreateEntityInputSchema.safeParse({
        entityType: "badType",
        advertiserId: "adv-1",
        data: { displayName: "Test" },
      });

      expect(parsed.success).toBe(false);
    });

    it("requires the data field", () => {
      const parsed = CreateEntityInputSchema.safeParse({
        entityType: "campaign",
        advertiserId: "adv-1",
      });

      expect(parsed.success).toBe(false);
    });

    it("accepts optional parent IDs", () => {
      const parsed = CreateEntityInputSchema.safeParse({
        entityType: "insertionOrder",
        advertiserId: "adv-1",
        campaignId: "camp-1",
        data: { displayName: "IO" },
      });

      expect(parsed.success).toBe(true);
    });
  });

  describe("governance contract", () => {
    it("dry_run returns a symbolic post-state and does not create", async () => {
      const result = await createEntityLogic(
        {
          entityType: "campaign",
          advertiserId: "adv-1",
          data: { displayName: "New Campaign", entityStatus: "ENTITY_STATUS_PAUSED" },
          dry_run: true,
        } as any,
        createMockContext(),
        createMockSdkContext()
      );

      expect(mockDv360Service.createEntity).not.toHaveBeenCalled();
      expect(result.dryRun?.expectedPostState?.status.canonical).toBe("paused");
      // Create has no entity ID yet — empty-string placeholder.
      expect(result.dryRun?.expectedPostState?.platformEntityId).toBe("");
      expect(result.dispatchedCapability).toEqual({
        operation: "create",
        canonicalEntityKind: "campaign",
      });
    });

    it("execute normalizes the created entity into the after snapshot (no before)", async () => {
      mockDv360Service.createEntity.mockResolvedValue({
        displayName: "New Campaign",
        entityStatus: "ENTITY_STATUS_PAUSED",
        campaignId: "camp-new-1",
        advertiserId: "adv-1",
      });

      const result = await createEntityLogic(
        {
          entityType: "campaign",
          advertiserId: "adv-1",
          data: { displayName: "New Campaign", entityStatus: "ENTITY_STATUS_PAUSED" },
        } as any,
        createMockContext(),
        createMockSdkContext()
      );

      expect(mockDv360Service.createEntity).toHaveBeenCalledOnce();
      expect(result.after?.status.canonical).toBe("paused");
      expect(result.after?.platformEntityId).toBe("camp-new-1");
      expect((result as any).before).toBeUndefined();
    });

    it("out-of-scope kind resolves canonicalEntityKind:null", async () => {
      mockDv360Service.createEntity.mockResolvedValue({ creativeId: "cr-1" });
      const result = await createEntityLogic(
        {
          entityType: "creative",
          advertiserId: "adv-1",
          data: { displayName: "Banner" },
        } as any,
        createMockContext(),
        createMockSdkContext()
      );

      expect(result.dispatchedCapability).toEqual({
        operation: "create",
        canonicalEntityKind: null,
      });
      expect(result.after).toBeUndefined();
    });

    it("out-of-scope dry_run does not throw and emits no snapshot", async () => {
      mockDv360Service.createEntity.mockClear();
      const result = await createEntityLogic(
        {
          entityType: "creative",
          advertiserId: "adv-1",
          data: { displayName: "Banner" },
          dry_run: true,
        } as any,
        createMockContext(),
        createMockSdkContext()
      );

      expect(mockDv360Service.createEntity).not.toHaveBeenCalled();
      expect(result.dispatchedCapability).toEqual({
        operation: "create",
        canonicalEntityKind: null,
      });
      expect(result.dryRun).toBeDefined();
      expect(result.dryRun?.expectedPostState).toBeUndefined();
      expect(result.dryRun?.expectedStateSource).toBe("none");
    });
  });
});

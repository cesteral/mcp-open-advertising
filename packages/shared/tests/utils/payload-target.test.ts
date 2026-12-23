// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";
import {
  assertNoTargetConflicts,
  payloadTargetConflicts,
  withTargetConflicts,
} from "../../src/utils/mcp/payload-target.js";
import { JsonRpcErrorCode, McpError } from "../../src/utils/mcp-errors.js";

const entity = { argument: "entityId", value: "55", fields: ["Id", "campaign_id"] };

describe("payloadTargetConflicts", () => {
  it("reports a payload id that names something else than the argument", () => {
    expect(payloadTargetConflicts({ campaign_id: "77", name: "x" }, [entity])).toEqual([
      {
        code: "CONFLICTING_FIELDS",
        message: expect.stringMatching(/data\.campaign_id \(77\).*entityId \(55\)/),
        field: "data.campaign_id",
      },
    ]);
  });

  it("accepts a payload id that repeats the argument, as a string or a number", () => {
    expect(payloadTargetConflicts({ Id: 55, campaign_id: "55" }, [entity])).toEqual([]);
  });

  it("accepts a payload without the id, and an id with no argument to compare with", () => {
    expect(payloadTargetConflicts({ name: "x", Id: undefined }, [entity])).toEqual([]);
    expect(payloadTargetConflicts({ Id: "77" }, [{ ...entity, value: undefined }])).toEqual([]);
    expect(payloadTargetConflicts(undefined, [entity])).toEqual([]);
  });

  it.each(["ID", "id", "campaignId", "CampaignId", "campaign-id"])(
    "matches the field however it is spelled (%s)",
    (key) => {
      expect(payloadTargetConflicts({ [key]: "77" }, [entity])).toHaveLength(1);
    }
  );

  it.each([[null], [""], [["55"]], [{ value: "55" }], [true]])(
    "refuses an id that is not a plain id (%j)",
    (value) => {
      expect(payloadTargetConflicts({ Id: value }, [entity])).toHaveLength(1);
    }
  );

  it("refuses a number that lost digits", () => {
    const named = { argument: "entityId", value: "1234567890123456789", fields: ["id"] };
    expect(payloadTargetConflicts(JSON.parse('{"id":1234567890123456789}'), [named])).toHaveLength(
      1
    );
  });

  it("compares a list with a list, in any order", () => {
    const ids = { argument: "entityIds", value: ["1", "2"], fields: ["CampaignIds"] };
    expect(payloadTargetConflicts({ CampaignIds: [2, 1] }, [ids])).toEqual([]);
    expect(payloadTargetConflicts({ CampaignIds: [1, 2, 3] }, [ids])).toHaveLength(1);
    expect(payloadTargetConflicts({ CampaignIds: [1] }, [ids])).toHaveLength(1);
    expect(payloadTargetConflicts({ CampaignIds: "1" }, [ids])).toHaveLength(1);
  });

  it("compares normalized ids and reports the payload's own path", () => {
    const account = {
      argument: "adAccountId",
      value: "act_123",
      fields: ["account_id"],
      normalize: (id: string) => id.replace(/^act_/, ""),
    };
    expect(payloadTargetConflicts({ account_id: "123" }, [account])).toEqual([]);
    expect(payloadTargetConflicts({ account_id: "456" }, [account], "items.2")[0]?.field).toBe(
      "items.2.account_id"
    );
  });
});

describe("assertNoTargetConflicts", () => {
  it("throws InvalidParams on a conflict and nothing otherwise", () => {
    expect(() => assertNoTargetConflicts([])).not.toThrow();
    let thrown: unknown;
    try {
      assertNoTargetConflicts(payloadTargetConflicts({ Id: "77" }, [entity]));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(McpError);
    expect((thrown as McpError).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect((thrown as McpError).message).toMatch(/data\.Id \(77\)/);
  });
});

describe("withTargetConflicts", () => {
  const passing = {
    wouldSucceed: true,
    validationErrors: [{ code: "OTHER", message: "kept" }],
    validationSource: "symbolic" as const,
  };

  it("fails a dry run whose payload names another target, keeping its other errors", () => {
    const conflicts = payloadTargetConflicts({ Id: "77" }, [entity]);
    expect(withTargetConflicts(passing, conflicts)).toEqual({
      ...passing,
      wouldSucceed: false,
      validationErrors: [...conflicts, ...passing.validationErrors],
    });
  });

  it("returns the dry run unchanged when there is no conflict", () => {
    expect(withTargetConflicts(passing, [])).toBe(passing);
  });
});

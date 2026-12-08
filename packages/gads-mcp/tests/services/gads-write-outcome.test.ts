// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it, vi } from "vitest";
import { McpError, JsonRpcErrorCode } from "@cesteral/shared";
import { GAdsService } from "../../src/services/gads/gads-service.js";
import {
  gadsRowFailureOutcome,
  mutateAnswerOutcome,
  mutateRowOutcome,
  partialFailureErrors,
  resourceNameOfMutateResult,
} from "../../src/services/gads/write-outcome.js";

const R = (n: number) => ({ resourceName: `customers/1/campaigns/${n}` });
const failure = (index: number, message = "boom") => ({
  details: [
    {
      errors: [{ message, location: { fieldPathElements: [{ fieldName: "operations", index }] } }],
    },
  ],
});

describe("mutateAnswerOutcome", () => {
  it("is applied only when every operation has a resource name and no partial failure", () => {
    expect(mutateAnswerOutcome({ results: [R(1), R(2)] }, 2, "rid").state).toBe("applied");
    expect(mutateAnswerOutcome({ results: [R(1), R(2)] }, 2, "rid").operationId).toBe("rid");
  });

  it("reads a nested resource name (campaignBudgetResult-style)", () => {
    expect(resourceNameOfMutateResult({ x: { resourceName: "customers/1/a/2" } })).toBe(
      "customers/1/a/2"
    );
  });

  it.each([
    ["no body", undefined],
    ["an array body", []],
    ["no results", {}],
    ["too few results", { results: [R(1)] }],
    ["an empty result", { results: [R(1), {}] }],
    ["a blank resource name", { results: [R(1), { resourceName: "" }] }],
    ["a partial failure", { results: [R(1), R(2)], partialFailureError: failure(1) }],
  ])("is unknown for %s", (_label, body) => {
    expect(mutateAnswerOutcome(body, 2).state).toBe("unknown");
  });
});

describe("partial failure rows", () => {
  it("names the failed operation index and leaves the others to their results", () => {
    const body = { results: [R(1), {}, R(3)], partialFailureError: failure(1, "gone") };
    const partial = partialFailureErrors(body);
    expect(partial.present).toBe(true);
    expect(mutateRowOutcome(body, 0, partial)).toEqual({
      outcome: "applied",
      resourceName: "customers/1/campaigns/1",
    });
    expect(mutateRowOutcome(body, 1, partial)).toEqual({ outcome: "unknown", error: "gone" });
    expect(mutateRowOutcome(body, 2, partial).outcome).toBe("applied");
  });

  it("never reads an operation with no result as applied, even when the error names none", () => {
    const body = { results: [R(1), {}], partialFailureError: { details: [{ errors: [{}] }] } };
    const partial = partialFailureErrors(body);
    expect(partial.unmapped).toBe(1);
    expect(mutateRowOutcome(body, 1, partial).outcome).toBe("unknown");
  });

  it("counts a null partialFailureError as absent (Google sends null when nothing failed)", () => {
    expect(partialFailureErrors({ results: [R(1)], partialFailureError: null }).present).toBe(
      false
    );
  });
});

describe("gadsRowFailureOutcome", () => {
  it("is unknown for every upstream failure: there is no grounded definitive set", () => {
    const rejected = new McpError(JsonRpcErrorCode.InvalidRequest, "bad", {
      httpStatus: 400,
      errorBody: '{"error":{"code":400,"status":"INVALID_ARGUMENT"}}',
    });
    expect(gadsRowFailureOutcome(rejected)).toBe("unknown");
    expect(gadsRowFailureOutcome(new Error("timeout"))).toBe("unknown");
  });

  it("is refused for a failure raised before the request", () => {
    expect(gadsRowFailureOutcome(new Error("local check"), false)).toBe("refused");
  });
});

describe("GAdsService.bulkUpdateStatus rows", () => {
  const service = (fetch: ReturnType<typeof vi.fn>) =>
    new GAdsService(
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any,
      { consume: vi.fn().mockResolvedValue(undefined) } as any,
      { fetch } as any
    );

  it("refuses, before any request, a status the entity type cannot take", async () => {
    const fetch = vi.fn();
    const { results } = await service(fetch).bulkUpdateStatus(
      "campaignBudget",
      "1",
      ["b1"],
      "ENABLED"
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ success: false, outcome: "refused" });
  });

  it("states a row outcome for REMOVED too: a partial failure is unknown for its row", async () => {
    const fetch = vi.fn().mockResolvedValue({
      results: [R(1), {}],
      partialFailureError: failure(1, "already removed"),
    });
    const { results } = await service(fetch).bulkUpdateStatus(
      "campaign",
      "1",
      ["1", "2"],
      "REMOVED"
    );
    expect(results.map((r) => r.outcome)).toEqual(["applied", "unknown"]);
    expect(results.map((r) => r.success)).toEqual([true, false]);
  });
});

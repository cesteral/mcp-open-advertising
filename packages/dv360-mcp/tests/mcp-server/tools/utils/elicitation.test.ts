import { describe, expect, it, vi } from "vitest";
import type { SdkContext } from "@cesteral/shared";
import { ensureRequiredFieldValue } from "../../../../src/mcp-server/tools/utils/elicitation.js";

/** A client that answers every prompt with `value`. */
function answering(value: string, idempotencyKey?: string) {
  const elicitInput = vi.fn(async (params: Record<string, unknown>) => {
    const { required } = params.requestedSchema as { required: string[] };
    return { action: "accept", content: { [required[0]!]: value } };
  });
  return { elicitInput, sdkContext: { elicitInput, idempotencyKey } as unknown as SdkContext };
}

const ask = (fieldName: string, sdkContext: SdkContext, currentValue?: string) =>
  ensureRequiredFieldValue({ fieldName, operation: "upload", sdkContext, currentValue });

describe("ensureRequiredFieldValue", () => {
  it("returns an id given at the prompt", async () => {
    const { sdkContext } = answering(" 123456789 ");
    await expect(ask("customBiddingAlgorithmId", sdkContext)).resolves.toBe("123456789");
  });

  it.each([
    "customBiddingAlgorithmId",
    "customBiddingScriptId",
    "customBiddingAlgorithmRulesId",
    "advertiserId",
    "partnerId",
    "lineItemId",
  ])("refuses a %s given at the prompt that is not in DV360's id form", async (fieldName) => {
    const { sdkContext } = answering("not an id");
    const refusal = ask(fieldName, sdkContext);
    await expect(refusal).rejects.toMatchObject({ data: { reason: "malformed_id" } });
    await expect(refusal).rejects.not.toThrow(/not an id/);
  });

  it("takes any text for a field that is not an id", async () => {
    const { sdkContext } = answering("A display name");
    await expect(ask("displayName", sdkContext)).resolves.toBe("A display name");
  });

  it("does not ask when the call carries a decision token: the approval names no target", async () => {
    const { elicitInput, sdkContext } = answering("123456789", "jti-1");
    await expect(ask("customBiddingAlgorithmId", sdkContext)).rejects.toMatchObject({
      data: { reason: "approved_call_incomplete" },
    });
    expect(elicitInput).not.toHaveBeenCalled();
    await expect(ask("customBiddingAlgorithmId", sdkContext, "5")).resolves.toBe("5");
  });
});

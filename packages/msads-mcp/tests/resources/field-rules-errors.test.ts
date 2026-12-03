// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";
import { JsonRpcErrorCode } from "@cesteral/shared";
import { fieldRulesResource } from "../../src/mcp-server/resources/definitions/field-rules.resource.js";

// #248: a plain Error reaches a client as -32603 (internal error). The shared
// resource factory turns NotFound into -32602.
describe("field-rules://msads/ errors", () => {
  const read = async (variables: Record<string, string>) =>
    fieldRulesResource.resolveContent(new URL("field-rules://msads/x"), variables);

  it("reports an unknown entity type as not found, naming the supported ones", async () => {
    await expect(read({ entityType: "nonsense" })).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringContaining("nonsense"),
      data: { availableTypes: expect.arrayContaining([expect.any(String)]) },
    });
  });

  it("reports a missing entity type as invalid params", async () => {
    await expect(read({})).rejects.toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
  });
});

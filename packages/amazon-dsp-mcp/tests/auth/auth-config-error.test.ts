// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect } from "vitest";
import { AuthConfigError } from "@cesteral/shared";
import {
  getAmazonDspProfileIdFromHeaders,
  parseAmazonDspTokenFromHeaders,
} from "../../src/auth/amazon-dsp-auth-adapter.js";

describe("amazon-dsp auth: config vs credential errors (#445)", () => {
  it("raises AuthConfigError for a missing Amazon-Advertising-API-Scope header", () => {
    try {
      getAmazonDspProfileIdFromHeaders({});
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AuthConfigError);
      expect((error as AuthConfigError).header).toBe("Amazon-Advertising-API-Scope");
    }
  });

  it("keeps a missing bearer token a credential error", () => {
    expect(() => parseAmazonDspTokenFromHeaders({})).toThrow();
    try {
      parseAmazonDspTokenFromHeaders({});
    } catch (error) {
      expect(error).not.toBeInstanceOf(AuthConfigError);
    }
  });
});

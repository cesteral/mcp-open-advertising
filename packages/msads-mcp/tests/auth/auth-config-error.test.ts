// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect } from "vitest";
import { AuthConfigError } from "@cesteral/shared";
import {
  getMsAdsAccountIdFromHeaders,
  getMsAdsCustomerIdFromHeaders,
  getMsAdsDeveloperTokenFromHeaders,
  parseMsAdsTokenFromHeaders,
} from "../../src/auth/msads-auth-adapter.js";

describe("msads auth: config vs credential errors (#445)", () => {
  it.each([
    ["X-MSAds-Developer-Token", getMsAdsDeveloperTokenFromHeaders],
    ["X-MSAds-Customer-Id", getMsAdsCustomerIdFromHeaders],
    ["X-MSAds-Account-Id", getMsAdsAccountIdFromHeaders],
  ])("raises AuthConfigError for a missing %s header", (header, read) => {
    try {
      read({});
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AuthConfigError);
      expect((error as AuthConfigError).header).toBe(header);
    }
  });

  it("keeps a missing bearer token a credential error", () => {
    expect(() => parseMsAdsTokenFromHeaders({})).toThrow("Authorization");
    try {
      parseMsAdsTokenFromHeaders({});
    } catch (error) {
      expect(error).not.toBeInstanceOf(AuthConfigError);
    }
  });
});

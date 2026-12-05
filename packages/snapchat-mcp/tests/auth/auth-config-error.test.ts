// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect } from "vitest";
import { AuthConfigError } from "@cesteral/shared";
import {
  getSnapchatAdvertiserIdFromHeaders,
  parseSnapchatTokenFromHeaders,
} from "../../src/auth/snapchat-auth-adapter.js";

describe("snapchat auth: config vs credential errors (#445)", () => {
  it("raises AuthConfigError for a missing X-Snapchat-Advertiser-Id header", () => {
    try {
      getSnapchatAdvertiserIdFromHeaders({});
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AuthConfigError);
      expect((error as AuthConfigError).header).toBe("X-Snapchat-Advertiser-Id");
    }
  });

  it("keeps a missing bearer token a credential error", () => {
    expect(() => parseSnapchatTokenFromHeaders({})).toThrow();
    try {
      parseSnapchatTokenFromHeaders({});
    } catch (error) {
      expect(error).not.toBeInstanceOf(AuthConfigError);
    }
  });
});

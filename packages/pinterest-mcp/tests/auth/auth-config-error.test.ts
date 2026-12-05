// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect } from "vitest";
import { AuthConfigError } from "@cesteral/shared";
import {
  getPinterestAdvertiserIdFromHeaders,
  parsePinterestTokenFromHeaders,
} from "../../src/auth/pinterest-auth-adapter.js";

describe("pinterest auth: config vs credential errors (#445)", () => {
  it("raises AuthConfigError for a missing X-Pinterest-Advertiser-Id header", () => {
    try {
      getPinterestAdvertiserIdFromHeaders({});
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AuthConfigError);
      expect((error as AuthConfigError).header).toBe("X-Pinterest-Advertiser-Id");
    }
  });

  it("keeps a missing bearer token a credential error", () => {
    expect(() => parsePinterestTokenFromHeaders({})).toThrow();
    try {
      parsePinterestTokenFromHeaders({});
    } catch (error) {
      expect(error).not.toBeInstanceOf(AuthConfigError);
    }
  });
});

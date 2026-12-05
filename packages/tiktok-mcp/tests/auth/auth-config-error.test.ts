// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect } from "vitest";
import { AuthConfigError } from "@cesteral/shared";
import {
  getTikTokAdvertiserIdFromHeaders,
  parseTikTokTokenFromHeaders,
} from "../../src/auth/tiktok-auth-adapter.js";

describe("tiktok auth: config vs credential errors (#445)", () => {
  it("raises AuthConfigError for a missing X-TikTok-Advertiser-Id header", () => {
    try {
      getTikTokAdvertiserIdFromHeaders({});
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AuthConfigError);
      expect((error as AuthConfigError).header).toBe("X-TikTok-Advertiser-Id");
    }
  });

  it("keeps a missing bearer token a credential error", () => {
    expect(() => parseTikTokTokenFromHeaders({})).toThrow();
    try {
      parseTikTokTokenFromHeaders({});
    } catch (error) {
      expect(error).not.toBeInstanceOf(AuthConfigError);
    }
  });
});

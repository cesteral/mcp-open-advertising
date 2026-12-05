// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect } from "vitest";
import { AuthConfigError } from "@cesteral/shared";
import { parseGAdsCredentialsFromHeaders } from "../../src/auth/gads-auth-adapter.js";

describe("gads auth: config vs credential errors (#445)", () => {
  it("raises AuthConfigError for a missing developer token", () => {
    try {
      parseGAdsCredentialsFromHeaders({
        "x-gads-client-id": "id",
        "x-gads-client-secret": "secret",
        "x-gads-refresh-token": "refresh",
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AuthConfigError);
      expect((error as AuthConfigError).header).toBe("X-GAds-Developer-Token");
    }
  });

  it("keeps a missing client secret a credential error", () => {
    try {
      parseGAdsCredentialsFromHeaders({
        "x-gads-developer-token": "dev",
        "x-gads-client-id": "id",
        "x-gads-refresh-token": "refresh",
      });
      expect.unreachable();
    } catch (error) {
      expect(error).not.toBeInstanceOf(AuthConfigError);
    }
  });
});

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";
import { keepsSessionAuthorization } from "../../src/auth/session-widening.js";
import type { AuthResult, SessionAuthContext } from "../../src/auth/auth-strategy.js";

const authInfo = { clientId: "c", subject: "sub", authType: "jwt", scopes: ["mcp:read"] };

describe("keepsSessionAuthorization", () => {
  it("rebinds the same principal with the same permissions", () => {
    const previous: SessionAuthContext = { authInfo };
    const next: AuthResult = { authInfo };
    expect(keepsSessionAuthorization(previous, next)).toBe(true);
  });

  // #447: a session's services are built for its account or for none, so
  // gaining or losing one must open a new session, never rebind the old one.
  it("refuses a change between account-unbound and bound", () => {
    expect(keepsSessionAuthorization({ authInfo, accountUnbound: true }, { authInfo })).toBe(false);
    expect(keepsSessionAuthorization({ authInfo }, { authInfo, accountUnbound: true })).toBe(false);
    expect(
      keepsSessionAuthorization(
        { authInfo, accountUnbound: true },
        { authInfo, accountUnbound: true }
      )
    ).toBe(true);
  });
});

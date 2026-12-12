// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect } from "vitest";
import { selectGoogleStdioCredentials } from "../../src/auth/google-stdio-credentials.js";

const vars = {
  label: "X",
  clientId: "X_CLIENT_ID",
  clientSecret: "X_CLIENT_SECRET",
  refreshToken: "X_REFRESH_TOKEN",
  serviceAccountFile: "X_SA_FILE",
  serviceAccountJson: "X_SA_JSON",
};
const oauth = { clientId: "id-v", clientSecret: "secret-v", refreshToken: "refresh-v" };

describe("selectGoogleStdioCredentials", () => {
  it("selects OAuth2 when all three values are set", () => {
    expect(selectGoogleStdioCredentials(vars, oauth)).toEqual({
      kind: "oauth2",
      credentials: { type: "oauth2", ...oauth },
    });
  });

  it("names the missing variables, never a value, on a partial set", () => {
    expect(() => selectGoogleStdioCredentials(vars, { clientId: "id-v" })).toThrow(
      "Incomplete X OAuth credentials: set all of X_CLIENT_ID, X_CLIENT_SECRET and X_REFRESH_TOKEN, or none. Missing: X_CLIENT_SECRET, X_REFRESH_TOKEN"
    );
    try {
      selectGoogleStdioCredentials(vars, { clientId: "id-v" });
    } catch (e) {
      expect((e as Error).message).not.toContain("id-v");
    }
  });

  it("refuses OAuth together with a service account, and a partial set even with one", () => {
    expect(() =>
      selectGoogleStdioCredentials(vars, { ...oauth, serviceAccountFile: "/k.json" })
    ).toThrow(/X_SA_FILE or X_SA_JSON\) are set\. Set one kind only/);
    expect(() =>
      selectGoogleStdioCredentials(vars, { clientId: "a", serviceAccountJson: "e30=" })
    ).toThrow(/Missing: X_CLIENT_SECRET, X_REFRESH_TOKEN/);
  });

  it("falls back to the service account (file first) or none", () => {
    expect(
      selectGoogleStdioCredentials(vars, {
        serviceAccountFile: "/k.json",
        serviceAccountJson: "e30=",
      })
    ).toEqual({ kind: "service_account", source: "file", file: "/k.json" });
    expect(selectGoogleStdioCredentials(vars, { serviceAccountJson: "e30=" })).toEqual({
      kind: "service_account",
      source: "json",
      base64Json: "e30=",
    });
    expect(selectGoogleStdioCredentials(vars, { clientId: "", serviceAccountFile: "" })).toEqual({
      kind: "none",
    });
  });
});

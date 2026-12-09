// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect } from "vitest";
import { selectStdioCredentials } from "../../src/utils/stdio-credentials.js";

const oauth = {
  dv360ClientId: "client-id",
  dv360ClientSecret: "client-secret",
  dv360RefreshToken: "refresh-token",
};

describe("selectStdioCredentials", () => {
  it("selects OAuth2 user credentials when all three variables are set", () => {
    expect(selectStdioCredentials(oauth)).toEqual({
      kind: "oauth2",
      credentials: {
        type: "oauth2",
        clientId: "client-id",
        clientSecret: "client-secret",
        refreshToken: "refresh-token",
      },
    });
  });

  it.each([
    [{ dv360ClientId: "x" }, ["DV360_CLIENT_SECRET", "DV360_REFRESH_TOKEN"]],
    [{ dv360ClientId: "x", dv360ClientSecret: "y" }, ["DV360_REFRESH_TOKEN"]],
    [{ dv360RefreshToken: "z" }, ["DV360_CLIENT_ID", "DV360_CLIENT_SECRET"]],
  ])("fails naming the missing variables when only some are set", (partial, missing) => {
    let message = "";
    try {
      selectStdioCredentials(partial);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("Missing: " + missing.join(", "));
    for (const v of Object.values(partial)) expect(message).not.toContain(v);
  });

  it("fails on a partial OAuth set even when a service account is set", () => {
    expect(() =>
      selectStdioCredentials({ dv360ClientId: "x", dv360ServiceAccountFile: "/k.json" })
    ).toThrow(/Missing: DV360_CLIENT_SECRET, DV360_REFRESH_TOKEN/);
  });

  it.each([[{ dv360ServiceAccountFile: "/k.json" }], [{ dv360ServiceAccountJson: "e30=" }]])(
    "fails when OAuth and a service account are both set",
    (sa) => {
      expect(() => selectStdioCredentials({ ...oauth, ...sa })).toThrow(/Set one kind only/);
    }
  );

  it("keeps the service account path: file wins over base64 JSON", () => {
    expect(
      selectStdioCredentials({
        dv360ServiceAccountFile: "/k.json",
        dv360ServiceAccountJson: "e30=",
      })
    ).toEqual({ kind: "service_account", source: "file", file: "/k.json" });
    expect(selectStdioCredentials({ dv360ServiceAccountJson: "e30=" })).toEqual({
      kind: "service_account",
      source: "json",
      base64Json: "e30=",
    });
  });

  it("returns none when nothing is set, treating empty strings as unset", () => {
    expect(selectStdioCredentials({})).toEqual({ kind: "none" });
    expect(selectStdioCredentials({ dv360ClientId: "", dv360ServiceAccountFile: "" })).toEqual({
      kind: "none",
    });
  });
});

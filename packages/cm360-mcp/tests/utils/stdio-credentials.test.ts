// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect, vi, afterEach } from "vitest";
import {
  CM360_SCOPES,
  buildStdioAdapter,
  selectStdioCredentials,
} from "../../src/utils/stdio-credentials.js";

const oauth = {
  cm360ClientId: "client-id",
  cm360ClientSecret: "client-secret",
  cm360RefreshToken: "refresh-token",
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
    [{ cm360ClientId: "x" }, ["CM360_CLIENT_SECRET", "CM360_REFRESH_TOKEN"]],
    [{ cm360ClientId: "x", cm360ClientSecret: "y" }, ["CM360_REFRESH_TOKEN"]],
    [{ cm360RefreshToken: "z" }, ["CM360_CLIENT_ID", "CM360_CLIENT_SECRET"]],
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
      selectStdioCredentials({ cm360ClientId: "x", cm360ServiceAccountFile: "/k.json" })
    ).toThrow(/Missing: CM360_CLIENT_SECRET, CM360_REFRESH_TOKEN/);
  });

  it.each([[{ cm360ServiceAccountFile: "/k.json" }], [{ cm360ServiceAccountJson: "e30=" }]])(
    "fails when OAuth and a service account are both set",
    (sa) => {
      expect(() => selectStdioCredentials({ ...oauth, ...sa })).toThrow(/Set one kind only/);
    }
  );

  it("keeps the service account path: file wins over base64 JSON", () => {
    expect(
      selectStdioCredentials({
        cm360ServiceAccountFile: "/k.json",
        cm360ServiceAccountJson: "e30=",
      })
    ).toEqual({ kind: "service_account", source: "file", file: "/k.json" });
    expect(selectStdioCredentials({ cm360ServiceAccountJson: "e30=" })).toEqual({
      kind: "service_account",
      source: "json",
      base64Json: "e30=",
    });
  });

  it("returns none when nothing is set, treating empty strings as unset", () => {
    expect(selectStdioCredentials({})).toEqual({ kind: "none" });
    expect(selectStdioCredentials({ cm360ClientId: "", cm360ServiceAccountFile: "" })).toEqual({
      kind: "none",
    });
  });
});

describe("buildStdioAdapter", () => {
  const SECRETS = {
    clientId: "cid-123.apps.example",
    clientSecret: "csecret-SENTINEL",
    refreshToken: "1//refresh-SENTINEL",
  };
  const config = {
    cm360ClientId: SECRETS.clientId,
    cm360ClientSecret: SECRETS.clientSecret,
    cm360RefreshToken: SECRETS.refreshToken,
  };
  const makeLogger = () => ({ info: vi.fn() });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns undefined when no credentials are set (the stdio missing-credentials path)", () => {
    expect(buildStdioAdapter({}, makeLogger())).toBeUndefined();
  });

  it("exchanges the refresh token for the CM360 scopes' access token and caches it", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ access_token: "user-access-token", expires_in: 3599 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    const built = buildStdioAdapter(config, makeLogger());
    expect(built?.adapter.credentialType).toBe("oauth2");
    expect(built?.adapter.scopes).toEqual([...CM360_SCOPES]);
    expect(built?.fingerprint).toMatch(/\S/);

    await expect(built!.adapter.getAccessToken()).resolves.toBe("user-access-token");
    await built!.adapter.getAccessToken();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://oauth2.googleapis.com/token");
    const body = new URLSearchParams(String(init.body));
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("client_id")).toBe(SECRETS.clientId);
    expect(body.get("refresh_token")).toBe(SECRETS.refreshToken);
  });

  it("fails at validate() with the Google error when the refresh is refused, without the secrets", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ error: "invalid_grant", error_description: "Bad Request" }),
            {
              status: 400,
              statusText: "Bad Request",
            }
          )
      )
    );

    const built = buildStdioAdapter(config, makeLogger());
    const err = await built!.adapter.validate!().then(
      () => undefined,
      (e: Error) => e
    );
    expect(err?.message).toMatch(/refresh token exchange failed: 400/);
    expect(err?.message).toContain("invalid_grant");
    for (const secret of Object.values(SECRETS)) expect(err?.message).not.toContain(secret);
  });

  it("logs the credential source but never a secret value", () => {
    const logger = makeLogger();
    buildStdioAdapter(config, logger);
    const logged = JSON.stringify(logger.info.mock.calls);
    expect(logged).toContain("OAuth2 user refresh token");
    for (const secret of Object.values(SECRETS)) expect(logged).not.toContain(secret);
  });

  it("refuses a partial or conflicting set instead of falling back", () => {
    expect(() => buildStdioAdapter({ cm360ClientId: "x" }, makeLogger())).toThrow(/Incomplete/);
    expect(() =>
      buildStdioAdapter({ ...config, cm360ServiceAccountFile: "/k.json" }, makeLogger())
    ).toThrow(/Set one kind only/);
  });
});

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect } from "vitest";
import {
  buildServerCardV1,
  fitServerCardText,
  ifNoneMatchHits,
  mcpUrlFromRequest,
  serverCardEtag,
} from "../../src/utils/transport/server-card-v1.js";

// Per modelcontextprotocol/ext-server-card schema.ts (v1): `name` pattern,
// `description` 1..100 chars, `remotes[].type` "streamable-http".
const NAME_PATTERN = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/;

const base = {
  serviceName: "ttd-mcp",
  version: "1.2.3",
  description: "The Trade Desk API (REST v3 + GraphQL): campaigns, ad groups.",
  title: "The Trade Desk MCP Server",
  mcpUrl: "https://ttd.example.com/mcp",
  supportedProtocolVersions: ["2025-11-25", "2026-07-28"],
  repositoryUrl: "https://github.com/cesteral/mcp-open-advertising",
  platform: "The Trade Desk",
  currentAuthMode: "jwt",
  supportedAuthModes: ["ttd-token", "jwt", "oauth", "none"],
};

describe("buildServerCardV1", () => {
  it("builds a v1 card with a reverse-DNS name and one streamable-http remote", () => {
    const card = buildServerCardV1(base);
    expect(card.name).toBe("io.github.cesteral/ttd-mcp");
    expect(card.name).toMatch(NAME_PATTERN);
    expect(card.remotes).toEqual([
      {
        type: "streamable-http",
        url: "https://ttd.example.com/mcp",
        supportedProtocolVersions: ["2025-11-25", "2026-07-28"],
      },
    ]);
    expect(card.repository).toEqual({
      url: "https://github.com/cesteral/mcp-open-advertising",
      source: "github",
      subfolder: "packages/ttd-mcp",
    });
    expect(card._meta["io.github.cesteral/server-card"]).toEqual({
      platform: "The Trade Desk",
      auth: { currentMode: "jwt", supportedModes: ["ttd-token", "jwt", "oauth", "none"] },
      discoveryCard: "https://ttd.example.com/.well-known/mcp/server-card.json",
    });
  });

  it("never exceeds the v1 description limit", () => {
    const card = buildServerCardV1({ ...base, description: "word ".repeat(40) });
    expect(card.description.length).toBeLessThanOrEqual(100);
    expect(card.description.endsWith("…")).toBe(true);
  });
});

describe("fitServerCardText", () => {
  it("leaves text within the limit alone", () => {
    expect(fitServerCardText("  short  ", 100)).toBe("short");
  });
  it("cuts at a word boundary", () => {
    expect(fitServerCardText("alpha beta gamma delta", 15)).toBe("alpha beta…");
  });
});

describe("mcpUrlFromRequest", () => {
  it("drops the path and query and points at /mcp", () => {
    expect(mcpUrlFromRequest("http://h.example.com:8080/mcp/server-card?x=1")).toBe(
      "http://h.example.com:8080/mcp"
    );
  });
  it("honours the first X-Forwarded-Proto value", () => {
    expect(mcpUrlFromRequest("http://h.example.com/mcp/server-card", "https, http")).toBe(
      "https://h.example.com/mcp"
    );
  });
  it("ignores a scheme other than http or https", () => {
    expect(mcpUrlFromRequest("http://h.example.com/mcp/server-card", "javascript")).toBe(
      "http://h.example.com/mcp"
    );
  });
});

describe("ETag handling", () => {
  const etag = serverCardEtag("{}");
  it("is a quoted, stable validator", () => {
    expect(etag).toBe(serverCardEtag("{}"));
    expect(etag).not.toBe(serverCardEtag("{ }"));
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
  });
  it("matches strong, weak, listed and * forms", () => {
    expect(ifNoneMatchHits(etag, etag)).toBe(true);
    expect(ifNoneMatchHits(`W/${etag}`, etag)).toBe(true);
    expect(ifNoneMatchHits(`"other", ${etag}`, etag)).toBe(true);
    expect(ifNoneMatchHits("*", etag)).toBe(true);
    expect(ifNoneMatchHits('"other"', etag)).toBe(false);
    expect(ifNoneMatchHits(undefined, etag)).toBe(false);
  });
});

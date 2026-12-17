// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The MCP Server Card (SEP-2127, Final; Extensions Track), served at
 * `GET <streamable-http-url>/server-card`, i.e. `/mcp/server-card` (#241).
 *
 * Wire format: modelcontextprotocol/ext-server-card `schema.ts` (v1 family,
 * `$schema` below). The card carries identity, the remote endpoint and its
 * protocol versions only: no capabilities and no primitives, by design. Vendor
 * data sits under one namespaced `_meta` key.
 *
 * It is served BESIDE the older `/.well-known/mcp/server-card.json`, not in
 * place of it: that document carries the `deployment`, `operational` and
 * `untrusted_content` blocks that the governance layer and clients read, none
 * of which the v1 shape has a field for.
 */

import { createHash } from "node:crypto";

export const SERVER_CARD_V1_SCHEMA =
  "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";

/** Media type of a Server Card (ext-server-card `docs/discovery.md`). */
export const SERVER_CARD_MEDIA_TYPE = "application/mcp-server-card+json";

/** Path of the card relative to the server's origin: `<streamable-http-url>/server-card`. */
export const SERVER_CARD_V1_PATH = "/mcp/server-card";

/** Reverse-DNS namespace for card names and the `_meta` key (MCP Registry's GitHub namespace). */
export const SERVER_CARD_NAMESPACE = "io.github.cesteral";

/** The one `_meta` key this fleet writes on a v1 card. */
export const SERVER_CARD_META_KEY = `${SERVER_CARD_NAMESPACE}/server-card`;

/** Path of the older discovery card, which the v1 card points to. */
export const LEGACY_SERVER_CARD_PATH = "/.well-known/mcp/server-card.json";

/** v1 field limits (ext-server-card `schema.ts`). */
export const SERVER_CARD_V1_LIMITS = { description: 100, title: 100, name: 200 } as const;

export interface ServerCardV1 {
  $schema: typeof SERVER_CARD_V1_SCHEMA;
  name: string;
  version: string;
  description: string;
  title?: string;
  websiteUrl?: string;
  repository?: { url: string; source: string; subfolder?: string };
  remotes: Array<{
    type: "streamable-http";
    url: string;
    supportedProtocolVersions: string[];
  }>;
  _meta: Record<string, unknown>;
}

export interface ServerCardV1Input {
  /** Server package name, e.g. `ttd-mcp`. */
  serviceName: string;
  version: string;
  /** At most 100 characters (v1 limit); a longer one is cut at a word boundary. */
  description: string;
  title?: string;
  /** Absolute URL of this server's streamable-HTTP endpoint (`.../mcp`). */
  mcpUrl: string;
  supportedProtocolVersions: readonly string[];
  repositoryUrl?: string;
  platform?: string;
  currentAuthMode: string;
  supportedAuthModes?: readonly string[];
}

/** Fits `text` into `max` characters, cutting at a word boundary and adding an ellipsis. */
export function fitServerCardText(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const head = trimmed.slice(0, max - 1);
  const cut = head.lastIndexOf(" ");
  return `${(cut > max / 2 ? head.slice(0, cut) : head).replace(/[\s,;:.—-]+$/, "")}…`;
}

export function buildServerCardV1(input: ServerCardV1Input): ServerCardV1 {
  const repository = input.repositoryUrl
    ? {
        url: input.repositoryUrl,
        ...(input.repositoryUrl.startsWith("https://github.com/")
          ? { source: "github" }
          : { source: "git" }),
        subfolder: `packages/${input.serviceName}`,
      }
    : undefined;
  return {
    $schema: SERVER_CARD_V1_SCHEMA,
    name: `${SERVER_CARD_NAMESPACE}/${input.serviceName}`,
    version: input.version,
    description: fitServerCardText(input.description, SERVER_CARD_V1_LIMITS.description),
    ...(input.title ? { title: fitServerCardText(input.title, SERVER_CARD_V1_LIMITS.title) } : {}),
    ...(input.repositoryUrl ? { websiteUrl: input.repositoryUrl } : {}),
    ...(repository ? { repository } : {}),
    remotes: [
      {
        type: "streamable-http",
        url: input.mcpUrl,
        supportedProtocolVersions: [...input.supportedProtocolVersions],
      },
    ],
    _meta: {
      [SERVER_CARD_META_KEY]: {
        ...(input.platform ? { platform: input.platform } : {}),
        auth: {
          currentMode: input.currentAuthMode,
          ...(input.supportedAuthModes ? { supportedModes: [...input.supportedAuthModes] } : {}),
        },
        // The fuller pre-final card: deployment identity, operational envelope,
        // untrusted-content boundary.
        discoveryCard: new URL(LEGACY_SERVER_CARD_PATH, input.mcpUrl).href,
      },
    },
  };
}

/**
 * The public URL of this server's `/mcp` endpoint, from the request that asked
 * for the card. Cloud Run terminates TLS in front of the container, so the
 * request URL says `http:`; `X-Forwarded-Proto: https` restores the scheme
 * the client actually used.
 */
export function mcpUrlFromRequest(requestUrl: string, forwardedProto?: string): string {
  const url = new URL(requestUrl);
  const proto = forwardedProto?.split(",")[0]?.trim().toLowerCase();
  if (proto === "https" || proto === "http") url.protocol = `${proto}:`;
  return new URL("/mcp", url.origin).href;
}

/** Strong ETag over the serialized card. */
export function serverCardEtag(serialized: string): string {
  return `"${createHash("sha256").update(serialized).digest("base64url").slice(0, 32)}"`;
}

/** True when an `If-None-Match` header names `etag` (or is `*`). Weak and strong forms both match. */
export function ifNoneMatchHits(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  return ifNoneMatch
    .split(",")
    .map((t) => t.trim().replace(/^W\//, ""))
    .some((t) => t === "*" || t === etag);
}

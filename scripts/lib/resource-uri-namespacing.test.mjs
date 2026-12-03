// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Ratchet (#235): every resource URI in the fleet is namespaced by its server.
//
// A client connected to several servers sees one flat resource space. The
// fleet shipped `entity-schema://all` and `entity-examples://all` on 5 servers
// each, `entity-hierarchy://all` on 4, `entity-schema://campaign` on 6 and
// `report-csv://{id}` on 6, each with different content, and three naming
// schemes beside them (`entity-schema://linkedin/…`, `msads://entity-schema/…`,
// `ttd-field-rules://…`). A client that caches or dedupes by URI mixes them up.
//
// The scheme: `{kind}://{tool prefix}` for a single document and
// `{kind}://{tool prefix}/{item}` (with `/all` for the aggregate) for a
// collection, where the tool prefix is the server's registry `tool_prefix`
// (`ttd`, `amazon_dsp`). This file pins:
//   1. every resource URI and template a server registers has its own tool
//      prefix as its authority;
//   2. no URI or template is registered by two servers, and no server's static
//      URI falls under another server's template;
//   3. every resource URI named in fleet text (instructions, tool descriptions
//      and schemas, prompts, resource bodies) is one some server serves, so a
//      rename cannot leave a model reading a URI that no longer exists;
//   4. every `resources` entry in registry.json is one its server serves.
//
// It reads the fleet snapshot (fleet-snapshot-inject.mjs); it boots nothing.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./boot-server.mjs";
import { fleetPackages } from "./fleet-snapshot.mjs";
import { serverSnapshot } from "./fleet-snapshot-inject.mjs";

const registry = JSON.parse(readFileSync(join(ROOT, "registry.json"), "utf8"));
const prefixOf = new Map(registry.servers.map((s) => [s.package, s.tool_prefix]));

/** URI schemes that name something outside the fleet's resource space. */
export const EXTERNAL_SCHEMES = new Set([
  "http",
  "https",
  "file",
  "data",
  "mailto",
  "ws",
  "wss",
  "gs",
  "s3",
]);

const URI_TOKEN = /\b([a-z][a-z0-9+.-]*):\/\/([^\s`'"<>()[\],;|\\]*)/g;

/** Every fleet-resource URI named in `text`, trailing prose punctuation dropped. */
export function resourceUriReferences(text) {
  const refs = new Set();
  for (const match of text.matchAll(URI_TOKEN)) {
    if (EXTERNAL_SCHEMES.has(match[1])) continue;
    refs.add(`${match[1]}://${match[2].replace(/[.:]+$/, "")}`);
  }
  return [...refs].sort();
}

/** The authority of a resource URI or template, or undefined if it has none. */
export function uriAuthority(uri) {
  return /^[a-z][a-z0-9+.-]*:\/\/([^/]*)/.exec(uri)?.[1];
}

const escapeRegExp = (s) => s.replace(/[.*+?^$()|[\]\\]/g, "\\$&");

/** `entity-schema://ttd/{entityType}` -> a regex matching every URI it expands to. */
function templateRegExp(template) {
  const parts = template.split(/\{[^}]+\}/).map(escapeRegExp);
  return new RegExp(`^${parts.join("[^/]+")}$`);
}

const placeholderShape = (uri) => uri.replace(/\{[^}]+\}/g, "{}");

/**
 * True when `ref` names something in `served` ({ uris, templates }): a served
 * URI, a URI under a served template, a served template (placeholder names may
 * differ), a pattern (`…/{entityType}`) that covers at least one served URI, or
 * a bare `scheme://` mention of a scheme that is served.
 */
export function resolves(ref, served) {
  const scheme = ref.slice(0, ref.indexOf("://"));
  if (ref === `${scheme}://`) {
    return [...served.uris, ...served.templates].some((u) => u.startsWith(ref));
  }
  if (served.uris.has(ref)) return true;
  if (ref.includes("{")) {
    const shape = placeholderShape(ref);
    if (served.templates.some((t) => placeholderShape(t) === shape)) return true;
    const pattern = templateRegExp(ref);
    return [...served.uris].some((u) => pattern.test(u));
  }
  return served.templates.some((t) => templateRegExp(t).test(ref));
}

function servedBy(pkg) {
  const { resources, resourceTemplates } = serverSnapshot(pkg);
  return { uris: new Set(resources.map((r) => r.uri)), templates: resourceTemplates };
}

describe("resource URI helpers", () => {
  const served = {
    uris: new Set(["entity-schema://ttd/campaign", "entity-hierarchy://ttd"]),
    templates: ["field-rules://ttd/{entityType}"],
  };

  it("extracts fleet URIs and skips external ones and trailing punctuation", () => {
    expect(
      resourceUriReferences(
        "Read `entity-hierarchy://ttd`. See https://example.com and entity-schema://ttd/{entityType}."
      )
    ).toEqual(["entity-hierarchy://ttd", "entity-schema://ttd/{entityType}"]);
  });

  it("resolves URIs, templates, patterns and bare schemes, and nothing else", () => {
    expect(resolves("entity-hierarchy://ttd", served)).toBe(true);
    expect(resolves("field-rules://ttd/adGroup", served)).toBe(true);
    expect(resolves("field-rules://ttd/{type}", served)).toBe(true);
    expect(resolves("entity-schema://ttd/{entityType}", served)).toBe(true);
    expect(resolves("entity-schema://", served)).toBe(true);
    expect(resolves("entity-schema://all", served)).toBe(false);
    expect(resolves("entity-schema://ttd/all", served)).toBe(false);
    expect(resolves("entity-hierarchy://ttd/all", served)).toBe(false);
    expect(resolves("report-csv://", served)).toBe(false);
  });

  it("reads the authority of a URI or template", () => {
    expect(uriAuthority("entity-schema://amazon_dsp/{entityType}")).toBe("amazon_dsp");
    expect(uriAuthority("entity-hierarchy://ttd")).toBe("ttd");
    expect(uriAuthority("targeting-types://")).toBe("");
  });
});

describe("resource URIs are namespaced by server (#235)", () => {
  it("every server has a registry tool_prefix", () => {
    for (const pkg of fleetPackages()) expect(prefixOf.get(pkg), pkg).toMatch(/^[a-z0-9_]+$/);
  });

  it.each(fleetPackages())(
    "%s: every resource URI and template has the tool prefix as its authority",
    (pkg) => {
      const { uris, templates } = servedBy(pkg);
      const wrong = [...uris, ...templates].filter((u) => uriAuthority(u) !== prefixOf.get(pkg));
      expect(wrong, `${pkg} must publish {kind}://${prefixOf.get(pkg)}[/...]`).toEqual([]);
    }
  );

  it("no resource URI or template is registered by two servers", () => {
    const owners = new Map();
    for (const pkg of fleetPackages()) {
      const { uris, templates } = servedBy(pkg);
      for (const key of [...uris, ...templates.map((t) => `template ${placeholderShape(t)}`)]) {
        owners.set(key, [...(owners.get(key) ?? []), pkg]);
      }
    }
    const shared = [...owners].filter(([, pkgs]) => pkgs.length > 1);
    expect(shared.map(([key, pkgs]) => `${key}: ${pkgs.join(", ")}`)).toEqual([]);
  });

  it("no server's resource URI falls under another server's template", () => {
    const problems = [];
    for (const owner of fleetPackages()) {
      for (const template of servedBy(owner).templates) {
        const pattern = templateRegExp(template);
        for (const other of fleetPackages()) {
          if (other === owner) continue;
          for (const uri of servedBy(other).uris) {
            if (pattern.test(uri)) problems.push(`${other} ${uri} matches ${owner} ${template}`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });
});

describe("resource URIs named in fleet text exist", () => {
  const fleetServed = { uris: new Set(), templates: [] };
  for (const pkg of fleetPackages()) {
    const { uris, templates } = servedBy(pkg);
    for (const u of uris) fleetServed.uris.add(u);
    fleetServed.templates.push(...templates);
  }

  it.each(fleetPackages())(
    "%s: instructions, tools, prompts and resources name only served URIs",
    (pkg) => {
      const { instructions, tools, prompts, resources } = serverSnapshot(pkg);
      const texts = [
        { where: "instructions", text: instructions },
        ...tools.map((t) => ({
          where: `tool ${t.name}`,
          text: `${t.description ?? ""}\n${JSON.stringify(t.inputSchema ?? {})}`,
        })),
        // The snapshot renders a prompt with each required argument set to
        // `x`, so `entity-schema://ttd/{entityType}` comes back as
        // `entity-schema://ttd/x`: read that segment as the placeholder it was.
        ...prompts.flatMap(({ prompt, renders }) =>
          renders.map(({ text }) => ({
            where: `prompt ${prompt.name}`,
            text: text.replace(/(:\/\/[^\s`'"]*?\/)x(?=[/\s`'".,)]|$)/g, "$1{x}"),
          }))
        ),
        ...resources.map(({ uri, text }) => ({ where: `resource ${uri}`, text })),
      ];
      expect(texts.length).toBeGreaterThan(0);

      const problems = new Set();
      for (const { where, text } of texts) {
        for (const ref of resourceUriReferences(text)) {
          if (!resolves(ref, fleetServed)) problems.add(`${where}: ${ref}`);
        }
      }
      expect([...problems].sort()).toEqual([]);
    }
  );

  it.each(registry.servers.map((s) => s.package))(
    "%s: every registry.json resource is one the server serves",
    (pkg) => {
      const entry = registry.servers.find((s) => s.package === pkg);
      const served = servedBy(pkg);
      const unknown = (entry.resources ?? []).filter((ref) => !resolves(ref, served));
      expect(unknown).toEqual([]);
    }
  );
});

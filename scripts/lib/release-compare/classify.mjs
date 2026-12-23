// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Sorting a release's changes for a reviewer: which kind of file changed, and
// which words in a changed declaration suggest what to look at.
//
// A signal is a keyword hint. It says where to look first; the lack of one says
// nothing, and the report repeats that.

import { TOKEN_SEPARATOR } from "./source-graph.mjs";

export const SIGNALS = Object.freeze({
  authentication: {
    file: /\/src\/auth\/|session-wiring|session-services|\/transports?\//,
    code: /auth|credential|oauth|jwt|jwks|bearer|fingerprint|secret|refresh_?token|access_?token|session_?key|principal/i,
  },
  account_scope: {
    file: /account-scope|payload-target|id-form|allowed-accounts/,
    code: /account_?scope|bound[A-Z]\w*(Id|Urn)|allowed_?accounts?|(account|advertiser|customer|profile|partner|seat)_?(ids?|urn)|id_?forms?|target_?conflicts?|parent_?id|entity_?ids?\b/i,
  },
  financial_execution: {
    file: /budget|pacing|\/money\/|\/governance\/|bids?[.-]/,
    code: /budget|\bbids?\b|bid_?(amount|price|list|micros)|(adjust|max|current|new|previous)_?bids?|spend|amount|currency|minor_?units?|micros|price|decision_?token|\bjti\b|approval/i,
  },
  verification_sensitive: {
    file: /snapshot|write-outcome|dry-run|confirmation|elicitation/,
    code: /snapshot|write_?outcome|read_?partner|dry_?run|idempoten|retr(y|ies)|rate_?limit|elicit|confirm|expected_?post_?state|partial_?failure/i,
  },
});

/**
 * The tokens between the first and the last difference, with a little context.
 * A window rather than a set of changed words, because moving a line changes
 * behaviour without adding or removing a word.
 */
export function changedWindow(before, after, context = 8) {
  if (before === undefined) return after.split(TOKEN_SEPARATOR);
  if (after === undefined) return before.split(TOKEN_SEPARATOR);
  const a = before.split(TOKEN_SEPARATOR);
  const b = after.split(TOKEN_SEPARATOR);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail += 1;
  const cut = (t) => t.slice(Math.max(0, head - context), t.length - Math.max(0, tail - context));
  return [...cut(a), ...cut(b)];
}

export function signalsOf({ file, name, before, after }) {
  const text = [name, ...changedWindow(before, after)].join(" ");
  return Object.entries(SIGNALS)
    .filter(([, rule]) => rule.file.test(file) || rule.code.test(text))
    .map(([signal]) => signal);
}

const FILE_KINDS = [
  ["test", /(^|\/)(tests?|__tests__|testkit|fixtures)\/|\.test\.(ts|mjs)$|^vitest\.config/],
  ["verification_evidence", /\/(routed-)?verification\.json$/],
  ["source", /^packages\/[^/]+\/src\/.*\.ts$/],
  ["source_data", /^packages\/[^/]+\/src\//],
  ["ci", /^\.github\//],
  [
    "deployment",
    /^terraform\/|^Dockerfile|^\.dockerignore|^cloudbuild|^scripts\/(deploy|smoke-test|create-secrets|init-gcp-project)\.sh$|^scripts\/lib\/serving-revisions\.mjs$/,
  ],
  [
    "build_inputs",
    /(^|\/)package\.json$|^pnpm-(lock|workspace)\.yaml$|(^|\/)tsconfig[^/]*\.json$|^turbo\.json$|(^|\/)\.npmrc$/,
  ],
  [
    "published_metadata",
    /^registry\.json$|\/server\.json$|^platform-facts\.json$|^packages\/[^/]+\/(LICENSE|\.npmignore)/,
  ],
  ["documentation", /\.md$|^docs\//],
  [
    "tooling",
    /^(scripts|evals|conformance|templates|examples)\/|^packages\/[^/]+\/scripts\/|^\.(prettier|git)|eslint\.config/,
  ],
];

/** The kind of a repository path, or `unclassified` for one no rule knows. */
export function fileKind(path) {
  return FILE_KINDS.find(([, rule]) => rule.test(path))?.[0] ?? "unclassified";
}

/** Every `name -> versions` in a pnpm lockfile's `packages:` section. */
function lockedVersions(lockfile) {
  const out = new Map();
  const section = /^packages:\n([\s\S]*?)(?=^snapshots:|$(?![\s\S]))/m.exec(lockfile ?? "")?.[1];
  for (const [, id] of (section ?? "").matchAll(/^ {2}'?(@?[^'\s@][^'\s]*@[^'\s]+?)'?:$/gm)) {
    const at = id.lastIndexOf("@");
    const name = id.slice(0, at);
    if (!out.has(name)) out.set(name, []);
    out.get(name).push(id.slice(at + 1));
  }
  return out;
}

export function diffDependencies(fromLock, toLock) {
  const a = lockedVersions(fromLock);
  const b = lockedVersions(toLock);
  return [...new Set([...a.keys(), ...b.keys()])]
    .sort()
    .map((name) => ({
      name,
      from: (a.get(name) ?? []).sort(),
      to: (b.get(name) ?? []).sort(),
    }))
    .filter((d) => d.from.join() !== d.to.join());
}

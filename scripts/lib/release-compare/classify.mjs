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

export function signalsOf({ file, name, before, after, targets = [] }) {
  // With the same tokens only the targets differ, so the window would be noise.
  const window = before === after ? [] : changedWindow(before, after);
  const text = [name, ...targets, ...window].join(" ");
  return Object.entries(SIGNALS)
    .filter(([, rule]) => rule.file.test(file) || rule.code.test(text))
    .map(([signal]) => signal);
}

const FILE_KINDS = [
  ["test", /^packages\/[^/]+\/src\/testkit\/|\.test\.[a-z]+$|^vitest\.config/],
  // Before the test folders: anything else under src ships, whatever it is called.
  ["source", /^packages\/[^/]+\/src\/.*\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/],
  ["source_data", /^packages\/[^/]+\/src\//],
  ["test", /(^|\/)(tests?|__tests__|fixtures)\//],
  ["verification_evidence", /\/(routed-)?verification\.json$/],
  ["ci", /^\.github\//],
  // Shipped in the package, though it is a text file.
  ["published_metadata", /^packages\/[^/]+\/LICENSE/],
  // Before deployment: terraform/README.md builds nothing.
  ["documentation", /\.md$|^docs\//],
  [
    "deployment",
    /^terraform\/|^Dockerfile|^\.dockerignore|^cloudbuild|^scripts\/(deploy|smoke-test|create-secrets|init-gcp-project)\.sh$|^scripts\/lib\/serving-revisions\.mjs$/,
  ],
  [
    "build_inputs",
    /(^|\/)package\.json$|^pnpm-(lock|workspace)\.yaml$|(^|\/)tsconfig[^/]*\.json$|^turbo\.json$|(^|\/)\.npmrc$|^patches\//,
  ],
  [
    "published_metadata",
    /^registry\.json$|\/server\.json$|^platform-facts\.json$|^packages\/[^/]+\/\.npmignore/,
  ],
  [
    "tooling",
    /^(scripts|evals|conformance|templates|examples)\/|^packages\/[^/]+\/scripts\/|^\.(prettier|git)|eslint\.config/,
  ],
];

/** The kind of a repository path, or `unclassified` for one no rule knows. */
export function fileKind(path) {
  return FILE_KINDS.find(([, rule]) => rule.test(path))?.[0] ?? "unclassified";
}

/** The subset of YAML a pnpm lockfile uses: nested maps, scalars, `{...}` kept as text. */
function parseLockfile(text) {
  const root = {};
  const stack = [{ indent: -1, node: root }];
  for (const line of (text ?? "").split(/\r?\n/)) {
    const entry = /^( *)(?:'((?:[^']|'')*)'|([^'\s][^:]*(?::[^\s:][^:]*)*)):(?: (.*))?$/.exec(line);
    if (!entry) continue;
    const indent = entry[1].length;
    while (stack.at(-1).indent >= indent) stack.pop();
    const key = entry[2] ?? entry[3];
    const value = entry[4]?.replace(/^'(.*)'$/, "$1");
    if (value === undefined || value === "{}") {
      const node = {};
      stack.at(-1).node[key] = node;
      stack.push({ indent, node });
    } else stack.at(-1).node[key] = value;
  }
  return root;
}

const withoutPeers = (id) => id.replace(/\(.*$/, "");

/** Everything installed for `packages/<pkg>` at run time, as `id -> resolution`. */
function runtimeClosure(lock, pkg) {
  const out = new Map();
  const seen = new Set();
  const visit = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    out.set(id, JSON.stringify(lock.packages?.[withoutPeers(id)] ?? "not in the lockfile"));
    const { dependencies = {}, optionalDependencies = {} } = lock.snapshots?.[id] ?? {};
    for (const [name, version] of Object.entries({ ...dependencies, ...optionalDependencies }))
      visit(lock.snapshots?.[version] ? version : `${name}@${version}`);
  };
  const importer = (path) => {
    if (seen.has(path)) return;
    seen.add(path);
    const { dependencies = {}, optionalDependencies = {} } = lock.importers?.[path] ?? {};
    for (const [name, d] of Object.entries({ ...dependencies, ...optionalDependencies })) {
      const linked = /^link:(?:\.\.\/)*(?:packages\/)?(.+)$/.exec(d.version);
      if (linked) importer(`packages/${linked[1]}`);
      else visit(lock.snapshots?.[d.version] ? d.version : `${name}@${d.version}`);
    }
  };
  importer(`packages/${pkg}`);
  return out;
}

/**
 * Third-party changes: every locked package whose versions or integrity differ,
 * the lockfile sections that steer resolution, and per server what of it is
 * installed at run time.
 */
export function diffDependencies(fromText, toText, servers = []) {
  const a = parseLockfile(fromText);
  const b = parseLockfile(toText);
  const group = (lock) => {
    const out = new Map();
    for (const [id, entry] of Object.entries(lock.packages ?? {})) {
      const at = id.lastIndexOf("@");
      const name = id.slice(0, at);
      if (!out.has(name)) out.set(name, new Map());
      out.get(name).set(id.slice(at + 1), JSON.stringify(entry));
    }
    return out;
  };
  const x = group(a);
  const y = group(b);
  const text = (m) => JSON.stringify([...(m ?? [])].sort());
  const packages = [...new Set([...x.keys(), ...y.keys()])]
    .sort()
    .filter((name) => text(x.get(name)) !== text(y.get(name)))
    .map((name) => {
      const from = [...(x.get(name)?.keys() ?? [])].sort();
      const to = [...(y.get(name)?.keys() ?? [])].sort();
      return { name, from, to, sameVersionOtherContent: from.join() === to.join() };
    });
  const settings = [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((k) => !["packages", "snapshots", "importers"].includes(k))
    .filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  const byServer = {};
  for (const pkg of servers) {
    const p = runtimeClosure(a, pkg);
    const q = runtimeClosure(b, pkg);
    const patched = settings.includes("patchedDependencies") ? ["patchedDependencies"] : [];
    byServer[pkg] = [
      ...new Set(
        [...p.keys(), ...q.keys()].filter((id) => p.get(id) !== q.get(id)).map(withoutPeers)
      ),
      ...patched,
    ].sort();
  }
  return { packages, settings, byServer };
}

/**
 * The pull request a commit subject names. A squash merge ends in `(#N)`, but so
 * does a commit inside a branch that mentions an issue, so that form counts only
 * on the first-parent line.
 */
export function pullRequestOf(subject, onFirstParentLine) {
  const merge = /^Merge pull request #(\d+)/.exec(subject);
  const squash = onFirstParentLine && /\(#(\d+)\)$/.exec(subject);
  return merge || squash ? Number((merge || squash)[1]) : null;
}

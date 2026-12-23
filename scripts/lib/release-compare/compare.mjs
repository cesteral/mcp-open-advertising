// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// The release comparison (see docs/guides/comparing-releases.md). Pure: the CLI
// collects both releases, this builds the report object, so tests drive it
// without git or a build.
//
// WHAT IT MAY SAY. It reports differences and gaps in its own knowledge. It has
// no value meaning "fine": a tool it found nothing on is `no_change_detected`,
// which is a statement about this program, and every list of limits travels
// inside the report. It reads verification ledgers and never writes one.

import { computeDefinitionHash } from "@cesteral/contract-hash";
import { resolveVerification } from "../verification-ledger.mjs";
import { resolveRouted } from "../routed-verification-ledger.mjs";
import { diffDefinition, stable } from "./schema-diff.mjs";
import { diffDependencies, fileKind, signalsOf } from "./classify.mjs";

export const REPORT_VERSION = 1;

/** Every value `tools[].change` can take, most to least specific. */
export const CHANGES = Object.freeze([
  "added",
  "removed",
  "definition_changed",
  "code_changed",
  "shared_runtime_changed",
  "dependencies_changed",
  "no_change_detected",
]);

/** Every value `tools[].evidence.finding` can take. */
export const EVIDENCE_FINDINGS = Object.freeze([
  "no_live_evidence",
  "live_record_removed",
  "tool_removed",
  "definition_no_longer_matches",
  "already_out_of_date_before",
  "definition_matches_the_record_again",
  "recorded_between_on_another_definition",
  "recorded_between_these_releases",
  "recorded_between_and_code_changed",
  "same_definition_code_changed",
  "same_definition_shared_runtime_changed",
  "same_definition_dependencies_changed",
  "same_definition_no_change_detected",
]);

/** Every value `tools[].admission.effect` can take. */
export const ADMISSION_EFFECTS = Object.freeze([
  "not_governed",
  "governance_removed",
  "tool_removed",
  "new_hash_not_yet_admitted",
  "new_hash_in_admitted_list",
  "same_hash_hides_a_code_change",
  "same_hash",
]);

export const LIMITS = Object.freeze([
  "Code is traced statically. Calls through a value whose type is unknown, or through a name computed at run time, are linked by name where possible and counted under cannotDetermine.untraceableCalls. Code run by eval, a child process or a library calling back by convention is not followed.",
  "A platform changing its API, or behaving differently from its documentation, is not visible in either release.",
  "Servers are booted with default settings. A tool, limit or default that only an environment variable turns on is compared as source code, not as an advertised definition.",
  "Third-party dependencies are compared by locked version and integrity. What changed inside them is not read.",
  "The container's base image, Node version and deployment settings are compared only as changed files.",
  "Signals are keyword matches on the changed code. A missing signal does not mean that the area is unaffected.",
  "Live evidence is matched by definition hash. When it was recorded against older code with the same hash, only changes between these two releases are visible here.",
  "Whether a deployed service runs either release is not checked.",
]);

const byKey = (g) => new Map(g.decls.map((d) => [d.key, d]));
const pkgOf = (key) => key.split("/")[1];
const GUIDANCE = /\/mcp-server\/(resources|prompts)\//;

/** Breadth-first: `key -> the key it was reached from` (null for a start). */
export function reach(decls, starts, stop = () => false) {
  const via = new Map();
  const queue = [];
  for (const s of starts) {
    if (!decls.has(s) || via.has(s)) continue;
    via.set(s, null);
    queue.push(s);
  }
  for (let i = 0; i < queue.length; i += 1) {
    for (const ref of decls.get(queue[i]).refs) {
      if (via.has(ref) || !decls.has(ref) || stop(ref)) continue;
      via.set(ref, queue[i]);
      queue.push(ref);
    }
  }
  return via;
}

/** Exports of both releases that lead elsewhere now, and removed ones. */
function switchedExports(from, to) {
  const nameOf = (e) => e.split(" -> ")[0];
  return from.filter((e) => !to.includes(e)).map(nameOf);
}

const chain = (via, key) => {
  const out = [key];
  for (let k = via.get(key); k; k = via.get(k)) out.unshift(k);
  return out.map((k) => k.split("#")[1]);
};

/** Did a package.json change in nothing but its own version? */
function onlyVersion(from, to, path) {
  const pkg = path.split("/")[1];
  const rest = (side) => stable({ ...side.manifests[pkg], version: null });
  return from.manifests[pkg] && to.manifests[pkg] ? rest(from) === rest(to) : false;
}

function changedDeclarations(from, to) {
  const a = byKey(from);
  const b = byKey(to);
  const changed = new Map();
  for (const key of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(key);
    const y = b.get(key);
    // Same tokens, other targets: an import or a type now leads somewhere else.
    const retargeted = x && y && x.targets.join() !== y.targets.join();
    const targets = retargeted && {
      from: x.targets.filter((t) => !y.targets.includes(t)),
      to: y.targets.filter((t) => !x.targets.includes(t)),
    };
    if (x && y && x.tokens === y.tokens && !retargeted) continue;
    const { file, name } = y ?? x;
    changed.set(key, {
      key,
      file,
      name,
      change: !x ? "added" : !y ? "removed" : x.tokens === y.tokens ? "retargeted" : "modified",
      ...(targets ? { targets } : {}),
      // Types are erased at build, so a type alone cannot change what runs.
      typeOnly: (x?.typeOnly ?? true) && (y?.typeOnly ?? true),
      signals: signalsOf({
        file,
        name,
        before: x?.tokens,
        after: y?.tokens,
        targets: targets ? [...targets.from, ...targets.to] : [],
      }),
    });
  }
  return changed;
}

/** Calls each tool; reported for every tool of a server, so a tool's own trace ends here. */
const REGISTRATION =
  "packages/shared/src/utils/mcp/tool-handler-factory.ts#registerToolsFromDefinitions";

/** What one release's code can reach, per tool and per server. */
function reachability(graph, toolsByPackage) {
  const decls = byKey(graph);
  const toolRoots = new Set(Object.values(graph.roots).flat());
  const perTool = new Map();
  const perServer = new Map();
  const guidance = new Map();
  for (const [pkg, tools] of Object.entries(toolsByPackage)) {
    // A server process holds its own package and the libraries, never another
    // server, so shared code cannot lead a tool into one.
    const foreign = (k) => pkgOf(k) !== pkg && pkgOf(k).endsWith("-mcp");
    const own = (k) => foreign(k) || k === REGISTRATION;
    for (const tool of tools) {
      const roots = graph.roots[tool] ?? [];
      perTool.set(`${pkg}/${tool}`, { roots, via: reach(decls, roots, own) });
    }
    // What runs for every call: the entry point down to, but not into, the tools.
    const modules = [...decls.keys()].filter(
      (k) => k.endsWith("#<module>") && (pkgOf(k) === pkg || !pkgOf(k).endsWith("-mcp"))
    );
    const entry = [...decls.keys()].filter((k) =>
      k.startsWith(`packages/${pkg}/src/mcp-server/server.ts#`)
    );
    const starts = [...entry, ...modules].filter((k) => !GUIDANCE.test(k));
    perServer.set(
      pkg,
      reach(decls, starts, (k) => foreign(k) || toolRoots.has(k) || GUIDANCE.test(k))
    );
    const texts = [...decls.keys()].filter((k) => pkgOf(k) === pkg && GUIDANCE.test(k));
    guidance.set(pkg, reach(decls, texts, foreign));
  }
  return { decls, perTool, perServer, guidance };
}

/** The changed, runtime declarations in a reached set, from either release. */
function hits(changed, vias) {
  const found = new Map();
  for (const via of vias) {
    if (!via) continue;
    for (const key of via.keys()) {
      const c = changed.get(key);
      if (c && !c.typeOnly && !found.has(key)) found.set(key, chain(via, key));
    }
  }
  return found;
}

function surfaceDiff(from, to) {
  if (!from || !to) return [];
  const out = [];
  const compare = (what, a, b) => {
    if (stable(a) !== stable(b)) out.push(what);
  };
  compare("instructions", from.instructions, to.instructions);
  compare("capabilities", from.capabilities, to.capabilities);
  compare("resourceTemplates", from.resourceTemplates, to.resourceTemplates);
  compare("cacheHints", from.cacheHints, to.cacheHints);
  const named = (what, a, b, id) => {
    const x = new Map(a.map((e) => [id(e), e]));
    const y = new Map(b.map((e) => [id(e), e]));
    for (const k of [...new Set([...x.keys(), ...y.keys()])].sort())
      if (stable(x.get(k)) !== stable(y.get(k)))
        out.push(`${what} ${k} ${!x.has(k) ? "added" : !y.has(k) ? "removed" : "changed"}`);
  };
  named("prompt", from.prompts, to.prompts, (p) => p.prompt.name);
  named("resource", from.resources, to.resources, (r) => r.uri);
  return out;
}

/**
 * @param {object} from  One release:
 *   { ref, sha, wire, graph, snapshot, ledgers, routed, manifests, lockfile }
 * @param {object} to    The other, same shape.
 * @param {object} context
 * @param {Array<{ path: string, status: string }>} context.files  `git diff --name-status`.
 * @param {Record<string, number[]>} [context.pullRequests]  path -> PR numbers.
 * @param {Array<{ tag: string, snapshot: object }>} [context.tags]  Published hash snapshots.
 * @param {string[] | null} [context.admittedHashes]  The application's admitted hashes, if given.
 */
export function compareReleases(from, to, context) {
  const { files, pullRequests = {}, tags = [], admittedHashes = null } = context;
  const admitted = admittedHashes && new Set(admittedHashes);
  const changed = changedDeclarations(from.graph, to.graph);
  const listed = (side) =>
    Object.fromEntries(Object.entries(side.wire).map(([p, s]) => [p, s.tools.map((t) => t.name)]));
  const a = reachability(from.graph, listed(from));
  const b = reachability(to.graph, listed(to));
  const packages = [...new Set([...Object.keys(from.wire), ...Object.keys(to.wire)])].sort();

  const dependencies = diffDependencies(from.lockfile, to.lockfile, packages);
  const attributed = new Set();
  const affects = new Map(
    [...changed.keys()].map((k) => [k, { tools: [], servers: [], guidance: [] }])
  );
  const cannot = {
    toolsWithoutTracedCode: [],
    changedCodeNotTraced: [],
    linkageChanges: [],
    sourceNotRead: [],
    buildInputsChanged: [],
    deploymentChanged: [],
    hashDisagreements: [],
    untraceableCalls: [],
    unclassifiedFiles: [],
    toolsDefinedButNotAdvertised: [],
    missingInputs: [],
  };
  if (!admitted)
    cannot.missingInputs.push(
      "No admitted-hash list was given (--admitted), so admission is described from the hashes alone."
    );

  const tools = [];
  const packageRows = [];
  for (const pkg of packages) {
    const runtime = hits(changed, [a.perServer.get(pkg), b.perServer.get(pkg)]);
    for (const key of runtime.keys()) {
      attributed.add(key);
      affects.get(key).servers.push(pkg);
    }
    const guidance = hits(changed, [a.guidance.get(pkg), b.guidance.get(pkg)]);
    for (const key of guidance.keys()) {
      attributed.add(key);
      affects.get(key).guidance.push(pkg);
    }
    const dependencyChanges = dependencies.byServer[pkg] ?? [];

    packageRows.push({
      package: pkg,
      version: {
        from: from.manifests[pkg]?.version ?? null,
        to: to.manifests[pkg]?.version ?? null,
      },
      sharedRuntimeChanges: [...runtime.keys()].sort(),
      promptAndResourceCodeChanges: [...guidance.keys()].sort(),
      runtimeDependencyChanges: dependencyChanges,
      otherAdvertisedChanges: surfaceDiff(from.wire[pkg], to.wire[pkg]),
    });

    const before = new Map((from.wire[pkg]?.tools ?? []).map((t) => [t.name, t]));
    const after = new Map((to.wire[pkg]?.tools ?? []).map((t) => [t.name, t]));
    for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
      const id = `${pkg}/${name}`;
      const x = before.get(name);
      const y = after.get(name);
      const oldHash = x ? computeDefinitionHash(x) : null;
      const newHash = y ? computeDefinitionHash(y) : null;
      const moved = Boolean(x && y && oldHash !== newHash);
      const definitionDiff = x && y ? diffDefinition(x, y) : null;
      const differs = definitionDiff && Object.values(definitionDiff).some((d) => d.length > 0);

      for (const [side, hash] of [
        [from, oldHash],
        [to, newHash],
      ]) {
        const committed = side.snapshot?.[pkg]?.[name] ?? null;
        if (committed !== hash)
          cannot.hashDisagreements.push(
            `${id}: ${side.ref} commits ${committed ?? "no hash"}, its built server gives ${hash ?? "no tool"}`
          );
      }
      if (moved !== Boolean(differs) && x && y)
        cannot.hashDisagreements.push(
          `${id}: ${moved ? "the hash moved but no differing field was found" : "a field differs but the hash did not move"}`
        );

      const ta = a.perTool.get(id);
      const tb = b.perTool.get(id);
      const own = hits(changed, [tb?.via, ta?.via]);
      for (const key of own.keys()) {
        attributed.add(key);
        affects.get(key).tools.push(id);
      }
      const untraced = (x && !ta?.roots.length) || (y && !tb?.roots.length);
      if (untraced) cannot.toolsWithoutTracedCode.push(id);
      const blind = [...(tb?.via ?? ta?.via ?? new Map()).keys()].reduce(
        (n, k) => n + ((tb ? b : a).decls.get(k)?.blind ?? 0),
        0
      );

      const definition = y ?? x;
      const governed = Boolean(definition.annotations?.cesteral);
      const wasGoverned = Boolean(x?.annotations?.cesteral);
      const write = definition.annotations?.readOnlyHint !== true;
      const change = !x
        ? "added"
        : !y
          ? "removed"
          : moved || differs
            ? "definition_changed"
            : own.size > 0
              ? "code_changed"
              : runtime.size > 0
                ? "shared_runtime_changed"
                : dependencyChanges.length > 0
                  ? "dependencies_changed"
                  : "no_change_detected";

      const code = [...own]
        .map(([key, path]) => ({
          declaration: key,
          change: changed.get(key).change,
          signals: changed.get(key).signals,
          reachedThrough: path,
        }))
        .sort((p, q) => (p.declaration < q.declaration ? -1 : 1));

      const evidence = evidenceOf({
        fromEntry: from.ledgers[pkg]?.[name],
        toEntry: to.ledgers[pkg]?.[name],
        fromRouted: from.routed[pkg]?.[name],
        toRouted: to.routed[pkg]?.[name],
        oldHash,
        newHash,
        codeChanged: own.size > 0,
        runtimeChanged: runtime.size > 0,
        dependenciesChanged: dependencyChanges.length > 0,
        releases: (hash) => tags.filter((t) => t.snapshot[pkg]?.[name] === hash).map((t) => t.tag),
      });

      const admission = {
        effect: !y
          ? wasGoverned
            ? "tool_removed"
            : "not_governed"
          : !governed
            ? wasGoverned
              ? "governance_removed"
              : "not_governed"
            : !x || moved
              ? admitted?.has(newHash)
                ? "new_hash_in_admitted_list"
                : "new_hash_not_yet_admitted"
              : own.size > 0 || runtime.size > 0 || dependencyChanges.length > 0
                ? "same_hash_hides_a_code_change"
                : "same_hash",
        fromHashInAdmittedList: admitted && oldHash ? admitted.has(oldHash) : null,
        toHashInAdmittedList: admitted && newHash ? admitted.has(newHash) : null,
      };

      const reasons = [];
      if (change !== "no_change_detected") reasons.push(change);
      if (code.length > 0 && change !== "code_changed") reasons.push("code_changed");
      if (runtime.size > 0 && change !== "shared_runtime_changed")
        reasons.push("shared_runtime_changed");
      if (dependencyChanges.length > 0 && change !== "dependencies_changed")
        reasons.push("dependencies_changed");
      if (untraced) reasons.push("code_not_traced");
      if (blind > 0) reasons.push("calls_not_followed");

      tools.push({
        package: pkg,
        tool: name,
        write,
        governed,
        change,
        hash: { from: oldHash, to: newHash, moved },
        definitionDiff: differs ? definitionDiff : null,
        code,
        sharedRuntimeChanges: runtime.size,
        signals: [...new Set(code.flatMap((c) => c.signals))].sort(),
        evidence,
        admission,
        untraceableCalls: blind,
        personMustReview: reasons,
      });
    }
  }

  for (const side of [from, to]) {
    const advertised = new Set(Object.values(listed(side)).flat());
    for (const name of Object.keys(side.graph.roots))
      if (!advertised.has(name)) cannot.toolsDefinedButNotAdvertised.push(`${name} (${side.ref})`);
  }

  const declarations = [...changed.values()].map((c) => ({
    declaration: c.key,
    change: c.change,
    ...(c.targets ? { targets: c.targets } : {}),
    typeOnly: c.typeOnly,
    signals: c.signals,
    pullRequests: pullRequests[c.file] ?? [],
    tools: affects.get(c.key).tools,
    allToolsOfServers: affects.get(c.key).servers,
    promptsAndResourcesOfServers: affects.get(c.key).guidance,
  }));
  for (const c of changed.values())
    if (!c.typeOnly && !attributed.has(c.key)) cannot.changedCodeNotTraced.push(c.key);
  cannot.untraceableCalls = to.graph.decls
    .filter((d) => d.blind > 0)
    .map((d) => ({ declaration: d.key, calls: d.blind }));

  // Which tools each pull request can affect. By file, not by line: a PR that
  // changed another declaration of the same file is listed with this one too.
  const kindOf = new Map(tools.map((t) => [`${t.package}/${t.tool}`, t.write]));
  const perPr = new Map();
  for (const d of declarations) {
    if (d.typeOnly) continue;
    for (const pr of d.pullRequests) {
      if (!perPr.has(pr)) perPr.set(pr, { reads: new Set(), writes: new Set(), all: new Set() });
      const row = perPr.get(pr);
      for (const t of d.tools) (kindOf.get(t) ? row.writes : row.reads).add(t);
      for (const s of d.allToolsOfServers) row.all.add(s);
    }
  }
  const pullRequestRows = [...perPr]
    .sort(([p], [q]) => p - q)
    .map(([number, row]) => ({
      number,
      readTools: [...row.reads].sort(),
      writeTools: [...row.writes].sort(),
      allToolsOfServers: [...row.all].sort(),
    }));

  const perFile = {};
  for (const c of changed.values()) perFile[c.file] = (perFile[c.file] ?? 0) + 1;
  const fileRows = files.map(({ path, status }) => {
    const kind = fileKind(path);
    if (kind === "unclassified") cannot.unclassifiedFiles.push(path);
    const row = { path, status, kind, pullRequests: pullRequests[path] ?? [] };
    // Said rather than dropped: a re-export is part of the package's interface.
    if (kind === "source") {
      row.changedDeclarations = perFile[path] ?? 0;
      const x = from.graph.files[path];
      const y = to.graph.files[path];
      if ((!x && !y) || (status !== "added" && !x) || (status !== "removed" && !y))
        cannot.sourceNotRead.push(path);
      else if (x && y) {
        const common = (p, q) => p.order.filter((o) => q.order.includes(o)).join("\n");
        const reordered = common(x, y) !== common(y, x);
        if (reordered) cannot.linkageChanges.push(`${path}: the order in which it runs on load`);
        // Its users in this repository are reported where they are; one outside
        // it, or one that reads the exports as a list, is not. A new export is a
        // change to neither.
        const switched = switchedExports(x.exports, y.exports);
        if (switched.length)
          cannot.linkageChanges.push(`${path}: what its exports lead to (${switched.join(", ")})`);
        if (!row.changedDeclarations && !reordered && !switched.length)
          row.note =
            x.links === y.links
              ? "No code change found: only comments or formatting."
              : "Only its import and export statements changed.";
      }
    }
    if (kind === "source_data") cannot.sourceNotRead.push(path);
    if (kind === "build_inputs" && !(path.endsWith("package.json") && onlyVersion(from, to, path)))
      cannot.buildInputsChanged.push(path);
    if (kind === "deployment") cannot.deploymentChanged.push(path);
    return row;
  });

  // A gap that no tool could be tied to is a doubt about every tool that could
  // run the file: those of its server, or all of them.
  const open = [
    ...cannot.changedCodeNotTraced,
    ...cannot.linkageChanges,
    ...cannot.sourceNotRead,
    ...cannot.buildInputsChanged,
    ...cannot.deploymentChanged,
    ...cannot.unclassifiedFiles,
  ].map((path) => /^packages\/([^/]+-mcp)\//.exec(path)?.[1] ?? "every");
  for (const t of tools) {
    if (open.includes("every") || open.includes(t.package))
      t.personMustReview.push("release_has_changes_not_tied_to_a_tool");
    if (t.personMustReview.length === 0)
      t.personMustReview.push("nothing_found_is_not_a_clearance");
  }

  const count = (list, of) =>
    Object.fromEntries(list.map((v) => [v, tools.filter((t) => of(t) === v).length]));
  return {
    reportVersion: REPORT_VERSION,
    notice:
      "This report lists differences for a person to review. It does not judge a release or a tool, admits nothing and is not verification evidence.",
    from: { ref: from.ref, sha: from.sha },
    to: { ref: to.ref, sha: to.sha },
    summary: {
      tools: tools.length,
      hashesMoved: tools.filter((t) => t.hash.moved).length,
      byChange: count(CHANGES, (t) => t.change),
      byEvidence: count(EVIDENCE_FINDINGS, (t) => t.evidence.finding),
      byAdmission: count(ADMISSION_EFFECTS, (t) => t.admission.effect),
      codeChangedWithoutHashMove: tools.filter((t) => !t.hash.moved && t.code.length > 0).length,
      changedDeclarations: changed.size,
    },
    cannotDetermine: cannot,
    limits: [...LIMITS],
    packages: packageRows,
    libraries: [...new Set([...Object.keys(from.manifests), ...Object.keys(to.manifests)])]
      .filter((p) => !packages.includes(p))
      .sort()
      .map((p) => ({
        package: p,
        version: { from: from.manifests[p]?.version ?? null, to: to.manifests[p]?.version ?? null },
      })),
    tools,
    declarations,
    pullRequests: pullRequestRows,
    dependencies: { packages: dependencies.packages, settings: dependencies.settings },
    files: fileRows,
  };
}

function evidenceOf(input) {
  const { fromEntry, toEntry, fromRouted, toRouted, oldHash, newHash, releases } = input;
  const former = fromEntry?.status === "live-verified" ? fromEntry : null;
  const live = toEntry?.status === "live-verified" ? toEntry : null;
  const out = {
    finding: "no_live_evidence",
    shippedStatus: {
      from: oldHash ? resolveVerification(fromEntry, oldHash).status : null,
      to: newHash ? resolveVerification(toEntry, newHash).status : null,
    },
    throughGateway: {
      from: oldHash ? resolveRouted(fromRouted, oldHash).status : null,
      to: newHash ? resolveRouted(toRouted, newHash).status : null,
      recordedAt: (toRouted ?? fromRouted)?.verifiedAt ?? null,
    },
  };
  const record = live ?? former;
  if (!record) return out;
  out.recordedAt = record.verifiedAt ?? null;
  out.recordedAgainstHash = record.verifiedDefinitionHash;
  // The definition matches there; whether the code did is not recorded anywhere.
  out.releasesWithThatDefinition = releases(record.verifiedDefinitionHash);
  if (!live || !newHash) {
    out.finding = newHash ? "live_record_removed" : "tool_removed";
    return out;
  }
  const sameRun = ["status", "verifiedAt", "verifiedDefinitionHash"].every(
    (k) => fromEntry?.[k] === toEntry[k]
  );
  const { codeChanged, runtimeChanged, dependenciesChanged } = input;
  out.recordTextEdited = sameRun && stable(fromEntry) !== stable(toEntry);
  out.changedBetweenReleases = {
    definition: oldHash !== newHash,
    code: codeChanged,
    sharedRuntime: runtimeChanged,
    dependencies: dependenciesChanged,
  };
  if (live.verifiedDefinitionHash !== newHash)
    out.finding = !sameRun
      ? "recorded_between_on_another_definition"
      : out.shippedStatus.from === "live-verified"
        ? "definition_no_longer_matches"
        : "already_out_of_date_before";
  else if (!sameRun)
    // Whether the run came before or after the change is for a person to find out.
    out.finding =
      codeChanged || runtimeChanged || dependenciesChanged
        ? "recorded_between_and_code_changed"
        : "recorded_between_these_releases";
  else if (oldHash !== newHash) out.finding = "definition_matches_the_record_again";
  else if (codeChanged) out.finding = "same_definition_code_changed";
  else if (runtimeChanged) out.finding = "same_definition_shared_runtime_changed";
  else if (dependenciesChanged) out.finding = "same_definition_dependencies_changed";
  else out.finding = "same_definition_no_change_detected";
  return out;
}

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// The release hash-diff report (#507): which tools' `definitionHash` moved
// between two refs, split governed / ungoverned, what that does to each tool's
// verification status, and which packages' versions moved.
//
// Every release since v1.17.0 has a report in docs/reviews/ that the downstream
// governance layer reads to admit the new hashes. They were diffed by hand from
// the hash snapshot with throwaway scripts, and v1.17.1's totals had to be
// fixed by hand after a late PR (#504). This builds the mechanical part of the
// report from the repository itself, so a refresh is a re-run:
//
//   - hashes: scripts/lib/tool-definition-hashes.snapshot.json at both refs;
//   - verification: each package's verification.json at both refs, resolved
//     with `resolveVerification` exactly as the release manifest does, so a
//     tool that ships `live-verified` at the old ref and not at the new one is
//     listed as a published demotion (#494 requires that list);
//   - versions: each published package's package.json at both refs;
//   - governed: whether the tool carries an `annotations.cesteral` block, which
//     only a booted server can say. The caller passes the set in.
//
// What a human still writes is marked with TODO comments: the "what changed"
// bullets, the PR each package's moved hashes came from, and why each version
// moved. The rest is pure, so the tests drive it without git or a build.

import { resolveVerification, parseLedger } from "./verification-ledger.mjs";

/** The libraries every fleet release publishes besides the servers, in publish order. */
export const LIBRARY_PACKAGES = Object.freeze(["contract-hash", "contract-schema", "shared"]);

const SNAPSHOT_FILE = "scripts/lib/tool-definition-hashes.snapshot.json";

/**
 * Everything the report needs from one ref, read through `readFile(path)`,
 * which returns the file's text at that ref or `null` when it does not exist.
 *
 * @param {(path: string) => string | null} readFile
 */
export function collectRefData(readFile) {
  const snapshotText = readFile(SNAPSHOT_FILE);
  if (snapshotText === null) throw new Error(`${SNAPSHOT_FILE} does not exist at this ref`);
  const hashes = JSON.parse(snapshotText);

  const registryText = readFile("registry.json");
  const registry = registryText ? JSON.parse(registryText) : { servers: [] };
  const published = (registry.servers ?? [])
    .filter((s) => s.status !== "experimental")
    .map((s) => s.package);

  const ledgers = {};
  for (const pkg of Object.keys(hashes)) {
    const text = readFile(`packages/${pkg}/verification.json`);
    ledgers[pkg] = text === null ? null : parseLedger(JSON.parse(text), `${pkg}/verification.json`);
  }

  const versions = {};
  for (const pkg of [...LIBRARY_PACKAGES, ...published]) {
    const text = readFile(`packages/${pkg}/package.json`);
    if (text !== null) versions[pkg] = JSON.parse(text).version;
  }

  return { hashes, ledgers, versions, published };
}

const isLive = (v) => v?.status === "live-verified";
const byKey = (a, b) => (a.pkg === b.pkg ? (a.tool < b.tool ? -1 : 1) : a.pkg < b.pkg ? -1 : 1);

/**
 * The report's data, from the two refs' data and the governed tools at the new
 * ref (`pkg/tool` keys).
 *
 * @param {ReturnType<typeof collectRefData>} from
 * @param {ReturnType<typeof collectRefData>} to
 * @param {Set<string>} governed
 */
export function buildHashDiff(from, to, governed) {
  const moved = [];
  const added = [];
  const removed = [];
  let total = 0;

  for (const pkg of Object.keys(to.hashes).sort()) {
    const before = from.hashes[pkg] ?? {};
    for (const [tool, newHash] of Object.entries(to.hashes[pkg])) {
      total += 1;
      const isGoverned = governed.has(`${pkg}/${tool}`);
      if (!(tool in before)) added.push({ pkg, tool, newHash, governed: isGoverned });
      else if (before[tool] !== newHash) {
        moved.push({ pkg, tool, oldHash: before[tool], newHash, governed: isGoverned });
      }
    }
  }
  for (const pkg of Object.keys(from.hashes).sort()) {
    for (const [tool, oldHash] of Object.entries(from.hashes[pkg])) {
      if (!(tool in (to.hashes[pkg] ?? {}))) removed.push({ pkg, tool, oldHash });
    }
  }

  // Verification as each release's manifest resolves it. A tool absent from
  // the old snapshot did not ship there, so it has no old status.
  const publishedDemotions = [];
  const newlyLive = [];
  const reverified = [];
  const staleNeverPublished = [];
  const staleCarried = [];
  const liveByPackage = {};
  const governedByPackage = {};
  const ledgerAdded = [];

  for (const pkg of Object.keys(to.hashes).sort()) {
    const toLedger = to.ledgers[pkg] ?? {};
    const fromLedger = from.ledgers[pkg] ?? {};
    if (to.ledgers[pkg] && !from.ledgers[pkg]) ledgerAdded.push(pkg);
    for (const [tool, newHash] of Object.entries(to.hashes[pkg])) {
      const oldHash = from.hashes[pkg]?.[tool];
      const was = oldHash === undefined ? null : resolveVerification(fromLedger[tool], oldHash);
      const now = resolveVerification(toLedger[tool], newHash);
      const isGoverned = governed.has(`${pkg}/${tool}`);
      const row = {
        pkg,
        tool,
        governed: isGoverned,
        moved: oldHash !== undefined && oldHash !== newHash,
      };

      if (isGoverned) {
        governedByPackage[pkg] = (governedByPackage[pkg] ?? 0) + 1;
        if (isLive(now)) liveByPackage[pkg] = (liveByPackage[pkg] ?? 0) + 1;
        if (isLive(was) && !isLive(now)) publishedDemotions.push(row);
        // A claim that went stale in THIS release without ever shipping live.
        // One already stale at the old ref was reported by that release.
        if (now.demotedFrom === "live-verified" && !isLive(was)) {
          if (was?.demotedFrom === "live-verified") staleCarried.push(row);
          else staleNeverPublished.push(row);
        }
      }
      if (!isLive(was) && isLive(now)) newlyLive.push(row);
      if (row.moved && isLive(was) && isLive(now)) reverified.push(row);
    }
  }

  const versionChanges = [];
  const versionsUnchanged = [];
  for (const pkg of [...LIBRARY_PACKAGES, ...[...to.published].sort()]) {
    const next = to.versions[pkg];
    if (next === undefined) continue;
    const prev = from.versions[pkg];
    if (prev === next) versionsUnchanged.push({ pkg, version: next });
    else versionChanges.push({ pkg, from: prev ?? null, to: next });
  }

  return {
    total,
    moved: moved.sort(byKey),
    added: added.sort(byKey),
    removed: removed.sort(byKey),
    verification: {
      publishedDemotions,
      newlyLive,
      reverified,
      staleNeverPublished,
      staleCarried,
      liveByPackage,
      governedByPackage,
      ledgerAdded,
    },
    versionChanges,
    versionsUnchanged,
  };
}

/** Display width as prettier measures it for these tables (no wide characters occur). */
const width = (s) => [...s].length;

/** A markdown table padded the way prettier formats one, so the output passes `format:check`. */
export function markdownTable(headers, rows) {
  const widths = headers.map((h, i) => Math.max(3, width(h), ...rows.map((r) => width(r[i]))));
  const line = (cells) =>
    `| ${cells.map((c, i) => c + " ".repeat(widths[i] - width(c))).join(" | ")} |`;
  return [line(headers), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

const libLabel = (pkg) => (LIBRARY_PACKAGES.includes(pkg) ? `@cesteral/${pkg}` : pkg);
const tick = (s) => `\`${s}\``;
const plural = (n, one, many = `${one}s`) => (n === 1 ? one : many);

/** "9 gads-mcp, 6 cm360-mcp": most first, then by name. */
function perPackage(rows) {
  const counts = {};
  for (const r of rows) counts[r.pkg] = (counts[r.pkg] ?? 0) + 1;
  return Object.entries(counts)
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
    .map(([pkg, n]) => `${n} ${pkg}`)
    .join(", ");
}

const toolList = (rows) => rows.map((r) => tick(r.tool)).join(", ");

/**
 * The report as markdown.
 *
 * @param {ReturnType<typeof buildHashDiff>} diff
 * @param {object} labels
 * @param {string} labels.release    The release the report is for, e.g. "v1.18.0".
 * @param {string} labels.fromRef    The old ref as given, e.g. "v1.17.1".
 * @param {string} labels.toRef      The new ref as given, e.g. "main".
 * @param {string} labels.fromSha    Short sha of the old ref.
 * @param {string} labels.toSha      Short sha of the new ref.
 * @param {string} [labels.command]  The command that produced the report.
 */
export function renderHashDiffReport(diff, labels) {
  const { release, fromRef, toRef, fromSha, toSha } = labels;
  const governedMoved = diff.moved.filter((r) => r.governed);
  const ungovernedMoved = diff.moved.filter((r) => !r.governed);
  const out = [];

  out.push(`# Release ${release}: definitionHash movement, verification and version bumps`, "");
  out.push(
    `<!-- Generated by \`${labels.command ?? `node scripts/generate/generate-hash-diff-report.mjs ${fromRef} ${toRef}`}\`. ` +
      `Fill in the TODO comments by hand; re-run the generator after a late merge rather than editing the counts or tables. -->`,
    ""
  );
  out.push(
    `What ${tick(release)} publishes compared with ${tick(fromRef)}. Hashes are the canonical SHA-256 in ` +
      "`scripts/lib/tool-definition-hashes.snapshot.json` (`@cesteral/contract-hash`), the same value a release " +
      `manifest carries as \`definitionHash\`. Old = ${tick(fromRef)} (${tick(fromSha)}), new = ${tick(toRef)} (${tick(toSha)}).`,
    ""
  );

  const parts = [];
  if (diff.moved.length === 0) {
    parts.push(`No hash moved (${diff.total} tools).`);
  } else {
    const g = governedMoved.length
      ? `**${governedMoved.length} governed** (${perPackage(governedMoved)})`
      : "**0 governed**";
    const u = ungovernedMoved.length
      ? `${ungovernedMoved.length} ungoverned (${perPackage(ungovernedMoved)})`
      : "0 ungoverned";
    parts.push(`${diff.moved.length} of ${diff.total} hashes moved: ${g} and ${u}.`);
  }
  if (diff.added.length === 0 && diff.removed.length === 0)
    parts.push("No tool was added or removed.");
  else {
    parts.push(
      `${diff.added.length} ${plural(diff.added.length, "tool was", "tools were")} added and ` +
        `${diff.removed.length} removed.`
    );
  }
  out.push(parts.join(" "), "");

  if (governedMoved.length > 0) {
    out.push(
      `The governance repo must admit the ${governedMoved.length} governed new ${plural(governedMoved.length, "hash", "hashes")} ` +
        "after this release is on npm: bump its connector pins to the versions below and run " +
        "`pnpm run generate:blessed-hashes` against the published, provenance-verified packages. Deploy the " +
        "governance layer before the connectors, with the production write block still in force: deploying " +
        "the connectors first makes these write tools `drifted`. Approvals minted against the old hashes are " +
        "refused at execution (`tool_binding`) and must be filed again.",
      ""
    );
  }

  out.push(`## What changed since ${fromRef}`, "");
  out.push(
    "<!-- TODO: one bullet per merged PR that moved a hash or changed governed-write behaviour. -->",
    ""
  );
  if (governedMoved.length > 0) {
    const counts = {};
    for (const r of governedMoved) counts[r.pkg] = (counts[r.pkg] ?? 0) + 1;
    out.push(
      markdownTable(
        ["Package", "Governed hashes moved", "Sources"],
        Object.keys(counts)
          .sort()
          .map((pkg) => [pkg, String(counts[pkg]), "<!-- TODO -->"])
      ),
      ""
    );
  }

  out.push("## Verification ledger", "");
  const v = diff.verification;
  if (v.publishedDemotions.length === 0) {
    out.push(
      `**No published demotion.** No governed tool that ships \`live-verified\` at ${tick(fromRef)} ships anything else at ${tick(toRef)}.`,
      ""
    );
  } else {
    out.push(
      `**${v.publishedDemotions.length} published ${plural(v.publishedDemotions.length, "demotion")}.** ` +
        `${plural(v.publishedDemotions.length, "This governed tool ships", "These governed tools ship")} ` +
        `\`live-verified\` at ${tick(fromRef)} and \`declared\` at ${tick(toRef)}, because the definition moved ` +
        "away from the hash the live run covered:",
      ""
    );
    for (const r of v.publishedDemotions) out.push(`- ${r.pkg}: ${tick(r.tool)}`);
    out.push("");
  }
  if (v.staleNeverPublished.length > 0) {
    out.push(
      '**Ledger entries that ship `declared`, `demotedFrom: "live-verified"`, but were never published as ' +
        `\`live-verified\`:** ${toolList(v.staleNeverPublished)}.`,
      ""
    );
  }
  if (v.staleCarried.length > 0) {
    out.push(
      `${v.staleCarried.length} more governed ${plural(v.staleCarried.length, "tool keeps", "tools keep")} a ` +
        `ledger claim that was already stale at ${tick(fromRef)} and still ${plural(v.staleCarried.length, "ships", "ship")} ` +
        `\`declared\`: ${toolList(v.staleCarried)}.`,
      ""
    );
  }
  if (v.reverified.length > 0) {
    out.push(`**Re-verified live at the new hash:** ${toolList(v.reverified)}.`, "");
  }
  if (v.newlyLive.length > 0) {
    out.push(
      `**Newly \`live-verified\`** (not \`live-verified\` at ${tick(fromRef)}): ${toolList(v.newlyLive)}.`,
      ""
    );
  }
  for (const pkg of v.ledgerAdded) {
    out.push(
      `**${pkg} has a verification ledger for the first time** (\`packages/${pkg}/verification.json\`).`,
      ""
    );
  }
  const liveRows = Object.keys(v.governedByPackage)
    .filter((pkg) => v.liveByPackage[pkg])
    .sort()
    .map((pkg) => [pkg, `${v.liveByPackage[pkg]} of ${v.governedByPackage[pkg]}`]);
  if (liveRows.length > 0) {
    out.push("Governed tools that ship `live-verified`:", "");
    out.push(markdownTable(["Package", "Live-verified"], liveRows), "");
  } else {
    out.push("No governed tool ships `live-verified`.", "");
  }
  out.push(
    "What this means downstream: the governance layer admits a money-moving write only when its tool is " +
      "attested **and** `live-verified` (owner ruling of 2026-12-06).",
    ""
  );

  const hashTable = (rows) =>
    markdownTable(
      ["Package", "Tool", "Old hash", "New hash"],
      rows.map((r) => [r.pkg, tick(r.tool), tick(r.oldHash), tick(r.newHash)])
    );
  if (governedMoved.length > 0) out.push("## Governed tools", "", hashTable(governedMoved), "");
  if (ungovernedMoved.length > 0)
    out.push("## Ungoverned tools", "", hashTable(ungovernedMoved), "");
  if (diff.added.length > 0) {
    out.push(
      "## Added tools",
      "",
      markdownTable(
        ["Package", "Tool", "Governed", "Hash"],
        diff.added.map((r) => [r.pkg, tick(r.tool), r.governed ? "yes" : "no", tick(r.newHash)])
      ),
      ""
    );
  }
  if (diff.removed.length > 0) {
    out.push(
      "## Removed tools",
      "",
      markdownTable(
        ["Package", "Tool", "Old hash"],
        diff.removed.map((r) => [r.pkg, tick(r.tool), tick(r.oldHash)])
      ),
      ""
    );
  }

  out.push("## Version bumps", "");
  if (diff.versionChanges.length === 0) out.push("No package version moved.", "");
  else {
    out.push(
      "Plain semver.",
      "",
      markdownTable(
        ["Package", "Version", "Why"],
        diff.versionChanges.map((c) => [
          libLabel(c.pkg),
          c.from ? `${c.from} → ${c.to}` : `new at ${c.to}`,
          "<!-- TODO -->",
        ])
      ),
      ""
    );
  }
  if (diff.versionsUnchanged.length > 0) {
    out.push(
      "Unchanged and not re-published: " +
        diff.versionsUnchanged
          .map((u) =>
            LIBRARY_PACKAGES.includes(u.pkg)
              ? `${tick(libLabel(u.pkg))} ${u.version}`
              : `${u.pkg} ${u.version}`
          )
          .join(", ") +
        ".",
      ""
    );
  }

  out.push(
    "## Not in this release",
    "",
    "<!-- TODO: open work held for a later release, or delete this section. -->",
    ""
  );
  return out.join("\n").replace(/\n+$/, "\n");
}

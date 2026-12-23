// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// The release comparison as markdown. The JSON is the report; this is the order
// to read it in, with what the program could not determine first.

import { markdownTable } from "../hash-diff-report.mjs";

const tick = (s) => `\`${s}\``;
const list = (items, limit = 40) => [
  ...items.slice(0, limit).map((i) => `- ${i}`),
  ...(items.length > limit ? [`- and ${items.length - limit} more, in the JSON report`] : []),
];
const prs = (numbers) => numbers.map((n) => `#${n}`).join(", ");
/** The releases are in order but need not be consecutive, so the count is given. */
const span = (tags) =>
  tags.length < 3 ? tags.join(", ") || "none" : `${tags[0]} to ${tags.at(-1)} (${tags.length})`;
const words = (s) => s.replaceAll("_", " ");

const describe = (d) => {
  if (d.change === "constraint_changed")
    return `${tick(d.path)} ${d.keyword}: ${JSON.stringify(d.from)} → ${JSON.stringify(d.to)}`;
  if (d.change === "added") return `${tick(d.path)} added${d.required ? " (required)" : ""}`;
  return `${tick(d.path)} ${words(d.change)}`;
};

export function renderComparison(report) {
  const { summary: s, cannotDetermine: c } = report;
  const out = [];
  const section = (title, ...body) => out.push(`## ${title}`, "", ...body, "");

  out.push(
    `# Release comparison: ${report.from.ref} to ${report.to.ref}`,
    "",
    `${tick(report.from.sha.slice(0, 8))} to ${tick(report.to.sha.slice(0, 8))}. ${report.notice}`,
    "",
    `${s.hashesMoved} of ${s.tools} definition hashes moved. ${s.codeChangedWithoutHashMove} tools run changed code of their own with an unmoved hash, which a hash check cannot see.`,
    "",
    markdownTable(
      ["Change", "Tools"],
      Object.entries(s.byChange).map(([k, n]) => [words(k), String(n)])
    ),
    ""
  );

  const gaps = [
    ...c.changedCodeNotTraced.map(
      (d) => `${tick(d)} changed. What uses it was not found; it may still run for any tool.`
    ),
    ...c.linkageChanges.map((l) => `Changed in ${l}.`),
    ...c.sourceNotRead.map((f) => `${tick(f)} changed and is not code this program can read.`),
    ...c.buildInputsChanged.map((f) => `${tick(f)} changed, which can alter every tool.`),
    ...c.deploymentChanged.map(
      (f) => `${tick(f)} changed, which can alter how every server is built or configured.`
    ),
    ...c.unclassifiedFiles.map((f) => `${tick(f)} changed and is of no known kind.`),
    ...c.toolsWithoutTracedCode.map((t) => `No code found for ${tick(t)}.`),
    ...c.hashDisagreements,
    ...c.toolsDefinedButNotAdvertised.map(
      (t) => `${t} is defined in the code but not advertised with default settings.`
    ),
    ...c.missingInputs,
  ];
  section(
    "Could not be determined, needs a person",
    // Never cut: a gap nobody sees is a gap nobody checks.
    ...(gaps.length ? list(gaps, Infinity) : ["Nothing beyond the limits listed at the end."]),
    "",
    `${c.untraceableCalls.reduce((n, u) => n + u.calls, 0)} references in the newer release could not be followed exactly; they are in the JSON report, and each tool that reaches one says so.`
  );

  const narrowed = report.tools.flatMap((t) =>
    ["input", "output"].flatMap((part) =>
      (t.definitionDiff?.[part] ?? [])
        .filter(
          (d) =>
            ["schema_removed", "removed", "became_required"].includes(d.change) ||
            (part === "input" && d.change === "added" && d.required)
        )
        .map((d) => `${tick(t.tool)} ${part}: ${describe(d)}`)
    )
  );
  if (narrowed.length)
    section(
      "Fields removed or newly required",
      "Compare these with the version levels chosen for the release.",
      "",
      ...list(narrowed)
    );

  if (report.pullRequests.length)
    section(
      "What each pull request can affect",
      "Matched by file, so a PR can be listed for another PR's change to the same file. Server counts are for code that runs on every tool.",
      "",
      markdownTable(
        ["PR", "Read tools", "Write tools", "Every tool of"],
        report.pullRequests.map((p) => [
          `#${p.number}`,
          String(p.readTools.length),
          String(p.writeTools.length),
          p.allToolsOfServers.length ? `${p.allToolsOfServers.length} server(s)` : "",
        ])
      )
    );

  const moved = report.tools.filter((t) => t.definitionDiff);
  if (moved.length) {
    section(
      "Changed definitions",
      ...moved.flatMap((t) => [
        `### ${t.tool}`,
        "",
        `${t.package}, ${t.governed ? "governed" : "not governed"} ${t.write ? "write" : "read"}.${t.code.length ? " Its code also changed." : ""}`,
        "",
        ...Object.entries(t.definitionDiff).flatMap(([part, diffs]) =>
          list(
            diffs.map((d) => `${part}: ${describe(d)}`),
            12
          )
        ),
        "",
      ])
    );
  }
  for (const kind of ["added", "removed"]) {
    const rows = report.tools.filter((t) => t.change === kind);
    if (rows.length)
      section(`Tools ${kind}`, ...list(rows.map((t) => `${tick(t.tool)} (${t.package})`)));
  }

  const silent = report.tools.filter((t) => !t.hash.moved && t.code.length > 0);
  if (silent.length)
    section(
      "Changed code, same hash",
      "The tool's own handler or something it calls changed. How each was reached is in the JSON report.",
      "",
      markdownTable(
        ["Tool", "Kind", "Changed declarations", "Look at first"],
        silent.map((t) => [
          tick(t.tool),
          t.write ? "write" : "read",
          String(t.code.length),
          t.signals.map(words).join(", ") || "no keyword matched",
        ])
      )
    );

  const wide = report.declarations.filter((d) => !d.typeOnly && d.allToolsOfServers.length > 0);
  if (wide.length)
    section(
      "Changed code that runs for every tool of a server",
      markdownTable(
        ["Declaration", "Servers", "PRs", "Look at first"],
        wide.map((d) => [
          tick(d.declaration),
          d.allToolsOfServers.length === report.packages.length
            ? "all"
            : d.allToolsOfServers.join(", "),
          prs(d.pullRequests),
          d.signals.map(words).join(", ") || "no keyword matched",
        ])
      )
    );

  const guidance = report.declarations.filter(
    (d) =>
      !d.typeOnly &&
      d.promptsAndResourcesOfServers.length > 0 &&
      !d.tools.length &&
      !d.allToolsOfServers.length
  );
  if (guidance.length)
    section(
      "Changed code behind prompts and resources only",
      "No tool was found to use it. It shapes what an assistant is told.",
      "",
      ...list(
        guidance.map(
          (d) => `${tick(d.declaration)} (${d.promptsAndResourcesOfServers.join(", ")})`
        ),
        Infinity
      )
    );

  const updated = report.packages.filter((p) => p.runtimeDependencyChanges.length > 0);
  if (updated.length || report.dependencies.settings.length)
    section(
      "Changed third-party code",
      "Installed at run time, so it can alter every tool of the server.",
      "",
      ...list(
        updated.map((p) => `${p.package}: ${p.runtimeDependencyChanges.join(", ")}`),
        Infinity
      ),
      ...list(report.dependencies.settings.map((k) => `Lockfile section ${tick(k)} changed`))
    );

  const live = report.tools.filter((t) => t.evidence.finding !== "no_live_evidence");
  section(
    "Existing live evidence",
    `${s.byEvidence.no_live_evidence} tools have none. A finding below describes the record; whether to test again is the owner's decision.`,
    "",
    ...(live.length
      ? [
          markdownTable(
            ["Tool", "Finding", "Recorded", "Releases with that definition"],
            live.map((t) => [
              tick(t.tool),
              words(t.evidence.finding) +
                (t.evidence.finding === "definition_matches_the_record_again" && t.code.length
                  ? ", code also changed"
                  : ""),
              t.evidence.recordedAt ?? "",
              span(t.evidence.releasesWithThatDefinition),
            ])
          ),
        ]
      : [])
  );

  const recorded = (status) => /^routed-/.test(status ?? "");
  const gateway = report.tools.filter(({ evidence: { throughGateway: g } }) =>
    [g.from, g.to].some(recorded)
  );
  if (gateway.length)
    section(
      "Evidence through the gateway",
      "Matched by definition hash, like live evidence: `still matches` says nothing about code that changed under the same hash.",
      "",
      markdownTable(
        ["Tool", "Record", "Recorded", "Change to the tool"],
        gateway.map((t) => {
          const { from, to, recordedAt } = t.evidence.throughGateway;
          const state = !recorded(to)
            ? "no longer applies"
            : from === to
              ? `still matches (${to})`
              : `${from} before, ${to} now`;
          return [tick(t.tool), state, recordedAt ?? "", words(t.change)];
        })
      )
    );

  section(
    "Application admission",
    markdownTable(
      ["Effect", "Tools"],
      Object.entries(s.byAdmission).map(([k, n]) => [words(k), String(n)])
    ),
    "",
    "`same hash hides a code change` means that an admission keyed on the hash stays in force although the code behind it changed. This report admits nothing."
  );

  const versions = [...report.libraries, ...report.packages];
  section(
    "Versions, dependencies and other files",
    markdownTable(
      ["Package", "From", "To"],
      versions.map((p) => [p.package, p.version.from ?? "new", p.version.to ?? "removed"])
    ),
    "",
    ...list(
      report.packages.flatMap((p) => p.otherAdvertisedChanges.map((o) => `${p.package}: ${o}`))
    ),
    ...list(
      report.dependencies.packages.map(
        (d) =>
          `${d.name}: ${d.from.join(", ") || "none"} → ${d.to.join(", ") || "none"}${d.sameVersionOtherContent ? " (same version, other content)" : ""}`
      )
    ),
    ...list(
      report.files
        .filter((f) => ["build_inputs", "source_data"].includes(f.kind))
        .map(
          (f) =>
            `${tick(f.path)} (${words(f.kind)}${f.pullRequests.length ? `, ${prs(f.pullRequests)}` : ""})`
        )
    )
  );
  section("Limits of this comparison", ...report.limits.map((l) => `- ${l}`));
  return `${out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()}\n`;
}

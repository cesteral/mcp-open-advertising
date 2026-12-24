// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// The behaviour comparison as markdown, in the order to act on it.

import { markdownTable } from "../../hash-diff-report.mjs";

const words = (s) => s.replaceAll("_", " ");
const tick = (s) => `\`${s}\``;

export function renderBehaviour(report) {
  const { summary: s } = report;
  const out = [
    `# Execution behaviour: ${report.from.ref} to ${report.to.ref}`,
    "",
    `${tick(report.from.sha.slice(0, 8))} to ${tick(report.to.sha.slice(0, 8))}. ${report.notice}`,
    "",
    report.reviewer
      ? `Changes read by ${report.author}, and checked by ${report.reviewer}.`
      : `Changes read by ${report.author ?? "nobody"}. Nobody else has checked that.`,
    "",
    `${s.callsCompared} calls compared over ${s.tools} tools.`,
    "",
    markdownTable(
      ["Verdict", "Tools"],
      Object.entries(s.byVerdict).map(([k, n]) => [words(k), String(n)])
    ),
    "",
  ];
  const group = (title, tools) => {
    if (!tools.length) return;
    out.push(
      `## ${title}`,
      "",
      markdownTable(
        [
          "Tool",
          "Verdict",
          "Live evidence",
          "Calls compared",
          "Accepted",
          "Not comparable",
          "Vary by themselves",
          "Differing",
          "What differs",
          "Why",
        ],
        tools.map((t) => [
          tick(t.tool),
          words(t.verdict),
          words(t.priorEvidence),
          String(t.calls.compared),
          String(t.calls.acceptedByOlder),
          String(t.calls.inOneReleaseOnly + t.calls.withOtherInput),
          String(t.calls.varyingByItself),
          String(t.calls.differing),
          Object.entries(t.effects)
            .map(([e, n]) => `${words(e)} (${n})`)
            .join(", "),
          [t.reason, t.verify && `Verify: ${t.verify}`]
            .filter(Boolean)
            .join(" ")
            .replaceAll("|", "\\|"),
        ])
      ),
      ""
    );
  };
  const own = report.tools.filter((t) => t.ownCodeChanged);
  const hidden = own.filter((t) => t.change !== "definition_changed");
  group(
    "Write tools with changed code under the same definition",
    hidden.filter((t) => t.write)
  );
  group(
    "Read tools with changed code under the same definition",
    hidden.filter((t) => !t.write)
  );
  group(
    "Tools with a changed definition",
    report.tools.filter((t) => ["definition_changed", "added", "removed"].includes(t.change))
  );
  group(
    "All other tools",
    report.tools.filter(
      (t) => !hidden.includes(t) && !["definition_changed", "added", "removed"].includes(t.change)
    )
  );
  if (report.notes.length) out.push("## Notes", "", ...report.notes.map((n) => `- ${n}`), "");
  out.push("## Limits", "", ...report.limits.map((l) => `- ${l}`), "");
  return out.join("\n");
}

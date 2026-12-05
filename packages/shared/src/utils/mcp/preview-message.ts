// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { DryRunResult, EffectDryRunResult } from "../../types/dry-run-result.js";

/**
 * The first line of every governed write's preview (`dry_run: true`) result
 * text. Owner ruling, 5 December 2026: "Replace 'Dry run: … NOT modified'
 * with 'Preview complete. No changes were sent.' Include what was checked when
 * the connector can say so accurately."
 */
export const PREVIEW_COMPLETE_MESSAGE = "Preview complete. No changes were sent.";

/** The dry-run payload fields the message reads. Both result classes fit. */
export type PreviewMessageDryRun =
  | Pick<
      DryRunResult,
      "wouldSucceed" | "validationErrors" | "validationSource" | "expectedStateSource"
    >
  | Pick<
      EffectDryRunResult,
      "wouldSucceed" | "validationErrors" | "validationSource" | "expectedEffectSource"
    >;

export interface PreviewMessageInput {
  /** The platform as people name it, e.g. "CM360", "Google Ads". */
  platform: string;
  /** What was previewed, e.g. "bulk-updating 5 ad(s)". No trailing period. */
  subject: string;
  dryRun: PreviewMessageDryRun;
  timestamp: string;
  /** Verdict wording when the default "would succeed" / "would FAIL" misleads. */
  outcome?: { pass: string; fail: string };
  /**
   * Text appended verbatim after the outcome (start it with "\n"), for facts
   * the connector already reported on a preview: copy adjustments, platform
   * warnings, a platform that lacks the resource.
   */
  details?: string;
}

/**
 * What the connector can say it checked, read only from the dry-run's own
 * source tags, so the text never claims a check the code did not run:
 *
 * - `native_validator`: the platform's own validate call ran (for example
 *   Google Ads `validateOnly`).
 * - `symbolic`: only this connector's rules ran; the platform was not asked.
 *   This must never read as the platform having validated anything.
 * - `none`: nothing was validated, and the text says so.
 */
function checkedLine(platform: string, source: PreviewMessageDryRun["validationSource"]): string {
  switch (source) {
    case "native_validator":
      return `Checked: ${platform} validated the request without applying it.`;
    case "symbolic":
      return `Checked: this connector's own rules only; ${platform} was not asked to validate the request.`;
    case "none":
      return "Checked: no validation ran.";
  }
}

function expectedLine(platform: string, dryRun: PreviewMessageDryRun): string | undefined {
  const source =
    "expectedStateSource" in dryRun ? dryRun.expectedStateSource : dryRun.expectedEffectSource;
  switch (source) {
    case "native_simulator":
      return `Expected result: from ${platform}'s own simulation.`;
    case "server_symbolic_apply":
    case "symbolic":
      return `Expected result: projected by this connector, not by ${platform}.`;
    default:
      return undefined;
  }
}

/**
 * The result text of a governed write called with `dry_run: true`. The
 * structured `dryRun` payload is unchanged; this is only the text content.
 */
export function formatPreviewMessage(input: PreviewMessageInput): string {
  const { platform, subject, dryRun, timestamp, outcome, details } = input;
  const verdict = dryRun.wouldSucceed
    ? (outcome?.pass ?? "would succeed")
    : (outcome?.fail ?? "would FAIL");
  const lines = [
    PREVIEW_COMPLETE_MESSAGE,
    `Previewed: ${subject}.`,
    checkedLine(platform, dryRun.validationSource),
  ];
  const expected = expectedLine(platform, dryRun);
  if (expected) lines.push(expected);
  lines.push(`Outcome: ${verdict}.`);
  for (const e of dryRun.validationErrors) lines.push(`  - [${e.code}] ${e.message}`);
  return `${lines.join("\n")}${details ?? ""}\n\nTimestamp: ${timestamp}`;
}

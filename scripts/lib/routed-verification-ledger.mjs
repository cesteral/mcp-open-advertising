// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Per-package ROUTED verification ledger: what has been shown to work when a
// tool is called through the Cesteral MCP server (governance in front of the
// connector) rather than directly. `verification.json` is the direct ledger.
//
// The file is written from a run of the routed harness in the governance
// layer, not by hand. It follows the direct ledger's rules: a claim is bound to
// the definition hash it ran against and is discarded when the hash moves, and
// a tool absent from the file is "not run".
//
// This repository is public. A ledger names no account, advertiser, partner,
// profile, campaign or creative id, and no customer: write "the test account".

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./boot-server.mjs";

export const ROUTED_STATUSES = new Set(["routed-verified", "routed-partial", "gateway-hidden"]);

/** What a routed run can have proved. A write claims only the checks it ran. */
export const ROUTED_CHECKS = new Set([
  "read-through-gateway", // ran live through the gateway; result compared with the direct run
  "restricted-preview", // write refused at admission in restricted mode: decision row, zero sends, platform unchanged
  "enforce-refusal", // untokened direct write refused under enforce
  "governed-write", // decision row, token actionHash and connector receipt agree (#930)
]);

/** A write is "routed-verified" only with every one of these; fewer is "routed-partial". */
export const ROUTED_WRITE_CHECKS = ["restricted-preview", "enforce-refusal", "governed-write"];

export function routedLedgerPath(packageDir) {
  return join(ROOT, "packages", packageDir, "routed-verification.json");
}

export function loadRoutedLedger(packageDir) {
  const path = routedLedgerPath(packageDir);
  if (!existsSync(path)) return {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    throw new Error(`${packageDir}/routed-verification.json is not valid JSON: ${error.message}`, {
      cause: error,
    });
  }
  return parseRoutedLedger(parsed, `${packageDir}/routed-verification.json`);
}

export function parseRoutedLedger(parsed, label = "routed-verification.json") {
  const tools = parsed.tools ?? {};
  for (const [name, entry] of Object.entries(tools)) {
    if (!ROUTED_STATUSES.has(entry?.status)) {
      throw new Error(
        `${label}: tool "${name}" has status ${JSON.stringify(entry?.status)}; expected one of ${[...ROUTED_STATUSES].join(", ")}`
      );
    }
    if (entry.status === "gateway-hidden") {
      if (!entry.reason)
        throw new Error(`${label}: tool "${name}" is "gateway-hidden" and must state a reason.`);
      continue;
    }
    if (!/^[0-9a-f]{64}$/.test(entry.verifiedDefinitionHash ?? "")) {
      throw new Error(
        `${label}: tool "${name}" claims "${entry.status}" without a valid verifiedDefinitionHash.`
      );
    }
    if (!entry.evidence)
      throw new Error(`${label}: tool "${name}" claims "${entry.status}" without evidence.`);
    if (!Array.isArray(entry.checks) || entry.checks.length === 0) {
      throw new Error(`${label}: tool "${name}" must list the checks it ran.`);
    }
    for (const check of entry.checks) {
      if (!ROUTED_CHECKS.has(check))
        throw new Error(`${label}: tool "${name}" names unknown check "${check}".`);
    }
    const writeChecks = entry.checks.filter((check) => ROUTED_WRITE_CHECKS.includes(check));
    if (
      entry.status === "routed-verified" &&
      writeChecks.length > 0 &&
      ROUTED_WRITE_CHECKS.some((check) => !entry.checks.includes(check))
    ) {
      throw new Error(
        `${label}: tool "${name}" claims "routed-verified" for a write without all of ${ROUTED_WRITE_CHECKS.join(", ")}; record it as "routed-partial".`
      );
    }
  }
  return tools;
}

/** Bound to the shipped hash, or demoted to "not run" with `demotedFrom`. */
export function resolveRouted(entry, definitionHash) {
  if (!entry) return { status: "not-run" };
  if (entry.status === "gateway-hidden") return { status: "gateway-hidden", reason: entry.reason };
  if (entry.verifiedDefinitionHash !== definitionHash) {
    return { status: "not-run", demotedFrom: entry.status };
  }
  return {
    status: entry.status,
    checks: [...entry.checks],
    verifiedAt: entry.verifiedAt,
    evidence: entry.evidence,
  };
}

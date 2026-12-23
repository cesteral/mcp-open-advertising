// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// The connectors an environment provisions, read from its tfvars file.
//
// Terraform's `connector_selection` is the source of truth. null (or absent)
// means every stable server, which is what the development fleet runs; a list
// provisions exactly those; [] provisions none. deploy.sh must build, pin and
// health-check the same set Terraform plans, so it reads the same line here.
// It reads only a literal `null` or a list of quoted package names and refuses
// anything else (a variable reference, a conditional) rather than guess.
//
// Plain node, no dependencies: scripts/fleet.mjs imports it before `pnpm install`.

/** Strip `#`, `//` and block comments, which HCL allows outside strings (package names hold none). */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/(#|\/\/).*$/, ""))
    .join("\n");
}

/**
 * @param {string} tfvarsText the contents of <env>.tfvars
 * @returns {{ kind: "unset" } | { kind: "list", names: string[] }}
 * @throws {Error} when the assignment is present but not a literal list or null
 */
export function parseConnectorSelection(tfvarsText) {
  const text = stripComments(tfvarsText);
  const match = text.match(/^[ \t]*connector_selection[ \t]*=[ \t]*/m);
  if (!match) return { kind: "unset" };
  const rest = text.slice(match.index + match[0].length);
  if (/^null\b/.test(rest)) return { kind: "unset" };
  const list = rest.match(/^\[([^\]]*)\]/);
  if (!list) {
    throw new Error(
      "connector_selection must be a literal list of package names, or null, in the tfvars file"
    );
  }
  const names = [];
  const body = list[1];
  const stripped = body.replace(/"([^"]*)"/g, (_, n) => {
    names.push(n);
    return "";
  });
  if (stripped.replace(/[\s,]/g, "") !== "") {
    throw new Error("connector_selection holds something other than quoted package names");
  }
  return { kind: "list", names };
}

/**
 * The packages to build and deploy, in registry order.
 * @param {string[]} deployable stable package names (registry order)
 * @param {{ kind: string, names?: string[] }} selection from parseConnectorSelection
 * @param {{ require?: boolean }} [opts] require: an unset selection is an error (production)
 * @returns {string[]}
 */
export function selectedConnectors(deployable, selection, opts = {}) {
  if (selection.kind === "unset") {
    if (opts.require) {
      throw new Error(
        "connector_selection is not set. Production must list its connectors ([] for none)."
      );
    }
    return [...deployable];
  }
  const unknown = selection.names.filter((n) => !deployable.includes(n));
  if (unknown.length) {
    throw new Error(
      `connector_selection names connectors that are not stable servers: ${unknown.join(", ")}`
    );
  }
  if (new Set(selection.names).size !== selection.names.length) {
    throw new Error("connector_selection lists a connector twice");
  }
  return deployable.filter((n) => selection.names.includes(n));
}

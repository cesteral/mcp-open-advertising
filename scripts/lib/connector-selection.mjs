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

/**
 * Reduce a tfvars file to what matters for a top-level assignment: comments and heredoc bodies are
 * removed (string-aware, so a `#`, `//` or `/*` inside a quoted value is kept), CRLF and a leading
 * byte-order mark are normalised, and each output line records the bracket depth it starts at, so an
 * assignment inside an object is never mistaken for a top-level one.
 * @returns {{ lines: string[], depth: number[] }}
 */
function scan(text) {
  const src = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = [];
  const depth = [];
  let line = "";
  let d = 0;
  let lineDepth = 0;
  const endLine = () => {
    lines.push(line);
    depth.push(lineDepth);
    line = "";
    lineDepth = d;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"' && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      line += src.slice(i, j + 1);
      i = j;
    } else if (c === "<" && src.startsWith("<<", i)) {
      const m = src.slice(i).match(/^<<-?([^\s"<>]+)[ \t]*\n/);
      if (m) {
        // Skip the heredoc body up to its closing marker line.
        const closing = new RegExp(
          `\\n[ \\t]*${m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*(?=\\n|$)`
        );
        const rest = src.slice(i + m[0].length - 1);
        const end = rest.search(closing);
        i =
          end < 0
            ? src.length
            : i + m[0].length - 1 + end + rest.slice(end).match(closing)[0].length - 1;
        line += "<<heredoc";
      } else {
        line += c;
      }
    } else if (c === "#" || (c === "/" && src[i + 1] === "/")) {
      while (i + 1 < src.length && src[i + 1] !== "\n") i++;
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 1;
    } else if (c === "\n") {
      endLine();
    } else {
      if ("{[(".includes(c)) d++;
      else if ("}])".includes(c)) d = Math.max(0, d - 1);
      line += c;
    }
  }
  endLine();
  return { lines, depth };
}

/**
 * @param {string} tfvarsText the contents of <env>.tfvars
 * @returns {{ kind: "unset" } | { kind: "list", names: string[] }}
 * @throws {Error} when the assignment is present but not a literal list or null
 */
export function parseConnectorSelection(tfvarsText) {
  const { lines, depth } = scan(tfvarsText);
  const starts = lines
    .map((l, i) => (depth[i] === 0 && /^[ \t]*connector_selection[ \t]*=/.test(l) ? i : -1))
    .filter((i) => i >= 0);
  if (starts.length === 0) return { kind: "unset" };
  if (starts.length > 1) throw new Error("connector_selection is assigned more than once");
  // The value runs from the `=` to the end of the statement: join lines until the brackets balance.
  const first = lines[starts[0]].replace(/^[ \t]*connector_selection[ \t]*=[ \t]*/, "");
  let value = first;
  let i = starts[0];
  let open = (first.match(/\[/g) ?? []).length - (first.match(/\]/g) ?? []).length;
  while (open > 0 && i + 1 < lines.length) {
    i++;
    value += "\n" + lines[i];
    open += (lines[i].match(/\[/g) ?? []).length - (lines[i].match(/\]/g) ?? []).length;
  }
  value = value.trim();
  if (value === "null") return { kind: "unset" };
  const list = value.match(/^\[([^\]]*)\]$/);
  if (!list) {
    throw new Error(
      "connector_selection must be a literal list of package names, or null, alone on its statement in the tfvars file"
    );
  }
  const names = [];
  const stripped = list[1].replace(/"([^"]*)"/g, (_, n) => {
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

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// What changed between two versions of one tool's definition, field by field.
// It states facts ("became required", "maxLength 100 -> 50") and leaves the
// judgement of whether a caller breaks to the reader.

/** Prose keywords: a change here moves the hash but constrains nothing. */
const TEXT = new Set(["description", "title", "$comment", "examples"]);
const NESTED_MAPS = ["properties", "patternProperties", "$defs", "definitions"];
const NESTED_LISTS = ["anyOf", "oneOf", "allOf", "prefixItems"];
const NESTED = ["items", "additionalProperties", "not", "propertyNames", "contains"];

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** JSON with sorted keys, so key order is not a difference. */
export function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (isObject(value))
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(value[k])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "undefined";
}

/** `path -> { constraints, text, required }` for every subschema. */
function flatten(schema, path = "$", required = false, out = new Map()) {
  if (!isObject(schema)) {
    out.set(path, { constraints: { schema }, text: {}, required });
    return out;
  }
  const constraints = {};
  const text = {};
  for (const [key, value] of Object.entries(schema)) {
    if (TEXT.has(key)) text[key] = value;
    else if (key === "required" && isObject(schema.properties))
      continue; // told per property
    else if (NESTED_MAPS.includes(key) && isObject(value)) continue;
    else if (NESTED_LISTS.includes(key) && Array.isArray(value)) constraints[key] = value.length;
    else if (NESTED.includes(key) && isObject(value)) continue;
    else constraints[key] = value;
  }
  // `required` naming a property that is not declared would otherwise vanish.
  const undeclared = (schema.required ?? []).filter(
    (r) => isObject(schema.properties) && !(r in schema.properties)
  );
  if (undeclared.length) constraints.requiredButUndeclared = undeclared.sort();
  out.set(path, { constraints, text, required });

  for (const key of NESTED_MAPS) {
    if (!isObject(schema[key])) continue;
    for (const [name, child] of Object.entries(schema[key])) {
      const at =
        key === "properties"
          ? `${path}${/^[\w$-]+$/.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`}`
          : `${path}.${key}[${name}]`;
      const isRequired = key === "properties" && (schema.required ?? []).includes(name);
      flatten(child, at, isRequired, out);
    }
  }
  for (const key of NESTED_LISTS) {
    if (!Array.isArray(schema[key])) continue;
    schema[key].forEach((child, i) => flatten(child, `${path}.${key}[${i}]`, false, out));
  }
  for (const key of NESTED) {
    if (!isObject(schema[key])) continue;
    flatten(schema[key], key === "items" ? `${path}[]` : `${path}.${key}`, false, out);
  }
  return out;
}

/** Only the topmost path of an added or removed subtree. */
const topmost = (paths) =>
  paths.filter(
    (p) => !paths.some((q) => q !== p && (p.startsWith(`${q}.`) || p.startsWith(`${q}[`)))
  );

/** What a caller could trip over first, prose last. */
const ORDER = [
  "schema_removed",
  "removed",
  "became_required",
  "became_optional",
  "constraint_changed",
  "schema_added",
  "added",
  "text_changed",
];

/**
 * @returns {Array<{ path: string, change: string, from?: unknown, to?: unknown }>}
 */
export function diffSchema(from, to) {
  if (from === undefined && to === undefined) return [];
  if (from === undefined) return [{ path: "$", change: "schema_added" }];
  if (to === undefined) return [{ path: "$", change: "schema_removed" }];
  const a = flatten(from);
  const b = flatten(to);
  const out = [];
  for (const path of topmost([...a.keys()].filter((p) => !b.has(p))))
    out.push({ path, change: "removed", wasRequired: a.get(path).required });
  for (const path of topmost([...b.keys()].filter((p) => !a.has(p))))
    out.push({ path, change: "added", required: b.get(path).required });
  for (const [path, x] of a) {
    const y = b.get(path);
    if (!y) continue;
    if (x.required !== y.required)
      out.push({ path, change: y.required ? "became_required" : "became_optional" });
    for (const key of new Set([...Object.keys(x.constraints), ...Object.keys(y.constraints)])) {
      const was = x.constraints[key];
      const is = y.constraints[key];
      if (stable(was) !== stable(is))
        out.push({
          path,
          change: "constraint_changed",
          keyword: key,
          from: was ?? null,
          to: is ?? null,
        });
    }
    if (stable(x.text) !== stable(y.text)) out.push({ path, change: "text_changed" });
  }
  const rank = (d) => ORDER.indexOf(d.change);
  return out.sort(
    (p, q) => rank(p) - rank(q) || (p.path === q.path ? 0 : p.path < q.path ? -1 : 1)
  );
}

/** Paths at which two JSON values differ, for annotations. */
function diffValues(from, to, path = "$") {
  if (stable(from) === stable(to)) return [];
  if (isObject(from) && isObject(to))
    return [...new Set([...Object.keys(from), ...Object.keys(to)])]
      .sort()
      .flatMap((k) => diffValues(from[k], to[k], `${path}.${k}`));
  return [{ path, change: "value_changed", from: from ?? null, to: to ?? null }];
}

/** Every part of the raw `tools/list` object that differs. */
export function diffDefinition(from, to) {
  const known = new Set(["inputSchema", "outputSchema", "annotations"]);
  const rest = (tool) =>
    Object.fromEntries(Object.entries(tool).filter(([key]) => !known.has(key)));
  return {
    input: diffSchema(from.inputSchema, to.inputSchema),
    output: diffSchema(from.outputSchema, to.outputSchema),
    annotations: diffValues(from.annotations, to.annotations),
    other: diffValues(rest(from), rest(to)),
  };
}

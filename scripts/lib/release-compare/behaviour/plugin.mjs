// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Wraps each tool's exported `*Logic` in the recorder (setup.mjs) as the source
// is loaded, so the release's own tests drive it without being changed.

const DEFINITIONS = /\/src\/mcp-server\/tools\/definitions\/[^/]+\.ts$/;
const LOGIC = /^export (?:async )?function (\w+Logic)\b/gm;

/** The source with every exported logic wrapped, or null when there is none. */
export function instrument(code, id) {
  const file = id.split("?")[0];
  if (!DEFINITIONS.test(file)) return null;
  const label = file.replace(/^.*\/definitions\//, "").replace(/(\.tool)?\.ts$/, "");
  const names = [...code.matchAll(LOGIC)].map((m) => m[1]);
  if (names.length === 0) return null;
  // Function declarations are hoisted, so this runs before the tool object that
  // holds the function is made.
  const wrap = names.map(
    (n) => `${n} = globalThis.__recordTool(${JSON.stringify(`${label}#${n}`)}, ${n});`
  );
  return `// @ts-nocheck\n${wrap.join("\n")}\n${code}`;
}

export const recorder = () => ({
  name: "record-tools",
  enforce: "pre",
  transform: (code, id) => {
    const text = instrument(code, id);
    return text === null ? null : { code: text, map: null };
  },
});

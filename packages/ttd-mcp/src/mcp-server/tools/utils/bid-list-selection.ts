// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { McpError, JsonRpcErrorCode } from "@cesteral/shared";

/** The refusal text; it does not repeat the caller's value. */
export const BID_LIST_SELECTION_MESSAGE =
  "selection must be a plain list of field names, with nested fields in braces " +
  '(for example "id name owner { id }"). Arguments, aliases, directives, fragments, ' +
  "comments and unbalanced or empty braces are not accepted.";

/** GraphQL names, braces, and GraphQL's own whitespace (comma included), nothing else. */
const TOKEN = /[ \t\r\n,]+|([A-Za-z_][A-Za-z0-9_]*)|([{}])/y;

/**
 * True when `selection` holds only field names and nested field lists, so that
 * it stays inside the `{ ... }` the bid list documents put it in. A selection
 * set has no GraphQL variable form, so it has to be checked as text.
 */
export function isPlainFieldList(selection: string): boolean {
  let depth = 0;
  let previous: "open" | "name" | "close" = "open";
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < selection.length) {
    const match = TOKEN.exec(selection);
    if (!match) return false;
    if (match[1]) {
      previous = "name";
    } else if (match[2] === "{") {
      if (previous !== "name") return false;
      depth++;
      previous = "open";
    } else if (match[2] === "}") {
      if (previous === "open" || depth === 0) return false;
      depth--;
      previous = "close";
    }
  }
  return depth === 0 && previous !== "open";
}

/** The check at the point of use, for a caller that did not parse a tool schema. */
export function assertPlainFieldList(selection: string): void {
  if (!isPlainFieldList(selection)) {
    throw new McpError(JsonRpcErrorCode.InvalidParams, BID_LIST_SELECTION_MESSAGE);
  }
}

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { bulkJobSubmissionFields } from "./graphql-bulk-job.js";

/**
 * The named operations of a document that defines a mutation, or null when it
 * defines none. Block strings, strings and comments are blanked first, so the
 * word inside them does not count. It errs towards "mutation": a false positive
 * costs one confirmation.
 */
export function mutationOperations(query: string): string[] | null {
  const code = query
    .replace(/"""[\s\S]*?"""/g, '""')
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/#[^\n]*/g, "");
  if (!/(^|[^\w$])mutation\b/.test(code)) return null;
  return [...code.matchAll(/(?:^|[^\w$])mutation\s+([A-Za-z_]\w*)/g)].map((m) => m[1]!);
}

/**
 * True only for a GraphQL document that cannot write: it defines no mutation
 * and submits no bulk job (`createMutationBulk` / `createQueryBulk`, a job
 * create is a write). Errs towards "write", so such a POST is re-sent after a
 * 429 or 5xx only when this returns true.
 */
export function isReadOnlyGraphqlDocument(query: string): boolean {
  return mutationOperations(query) === null && bulkJobSubmissionFields(query).length === 0;
}

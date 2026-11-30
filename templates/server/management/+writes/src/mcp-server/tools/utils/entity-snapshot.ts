// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { NormalizedEntitySnapshot } from "@cesteral/shared";

/**
 * The canonical snapshot of a {{displayName}} entity: what `{{key}}_get_entity`
 * returns at the top level, beside `entity`, so governance can preview an entity
 * write. The same builder should feed a dry run's `expectedPostState` and a
 * write's `before` / `after`.
 *
 * TODO(scaffold): build it from the platform's response (see pinterest-mcp's
 * `tools/utils/capture-snapshot.ts`). Money is in the currency's ISO 4217 minor
 * units: convert with `majorToMinorUnits` or `microsToMinorUnits` from
 * `@cesteral/shared`, read the account's currency, and say `XXX` when it is
 * unknown, never `USD`. Until then no snapshot is returned, so an entity write
 * cannot be previewed, rather than previewed from values that were not read.
 */
export function buildEntitySnapshot(
  _entityType: string,
  _entityId: string,
  _entity: Record<string, unknown>
): NormalizedEntitySnapshot | undefined {
  return undefined;
}

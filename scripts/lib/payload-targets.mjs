// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.

/** True when a JSON Schema accepts, at any depth, an object with undeclared keys. */
export function hasOpenObject(schema) {
  if (Array.isArray(schema)) return schema.some(hasOpenObject);
  if (!schema || typeof schema !== "object") return false;
  const extra = schema.additionalProperties;
  if (extra !== undefined && extra !== false) return true;
  return Object.values(schema).some(hasOpenObject);
}

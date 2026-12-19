// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

// Re-export shared infrastructure modules for convenience
export * from "./utils/index.js";
export * from "./auth/index.js";
export * from "./constants/index.js";
export * from "./governance/index.js";
export * from "./schemas/report-status.js";
export * from "./schemas/report-schedule.js";
export {
  DryRunResultSchema,
  DryRunValidationErrorSchema,
  NormalizedEntitySnapshotSchema,
  DispatchedCapabilitySchema,
  EffectResultSchema,
  EffectDryRunResultSchema,
  NativeEffectDryRunResultSchema,
} from "./schemas/dry-run-result.js";
export type {
  ToolDefinition,
  ResourceDefinition,
  SdkContext,
  ElicitResultLike,
} from "./types/tool-types.js";
export type {
  CesteralToolAnnotations,
  CesteralWriteToolAnnotations,
  CesteralEntityWriteToolAnnotations,
  CesteralEffectWriteToolAnnotations,
  CesteralReadToolAnnotations,
  CesteralWriteOperation,
  ValidationOnlyControl,
} from "./types/cesteral-annotations.js";
export {
  isEntityWrite,
  isEffectWrite,
  CESTERAL_WRITE_OPERATIONS,
} from "./types/cesteral-annotations.js";
export type {
  NormalizedEntitySnapshot,
  CanonicalEntityKind,
  CanonicalStatus,
  StatusSnapshot,
  ScheduleSnapshot,
  BudgetSnapshot,
  BudgetSegmentSnapshot,
  MoneyAmount,
  SnapshotParent,
  SnapshotParentKind,
} from "./types/normalized-entity-snapshot.js";
export { readPartnerSnapshotShape } from "./schemas/read-partner-snapshot.js";
export { buildSnapshotParents } from "./utils/mcp/snapshot-parents.js";
export {
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  writeOutcomeReaderSchema,
  writeOutcomeApplied,
  writeOutcomeUnknown,
  refusedBeforeDispatch,
  NOT_DISPATCHED,
  classifyUpstreamWriteError,
  recordedUpstreamTraceId,
  markUpstreamRecords,
  installWriteOutcomeBackstop,
  sanitizeOperationId,
  attachWriteOutcome,
  attachWriteFailureOutcome,
  writeOutcomeOf,
  fallbackWriteOutcome,
  bulkRowOutcomeOfFailure,
  bulkRowApplied,
  bulkWriteOutcome,
  withWriteFailureOutcome,
  type WriteOutcome,
  type BulkRowOutcome,
  bulkRowOutcomeSchema,
  type UpstreamWriteErrorOptions,
} from "./utils/mcp/write-outcome.js";
export {
  ISO_4217_NON_DEFAULT_EXPONENTS,
  UNKNOWN_CURRENCY,
  CurrencyCache,
  currencyMinorUnitExponent,
  knownCurrencyOrNull,
  majorToMinorUnits,
  microsToMinorUnits,
  resolveSnapshotCurrency,
  snapshotCurrency,
} from "./utils/money/minor-units.js";
export type {
  DryRunResult,
  DryRunValidationError,
  DispatchedCapability,
  EffectResult,
  EffectDryRunResult,
  NativeEffectDryRunResult,
} from "./types/dry-run-result.js";

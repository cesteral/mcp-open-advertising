// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Text-only warnings for three Marketing API v26.0 changes (#229, platform-facts
 * `meta.v26_changes_apply_to_all_versions`, read from Meta's v26.0 changelog and
 * launch post on 2026-11-13). Their scopes differ:
 *
 * 1. `targeting.instagram_positions` containing `"explore"`: the placement is
 *    gone from v26.0 and an ad set that names it errors. Not extended to
 *    earlier versions.
 * 2. `targeting.messenger_positions` containing `"story"`: silently dropped on
 *    v26.0+, and on every version, unversioned calls included, since 2026-10-27.
 * 3. An ad set in a Housing, Employment or Financial special ad category must
 *    set `targeting.targeting_automation.advantage_audience` explicitly when it
 *    is CREATED or COPIED (v26.0+). Updating an existing ad set is unaffected,
 *    so no update path checks it. It reaches older versions only once v25.0 is
 *    deprecated.
 *
 * meta-mcp is pinned to v26.0, so all three apply to its calls today. The
 * decision (#229) is to WARN, never refuse: the targeting is still sent
 * unchanged.
 *
 * The warnings are TEXT ONLY. They never enter a structured result: not
 * `validationErrors` (a governance consumer may treat any entry there as
 * blocking), and not a new output field (that would move the tool's
 * `definitionHash`). A tool's logic computes them, because only the logic has
 * the reads (the duplicate's source ad set, the parent campaign's categories),
 * and hands them to its response formatter through {@link attachMetaV26Warnings}:
 * a WeakMap keyed by the result object, which the shared tool-handler factory
 * passes to the formatter unchanged (`tool.logic` → `tool.responseFormatter(result, input)`).
 * A WeakMap entry is invisible to `structuredContent`, output validation and
 * JSON, and is collected with the result.
 *
 * The same hand-off carries one v27.0 default (#378, platform-facts
 * `meta.v27_default_on_settings`): an ad set CREATED with `user_device` or
 * `user_os` targeting and no `targeting_automation.individual_setting.device`
 * gets that setting turned on, on v27.0+ and later on every version. Meta
 * words it for creation, so no update or copy path checks it. It has its own
 * block in the response text.
 */

/** The platform-facts ledger entry these warnings rest on. */
export const META_V26_FACT_ID = "meta.v26_changes_apply_to_all_versions";

/** The date the Messenger Stories change reached every API version (the fact's `value`). */
export const META_V26_EFFECTIVE_DATE = "2026-10-27";

/** The ledger entry the v27.0 device-default warning rests on. */
export const META_V27_FACT_ID = "meta.v27_default_on_settings";

/** The v27.0 launch date (the fact's `value`); the all-versions date counts from it. */
export const META_V27_LAUNCH_DATE = "2026-11-04";

/** The Graph error for a missing explicit advantage_audience (launch post, 2026-11-13). */
const ADVANTAGE_AUDIENCE_ERROR = "ADS_TARGETING__REQUIRE_EXPLICIT_ADVANTAGE_AUDIENCE_FLAG";

export const META_V26_WARNING_CODES = {
  instagramExplore: "META_V26_INSTAGRAM_EXPLORE",
  messengerStory: "META_V26_MESSENGER_STORY",
  advantageAudience: "META_V26_ADVANTAGE_AUDIENCE",
  advantageAudienceUnchecked: "META_V26_ADVANTAGE_AUDIENCE_UNCHECKED",
  deviceReachDefault: "META_V27_DEVICE_REACH_DEFAULT",
} as const;

export type MetaV26WarningCode =
  (typeof META_V26_WARNING_CODES)[keyof typeof META_V26_WARNING_CODES];

export interface MetaV26Warning {
  code: MetaV26WarningCode;
  /** Dotted input path the warning attaches to (or `entityId` for a copy). */
  field: string;
  message: string;
}

/**
 * Special ad categories the reported advantage_audience requirement covers:
 * Housing, Employment, and Financial Products and Services (CREDIT is the
 * older name Meta's codegen enum still lists beside FINANCIAL_PRODUCTS_SERVICES).
 */
export const META_V26_HEC_F_CATEGORIES: readonly string[] = [
  "HOUSING",
  "EMPLOYMENT",
  "FINANCIAL_PRODUCTS_SERVICES",
  "CREDIT",
];

/**
 * What is known about the ad set's parent campaign's special ad categories:
 * - `string[]`: read from the campaign;
 * - `{ unknown: reason }`: not known (no read on this path, no campaign id,
 *   or the read failed). Check 3 then says only that it was not checked.
 */
export type SpecialAdCategoriesKnowledge = readonly string[] | { unknown: string };

/** Meta accepts `targeting` as an object or a JSON-encoded string. */
export function parseTargeting(raw: unknown): Record<string, unknown> | undefined {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function positionsInclude(targeting: Record<string, unknown>, key: string, value: string): boolean {
  const positions = targeting[key];
  return Array.isArray(positions) && positions.some((p) => p === value);
}

function hasExplicitAdvantageAudience(targeting: Record<string, unknown>): boolean {
  const automation = parseTargeting(targeting.targeting_automation);
  return automation !== undefined && automation.advantage_audience != null;
}

/** The parent campaign's `special_ad_categories`, read off a campaign record. */
export function specialAdCategoriesOf(campaign: unknown): readonly string[] | undefined {
  if (!campaign || typeof campaign !== "object") return undefined;
  const cats = (campaign as Record<string, unknown>).special_ad_categories;
  return Array.isArray(cats) ? cats.filter((c): c is string => typeof c === "string") : undefined;
}

/**
 * True when check 3 needs the parent campaign's categories to decide: the
 * targeting is being sent and does not set advantage_audience explicitly.
 * Callers use this to make the campaign read only when it can matter.
 */
export function needsSpecialAdCategories(rawTargeting: unknown): boolean {
  const targeting = parseTargeting(rawTargeting);
  return targeting !== undefined && !hasExplicitAdvantageAudience(targeting);
}

export interface MetaV26WarningOptions {
  /**
   * Dotted input path of the `targeting` being sent (e.g. `data.targeting`,
   * `items.3.targeting`); each warning's `field` hangs off it. `null` when the
   * targeting is not in the input (a duplicate copies the source's), in which
   * case every warning's `field` is `fallbackField`.
   */
  targetingPath: string | null;
  /** Input field to attach warnings to when `targetingPath` is null. */
  fallbackField?: string;
  /** Where the targeting comes from, for the message, e.g. `in data.targeting`. */
  location: string;
  /**
   * The parent campaign's special ad categories, or why they are unknown.
   * Omit when the payload is not an ad set's targeting (check 3 is skipped).
   */
  specialAdCategories?: SpecialAdCategoriesKnowledge;
}

/**
 * The v26 warnings for one ad-set `targeting` payload. Returns `[]` when the
 * targeting is absent or unparseable. Pure.
 */
export function metaV26TargetingWarnings(
  rawTargeting: unknown,
  opts: MetaV26WarningOptions
): MetaV26Warning[] {
  const targeting = parseTargeting(rawTargeting);
  if (!targeting) return [];
  const warnings: MetaV26Warning[] = [];
  const fieldFor = (suffix: string): string =>
    opts.targetingPath !== null
      ? `${opts.targetingPath}.${suffix}`
      : (opts.fallbackField ?? "targeting");

  if (positionsInclude(targeting, "instagram_positions", "explore")) {
    warnings.push({
      code: META_V26_WARNING_CODES.instagramExplore,
      field: fieldFor("instagram_positions"),
      message:
        `targeting.instagram_positions ${opts.location} includes "explore" (the Instagram Explore ` +
        `feed; "explore_home" is a separate placement). Meta removed the Explore placement in ` +
        `v26.0 and rejects an ad set that names it with an error.`,
    });
  }

  if (positionsInclude(targeting, "messenger_positions", "story")) {
    warnings.push({
      code: META_V26_WARNING_CODES.messengerStory,
      field: fieldFor("messenger_positions"),
      message:
        `targeting.messenger_positions ${opts.location} includes "story" (Messenger Stories). ` +
        `Meta accepts it but silently drops the placement, narrowing delivery without notice: ` +
        `on v26.0+, and on every API version since ${META_V26_EFFECTIVE_DATE}.`,
    });
  }

  const known = opts.specialAdCategories;
  if (known !== undefined && !hasExplicitAdvantageAudience(targeting)) {
    const subject = `targeting.targeting_automation.advantage_audience ${opts.location} is not set explicitly`;
    const field = fieldFor("targeting_automation.advantage_audience");
    if ("unknown" in known) {
      warnings.push({
        code: META_V26_WARNING_CODES.advantageAudienceUnchecked,
        field,
        message:
          `${subject}, and the parent campaign's special ad categories were not checked ` +
          `(${known.unknown}). If its special_ad_categories includes any of ` +
          `${META_V26_HEC_F_CATEGORIES.join(", ")} and the targeting is constrained, v26.0 requires ` +
          `advantage_audience to be set explicitly (1 or 0) when creating or copying the ad set; ` +
          `Graph otherwise returns ${ADVANTAGE_AUDIENCE_ERROR}.`,
      });
    } else {
      const hecf = known.filter((c) => META_V26_HEC_F_CATEGORIES.includes(c));
      if (hecf.length > 0) {
        warnings.push({
          code: META_V26_WARNING_CODES.advantageAudience,
          field,
          message:
            `${subject}, and the parent campaign's special_ad_categories includes ` +
            `${hecf.join(", ")}. v26.0 requires advantage_audience to be set explicitly (1 or 0) ` +
            `when creating or copying an ad set with constrained targeting in a Housing, ` +
            `Employment or Financial special ad category; Graph otherwise returns ` +
            `${ADVANTAGE_AUDIENCE_ERROR}. Broad or default targeting is unaffected.`,
        });
      }
    }
  }

  return warnings;
}

/**
 * The v27.0 device-reach default, for one ad set being created. Eligibility
 * also depends on the campaign, which a create does not read, so the message
 * states those conditions instead of deciding them.
 */
function deviceReachDefaultWarnings(rawTargeting: unknown, dataPath: string): MetaV26Warning[] {
  const targeting = parseTargeting(rawTargeting);
  if (!targeting) return [];
  const namesDevices = ["user_device", "user_os"].some((key) => {
    const value = targeting[key];
    return Array.isArray(value) && value.length > 0;
  });
  const setting = parseTargeting(
    parseTargeting(targeting.targeting_automation)?.individual_setting
  );
  if (!namesDevices || setting?.device != null) return [];
  return [
    {
      code: META_V26_WARNING_CODES.deviceReachDefault,
      field: `${dataPath}.targeting.targeting_automation.individual_setting.device`,
      message:
        `${dataPath}.targeting limits devices or operating systems and does not set ` +
        `targeting_automation.individual_setting.device. On an eligible ad set Meta turns on ` +
        `"Reach more people across other mobile devices" (stored as 1): on v27.0+ now, and on ` +
        `every version, v26.0 included, about 90 days after the ${META_V27_LAUNCH_DATE} launch (date to be ` +
        `confirmed). Eligible means a Sales campaign that does not use the Mobile App conversion ` +
        `location, outside the special ad categories; the campaign was not checked. Set device ` +
        `to 0 to keep delivery to the targeted devices.`,
    },
  ];
}

/**
 * The v26 warnings for a create payload (single or bulk item). No I/O: a
 * create makes no read, so for an ad set check 3 says the parent campaign's
 * categories were not checked. `dataPath` is the payload's input path
 * (`data`, `items.3`).
 */
export function metaV26CreateWarnings(
  entityType: string | undefined,
  data: Record<string, unknown> | undefined,
  dataPath: string
): MetaV26Warning[] {
  if (!data || typeof data !== "object") return [];
  const campaign =
    typeof data.campaign_id === "string" ? `campaign ${data.campaign_id}` : "its campaign";
  const warnings = metaV26TargetingWarnings(data.targeting, {
    targetingPath: `${dataPath}.targeting`,
    location: `in ${dataPath}.targeting`,
    ...(entityType === "adSet"
      ? { specialAdCategories: { unknown: `a create makes no read, so ${campaign} was not read` } }
      : {}),
  });
  if (entityType === "adSet") {
    warnings.push(...deviceReachDefaultWarnings(data.targeting, dataPath));
  }
  return warnings;
}

/**
 * The v26 warnings for an update payload (single or bulk item). Checks 1 and 2
 * only: the advantage_audience rule applies to creating and copying an ad set,
 * not to updating one, so no update path reads a campaign or checks it.
 */
export function metaV26UpdateWarnings(
  data: Record<string, unknown> | undefined,
  dataPath: string
): MetaV26Warning[] {
  if (!data || typeof data !== "object") return [];
  return metaV26TargetingWarnings(data.targeting, {
    targetingPath: `${dataPath}.targeting`,
    location: `in ${dataPath}.targeting`,
  });
}

// ─── Logic → formatter hand-off (no schema field) ──────────────────────────

const ATTACHED = new WeakMap<object, readonly MetaV26Warning[]>();

/** Record `warnings` for `result`'s response text. Returns `result` unchanged. */
export function attachMetaV26Warnings<T extends object>(
  result: T,
  warnings: readonly MetaV26Warning[]
): T {
  if (warnings.length > 0) ATTACHED.set(result, warnings);
  return result;
}

/** The warnings the tool logic attached to `result` (`[]` when none). */
export function metaV26WarningsOf(result: object): readonly MetaV26Warning[] {
  return ATTACHED.get(result) ?? [];
}

/**
 * The response text (empty string when there are no warnings): one block per
 * Meta changelog. Each names its fact id and says that nothing was blocked or
 * changed.
 */
export function formatMetaV26Warnings(warnings: readonly MetaV26Warning[]): string {
  const isV27 = (w: MetaV26Warning) => w.code === META_V26_WARNING_CODES.deviceReachDefault;
  return (
    warningBlock(
      warnings.filter((w) => !isV27(w)),
      `Meta's Marketing API v26.0 changelog documents these changes, and meta-mcp calls v26.0. ` +
        `The targeting is sent unchanged. See platform-facts ${META_V26_FACT_ID} (#229).`
    ) +
    warningBlock(
      warnings.filter(isV27),
      `Meta's Marketing API v27.0 changelog documents this default. The targeting is sent ` +
        `unchanged. See platform-facts ${META_V27_FACT_ID} (#378).`
    )
  );
}

function warningBlock(warnings: readonly MetaV26Warning[], preamble: string): string {
  if (warnings.length === 0) return "";
  return (
    `\n\nWarnings (non-blocking): ${preamble}\n` +
    warnings.map((w) => `  - [${w.code}] ${w.field}: ${w.message}`).join("\n")
  );
}

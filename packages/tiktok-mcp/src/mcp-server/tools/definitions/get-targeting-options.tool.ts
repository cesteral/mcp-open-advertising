// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  assertAccountScope,
  buildPaginationOutput,
  JsonRpcErrorCode,
  McpError,
  PaginationOutputSchema,
} from "@cesteral/shared";
import { boundOptions, DEFAULT_OPTION_LIMIT, MAX_OPTION_LIMIT } from "../utils/bound-options.js";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";

const TOOL_NAME = "tiktok_get_targeting_options";
const TOOL_TITLE = "Get TikTok Targeting Options";
/** TikTok's own cap on `targeting_ids` in one `/tool/targeting/info/` request. */
const MAX_LOCATION_INFO_IDS = 1000;
/** The objectives for which `/tool/targeting/info/` takes no `promotion_type`. */
const OBJECTIVES_WITHOUT_PROMOTION = new Set(["REACH", "VIDEO_VIEWS", "ENGAGEMENT"]);
const TOOL_DESCRIPTION = `Browse available TikTok targeting metadata using official \`/tool/*\` endpoints.

Use this to discover valid targeting values before creating or updating ad groups.
This tool dispatches to the documented TikTok list endpoints instead of the older
generic targeting routes.

**Supported option types:** ACTION_CATEGORY, CARRIER, DEVICE_MODEL, INTEREST_CATEGORY,
INTEREST_KEYWORD, ISP, LANGUAGE, LOCATION, LOCATION_INFO

**LOCATION_INFO** resolves up to ${MAX_LOCATION_INFO_IDS} known location or zip/postal code ids (an ad group's
\`location_ids\` / \`zipcode_ids\`) to their name, type and country (\`targeting_tag_list[].geo.region_code\`),
without downloading the full LOCATION list. Pass \`locationIds\`, \`placements\`, \`objectiveType\` and, unless the
objective is REACH, VIDEO_VIEWS or ENGAGEMENT, \`promotionType\`.

**Output is bounded.** TikTok's \`/tool/*\` endpoints answer in full (LOCATION alone is about 60,000 entries, 10 MB), so
the result is filtered and paged here: every list in the answer returns at most \`limit\` entries (default ${DEFAULT_OPTION_LIMIT},
max ${MAX_OPTION_LIMIT}) from \`offset\`. Narrow with \`query\` (case-insensitive substring of the entry name) and, for LOCATION,
\`regionCodes\` / \`levels\`. \`lists\` gives each list's filtered \`total\`, \`returned\` and \`nextOffset\`; when \`truncated\`
is true, call again with \`offset\` set to \`pagination.nextCursor\`. The upstream request is unchanged, so every call still downloads the full list.`;

export const GetTargetingOptionsInputSchema = z
  .object({
    advertiserId: z.string().min(1).describe("TikTok Advertiser ID"),
    optionType: z
      .enum([
        "ACTION_CATEGORY",
        "CARRIER",
        "DEVICE_MODEL",
        "INTEREST_CATEGORY",
        "INTEREST_KEYWORD",
        "ISP",
        "LANGUAGE",
        "LOCATION",
        "LOCATION_INFO",
      ])
      .describe("Which official TikTok targeting endpoint to query"),
    keyword: z.string().optional().describe("Keyword for INTEREST_KEYWORD lookups"),
    placements: z
      .array(z.string())
      .optional()
      .describe(
        "Placements required by LOCATION and LOCATION_INFO lookups, e.g. ['PLACEMENT_TIKTOK']"
      ),
    objectiveType: z
      .string()
      .optional()
      .describe(
        "Objective type used by LOCATION and LOCATION_INFO lookups, e.g. TRAFFIC or APP_PROMOTION"
      ),
    promotionType: z
      .string()
      .optional()
      .describe(
        "Promotion type for LOCATION (sent as `promotion_target_type`) and LOCATION_INFO (sent as `promotion_type`) lookups"
      ),
    operatingSystem: z
      .enum(["ANDROID", "IOS"])
      .optional()
      .describe("Optional OS filter used by LOCATION and LOCATION_INFO lookups"),
    locationIds: z
      .array(z.string())
      .optional()
      .describe(
        "Location IDs used by ISP lookups; the location or zip code IDs LOCATION_INFO resolves"
      ),
    scene: z
      .enum(["ISP"])
      .optional()
      .describe("Scene used by tool_targeting_list. Currently only ISP is supported here."),
    specialIndustries: z
      .array(z.string())
      .optional()
      .describe("Special industries used by ACTION_CATEGORY lookups"),
    query: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Case-insensitive substring filter on each entry's name (name-like fields, else any text field), applied to every list in the answer"
      ),
    regionCodes: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "LOCATION only: keep entries whose `region_code` is one of these (e.g. ['US']). Skipped, with a warning, if the entries carry no `region_code`"
      ),
    levels: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "LOCATION only: keep entries whose `level` is one of these (e.g. ['COUNTRY_REGION']). Skipped, with a warning, if the entries carry no `level`"
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .default(0)
      .describe("Entries to skip in each list (from `pagination.nextCursor` of the previous page)"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_OPTION_LIMIT)
      .optional()
      .default(DEFAULT_OPTION_LIMIT)
      .describe(`Entries per list (default ${DEFAULT_OPTION_LIMIT}, max ${MAX_OPTION_LIMIT})`),
  })
  .refine((d) => d.optionType === "LOCATION" || (!d.regionCodes && !d.levels), {
    message: "regionCodes and levels apply to LOCATION lookups only",
    path: ["optionType"],
  })
  .describe("Parameters for browsing TikTok targeting options");

export const GetTargetingOptionsOutputSchema = z
  .object({
    options: z
      .record(z.string(), z.any())
      .describe("Available targeting options (each list filtered and paged)"),
    lists: z
      .array(
        z.object({
          list: z.string().describe("Key of the list in `options`"),
          total: z.number().int().describe("Entries after filtering, before paging"),
          returned: z.number().int().describe("Entries in this page"),
          nextOffset: z.number().int().nullable().describe("Offset of the next page, or null"),
        })
      )
      .describe("Per-list totals and paging"),
    truncated: z.boolean().describe("True when any list has entries beyond this page"),
    warnings: z.array(z.string()).describe("Filters that could not be applied"),
    pagination: PaginationOutputSchema,
    timestamp: z.string().datetime(),
  })
  .describe("Targeting options result");

type GetTargetingOptionsInput = z.infer<typeof GetTargetingOptionsInputSchema>;
type GetTargetingOptionsOutput = z.infer<typeof GetTargetingOptionsOutputSchema>;

/** What TikTok requires to resolve ids (scene GEO); refused here rather than upstream. */
function assertLocationInfoInput(input: GetTargetingOptionsInput): void {
  const missing = [
    !input.locationIds?.length && "locationIds",
    !input.placements?.length && "placements",
    !input.objectiveType && "objectiveType",
    input.objectiveType &&
      !OBJECTIVES_WITHOUT_PROMOTION.has(input.objectiveType) &&
      !input.promotionType &&
      "promotionType",
  ].filter(Boolean);
  if (missing.length > 0) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `LOCATION_INFO lookups require ${missing.map((name) => `\`${name}\``).join(", ")}`
    );
  }
  if (input.locationIds!.length > MAX_LOCATION_INFO_IDS) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `LOCATION_INFO resolves at most ${MAX_LOCATION_INFO_IDS} ids in one call`
    );
  }
}

export async function getTargetingOptionsLogic(
  input: GetTargetingOptionsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GetTargetingOptionsOutput> {
  const { tiktokService, boundAdvertiserId } = resolveSessionServices(sdkContext);
  assertAccountScope(input.advertiserId, boundAdvertiserId, "advertiserId");

  // /tool/interest_keyword/recommend/ takes `keyword` as a required argument
  // (tiktok-business-api-sdk python_sdk ToolApi.tool_interest_keyword_recommend
  // (advertiser_id, keyword, access_token, …)); fail here rather than upstream.
  if (input.optionType === "INTEREST_KEYWORD" && !input.keyword) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      "INTEREST_KEYWORD lookups require `keyword` (TikTok's /tool/interest_keyword/recommend/ requires it)"
    );
  }

  if (input.optionType === "LOCATION_INFO") assertLocationInfoInput(input);

  const raw = (await tiktokService.getTargetingOptions(
    input.optionType,
    {
      ...(input.keyword ? { keyword: input.keyword } : {}),
      ...(input.placements ? { placements: input.placements } : {}),
      ...(input.objectiveType ? { objective_type: input.objectiveType } : {}),
      // /tool/region/ names this `promotion_target_type` (python_sdk ToolApi.tool_region
      // all_params); `promotion_type` is /tool/targeting/info/'s name for it.
      ...(input.promotionType
        ? input.optionType === "LOCATION_INFO"
          ? { promotion_type: input.promotionType }
          : { promotion_target_type: input.promotionType }
        : {}),
      ...(input.operatingSystem ? { operating_system: input.operatingSystem } : {}),
      ...(input.locationIds
        ? input.optionType === "LOCATION_INFO"
          ? { targeting_ids: input.locationIds }
          : { location_ids: input.locationIds }
        : {}),
      ...(input.scene ? { scene: input.scene } : {}),
      ...(input.specialIndustries ? { special_industries: input.specialIndustries } : {}),
    },
    context
  )) as Record<string, unknown>;

  const bounded = boundOptions(raw, {
    query: input.query,
    regionCodes: input.regionCodes,
    levels: input.levels,
    offset: input.offset,
    limit: input.limit,
  });

  return {
    options: bounded.options,
    lists: Object.entries(bounded.lists).map(([list, l]) => ({ list, ...l })),
    truncated: bounded.truncated,
    warnings: bounded.warnings,
    pagination: buildPaginationOutput({
      nextCursor: bounded.nextOffset === null ? null : String(bounded.nextOffset),
      pageSize: Math.max(0, ...Object.values(bounded.lists).map((l) => l.returned)),
      totalCount: bounded.totalCount,
      nextPageInputKey: "offset",
    }),
    timestamp: new Date().toISOString(),
  };
}

export function getTargetingOptionsResponseFormatter(
  result: GetTargetingOptionsOutput
): McpTextContent[] {
  return [
    {
      type: "text" as const,
      text: `TikTok targeting options:\n${JSON.stringify(result.options, null, 2)}\n\n${result.lists
        .map(
          (l) =>
            `${l.list}: ${l.returned} of ${l.total}${l.nextOffset === null ? "" : ` (next offset ${l.nextOffset})`}`
        )
        .join(
          "\n"
        )}${result.warnings.map((w) => `\nWarning: ${w}`).join("")}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const getTargetingOptionsTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GetTargetingOptionsInputSchema,
  outputSchema: GetTargetingOptionsOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "Get languages",
      input: {
        advertiserId: "1234567890",
        optionType: "LANGUAGE",
      },
    },
    {
      label: "Get locations for a traffic campaign",
      input: {
        advertiserId: "1234567890",
        optionType: "LOCATION",
        placements: ["PLACEMENT_TIKTOK"],
        objectiveType: "TRAFFIC",
        query: "sweden",
        limit: 50,
      },
    },
    {
      label: "Resolve an ad group's location ids to countries",
      input: {
        advertiserId: "1234567890",
        optionType: "LOCATION_INFO",
        locationIds: ["2661886"],
        placements: ["PLACEMENT_TIKTOK"],
        objectiveType: "TRAFFIC",
        promotionType: "WEBSITE",
        limit: 1000,
      },
    },
    {
      label: "Page through interest categories",
      input: {
        advertiserId: "1234567890",
        optionType: "INTEREST_CATEGORY",
        offset: 100,
        limit: 100,
      },
    },
  ],
  logic: getTargetingOptionsLogic,
  responseFormatter: getTargetingOptionsResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.options"],
    contentBlocks: [0],
  },
};

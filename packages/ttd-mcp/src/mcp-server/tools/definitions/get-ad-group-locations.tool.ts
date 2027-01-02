// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import {
  McpError,
  JsonRpcErrorCode,
  type McpTextContent,
  type RequestContext,
  type SdkContext,
} from "@cesteral/shared";
import { throwIfGraphqlErrors } from "../utils/graphql-errors.js";

const TOOL_NAME = "ttd_get_ad_group_locations";
const TOOL_TITLE = "Get TTD Ad Group Locations (GraphQL)";
const TOOL_DESCRIPTION = `Read where a TTD ad group is set to deliver: every geographic bid list that applies to it, with the country of each place.

On The Trade Desk, geography is a bid list of geo segments, set on the ad group or inherited from its campaign or advertiser. \`ttd_get_entity\` returns only the IDs of the lists.

- \`adjustmentType\`: an \`INCLUSION\` list limits delivery to what it names, and an impression must meet every one. An \`EXCLUSION\` list blocks what it names. The others adjust bids, which can also block delivery; the size of an adjustment is not returned.
- \`dimensions\`: a list with more than the place in it, such as place and device, applies to the combination.
- \`countries\` is null for a place whose country is not known here, such as a metro area or a place with too many parts. A geofence or zip code group is returned without its name or type.
- \`complete\` is false when not every list or line was read. Only when it is true does the absence of an \`INCLUSION\` list mean that no place limits the ad group.
- Whether a list means the user's current or home location is not returned.`;

const PAGE_SIZE = 100;
const MAX_PAGES = 5;
/** `bidLines` is not paginated, so a longer list is reported and not read. */
const MAX_BID_LINES = 1000;
const GEO_SEGMENT = "HAS_GEO_SEGMENT_ID";
const PLACE_DIMENSIONS = [
  GEO_SEGMENT,
  "HAS_GEOFENCE_THIRD_PARTY_DATA_AND_BRAND",
  "HAS_EXTENDED_ZIP_CODE_GROUP_SEGMENT_THIRD_PARTY_DATA_ID",
];

export const GetAdGroupLocationsInputSchema = z
  .object({
    adGroupId: z.string().min(1).describe("The ad group ID"),
  })
  .describe("Parameters for reading a TTD ad group's locations");

const PlaceSchema = z.object({
  geoSegmentId: z.string().nullable(),
  name: z.string().nullable(),
  type: z.string().nullable().describe("TTD GeoSegmentType, such as COUNTRY, REGION or CITY"),
  countries: z
    .array(z.string())
    .nullable()
    .describe("Country codes as TTD states them; null when the country is not known"),
});

export const GetAdGroupLocationsOutputSchema = z
  .object({
    adGroupId: z.string(),
    campaignId: z.string().nullable(),
    advertiserId: z.string().nullable(),
    complete: z.boolean().describe("False when not every list or line was read"),
    lists: z
      .array(
        z.object({
          bidListId: z.string(),
          name: z.string().nullable(),
          adjustmentType: z.string().describe("INCLUSION limits delivery to the list's places"),
          dimensions: z.array(z.string()),
          places: z.array(PlaceSchema),
        })
      )
      .describe("The geographic bid lists that apply to the ad group"),
    timestamp: z.string().datetime(),
  })
  .describe("Where a TTD ad group is set to deliver");

type GetAdGroupLocationsInput = z.infer<typeof GetAdGroupLocationsInputSchema>;
type GetAdGroupLocationsOutput = z.infer<typeof GetAdGroupLocationsOutputSchema>;

export const AD_GROUP_BID_LISTS_QUERY = `query AdGroupBidLists($id: ID!, $first: Int, $after: String) {
  adGroup(id: $id) {
    id
    advertiser { id }
    campaign { id }
    appliedBidLists(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { id name adjustmentType dimensions bidLinesCount }
    }
  }
}`;

export const BID_LIST_PLACES_QUERY = `query BidListPlaces($id: ID!, $first: Int) {
  bidList(id: $id) {
    id
    bidLines {
      geoSegment {
        id
        name
        type
        geos(first: $first) {
          pageInfo { hasNextPage }
          nodes {
            __typename
            ... on Country { shortName }
            ... on Region { country { shortName } }
            ... on City { region { country { shortName } } }
            ... on Zip { country { shortName } }
          }
        }
      }
    }
  }
}`;

interface CountryNode {
  shortName?: string;
}
interface GeoNode extends CountryNode {
  country?: CountryNode | null;
  region?: { country?: CountryNode | null } | null;
}
interface GeoSegmentNode {
  id?: string;
  name?: string;
  type?: string;
  geos?: { pageInfo?: { hasNextPage?: boolean }; nodes?: Array<GeoNode | null> | null } | null;
}
interface BidListNode {
  id: string;
  name?: string;
  adjustmentType: string;
  dimensions?: string[] | null;
  bidLinesCount?: number;
}
interface AdGroupNode {
  id?: string;
  advertiser?: { id?: string };
  campaign?: { id?: string };
  appliedBidLists?: {
    pageInfo?: { hasNextPage?: boolean; endCursor?: string };
    nodes?: Array<BidListNode | null> | null;
  } | null;
}

function notReadable(what: string): McpError {
  return new McpError(JsonRpcErrorCode.ServiceUnavailable, `TTD did not return ${what}.`);
}

/** The countries a geo segment lies in, or null unless every part of it states one. */
function segmentCountries(segment: GeoSegmentNode | null | undefined): string[] | null {
  const nodes = segment?.geos?.nodes;
  if (!nodes?.length || segment?.geos?.pageInfo?.hasNextPage !== false) return null;
  const countries = nodes.map(
    (node) => node?.shortName ?? node?.country?.shortName ?? node?.region?.country?.shortName
  );
  return countries.every((code): code is string => !!code) ? [...new Set(countries)].sort() : null;
}

export async function getAdGroupLocationsLogic(
  input: GetAdGroupLocationsInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GetAdGroupLocationsOutput> {
  const { ttdService } = resolveSessionServices(sdkContext);

  const query = async <T>(document: string, variables: Record<string, unknown>): Promise<T> => {
    const raw = (await ttdService.graphqlQuery(document, variables, context)) as Record<
      string,
      unknown
    >;
    throwIfGraphqlErrors(raw, "GraphQL error reading ad group locations");
    return (raw.data ?? {}) as T;
  };

  let adGroup: AdGroupNode | undefined;
  let complete = true;
  const applied: BidListNode[] = [];
  let after: string | undefined;
  for (let page = 0; ; page++) {
    const data = await query<{ adGroup?: AdGroupNode }>(AD_GROUP_BID_LISTS_QUERY, {
      id: input.adGroupId,
      first: PAGE_SIZE,
      after: after ?? null,
    });
    adGroup = data.adGroup;
    const connection = adGroup?.appliedBidLists;
    if (!connection?.nodes) throw notReadable("the ad group's bid lists");
    for (const list of connection.nodes) {
      if (!list?.dimensions) throw notReadable("what a bid list of the ad group is about");
      applied.push(list);
    }
    // Without a page marker it is not known whether more follow.
    if (connection.pageInfo?.hasNextPage === false) break;
    after = connection.pageInfo?.endCursor;
    if (!after || page + 1 >= MAX_PAGES) {
      complete = false;
      break;
    }
  }

  const lists: GetAdGroupLocationsOutput["lists"] = [];
  for (const list of applied.filter((entry) =>
    entry.dimensions?.some((dimension) => PLACE_DIMENSIONS.includes(dimension))
  )) {
    let places: z.infer<typeof PlaceSchema>[] = [];
    if (typeof list.bidLinesCount !== "number" || list.bidLinesCount > MAX_BID_LINES) {
      complete = false;
    } else {
      const data = await query<{
        bidList?: { bidLines?: Array<{ geoSegment?: GeoSegmentNode | null } | null> | null };
      }>(BID_LIST_PLACES_QUERY, { id: list.id, first: PAGE_SIZE });
      const lines = data.bidList?.bidLines;
      if (!lines) throw notReadable("the lines of a bid list");
      // A list of geo segments whose line names none was not read whole.
      const unnamed =
        list.dimensions?.includes(GEO_SEGMENT) && lines.some((line) => !line?.geoSegment);
      if (unnamed || lines.length !== list.bidLinesCount) complete = false;
      places = lines.map((line) => ({
        geoSegmentId: line?.geoSegment?.id ?? null,
        name: line?.geoSegment?.name ?? null,
        type: line?.geoSegment?.type ?? null,
        countries: segmentCountries(line?.geoSegment),
      }));
    }
    lists.push({
      bidListId: list.id,
      name: list.name ?? null,
      adjustmentType: list.adjustmentType,
      dimensions: list.dimensions ?? [],
      places,
    });
  }

  return {
    adGroupId: adGroup?.id ?? input.adGroupId,
    campaignId: adGroup?.campaign?.id ?? null,
    advertiserId: adGroup?.advertiser?.id ?? null,
    complete,
    lists,
    timestamp: new Date().toISOString(),
  };
}

export function getAdGroupLocationsResponseFormatter(
  result: GetAdGroupLocationsOutput
): McpTextContent[] {
  const limited = result.lists.some((list) => list.adjustmentType === "INCLUSION");
  const summary = limited
    ? `Ad group ${result.adGroupId} is limited by its INCLUSION lists.`
    : result.complete
      ? `Ad group ${result.adGroupId} has no list that limits it to a place.`
      : `It is not known whether ad group ${result.adGroupId} is limited to a place.`;
  const partial = result.complete ? "" : "\nIncomplete: not every list or line was read.";
  return [
    {
      type: "text" as const,
      text: `${summary}${partial}\n${JSON.stringify(result.lists, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const getAdGroupLocationsTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GetAdGroupLocationsInputSchema,
  outputSchema: GetAdGroupLocationsOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  inputExamples: [
    {
      label: "Read where an ad group delivers",
      input: { adGroupId: "adg111aaa" },
    },
  ],
  logic: getAdGroupLocationsLogic,
  responseFormatter: getAdGroupLocationsResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.lists"],
    contentBlocks: [0],
  },
};

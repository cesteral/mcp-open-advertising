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

const TOOL_NAME = "ttd_get_spend";
const TOOL_TITLE = "Get TTD Spend (GraphQL)";
const TOOL_DESCRIPTION = `Read what an advertiser has spent per campaign, all time, in the advertiser's currency. Reads only: no report is made.

- The currency code is not returned: it is the one on the campaign's \`Budget\` (\`ttd_get_entity\`).
- \`spend\` is null where TTD states no single figure for a campaign. Null is not zero.
- Pass \`nextPageToken\` back as \`pageToken\` until it is absent to read every campaign.
- An empty list can mean that the token cannot see this advertiser, as well as that it has no campaigns.
- \`spend\` is TTD's own spend metric, as TTD reports it. This tool does not say which fees it includes.
- For spend by day or by another dimension, use a report.`;

/** Small, because each campaign carries a reporting read and TTD limits query complexity. */
const PAGE_SIZE = 25;

export const SPEND_QUERY = `query CampaignSpend($advertiserId: String!, $first: Int, $after: String) {
  campaigns(first: $first, after: $after, where: { advertiserId: { eq: $advertiserId } }) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      reporting {
        generalReporting(first: 2) {
          pageInfo { hasNextPage }
          nodes { metrics { spend { advertiserCurrency } } }
        }
      }
    }
  }
}`;

export const GetSpendInputSchema = z
  .object({
    advertiserId: z.string().min(1).describe("The advertiser ID"),
    pageToken: z.string().optional().describe("nextPageToken of the page before"),
  })
  .describe("Parameters for reading TTD campaign spend");

export const GetSpendOutputSchema = z
  .object({
    advertiserId: z.string(),
    campaigns: z.array(
      z.object({
        campaignId: z.string(),
        spend: z.number().nullable().describe("All-time spend, or null where TTD states none"),
      })
    ),
    nextPageToken: z.string().optional(),
    timestamp: z.string().datetime(),
  })
  .describe("All-time spend per campaign");

type GetSpendInput = z.infer<typeof GetSpendInputSchema>;
type GetSpendOutput = z.infer<typeof GetSpendOutputSchema>;

interface CampaignSpendNode {
  id?: string;
  reporting?: {
    generalReporting?: {
      pageInfo?: { hasNextPage?: boolean };
      nodes?: Array<{
        metrics?: { spend?: { advertiserCurrency?: number | string | null } | null } | null;
      } | null> | null;
    } | null;
  } | null;
}
interface CampaignsAnswer {
  campaigns?: {
    pageInfo?: { hasNextPage?: boolean; endCursor?: string };
    nodes?: Array<CampaignSpendNode | null> | null;
  } | null;
}

function notReadable(what: string): McpError {
  return new McpError(JsonRpcErrorCode.ServiceUnavailable, `TTD did not return ${what}.`);
}

/** The one all-time figure. No row, several rows or more to come is no figure. */
function spendOf(campaign: CampaignSpendNode): number | null {
  const report = campaign.reporting?.generalReporting;
  if (report?.pageInfo?.hasNextPage !== false || report.nodes?.length !== 1) return null;
  const value = report.nodes[0]?.metrics?.spend?.advertiserCurrency;
  // Only a number, or text that states one: anything else would coerce to zero.
  const stated = typeof value === "number" || (typeof value === "string" && value.trim() !== "");
  const spend = stated ? Number(value) : NaN;
  return Number.isFinite(spend) ? spend : null;
}

export async function getSpendLogic(
  input: GetSpendInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GetSpendOutput> {
  const { ttdService } = resolveSessionServices(sdkContext);
  const raw = (await ttdService.graphqlQuery(
    SPEND_QUERY,
    { advertiserId: input.advertiserId, first: PAGE_SIZE, after: input.pageToken ?? null },
    context
  )) as Record<string, unknown>;
  throwIfGraphqlErrors(raw, "GraphQL error reading campaign spend");

  const connection = (raw.data as CampaignsAnswer | undefined)?.campaigns;
  if (!connection?.nodes) throw notReadable("the advertiser's campaigns");
  const campaigns = connection.nodes.map((node) => {
    if (!node?.id) throw notReadable("the id of a campaign");
    return { campaignId: node.id, spend: spendOf(node) };
  });

  // Without a page marker it is not known whether more follow.
  const { hasNextPage, endCursor } = connection.pageInfo ?? {};
  if (typeof hasNextPage !== "boolean") throw notReadable("whether more campaigns follow");
  if (hasNextPage && !endCursor) throw notReadable("where the next page of campaigns starts");

  return {
    advertiserId: input.advertiserId,
    campaigns,
    ...(hasNextPage ? { nextPageToken: endCursor } : {}),
    timestamp: new Date().toISOString(),
  };
}

export function getSpendResponseFormatter(result: GetSpendOutput): McpTextContent[] {
  const more = result.nextPageToken
    ? `\nMore campaigns follow: pageToken ${result.nextPageToken}`
    : "";
  return [
    {
      type: "text" as const,
      text: `All-time spend of ${result.campaigns.length} campaigns of advertiser ${result.advertiserId}, in its currency.${more}\n${JSON.stringify(result.campaigns, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const getSpendTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GetSpendInputSchema,
  outputSchema: GetSpendOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  inputExamples: [
    {
      label: "Read what an advertiser's campaigns have spent",
      input: { advertiserId: "adv123abc" },
    },
  ],
  logic: getSpendLogic,
  responseFormatter: getSpendResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.campaigns"],
    contentBlocks: [0],
  },
};

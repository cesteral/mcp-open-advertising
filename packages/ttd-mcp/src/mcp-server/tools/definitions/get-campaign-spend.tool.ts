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

const TOOL_NAME = "ttd_get_campaign_spend";
const TOOL_TITLE = "Get TTD Campaign Spend (GraphQL)";
const TOOL_DESCRIPTION = `Read what each of an advertiser's campaigns has spent over its whole life, in the advertiser's currency. Reads only: no report is created.

- \`spend\` is null where TTD states no single figure for a campaign. Null is not zero.
- Pass \`nextPageToken\` back as \`pageToken\` until it is absent to read every campaign.
- For spend by day or by another dimension, use a report.`;

/** Small, because each campaign carries a reporting read and TTD limits query complexity. */
const PAGE_SIZE = 25;

export const CAMPAIGN_SPEND_QUERY = `query CampaignSpend($advertiserId: String!, $first: Int, $after: String) {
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

export const GetCampaignSpendInputSchema = z
  .object({
    advertiserId: z.string().min(1).describe("The advertiser ID"),
    pageToken: z.string().optional().describe("nextPageToken of the page before"),
  })
  .describe("Parameters for reading TTD campaign spend");

export const GetCampaignSpendOutputSchema = z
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

type GetCampaignSpendInput = z.infer<typeof GetCampaignSpendInputSchema>;
type GetCampaignSpendOutput = z.infer<typeof GetCampaignSpendOutputSchema>;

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
  if (value === null || value === undefined || value === "") return null;
  const spend = Number(value);
  return Number.isFinite(spend) ? spend : null;
}

export async function getCampaignSpendLogic(
  input: GetCampaignSpendInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<GetCampaignSpendOutput> {
  const { ttdService } = resolveSessionServices(sdkContext);
  const raw = (await ttdService.graphqlQuery(
    CAMPAIGN_SPEND_QUERY,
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
  if (hasNextPage === undefined) throw notReadable("whether more campaigns follow");
  if (hasNextPage && !endCursor) throw notReadable("where the next page of campaigns starts");

  return {
    advertiserId: input.advertiserId,
    campaigns,
    ...(hasNextPage ? { nextPageToken: endCursor } : {}),
    timestamp: new Date().toISOString(),
  };
}

export function getCampaignSpendResponseFormatter(
  result: GetCampaignSpendOutput
): McpTextContent[] {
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

export const getCampaignSpendTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: GetCampaignSpendInputSchema,
  outputSchema: GetCampaignSpendOutputSchema,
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
  logic: getCampaignSpendLogic,
  responseFormatter: getCampaignSpendResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.campaigns"],
    contentBlocks: [0],
  },
};

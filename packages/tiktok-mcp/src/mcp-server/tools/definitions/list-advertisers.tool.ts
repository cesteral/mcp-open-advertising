// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { JsonRpcErrorCode, McpError } from "@cesteral/shared";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";
import { TIKTOK_LISTING_NEEDS_APP_MESSAGE } from "../../../services/tiktok/tiktok-service.js";

const TOOL_NAME = "tiktok_list_advertisers";
const TOOL_TITLE = "List TikTok Advertisers";
const TOOL_DESCRIPTION = `List the TikTok advertisers this connection can use.

When the session carries the TikTok app's credentials (\`X-TikTok-App-Id\` + \`X-TikTok-App-Secret\`,
or \`TIKTOK_APP_ID\` + \`TIKTOK_APP_SECRET\`), calls \`oauth2/advertiser/get/\` and returns every
advertiser the token is authorized for (\`advertiser_id\`, \`advertiser_name\`), in one response
(\`source: "authorized"\`). This runs before an advertiser is chosen. In a session bound to one of them,
that advertiser's row also carries the details below.

Otherwise calls \`advertiser/info/\` for the advertiser the session is bound to
(\`X-TikTok-Advertiser-Id\` / \`TIKTOK_ADVERTISER_ID\`) and returns its name, status, currency,
timezone and related details (\`source: "bound"\`). A session with neither is refused.`;

export const ListAdvertisersInputSchema = z
  .object({})
  .describe("Parameters for listing TikTok advertisers");

export const ListAdvertisersOutputSchema = z
  .object({
    advertisers: z.array(z.record(z.string(), z.any())).describe("List of advertiser accounts"),
    count: z.number().describe("Number of advertisers returned"),
    source: z
      .enum(["authorized", "bound"])
      .describe(
        "authorized: every advertiser the token is authorized for (oauth2/advertiser/get/); bound: the session's advertiser (advertiser/info/)"
      ),
    timestamp: z.string().datetime(),
  })
  .describe("Advertiser list result");

type ListAdvertisersInput = z.infer<typeof ListAdvertisersInputSchema>;
type ListAdvertisersOutput = z.infer<typeof ListAdvertisersOutputSchema>;

export async function listAdvertisersLogic(
  _input: ListAdvertisersInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListAdvertisersOutput> {
  // account-scope-audit-exempt: the input schema has no advertiser parameter to
  // compare against — the tool reads the grant's advertisers or the session-bound one.
  const { tiktokService, boundAdvertiserId, canListAuthorizedAdvertisers } =
    resolveSessionServices(sdkContext);

  let source: ListAdvertisersOutput["source"];
  let result: { list?: unknown[] } | undefined;
  if (canListAuthorizedAdvertisers) {
    source = "authorized";
    // oauth2/advertiser/get/ names no currency or time zone. Extra detail, so a failed
    // read leaves the listing as it is.
    const [authorized, info] = await Promise.all([
      tiktokService.listAuthorizedAdvertisers(context),
      boundAdvertiserId
        ? tiktokService.listAdvertisers([boundAdvertiserId], context).catch(() => undefined)
        : undefined,
    ]);
    result = authorized;
    if (boundAdvertiserId) {
      const isBound = (row: unknown) =>
        (row as { advertiser_id?: unknown } | null)?.advertiser_id === boundAdvertiserId;
      const details = info?.list?.find(isBound);
      if (details) {
        result = {
          list: result.list?.map((row) =>
            isBound(row) ? { ...(details as object), ...(row as object) } : row
          ),
        };
      }
    }
  } else if (boundAdvertiserId) {
    source = "bound";
    result = await tiktokService.listAdvertisers([boundAdvertiserId], context);
  } else {
    // Without the app there is nothing to list in a session opened without an advertiser.
    throw new McpError(JsonRpcErrorCode.InvalidRequest, TIKTOK_LISTING_NEEDS_APP_MESSAGE, {
      reason: "account_not_selected",
    });
  }

  const advertisers = (result?.list ?? []) as Record<string, unknown>[];

  return {
    advertisers,
    count: advertisers.length,
    source,
    timestamp: new Date().toISOString(),
  };
}

export function listAdvertisersResponseFormatter(result: ListAdvertisersOutput): McpTextContent[] {
  return [
    {
      type: "text" as const,
      text: `Found ${result.count} advertiser(s)\n${JSON.stringify(result.advertisers, null, 2)}\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const listAdvertisersTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListAdvertisersInputSchema,
  outputSchema: ListAdvertisersOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "List the advertisers the grant reaches, or the session-bound advertiser",
      input: {},
    },
  ],
  logic: listAdvertisersLogic,
  responseFormatter: listAdvertisersResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.advertisers"],
    contentBlocks: [0],
  },
};

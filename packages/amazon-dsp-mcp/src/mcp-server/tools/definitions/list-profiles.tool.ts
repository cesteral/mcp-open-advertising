// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import type { RequestContext, McpTextContent } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";
import type { AmazonAdsProfile } from "../../../services/amazon-dsp/types.js";

/*
 * basis: Amazon Ads API, "Retrieve and use a profile ID",
 * https://advertising.amazon.com/API/docs/en-us/guides/get-started/retrieve-profiles
 * (summarised in docs/amazon-ads-api-get-started.md §4): `GET /v2/profiles` in
 * the regional host where the user manages advertising accounts, headers
 * `Amazon-Advertising-API-ClientId` and `Authorization: Bearer`, response a
 * list of { profileId, countryCode, currencyCode, timezone, accountInfo {
 * marketplaceStringId, id, type, name, validPaymentMethod } }; `[]` when the
 * user has no accounts with View and Edit permission in the region. Regional
 * hosts: https://advertising.amazon.com/API/docs/en-us/reference/api-overview
 */

// account-scope-audit-exempt: account discovery. It takes no input; the profile
// ids in its output are what a connection picks from, before one is bound.
const TOOL_NAME = "amazon_dsp_list_profiles";
const TOOL_TITLE = "List Amazon Ads Profiles";
const TOOL_DESCRIPTION = `List the Amazon Ads profiles the authenticated credentials can see, so a profile ID can be picked instead of typed.

Calls \`GET /v2/profiles\` on the regional Amazon host this server is configured for (NA \`advertising-api.amazon.com\`, EU \`advertising-api-eu.amazon.com\`, FE \`advertising-api-fe.amazon.com\`); a user who manages accounts in several regions needs one connection per region. The call needs no profile, so it works before any profile is bound.
Each profile is one advertising account in one marketplace: \`profileId\` (the value for the Amazon-Advertising-API-Scope header and this connection's profile setting), \`countryCode\`, \`currencyCode\`, \`timezone\`, \`marketplaceStringId\` and \`accountInfo\` (\`type\` seller, vendor or agency, \`id\`, \`name\`, \`validPaymentMethod\`). Amazon does not paginate this list.

Amazon DSP advertiser accounts are not in this list. For the \`accountId\` the entity and reporting tools take, use \`amazon_dsp_list_advertisers\`.`;

export const ListProfilesInputSchema = z
  .object({})
  .describe("Parameters for listing Amazon Ads profiles (none)");

const AccountInfoSchema = z
  .object({
    type: z.string().optional().describe("Account type: seller, vendor or agency"),
    id: z.string().optional().describe("Account entity ID"),
    name: z.string().optional().describe("Account name, as Amazon returns it"),
    validPaymentMethod: z.boolean().optional(),
  })
  .describe("Amazon's accountInfo for the profile");

const ProfileSchema = z.object({
  profileId: z.string().describe("Profile ID, as a string (Amazon sends a JSON number)"),
  countryCode: z.string().optional().describe("Marketplace country code, e.g. US"),
  currencyCode: z.string().optional().describe("ISO 4217 currency of the profile"),
  timezone: z.string().optional().describe("IANA time zone of the profile"),
  marketplaceStringId: z.string().optional().describe("Amazon marketplace ID, e.g. ATVPDKIKX0DER"),
  accountInfo: AccountInfoSchema.optional(),
});

export const ListProfilesOutputSchema = z
  .object({
    profiles: z.array(ProfileSchema).describe("Profiles visible to the credentials in this region"),
    count: z.number().describe("Number of profiles returned"),
    region: z
      .enum(["NA", "EU", "FE"])
      .nullable()
      .describe("Amazon region of the host queried, or null for a custom host"),
    apiHost: z.string().describe("Host the list was read from"),
    timestamp: z.string().datetime(),
  })
  .describe("Amazon Ads profile list result");

type ListProfilesInput = z.infer<typeof ListProfilesInputSchema>;
type ListProfilesOutput = z.infer<typeof ListProfilesOutputSchema>;

const REGION_BY_HOST: Record<string, "NA" | "EU" | "FE"> = {
  "advertising-api.amazon.com": "NA",
  "advertising-api-eu.amazon.com": "EU",
  "advertising-api-fe.amazon.com": "FE",
};

function toProfile(raw: AmazonAdsProfile): ListProfilesOutput["profiles"][number] {
  const info = raw.accountInfo;
  const profile: ListProfilesOutput["profiles"][number] = { profileId: String(raw.profileId) };
  if (raw.countryCode !== undefined) profile.countryCode = raw.countryCode;
  if (raw.currencyCode !== undefined) profile.currencyCode = raw.currencyCode;
  if (raw.timezone !== undefined) profile.timezone = raw.timezone;
  if (info?.marketplaceStringId !== undefined)
    profile.marketplaceStringId = info.marketplaceStringId;
  if (info) {
    const accountInfo: NonNullable<typeof profile.accountInfo> = {};
    if (info.type !== undefined) accountInfo.type = info.type;
    if (info.id !== undefined) accountInfo.id = info.id;
    if (info.name !== undefined) accountInfo.name = info.name;
    if (info.validPaymentMethod !== undefined) {
      accountInfo.validPaymentMethod = info.validPaymentMethod;
    }
    profile.accountInfo = accountInfo;
  }
  return profile;
}

export async function listProfilesLogic(
  _input: ListProfilesInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<ListProfilesOutput> {
  const { amazonDspService, apiBaseUrl } = resolveSessionServices(sdkContext);

  const profiles = await amazonDspService.listProfiles(context);
  const apiHost = new URL(apiBaseUrl).host;

  return {
    profiles: profiles.map(toProfile),
    count: profiles.length,
    region: REGION_BY_HOST[apiHost] ?? null,
    apiHost,
    timestamp: new Date().toISOString(),
  };
}

export function listProfilesResponseFormatter(result: ListProfilesOutput): McpTextContent[] {
  const where = result.region ? `${result.region} (${result.apiHost})` : result.apiHost;
  const lines =
    result.profiles.length === 0
      ? `No profiles in ${where}. The user has no advertising accounts with View and Edit permission in this region, or the credentials belong to another region. Amazon DSP advertiser accounts are not listed here: use amazon_dsp_list_advertisers.`
      : result.profiles
          .map((p) => {
            const info = p.accountInfo;
            const who = [info?.type, info?.name].filter(Boolean).join(" ");
            const parts = [p.countryCode, p.currencyCode, p.timezone].filter(Boolean).join(", ");
            return `profileId ${p.profileId}${parts ? ` — ${parts}` : ""}${who ? ` — ${who}` : ""}`;
          })
          .join("\n");
  return [
    {
      type: "text" as const,
      text: `Found ${result.count} profile(s) in ${where}\n\n${lines}\n\nAmazon DSP advertiser IDs (the accountId of the entity tools) come from amazon_dsp_list_advertisers.\n\nTimestamp: ${result.timestamp}`,
    },
  ];
}

export const listProfilesTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: ListProfilesInputSchema,
  outputSchema: ListProfilesOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: true,
    destructiveHint: false,
  },
  inputExamples: [
    {
      label: "List the profiles visible in this server's region",
      input: {},
    },
  ],
  logic: listProfilesLogic,
  responseFormatter: listProfilesResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.profiles"],
    contentBlocks: [0],
  },
};

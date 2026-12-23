// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { z } from "zod";
import { resolveSessionServices } from "../utils/resolve-session.js";
import { BID_LIST_SELECTION_MESSAGE, isPlainFieldList } from "../utils/bid-list-selection.js";
import {
  McpError,
  JsonRpcErrorCode,
  elicitDeleteConfirmation,
  irreversibleNotConfirmedError,
  assertGovernedEffectDryRun,
  EffectResultSchema,
  EffectDryRunResultSchema,
  DispatchedCapabilitySchema,
  WRITE_OUTCOME_VERSION,
  writeOutcomeSchema,
  withWriteFailureOutcome,
  assertNoTargetConflicts,
  payloadTargetConflicts,
  withTargetConflicts,
} from "@cesteral/shared";
import {
  outcomeOfBidListMutation,
  ttdWriteOutcomeOptions,
} from "../../../services/ttd/write-outcome.js";
import type {
  McpTextContent,
  RequestContext,
  SdkContext,
  EffectResult,
  EffectDryRunResult,
  DispatchedCapability,
  CesteralWriteToolAnnotations,
} from "@cesteral/shared";

const TOOL_NAME = "ttd_manage_bid_list";
const TOOL_TITLE = "TTD Manage Bid List";
const TOOL_DESCRIPTION = `Create, retrieve, update, replace, or delete a single TTD bid list via GraphQL.

Bid lists define price floors/ceilings or block rules for specific inventory targets (domains, apps, deal IDs, etc.) and are attached to ad groups or advertisers.

### Operations
- **create** — \`bidListCreate(input: BidListCreateInput!)\` — create a new bid list
- **get** — \`bidList(id: ID!)\` — retrieve a bid list by ID
- **update** — \`bidListUpdate(input: BidListUpdateInput!)\` — incremental change (add/remove specific lines without restating the entire list)
- **set** — \`bidListSet(input: BidListSetInput!)\` — atomic full-replace of all lines with the supplied set
- **delete** — \`bidListDelete(input: BidListDeleteInput!)\` — remove the bid list

### Notes
- TTD's \`/v3/bidlist*\` REST endpoints are deprecated — this tool uses the GraphQL replacements documented in ttd-api-reference-part2.md.
- For \`get\`, the \`bidListId\` you pass is forwarded as the GraphQL \`id\`.
- For \`create\`/\`update\`/\`set\`/\`delete\`, pass the full GraphQL input object via \`data\`. TTD's input shape (not the old REST shape) is what's expected.
- Optional \`selection\` lets you override the GraphQL selection set on the returned \`BidList\` (default: \`"id name"\`).
- To manage multiple bid lists at once, use \`ttd_bulk_manage_bid_lists\`.`;

export const BidListInputSchema = z
  .object({
    operation: z.enum(["create", "get", "update", "set", "delete"]).describe("GraphQL operation"),
    bidListId: z.string().optional().describe("Required for get"),
    data: z
      .record(z.string(), z.any())
      .optional()
      .describe(
        "GraphQL input object — required for create/update/set/delete. Must match TTD's BidList{Create,Update,Set,Delete}Input shape."
      ),
    selection: z
      .string()
      // Written into the GraphQL document. A refinement is not part of the wire
      // schema, so the definition hash does not move.
      .refine(isPlainFieldList, { message: BID_LIST_SELECTION_MESSAGE })
      .optional()
      .describe(
        'GraphQL selection set on the returned BidList. Default: "id name". Use "id name lines { ... }" for richer responses.'
      ),
    dry_run: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When true, validates the operation and returns an EffectDryRunResult under `dryRun` (expected effect = the bid-list operation) without calling the TTD API. No bid list is changed."
      ),
  })
  .refine(
    (val) =>
      val.operation === "get"
        ? typeof val.bidListId === "string" && val.bidListId.length > 0
        : true,
    { message: "bidListId is required for get", path: ["bidListId"] }
  )
  .refine(
    (val) =>
      val.operation === "create" ||
      val.operation === "update" ||
      val.operation === "set" ||
      val.operation === "delete"
        ? val.data !== undefined && val.data !== null
        : true,
    { message: "data is required for create/update/set/delete", path: ["data"] }
  )
  .describe("Parameters for managing a single TTD bid list via GraphQL");

export const BidListOutputSchema = z
  .object({
    operation: z.string().describe("The operation that was performed"),
    bidListId: z.string().optional().describe("The bid list ID if applicable"),
    result: z.record(z.string(), z.any()).optional().describe("Raw GraphQL response"),
    timestamp: z.string().datetime(),
    dryRun: EffectDryRunResultSchema.optional().describe(
      "Present only when the request was made with `dry_run: true`. No bid list was changed."
    ),
    effect: EffectResultSchema.optional().describe(
      "Effect-class result identity (effectKind `bid_list_managed` + scalar audit summary incl. the sub-operation). Present on a confirmed execute."
    ),
    dispatchedCapability: DispatchedCapabilitySchema.describe(
      "The concrete (operation, entityKind) this call resolved to — `manage` with `canonicalEntityKind: null` (effect class; a bid list is not a canonical entity). Present on every response."
    ),
    writeOutcome: writeOutcomeSchema
      .optional()
      .describe(
        "What a create, update, set or delete did: `applied` (TTD answered 200 with the written bid list, or `wasDeleted: true`, and no errors), `refused` (with evidence: a check before any TTD request, such as a missing `data` or a declined delete; or an HTTP 429 from TTD, which TTD documents blocks the request) or `unknown` (a timeout, a lost reply, a 5xx, any 4xx other than TTD's 429, a 200 with GraphQL errors or without the written bid list). Absent on `get` and on a dry run, which write nothing."
      ),
  })
  .describe("Bid list operation result");

type BidListInput = z.infer<typeof BidListInputSchema>;
type BidListOutput = z.infer<typeof BidListOutputSchema>;

/** `data` names the bid list TTD changes; it must be the `bidListId` of the call. */
function targetConflicts(input: BidListInput) {
  return payloadTargetConflicts(input.data, [
    { argument: "bidListId", value: input.bidListId, fields: ["id", "bidListId"] },
  ]);
}

/**
 * The write outcome (#422): a failure before the GraphQL request (a missing
 * `data`, a declined delete) is a refusal with evidence; a request that was sent
 * is `applied` only when TTD's 200 shows the written bid list and no errors, and
 * `unknown` otherwise. A dry run and a `get` write nothing and state none.
 */
export async function bidListLogic(
  input: BidListInput,
  context: RequestContext,
  sdkContext?: SdkContext
): Promise<BidListOutput> {
  if (input.dry_run === true || input.operation === "get") {
    return runBidList(input, context, sdkContext, () => 0);
  }
  return withWriteFailureOutcome(ttdWriteOutcomeOptions, (markDispatched) =>
    runBidList(input, context, sdkContext, markDispatched)
  );
}

async function runBidList(
  input: BidListInput,
  context: RequestContext,
  sdkContext: SdkContext | undefined,
  markDispatched: () => number
): Promise<BidListOutput> {
  // Effect-class write: a bid list is not a canonical entity, so there is no
  // before/after snapshot — the operation is governed as a single effect.
  const dispatchedCapability: DispatchedCapability = {
    operation: "manage",
    canonicalEntityKind: null,
  };

  if (input.dry_run === true) {
    return {
      operation: input.operation,
      bidListId: input.operation === "create" ? undefined : input.bidListId,
      timestamp: new Date().toISOString(),
      dryRun: withTargetConflicts(
        buildBidListEffectDryRun(input.operation),
        targetConflicts(input)
      ),
      dispatchedCapability,
    };
  }

  if (input.operation !== "get") assertNoTargetConflicts(targetConflicts(input));

  const { ttdService } = resolveSessionServices(sdkContext);
  const selection = input.selection ?? "id name";

  // A deleted bid list cannot be restored through this server: confirm it as
  // irreversible before the mutation is sent. The other operations do not prompt.
  if (input.operation === "delete" && input.data) {
    const confirmed = await elicitDeleteConfirmation({
      entityLabel: "bid list",
      entityId: String(input.data.id ?? input.data.bidListId ?? input.bidListId ?? "(unknown)"),
      sdkContext,
    });
    if (!confirmed) throw irreversibleNotConfirmedError("the bid list delete");
  }

  let result: Record<string, unknown>;
  switch (input.operation) {
    case "create": {
      if (!input.data)
        throw new McpError(JsonRpcErrorCode.InvalidParams, "data is required for create");
      markDispatched();
      result = (await ttdService.createBidList(input.data, context, selection)) as Record<
        string,
        unknown
      >;
      break;
    }
    case "get": {
      result = (await ttdService.getBidList(input.bidListId!, context, selection)) as Record<
        string,
        unknown
      >;
      break;
    }
    case "update": {
      if (!input.data)
        throw new McpError(JsonRpcErrorCode.InvalidParams, "data is required for update");
      markDispatched();
      result = (await ttdService.updateBidList(input.data, context, selection)) as Record<
        string,
        unknown
      >;
      break;
    }
    case "set": {
      if (!input.data)
        throw new McpError(JsonRpcErrorCode.InvalidParams, "data is required for set");
      markDispatched();
      result = (await ttdService.setBidList(input.data, context, selection)) as Record<
        string,
        unknown
      >;
      break;
    }
    case "delete": {
      if (!input.data)
        throw new McpError(JsonRpcErrorCode.InvalidParams, "data is required for delete");
      markDispatched();
      result = (await ttdService.deleteBidList(input.data, context)) as Record<string, unknown>;
      break;
    }
  }

  // Effect summary carries audit identity only (sub-operation + known id) —
  // never the raw bid-list `data` payload (lines, dimension values, etc.).
  const bidListId = input.operation === "create" ? undefined : input.bidListId;
  const effect: EffectResult = {
    effectKind: "bid_list_managed",
    summary: { operation: input.operation, ...(bidListId ? { bid_list_id: bidListId } : {}) },
  };

  return {
    operation: input.operation,
    bidListId,
    result,
    timestamp: new Date().toISOString(),
    effect,
    dispatchedCapability,
    ...(input.operation === "get"
      ? {}
      : { writeOutcome: outcomeOfBidListMutation(result, MUTATION_OF[input.operation]) }),
  };
}

const MUTATION_OF = {
  create: "bidListCreate",
  update: "bidListUpdate",
  set: "bidListSet",
  delete: "bidListDelete",
} as const;

/**
 * Symbolic effect dry-run for `ttd_manage_bid_list`. Per-operation required
 * fields (bidListId for get, data for create/update/set/delete) are enforced by
 * the input schema, so a well-formed call always passes; the projected effect is
 * the bid-list operation. Pure (no I/O); never includes the raw `data` payload.
 */
function buildBidListEffectDryRun(operation: BidListInput["operation"]): EffectDryRunResult {
  const expectedEffect: EffectResult = {
    effectKind: "bid_list_managed",
    summary: { operation },
  };

  return assertGovernedEffectDryRun(
    {
      wouldSucceed: true,
      validationErrors: [],
      validationSource: "symbolic",
      expectedEffectSource: "symbolic",
      expectedEffect,
    },
    TOOL_NAME,
    { requiresValidation: true, requiresSimulation: true }
  );
}

export function bidListResponseFormatter(result: BidListOutput): McpTextContent[] {
  if (result.dryRun) {
    const { wouldSucceed, validationSource, expectedEffectSource } = result.dryRun;
    return [
      {
        type: "text" as const,
        text: `Dry run: bid-list ${result.operation} ${wouldSucceed ? "would succeed" : "would FAIL"} (validation: ${validationSource}, expected-effect: ${expectedEffectSource}). No bid list was changed.\n\nTimestamp: ${result.timestamp}`,
      },
    ];
  }
  const lines: string[] = [`Bid list ${result.operation} via GraphQL.`, ""];
  if (result.bidListId) lines.push(`Bid List ID: ${result.bidListId}`);
  lines.push(`Result: ${JSON.stringify(result.result, null, 2)}`);
  lines.push(`Timestamp: ${result.timestamp}`);
  return [{ type: "text" as const, text: lines.join("\n") }];
}

export const manageBidListTool = {
  name: TOOL_NAME,
  title: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  inputSchema: BidListInputSchema,
  outputSchema: BidListOutputSchema,
  annotations: {
    readOnlyHint: false,
    openWorldHint: true,
    // `operation: "delete"` runs bidListDelete, which removes the bid list and
    // nothing on this server restores it (declared terminal in registry.json).
    destructiveHint: true,
    idempotentHint: false,
    cesteral: {
      kind: "write",
      writeClass: "effect",
      executableArgsExclude: ["dry_run"],
      platform: "ttd",
      contractPlatformSlug: "ttd",
      contractToolSlug: "manage_bid_list",
      operation: ["manage"],
      entityKinds: [],
      entityIdArgs: ["bidListId"],
      schemaVersion: 1,
      contractId: "ttd.manage_bid_list.v1",
      // States what the write did on every answer of a real write (#422).
      writeOutcomeVersion: WRITE_OUTCOME_VERSION,
      supportsDryRun: true,
      supportsBeforeAfterSnapshot: false,
      requiresValidation: true,
      requiresSimulation: true,
    } satisfies CesteralWriteToolAnnotations,
  },
  inputExamples: [
    {
      label: "Create a bid list",
      input: {
        operation: "create",
        data: {
          owner: { type: "Advertiser", id: "adv123abc" },
          name: "Premium News Domains",
          adjustmentType: "BidMultiplier",
          lines: [
            { dimensionValues: [{ dimension: "Site", value: "nytimes.com" }], adjustment: 1.5 },
            { dimensionValues: [{ dimension: "Site", value: "wsj.com" }], adjustment: 1.3 },
          ],
        },
      },
    },
    {
      label: "Get a bid list by ID",
      input: {
        operation: "get",
        bidListId: "bl-abc123def",
        selection:
          "id name adjustmentType lines { dimensionValues { dimension value } adjustment }",
      },
    },
    {
      label: "Atomically replace all lines (bidListSet)",
      input: {
        operation: "set",
        data: {
          id: "bl-abc123def",
          lines: [
            { dimensionValues: [{ dimension: "Site", value: "nytimes.com" }], adjustment: 1.8 },
          ],
        },
      },
    },
    {
      label: "Incrementally add/remove lines (bidListUpdate)",
      input: {
        operation: "update",
        data: {
          id: "bl-abc123def",
          linesToAdd: [
            { dimensionValues: [{ dimension: "Site", value: "ft.com" }], adjustment: 1.4 },
          ],
          linesToRemove: [{ dimensionValues: [{ dimension: "Site", value: "wsj.com" }] }],
        },
      },
    },
    {
      label: "Delete a bid list",
      input: {
        operation: "delete",
        data: { id: "bl-abc123def" },
      },
    },
  ],
  logic: bidListLogic,
  responseFormatter: bidListResponseFormatter,
  untrustedContent: {
    structuredPaths: ["$.result", "$.writeOutcome.evidence"],
    contentBlocks: [0],
  },
};

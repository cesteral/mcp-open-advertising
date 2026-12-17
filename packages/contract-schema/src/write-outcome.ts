// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The first-party MCP write outcome (cesteral/cesteral-governance-layer#3481,
 * cesteral/mcp-open-advertising#422).
 *
 * A write tool that declares `writeOutcomeVersion` on its `cesteral.*`
 * annotation states what the write did, on every success and every error
 * answer, so the caller does not have to infer it from a status code:
 *
 * - `applied`: the upstream write happened.
 * - `refused`: the write did NOT happen, and `evidence` shows why: a check that
 *   ran before any upstream request was issued, or an upstream answer that
 *   definitively rejected the request.
 * - `unknown`: anything else. A timeout, a dropped reply, a 5xx after the
 *   request left, a 2xx body that does not confirm the write, or any path where
 *   the server cannot show the write did not happen.
 *
 * A refusal without evidence is `unknown`, never `refused`; the schema rejects
 * it. An `unknown` outcome keeps the caller's holds.
 *
 * The field is versioned. A reader that knows version N reads version N only;
 * an absent or unknown version falls back to the reader's own inference, never
 * to a more permissive reading.
 */

import { z } from "zod";

/** The only version of the write outcome field today. */
export const WRITE_OUTCOME_VERSION = 1 as const;

export type WriteOutcomeState = "applied" | "refused" | "unknown";

/**
 * Why a write is provably not applied.
 *
 * - `pre_dispatch`: a check ran before any upstream request was issued (input
 *   validation, an unconfirmed irreversible change). `message` says which.
 * - `upstream_rejection`: the platform answered and definitively rejected the
 *   request (a 4xx). `httpStatus` is its status, `body` a bounded, redacted
 *   copy of its error body, `platformCode` its own error code when it has one.
 * - `upstream_envelope_rejection` (contract 2.8.0): the platform answered with a
 *   2xx HTTP status whose body is its own error envelope, and the envelope's
 *   code is one the platform documents as rejecting the request (TikTok answers
 *   most errors as HTTP 200 with a non-zero `code`, and its docs say that code,
 *   not the HTTP status, decides whether the call succeeded). `platformCode` is
 *   required: without the code there is no rejection to show. `httpStatus` is
 *   the 2xx the answer carried.
 *
 * A reader on contract 2.7.0 or earlier does not know the envelope form, so it
 * fails to parse the outcome and, by the version rule above, reads it as
 * `unknown`: the form is additive and fails safe.
 */
export type WriteRefusalEvidence =
  | { kind: "pre_dispatch"; message: string }
  | {
      kind: "upstream_rejection";
      httpStatus: number;
      message: string;
      body?: string;
      platformCode?: string | number;
    }
  | {
      kind: "upstream_envelope_rejection";
      httpStatus: number;
      platformCode: string | number;
      message: string;
      body?: string;
    };

export interface WriteOutcome {
  /** Version of this field's shape. */
  version: typeof WRITE_OUTCOME_VERSION;
  state: WriteOutcomeState;
  /** Required exactly when `state` is `refused`. */
  evidence?: WriteRefusalEvidence;
  /**
   * The platform's request or operation id for the write (for Meta, the Graph
   * `x-fb-trace-id` or the error's `fbtrace_id`), when it gave one. Lets a
   * person look the write up.
   */
  operationId?: string;
  /** Why the state is `unknown`. Informational. */
  reason?: string;
}

const preDispatchEvidence = z.object({
  kind: z.literal("pre_dispatch"),
  message: z.string().min(1),
});
const upstreamRejectionEvidence = z.object({
  kind: z.literal("upstream_rejection"),
  httpStatus: z.number().int().min(400).max(499),
  message: z.string().min(1),
  body: z.string().optional(),
  platformCode: z.union([z.string(), z.number()]).optional(),
});
const upstreamEnvelopeRejectionEvidence = z.object({
  kind: z.literal("upstream_envelope_rejection"),
  httpStatus: z.number().int().min(200).max(299),
  platformCode: z.union([z.string().min(1), z.number()]),
  message: z.string().min(1),
  body: z.string().optional(),
});

function outcomeSchemaWith(evidence: z.ZodType<WriteRefusalEvidence>): z.ZodType<WriteOutcome> {
  return z
    .object({
      version: z.literal(WRITE_OUTCOME_VERSION),
      state: z.enum(["applied", "refused", "unknown"]),
      evidence: evidence.optional(),
      operationId: z.string().min(1).optional(),
      reason: z.string().optional(),
    })
    .superRefine((v, ctx) => {
      if (v.state === "refused" && v.evidence === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["evidence"],
          message: "A refused outcome must carry evidence; without it the state is unknown.",
        });
      }
      if (v.state !== "refused" && v.evidence !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["evidence"],
          message: "Only a refused outcome carries evidence.",
        });
      }
    });
}

/**
 * The outcome as a tool advertises it in its `outputSchema`: the shape of a
 * SUCCESS answer's `writeOutcome`, unchanged since 2.4.0. Its evidence forms are
 * `pre_dispatch` and `upstream_rejection` only.
 *
 * It is kept as it was on purpose. Every governed write tool embeds it in its
 * `outputSchema`, which its `definitionHash` covers, so widening it would move
 * every governed hash in the fleet for a form a success answer never carries:
 * a `refused` outcome is only ever on an error answer, which `outputSchema` does
 * not describe. A reader parses outcomes with {@link writeOutcomeReaderSchema}.
 */
export const writeOutcomeSchema: z.ZodType<WriteOutcome> = outcomeSchemaWith(
  z.union([preDispatchEvidence, upstreamRejectionEvidence])
);

/**
 * The outcome as a reader parses it, on a success or an error answer (contract
 * 2.8.0): {@link writeOutcomeSchema} plus `upstream_envelope_rejection`
 * evidence. Everything `writeOutcomeSchema` accepts, it accepts.
 *
 * A reader still parsing with `writeOutcomeSchema` (or on contract 2.7.0)
 * rejects an envelope refusal as malformed and so reads it as `unknown`, which
 * keeps its holds: the new form fails safe until the reader switches.
 */
export const writeOutcomeReaderSchema: z.ZodType<WriteOutcome> = outcomeSchemaWith(
  z.union([preDispatchEvidence, upstreamRejectionEvidence, upstreamEnvelopeRejectionEvidence])
);

// ---------------------------------------------------------------------------
// Bulk rows
// ---------------------------------------------------------------------------

/**
 * What one row of a bulk write did. The same three states as a whole write,
 * with the same rule: `applied` only when the platform confirmed it, `refused`
 * only when it is shown not to have happened (a check before the row's request,
 * or the platform's definitive rejection of it), and `unknown` for everything
 * else (a timeout, a lost reply, a 5xx, a 2xx that does not confirm the row).
 */
export const BULK_ROW_OUTCOMES = ["applied", "refused", "unknown"] as const;
export type BulkRowOutcome = (typeof BULK_ROW_OUTCOMES)[number];
export const bulkRowOutcomeSchema = z.enum(BULK_ROW_OUTCOMES);

/**
 * The part of a bulk `results[]` row the outcome rules constrain. `success`
 * stays as the contract's boolean ("the platform confirmed this row"); `outcome`
 * says what a failure means. `success: true` is `applied` and only `applied`; a
 * `success: false` row is `refused` or `unknown`, never `applied`. A caller that
 * cannot read `outcome` treats a failed row as `unknown`.
 */
export const bulkRowOutcomeFieldsSchema = z
  .object({ success: z.boolean(), outcome: bulkRowOutcomeSchema })
  .superRefine((row, ctx) => {
    if (row.success !== (row.outcome === "applied")) {
      ctx.addIssue({
        code: "custom",
        path: ["outcome"],
        message: "A row is `applied` exactly when `success` is true.",
      });
    }
  });

# Write outcome (#422)

A write tool that declares `writeOutcomeVersion` on its `cesteral.*` annotation states what its write did, on every success and every error answer of a real write. The governance layer reads it instead of inferring the outcome from a status code. Every governed write tool declares it (#444) except four Meta tools, `meta_manage_budget_schedule`, `meta_submit_report`, `meta_upload_image` and `meta_upload_video`. They are live-verified, and declaring the version moves their definition hash, so they wait for a fresh live run. They are listed in `scripts/lib/write-outcome-exceptions.json`, which may only shrink.

## The field

`writeOutcome`, shaped by `writeOutcomeSchema` in `@cesteral/contract-schema` (`src/write-outcome.ts`, contract 2.4.0), read with `writeOutcomeReaderSchema` (contract 2.8.0):

| state     | meaning                                                                              | carries                                                                                      |
| --------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `applied` | the upstream write happened                                                          | `operationId` when the platform gave one                                                     |
| `refused` | the write did **not** happen, and the evidence shows it                              | `evidence` (required): `pre_dispatch`, `upstream_rejection` or `upstream_envelope_rejection` |
| `unknown` | anything else: a timeout, a lost reply, a 5xx, a 2xx that does not confirm the write | `reason`, and `operationId` when the platform gave one                                       |

### Evidence forms

- `pre_dispatch` (`message`): a check that ran before any upstream request.
- `upstream_rejection` (`httpStatus` 400-499, `message`, optional `body` and `platformCode`): the platform answered with a 4xx in its own error format.
- `upstream_envelope_rejection` (`httpStatus` 200-299, required `platformCode`, `message`, optional `body`; contract 2.8.0, #493): the platform answered with a 2xx whose body is its own error envelope, and the code is one the package cites a vendor basis for as a rejection. TikTok answers most errors this way, and its docs make the return code, not the HTTP status, decide whether a call succeeded.

**Two schemas, one shape.** `writeOutcomeSchema` is what a tool embeds in its `outputSchema`, the shape of a success answer's outcome. It is unchanged since 2.4.0 and does not list the envelope form: a `refused` outcome only appears on an error answer, which `outputSchema` does not describe, and widening it would move every governed tool's `definitionHash`. `writeOutcomeReaderSchema` is `writeOutcomeSchema` plus the envelope form; the server parses with it and a consumer should too. A consumer still parsing with `writeOutcomeSchema` (or on 2.7.0) reads an envelope refusal as malformed, so as `unknown`: it fails safe.

`version` is 1. A reader that does not know the version falls back to its own inference, never to a more permissive reading. The schema rejects a `refused` without evidence and evidence on any other state: **a refusal without evidence is `unknown`.** An `unknown` keeps the caller's holds.

## Where it appears

- **Success answer:** `structuredContent.writeOutcome`, from the tool's own result (its `outputSchema` lists it).
- **Error answer:** `structuredContent.writeOutcome` and `writeOutcome` in the JSON error text. The tool attaches the outcome to the error it throws (`attachWriteFailureOutcome`, a side table, so the error's message, code and data are unchanged) and the tool handler factory reads it.
- **A declared tool whose error carries none:** the factory states one. A failure before `tool.logic` started (governance admission) dispatched nothing, so it is `refused` (`pre_dispatch`). A failure after is `unknown`.
- **SDK argument validation:** the SDK validates arguments before the factory's callback runs, so a missing or mistyped required argument never reaches it. `installWriteOutcomeBackstop` wraps `tools/call` and adds `refused` (`pre_dispatch`) to that input-validation error, and `unknown` to any other error result of a declared tool that states no outcome.
- **Untrusted content:** refusal evidence carries the platform's own error message and body. The error result marks `$.writeOutcome.evidence` (and text block 0) untrusted, and a tool lists the path in its `untrustedContent.structuredPaths`. An `operationId` is carried only if it looks like an id (`sanitizeOperationId`: up to 128 characters of letters, digits and `._:~-`); anything else is dropped.
- **For the consumer:** once a tool declares support, an answer of a possibly dispatched write with no outcome, a malformed one, or a version the reader does not know is `unknown`. A tool that has not declared it keeps the reader's own inference. This server never omits the field from a declared tool's real-write answers.
- **`dry_run`:** no outcome. A dry run writes nothing.

## What is refused and what is unknown

The rules live in `classifyUpstreamWriteError` (`packages/shared/src/utils/mcp/write-outcome.ts`):

- A 4xx **in the platform's own error format** (`definitiveRejection`) is `refused` with the status, the platform's error code and its bounded, redacted error body as evidence (429 included: the platform did not process the request). A 4xx that is not in that format (a proxy's plain-text 400, an HTML page, a truncated body) does not show the platform processed and rejected the write, so it is `unknown`.
- A 2xx that is the platform's own error envelope with a code the package marks (`envelopeRejection`, and `platformCode` names the code) is `refused` with `upstream_envelope_rejection` evidence. Any other 2xx that ended in an error is `unknown`.
- No answer (a timeout or network error, which `executeWithRetry` rethrows as a plain `Error`), a 5xx, a 408, or a code the tool marks ambiguous is `unknown`.
- The operation id comes from the attempt that decided the write: the error body's id if it is id-shaped, else the header of the LAST upstream answer recorded after `markUpstreamRecords` (taken just before the request). An earlier read in the same call, or an earlier retried attempt, never names it, and an attempt that sent no id leaves none. `executeWithRetry` records a 2xx answer's status and headers before decoding its body, so an unreadable body keeps the write's request id; the record holds a fixed `responseBodyError` string, never text from the body.
- A re-sent write: when `executeWithRetry` re-sends a PUT, PATCH or DELETE after an attempt the platform did not clearly reject (a 5xx, a body-level retry not marked `rejectedWithoutProcessing` (`REJECTED_WITHOUT_PROCESSING`, set by a client only for a throttle code it cites), or a 429 that neither the client's `isPlatformThrottle` nor its `isRejectedWithoutProcessing` hook confirms as the platform's own refusal (#493): a proxy's 429 or a redirect target's does not show the first attempt never ran; a POST is re-sent only after a 429 its client's `isPlatformThrottle` hook confirms), the error that ends the call carries `earlierAttemptMayHaveApplied` and `earlierAttemptStatus`. Its status (a 404 on a re-sent DELETE, a 409) may be the first attempt's own effect, so the outcome is `unknown` whatever the status.
- Any failure of this code after the request left is `unknown`.

Before the request, a check that refuses (input validation, an unconfirmed irreversible change) is `refused` with `pre_dispatch` evidence. `ConfirmationRequired` is the factory's signal to ask the client a question, not a failure, and is never marked.

### A spent time budget

When the caller sent `cesteral/timeBudgetMs` (see [CROSS_SERVER_CONTRACT.md](../CROSS_SERVER_CONTRACT.md#per-call-time-budget-cesteraltimebudgetms)) and it ran out, the connector stops with `DeadlineExceeded` (-32008) and `classifyUpstreamWriteError` reads `data.reason`:

- `deadline_before_dispatch`: nothing that could change anything upstream had been sent by this tool call (the limiter queue, the token wait, or before attempt 1). `refused` with `pre_dispatch` evidence whose message starts with the reason. "Nothing was sent" is tracked, not assumed: the first non-read request to begin sets a flag on the call's budget, and it stays set. A token fetch and a POST that is really a read (`readOnly`) never set it.
- `deadline_after_dispatch`: a write request may have left (a stop before a re-send, even after a clean 429; a poll after the write). `unknown`. A deadline stop is never `applied`.
- A clamped attempt that times out is a plain timeout, `unknown`, as every timeout is.
- A multi-step upload that stops polling returns `unknown` with the media or job id as `operationId`, the answer it already gives when its poll window runs out (`pollUntilComplete` throws a `ReportTimeoutError` carrying `DeadlineExceeded`).
- Bulk rows track the flag per row (`executeBulkConcurrent`), so a row stopped before its own request is `refused`.
- A snapshot read the budget cannot cover is skipped and logged; it never changes the write's outcome.

### Meta (every declared Meta write)

- Only a Graph error object whose `error.code` (in `data.metaCode`) is in the explicit set of documented definitive codes is a rejection: validation 100, session and token 102 and 190, permission 10 and 200-299, and the call-limit throttles Graph answers instead of running the call (4, 17, 32, 613, 80000-80014). `isMetaDefinitiveRejectionCode` is that set, and the client's retry guard uses the same one. Any other 4xx is `unknown`: a proxy's plain text, a code outside the set, 341 (Meta documents it as possible downtime or throttling), or 1 and 2.
- Graph codes 1 and 2 are generic service failures ([Meta's error guide](https://developers.facebook.com/docs/graph-api/guides/error-handling)) and 341 may be downtime: they do not establish whether the write applied, so `unknown` whatever the status. `MetaGraphApiClient` re-sends a non-GET only after an attempt Graph answered with a code in the definitive set. A proxy's plain-text 429, or a 429 with any other code, is never retried, so a later definitive answer cannot stand in for an unresolved first attempt.
- A 2xx whose body is not `{ "success": true }` is `unknown`.
- `operationId` is the error's `fbtrace_id`, or the `x-fb-trace-id` header of the answer.
- A POST is retried only on a 429 whose Graph code is in the definitive set, so a timeout or 5xx is never re-sent (`retryable-fetch.ts`).
- A failure raised locally after the tool started but before a request left (the token fetch, the local rate limiter) is `unknown`. That is conservative: the app keeps the hold, and the write was not sent.

### Other platforms

Each package writes its own rules in `packages/<pkg>/docs/write-outcome.md`. A definitive rejection needs a basis the package cites. A platform fact marked `unverified` is not one, and neither is the shared retry-after-429 policy on its own. Without such a basis, every upstream 4xx is `unknown`, and only `pre_dispatch` refusals exist.

| Package                                                              | Definitive upstream rejections                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| dv360-mcp                                                            | A 4xx in Google's error format with `error.status` INVALID_ARGUMENT, FAILED_PRECONDITION, OUT_OF_RANGE, UNAUTHENTICATED, PERMISSION_DENIED, NOT_FOUND, ALREADY_EXISTS or RESOURCE_EXHAUSTED (Google's API error model, cited by the vendored `Status` type)                                                                                                                                                                                                                                                                                                          |
| gads-mcp                                                             | A 4xx in Google Ads' error envelope (`error.status` + a `GoogleAdsFailure` detail) with the documented status/HTTP pair INVALID_ARGUMENT, FAILED_PRECONDITION or OUT_OF_RANGE/400, UNAUTHENTICATED/401, PERMISSION_DENIED/403, NOT_FOUND/404 or ALREADY_EXISTS/409, or RESOURCE_EXHAUSTED/429 whose every error is `quotaError: RESOURCE_TEMPORARILY_EXHAUSTED`, on a request sent without `partialFailure` (Google Ads' code table, rate-limits page and `partial_failure` reference, cited in the package). A 4xx to a `partialFailure: true` request is `unknown` |
| cm360-mcp                                                            | A 4xx in CM360's documented envelope whose every `errors[]` entry has `domain: "global"` and a reason that is, for its status, 400 `invalid`/`invalidParameter`, 403 `forbidden`/`userRateLimitExceeded`, 404 `notFound` or 409 `conflict`/`duplicate` (CM360's "Standard Error Responses", cited in the package)                                                                                                                                                                                                                                                    |
| tiktok-mcp                                                           | A real 4xx in TikTok's envelope with code 40100, 40132, 40102, 40104 or 40105 (`upstream_rejection`); as HTTP 200, only the throttle codes 40100 and 40132 (`upstream_envelope_rejection`, #493; TikTok's "Return codes" and "Rate limits" pages)                                                                                                                                                                                                                                                                                                                    |
| msads-mcp                                                            | Throttle codes 117 and 4204 in the platform's error format with a `TrackingId` (`MSADS_THROTTLE_WAITS`, citing MicrosoftDocs "Handle Throttling"). A write is re-sent after a 429 only for those codes                                                                                                                                                                                                                                                                                                                                                               |
| ttd-mcp                                                              | HTTP 429 answered without a redirect from a TTD API origin (`TTD_API_ORIGINS`: api., desk., the ext-api.sb. sandbox), which TTD documents "blocks further execution of the request" (GraphQL API rate limits, "429 error code"; the FAQ applies the same limits to REST). Not after an earlier unconfirmed 429 or a 5xx, nor on a later step of a video upload                                                                                                                                                                                                       |
| amazon-dsp-mcp, linkedin-mcp, pinterest-mcp, sa360-mcp, snapchat-mcp | None                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## Adding it to another tool

1. Add `writeOutcomeVersion: WRITE_OUTCOME_VERSION` to the tool's `cesteral` annotation, `writeOutcome: writeOutcomeSchema.optional()` to its `outputSchema`, and `$.writeOutcome.evidence` to its `untrustedContent.structuredPaths` (`pnpm sync:untrusted-declarations`). Both move the tool's `definitionHash`: run `pnpm sync:tool-definition-hashes`, and the downstream governance layer must admit the new hash.
2. In the logic, wrap everything from the first check to the upstream call in `try`/`catch (error)` and `throw attachWriteFailureOutcome(error, { dispatched, upstream })`, with `dispatched` set just before the upstream call. Return `writeOutcomeApplied(operationId)` or `writeOutcomeUnknown(reason, operationId)` on the success path.
3. Give the platform's own fields to `UpstreamWriteErrorOptions` (`definitiveRejection`, `ambiguous`, `platformCode`, `operationId`, `operationIdHeader`, `sinceRecord`), and make sure its client does not retry a write on an ambiguous answer.
4. Test through the real transport with only `fetch` replaced, the four cases of `packages/meta-mcp/tests/integration/write-outcome.test.ts`: a refusal before any upstream write, a timeout, a write applied with a lost reply, and a definite 4xx. Also a non-platform 4xx, an ambiguous answer that would be retried, a missing required argument, and an unreadable 200 body.

Bulk tools state the outcome per row (`outcome` on each `results[]` entry, `bulkRowOutcomeOfFailure` in shared; see the Bulk Result Conventions in CROSS_SERVER_CONTRACT.md). The ratchet `scripts/lib/write-outcome-declaration.test.mjs` requires every `kind: write` tool to declare `writeOutcomeVersion` or be in `write-outcome-exceptions.json`, which may only shrink.

Not covered: automatic replay of an `unknown` write (a separate decision, per tool, with a test that proves one upstream write).

## Bulk tools

A bulk tool declares the version too. Each `results[]` row states `outcome` (`applied`, `refused`, `unknown`; `bulkRowOutcomeOfFailure`, and for Meta `metaRowFailureOutcome`), and the batch states one `writeOutcome`:

- every row applied: `applied`;
- a check before any request (validation, capacity, a declined or unanswerable confirmation): `refused` with `pre_dispatch` evidence;
- anything else: `unknown`. A batch with a row that may have landed never reads as "nothing changed"; the rows say which ones. A batch whose rows were all definitively rejected is also `unknown` at the batch level, because the evidence is per row.

Rows run concurrently, so no row takes an operation id from the shared request recorder. `adjust_bids` reads each ad set before it updates it: a failed read is a `refused` row (nothing was sent), a failed update is classified like any other write.

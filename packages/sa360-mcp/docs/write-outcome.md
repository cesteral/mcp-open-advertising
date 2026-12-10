# Write outcome: Search Ads 360 (#422, #444)

Every SA360 write tool declares `writeOutcomeVersion` and states what its write did on every answer of a real write: `sa360_insert_conversions`, `sa360_update_conversions` and `sa360_submit_report`. The contract is [`docs/architecture/write-outcome.md`](../../../docs/architecture/write-outcome.md); this page is what SA360 adds to it. The code is `src/services/sa360-v2/write-outcome.ts`; the tests are `tests/integration/write-outcome.test.ts` (real HTTP transport, real header auth, real session services, real v2 client, only `fetch` replaced).

All three tools use the legacy DoubleClick Search v2 API (`https://www.googleapis.com/doubleclicksearch/v2`): `POST /conversion` (insert), `PUT /conversion` (update) and `POST /reports` (submit report). The Reporting API v0 is read-only (`sa360.reporting_api_is_read_only` in `platform-facts.json`) and has no write tool.

## What counts as a definitive rejection: nothing, yet

There is no definitive-rejection set. Owner rule 2 (7 Dec 2026) allows one only from a citable basis: the client's retry logic, `platform-facts.json`, or a vendor doc this repo already cites in a `// basis:` comment. `SA360V2HttpClient` retries on the shared default (429 and 5xx) and names no error code as "the write did not happen". The only v2 platform facts (`sa360.legacy_api_version`, `sa360.rate_limit_default`) say nothing about errors, and no `// basis:` comment cites Google's v2 error reference. So `SA360_WRITE_OUTCOME_OPTIONS` passes no `definitiveRejection`, and **every upstream 4xx is `unknown`**, including a 400 in Google's own error format (`error.code`, `error.errors[]`) and a 429.

**Vendor docs checked for #493 (2026-12-10), still no set. Google documents the conversion batches as NOT atomic.** "Upload conversions" (https://developers.google.com/search-ads/v2/how-tos/conversions/insert) says Search Ads 360 "attempts to upload each conversion on a best-effort basis instead of uploading the entire batch as an all-or-nothing transaction. If some conversions in a batch fail to upload, others might still successfully upload." "Update conversions" (`how-tos/conversions/update`) says the same for updates. The documented failure body (`{"error":{"errors":[{"reason":"requestValidation",...}]}}`) "includes messages for each failed conversion upload" and says nothing about the rows that succeeded. So an error answer to a conversion request is not evidence that nothing was written, whatever its status. The generic "Standard Error Responses" page (429 `rateLimitExceeded`, 401 `authError`) does not say a request was not processed either. Google's own text therefore rules out a set here, not just the lack of a citation.

**The conversion endpoints are not shown to be atomic.** Nothing in the repo or its citations says a v2 conversion request succeeds or fails as a whole, and the repo's own reconciliation (`summarizeConversionOutcome`) was written for the opposite case: an HTTP 200 that rejects individual rows. So an upstream 4xx on a conversion list is not read as "no row was written" either; it is `unknown`. To add a definitive code later, read Google's v2 reference, cite it in a `// basis:` comment beside the set, and add a test for it. Do not infer one.

The only refusals are `pre_dispatch`: a check that ran before any request left. Examples: duplicate `conversionId`s in one request (`DUPLICATE_CONVERSION_ID`), a declined confirmation prompt, and a missing or mistyped argument (the SDK's input validation, which `installWriteOutcomeBackstop` states as `pre_dispatch`).

## What is `applied`

- **Conversion insert and update:** a 2xx whose body is an object with a `conversion` array that has one row for **every** row sent, no row carrying a non-empty `errors` array, and no row carrying a `status` other than `SUCCESS` (the same row reading `summarizeConversionOutcome` uses). Anything else is `unknown`: an empty or unreadable body, no `conversion` array, fewer rows echoed than sent, or any rejected row. A batch with a rejected row is `unknown` at the tool level, never `refused`: a 2xx is neither a `pre_dispatch` check nor an upstream 4xx.
- **Report submit:** a 2xx whose body carries a non-empty string `id` (the documented `{ id }` shape). A 2xx without one is `unknown`, and the tool then returns no `reportId` and no `effect`.

Neither conversion tool presents per-row results (`result` is SA360's raw answer, `insertedCount`/`updatedCount` and `failedCount` are counts), so there is no per-row `outcome` to state; the one batch `writeOutcome` is the contract.

**The counts and the effect claim no more than the answer confirms.** `insertedCount`/`updatedCount` count only the echoed rows that carry no error and no non-`SUCCESS` status (at most the rows sent), and `failedCount` is the rest. An answer with no `conversion` array confirms nothing: 0 counted, every row failed-or-unconfirmed, and no `effect` (which is emitted only when at least one row is counted, with those honest counts). Before #444 such an answer counted every row as accepted.

## What is `unknown`

No answer (a timeout or a network error, rethrown by `executeWithRetry` as a plain `Error`), a 5xx, a 408, every 4xx (see above), a re-sent write (`earlierAttemptMayHaveApplied`), an unreadable 200 body, a 2xx that does not confirm the write, and any failure after the request left, including a failure raised locally after the tool started but before the request (the token fetch, the rate limiter). The last group is conservative: the write was not sent, but the outcome cannot show it.

## operationId

The legacy v2 API documents no request-id response header in this repo, so an error or a conversion outcome carries no `operationId`. A report submission carries the new report's `id` (when it looks like an id, `sanitizeOperationId`).

## Retry behaviour

`SA360V2HttpClient` calls `executeWithRetry` with `maxRetries: 3`, the shared default `isRetryable` (429 and 5xx) and no `retryNonIdempotent`.

- **POST** (conversion insert, report submit): never re-sent. A 429 is not shown to be the platform's own throttle (no `isPlatformThrottle` hook), so it is not re-sent either, nor are a timeout, a network error, a 5xx and an unreadable 200; the integration tests pin it (one request for a 429, a 502, a timeout and a lost reply). A PUT is re-sent after a 429.
- **PUT** (conversion update): the shared guard treats PUT as idempotent and re-sends it after a 5xx. The error that ends such a call carries `earlierAttemptMayHaveApplied`, and the shared classifier reports `unknown` whatever the final status, so a re-sent update never reads as a refusal. This is the shared policy for PUT and was left as is: an update of a conversion by `conversionId` and timestamp sets absolute values, so a re-send re-applies the same state.

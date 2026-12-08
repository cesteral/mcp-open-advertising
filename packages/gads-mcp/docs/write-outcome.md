# Write outcome: Google Ads (#422, #444)

Every Google Ads write tool declares `writeOutcomeVersion` and states what its write did on every answer of a real write: `gads_update_entity`, `gads_create_entity`, `gads_remove_entity`, `gads_duplicate_entity`, `gads_attach_creative`, `gads_upload_image`, `gads_upload_video`, `gads_bulk_create_entities`, `gads_bulk_mutate`, `gads_bulk_update_status` and `gads_adjust_bids`. The contract is [`docs/architecture/write-outcome.md`](../../../docs/architecture/write-outcome.md); this page is what Google Ads adds to it. The code is `src/services/gads/write-outcome.ts`; the tests are `tests/integration/write-outcome.test.ts` (real HTTP transport, real header auth, real client, only `fetch` replaced) and `tests/services/gads-write-outcome.test.ts`.

## What counts as a definitive rejection: nothing, yet

There is no definitive-rejection set. Owner rule 2 (7 Dec 2026) allows one only from a citable basis: the client's retry logic, `platform-facts.json`, or a vendor doc this repo already cites in a `// basis:` comment. The Google Ads client (`gads-http-client.ts`) retries on the shared default (429 and 5xx) and does not name any error code as "the write did not happen"; no `gads.*` platform fact grounds one; no `// basis:` comment cites Google's error-code reference. So `gadsWriteOutcomeOptions` passes no `definitiveRejection`, and **every upstream 4xx is `unknown`**, including a 400 in Google's own error format (`error.status`, `GoogleAdsFailure`) and a 429.

The only refusals are `pre_dispatch`: a check that ran before any request left. Examples: an empty `data`, an unsupported operation for the entity type, a declined confirmation, a media download that failed or is not an image, a source campaign that cannot be read (`gads_duplicate_entity`), a batch with an empty item (`gads_bulk_create_entities`), a non-numeric ad group id (`gads_adjust_bids`), a status the entity type cannot take (`gads_bulk_update_status`), and a missing or mistyped argument (the SDK's input validation, which `installWriteOutcomeBackstop` states as `pre_dispatch`).

To add a definitive code later, read Google's error reference, cite it in a `// basis:` comment beside the set, and add a test for it. Do not infer one.

## What is `applied`

A 2xx `:mutate` answer in the documented shape: `{ "results": [{ "resourceName": … }] }` with a resource name for **every** operation sent and no `partialFailureError`. A single-entity write sends one operation. `resourceName` is read at the top level of a result or one level down (the nested `…Result` form). Anything else is `unknown`: an empty body, no `results`, fewer results than operations, an empty or blank result, or a `partialFailureError`.

## Partial failure

A `:mutate` sent with `partialFailure: true` answers 2xx even when operations failed: the failed operation's `results[]` entry is an empty object and `partialFailureError.details[].errors[].location.fieldPathElements` (`operations`, `index`) names it. This applies to `gads_bulk_update_status` and `gads_bulk_create_entities` (always on) and to `gads_bulk_mutate` with `partialFailure: true`.

- Each row is read by its own index: `applied` when its result carries a resource name and no error names it; otherwise `unknown`, with the error message on the row. A failed row is `unknown`, not `refused`: a 2xx answer is neither a `pre_dispatch` check nor an upstream 4xx rejection, which are the only evidence a refusal may rest on.
- The batch is `applied` only when every row applied (`bulkWriteOutcome`). One failed row makes the batch `unknown`; the rows say which.
- An answer that carries no `results` at all leaves every row `unknown`. Before this change `gads_bulk_mutate` counted an atomic answer with no results as all applied, and `gads_bulk_create_entities` counted a row with no result and no error as a success; both now read as `unknown`. `successCount` and `failureCount` of `gads_bulk_mutate` count the confirmed rows.
- `gads_bulk_mutate` gained a `results[]` array (`index`, `success`, `outcome`, `resourceName`, `error`), one row per operation, so the contract's per-row `outcome` has somewhere to live.

`gads_adjust_bids` updates one ad group at a time after a GAQL read: a failed read, an ad group not found or a bad id is a `refused` row (no write was sent); a failed update is classified like any write (`unknown` here); an update answered 2xx without a resource name is `unknown`.

## What is `unknown`

No answer (a timeout or a network error, rethrown by `executeWithRetry` as a plain `Error`), a 5xx, a 408, every 4xx (see above), a re-sent write (`earlierAttemptMayHaveApplied`), an unreadable 200 body, a 2xx that does not confirm the write, and any failure after the request left, including a failure raised locally after the tool started but before the request (the token fetch, the rate limiter, `assertMutateOpSupported` in `gads_bulk_mutate`'s service). The last group is conservative: the write was not sent, but the outcome cannot show it.

## operationId

Google Ads' request id: the `request-id` response header of the write's own answer (the last answer recorded after `markUpstreamRecords`), or a `requestId` in the error body's `GoogleAdsFailure` (the body kept on the error is cut at 500 characters, so the header is the usual source). `sanitizeOperationId` bounds what is carried. The header name is `basis: unverified` (see the comment in `write-outcome.ts`); a wrong name means no id, never a wrong outcome. A bulk row carries none, because rows share one request.

## Retry behaviour

`GAdsHttpClient` calls `executeWithRetry` with `maxRetries: 3`, the shared default `isRetryable` (429 and 5xx) and no `retryNonIdempotent`. Every Google Ads write is a `POST` (`:mutate`), and the shared guard re-sends a `POST` only after a 429 (the platform answered without processing it). A timeout, a network error, a 5xx and an unreadable 200 are never re-sent, so no change was needed in this package; the integration tests pin it (one request for a 502, a timeout and a lost reply; two for a 429 followed by a success, with the id taken from the deciding attempt only). `GET /customers:listAccessibleCustomers` is a read and is retried on a 5xx.

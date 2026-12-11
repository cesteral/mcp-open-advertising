# Write outcome: Google Ads (#422, #444)

Every Google Ads write tool declares `writeOutcomeVersion` and states what its write did on every answer of a real write: `gads_update_entity`, `gads_create_entity`, `gads_remove_entity`, `gads_duplicate_entity`, `gads_attach_creative`, `gads_upload_image`, `gads_upload_video`, `gads_bulk_create_entities`, `gads_bulk_mutate`, `gads_bulk_update_status` and `gads_adjust_bids`. The contract is [`docs/architecture/write-outcome.md`](../../../docs/architecture/write-outcome.md); this page is what Google Ads adds to it. The code is `src/services/gads/write-outcome.ts`; the tests are `tests/integration/write-outcome.test.ts` (real HTTP transport, real header auth, real client, only `fetch` replaced) and `tests/services/gads-write-outcome.test.ts`.

## What counts as a definitive rejection (#493)

Google Ads answers a failed request with a google.rpc.Status whose `details` carry a `GoogleAdsFailure`. Over REST it is the Google JSON error envelope:

```json
{
  "error": {
    "code": 400,
    "message": "…",
    "status": "INVALID_ARGUMENT",
    "details": [
      {
        "@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure",
        "errors": [{ "errorCode": { "requestError": "BAD_RESOURCE_ID" }, "message": "…" }],
        "requestId": "…"
      }
    ]
  }
}
```

`googleAdsErrorFields` (the client's `buildErrorData`) reads `error.status` only when it is an upper-case code, `error.code` equals the HTTP status, and `details` carries a `GoogleAdsFailure`. It puts `googleStatus`, `googleCode` and `googleAdsErrorCodes` (`<category>.<value>` per error) on `McpError.data`. A 4xx is `refused` with `upstream_rejection` evidence (`platformCode` is the status) only when the request was sent **without** `partialFailure` and the RPC status arrives with the HTTP status this table pairs it with. An allowlisted status on any other HTTP status, such as HTTP 429 with `status: "NOT_FOUND"`, is an inconsistent envelope and stays `unknown`. The pairs are those of Google's canonical code table:

| Status                                                                                        | HTTP | Why it is in                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| INVALID_ARGUMENT, FAILED_PRECONDITION, OUT_OF_RANGE                                           | 400  | Client errors in Google's canonical code table ("Understand API errors"): "These require changes to the request or your application's state/credentials"                            |
| UNAUTHENTICATED                                                                               | 401  | same                                                                                                                                                                                |
| PERMISSION_DENIED                                                                             | 403  | same                                                                                                                                                                                |
| NOT_FOUND                                                                                     | 404  | same                                                                                                                                                                                |
| ALREADY_EXISTS                                                                                | 409  | same                                                                                                                                                                                |
| RESOURCE_EXHAUSTED, only when **every** error is `quotaError: RESOURCE_TEMPORARILY_EXHAUSTED` | 429  | "Rate limits": "Requests that violate rate limits are rejected with the error:" `QuotaError.RESOURCE_TEMPORARILY_EXHAUSTED`. The client never re-sends a `:mutate` POST after a 429 |

Why such an answer means nothing was applied: every `Mutate*Request` documents `partial_failure` as "If false, all operations will be carried out in one transaction if and only if they are all valid" (default false). That is the reference for `MutateCampaignsRequest`, `MutateAdGroupAdsRequest`, `MutateAssetsRequest` and the other per-resource services this package calls.

`gads_duplicate_entity` of a campaign whose budget is not explicitly shared creates a new budget and the copy in one `googleAds:mutate` (`MutateGoogleAdsRequest`, whose `partialFailure` has the same text), sent without `partialFailure`. A refusal of that request applied neither. A 2xx is `applied` only when `mutateOperationResponses` holds a resource name for both operations (`googleAdsMutateAnswerOutcome`); anything less is `unknown`.

Sources, cited in `src/services/gads/write-outcome.ts`:

- https://developers.google.com/google-ads/api/docs/best-practices/understand-api-errors (the error model and the canonical code table)
- https://developers.google.com/google-ads/api/reference/rpc/latest/MutateCampaignsRequest (`partial_failure`)
- https://developers.google.com/google-ads/api/docs/best-practices/rate-limits

Not in the set, so `unknown`:

- RESOURCE_EXHAUSTED with any other code. The table calls it a "Client/Server error" (quota exhausted, or a system overloaded).
- ABORTED (409). The table describes it as a concurrency conflict and puts it on the retry list.
- CANCELLED, UNKNOWN, INTERNAL, DATA_LOSS, UNIMPLEMENTED, UNAVAILABLE and DEADLINE_EXCEEDED.
- Any status the list does not name.
- A status in the set on an HTTP status other than its documented one (a status/HTTP mismatch).
- Any 4xx that is not in the envelope: a proxy's plain text, an HTML page, a Google front end's error with no `GoogleAdsFailure`, or a code that disagrees with the HTTP status.
- A re-sent write (`earlierAttemptMayHaveApplied`).

### Partial failure is never a refusal

With `partialFailure: true`, the reference says "successful operations will be carried out and invalid operations will return errors". The docs do not say that an error answer to such a request applied nothing. So a request sent with it is never `refused` by a 4xx: `gadsPartialFailureWriteOutcomeOptions` / `gadsWriteOutcomeOptions(since, true)` pass no `definitiveRejection`, and `gadsRowFailureOutcome(error, true, true)` keeps the rows `unknown`. That covers `gads_bulk_update_status` and `gads_bulk_create_entities` (always on) and `gads_bulk_mutate` with `partialFailure: true`. An atomic `gads_bulk_mutate` (no `partialFailure`) answered with a code in the set is `refused`, because its one transaction did not run. A 2xx partial-failure answer is per row, as below.

The other refusals are `pre_dispatch`: a check that ran before any request left. Examples: an empty `data`, an unsupported operation for the entity type, a declined confirmation, and a media download that failed or is not an image. Also: a source campaign that cannot be read (`gads_duplicate_entity`), a batch with an empty item (`gads_bulk_create_entities`), a non-numeric ad group id (`gads_adjust_bids`), a status the entity type cannot take (`gads_bulk_update_status`), and a missing or mistyped argument. The SDK's input validation catches the last one, and `installWriteOutcomeBackstop` states it as `pre_dispatch`.

Every single-entity tool sends one `:mutate` request. The post-write snapshot read is best-effort and swallows its errors, so no answer after the write can be taken for a refusal of it.

To add a code later, cite the vendor statement next to the set in `write-outcome.ts` and here, and add a test for it. Do not infer one.

## What is `applied`

A 2xx `:mutate` answer in the documented shape: `{ "results": [{ "resourceName": … }] }` with a resource name for **every** operation sent and no `partialFailureError`. A single-entity write sends one operation. `resourceName` is read at the top level of a result or one level down (the nested `…Result` form). Anything else is `unknown`: an empty body, no `results`, fewer results than operations, an empty or blank result, or a `partialFailureError`.

## Partial failure

A `:mutate` sent with `partialFailure: true` answers 2xx even when operations failed: the failed operation's `results[]` entry is an empty object and `partialFailureError.details[].errors[].location.fieldPathElements` (`operations`, `index`) names it. This applies to `gads_bulk_update_status` and `gads_bulk_create_entities` (always on) and to `gads_bulk_mutate` with `partialFailure: true`.

- Each row is read by its own index: `applied` when its result carries a resource name and no error names it; otherwise `unknown`, with the error message on the row. A failed row is `unknown`, not `refused`: a 2xx answer is neither a `pre_dispatch` check nor an upstream 4xx rejection, which are the only evidence a refusal may rest on. A 4xx to the whole partial-failure request is `unknown` too (above).
- The batch is `applied` only when every row applied (`bulkWriteOutcome`). One failed row makes the batch `unknown`; the rows say which.
- An answer that carries no `results` at all leaves every row `unknown`. Before this change `gads_bulk_mutate` counted an atomic answer with no results as all applied, and `gads_bulk_create_entities` counted a row with no result and no error as a success; both now read as `unknown`. `successCount` and `failureCount` of `gads_bulk_mutate` count the confirmed rows.
- `gads_bulk_mutate` gained a `results[]` array (`index`, `success`, `outcome`, `resourceName`, `error`), one row per operation, so the contract's per-row `outcome` has somewhere to live.

`gads_adjust_bids` updates one ad group at a time after a GAQL read: a failed read, an ad group not found or a bad id is a `refused` row (no write was sent); a failed update is classified like any single-operation write (`refused` for a code in the set, else `unknown`); an update answered 2xx without a resource name is `unknown`.

## What is `unknown`

No answer (a timeout or a network error, rethrown by `executeWithRetry` as a plain `Error`), a 5xx, a 408, every 4xx outside the set or on a partial-failure request (see above), a re-sent write (`earlierAttemptMayHaveApplied`), an unreadable 200 body, a 2xx that does not confirm the write, and any failure after the request left, including a failure raised locally after the tool started but before the request (the token fetch, the rate limiter, `assertMutateOpSupported` in `gads_bulk_mutate`'s service). The last group is conservative: the write was not sent, but the outcome cannot show it.

## operationId

Google Ads' request id: the `request-id` response header of the write's own answer (the last answer recorded after `markUpstreamRecords`), or a `requestId` in the error body's `GoogleAdsFailure` (the body kept on the error is cut at 500 characters, so the header is the usual source). `sanitizeOperationId` bounds what is carried. The header name is `basis: unverified` (see the comment in `write-outcome.ts`); a wrong name means no id, never a wrong outcome. A bulk row carries none, because rows share one request.

## Retry behaviour

`GAdsHttpClient` calls `executeWithRetry` with `maxRetries: 3`, the shared default `isRetryable` (429 and 5xx) and no `retryNonIdempotent`. Every Google Ads write is a `POST` (`:mutate`), and the shared guard never re-sends a `POST` (there is no `isPlatformThrottle` hook: a 429 is not shown to be the platform's own). A timeout, a 429, a network error, a 5xx and an unreadable 200 are never re-sent, so no change was needed in this package; the integration tests pin it (one request for a 429, a 502, a timeout and a lost reply). `GET /customers:listAccessibleCustomers` is a read and is retried on a 5xx.

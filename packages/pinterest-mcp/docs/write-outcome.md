# Pinterest write outcome (#444)

How the Pinterest tools state what their write did. The contract is `docs/architecture/write-outcome.md` in the repo root; this page is Pinterest's part of it, in the structure of that doc's Meta section. Declared tools: `pinterest_update_entity`, `pinterest_create_entity`, `pinterest_delete_entity`, `pinterest_duplicate_entity`, `pinterest_adjust_bids`, `pinterest_bulk_create_entities`, `pinterest_bulk_update_entities`, `pinterest_bulk_update_status`, `pinterest_submit_report` and `pinterest_upload_video`.

The code is `src/services/pinterest/write-outcome.ts`. A tool wraps its logic in `withPinterestWriteOutcome`, which attaches the outcome to whatever the logic throws.

## What counts as a definitive rejection: nothing

There is **no definitive-rejection set**. A 4xx is `refused` only when the answer is in the platform's own error format and carries a code in a set the repo can cite. Neither exists here:

- `platform-facts.json` has no Pinterest error code. Its Pinterest entries are the API base (`pinterest.api_base`), the media endpoint (`pinterest.media_endpoint_is_video_only`), the rate limit default (`pinterest.rate_limit_default`, `unverified`, corroboration only) and the ad-account currency (`pinterest.ad_account_currency`, `unverified`).
- The client keeps only the `errorBody` text of an error: `PinterestHttpClient` passes no `parseErrorBody`, `buildErrorData` or `isRetryable`, so it has no rule that names a status or code as "rejected without effect".
- No `// basis:` comment in the package cites Pinterest's error table. The OpenAPI description the package cites (`info.version 5.28.0`) is cited for paths, parameters and schemas only.
- The shared "retry after 429" policy alone is not a basis: it is the generic rule of `executeWithRetry`, not a Pinterest fact, and without Pinterest's error format a 429 from Pinterest cannot be told from a proxy's.

**Vendor docs checked for #493 (2026-12-10), still no set.** The pinterest/api-description v5 `openapi.json` (info.version 5.32.0) gives every entity create and update the same responses: 400, 401, 403, 404, 429 and `default`, each with the generic `{code, message}` error schema ("Generic Error", "Default error response"). The 429 description, "The user has sent too many requests in a given amount of time and is being rate limited.", carries no code number. The other descriptions are generic HTTP text. None says the request was rejected as a whole or that nothing was applied, and none says whether a 4xx on a multi-item request applied any item. The developers.pinterest.com error-code and rate-limit pages are rendered from the same spec. All-or-nothing wording exists only for other endpoints (product tags, bid options). So the spec grounds no set.

So every upstream 4xx is `unknown`, and the only refusals are the checks that ran before any request left (`pre_dispatch`). To add a definitive set later: cite Pinterest's error table in a `basis:` comment, parse the error body in the client (`buildErrorData`), and pass `definitiveRejection` to `pinterestWriteOutcomeOptions`.

## What is refused

A failure before the first write request of the call, with `pre_dispatch` evidence:

- input validation (an empty `data`, an invalid payload, an empty bulk item), and the SDK's argument validation (a missing required argument), which the backstop states;
- an `adAccountId` that is not the session's account (`assertAccountScope`);
- a declined or unanswerable confirmation (delete, bulk update, bulk status, bid change), and a batch the rate limiter cannot admit;
- the source read of a duplicate, and the type check that refuses to duplicate an entity type that cannot be;
- the download of a video file, which sends nothing to Pinterest;
- an `adjust_bids` row whose own checks (the smallest representable bid) or read failed before its update was sent.

## What is unknown

Everything else that follows a write request:

- no answer: a timeout, a network error, a lost reply (`executeWithRetry` rethrows these as plain errors);
- a 5xx or a 408;
- any 4xx, in Pinterest's format or not (see above);
- a re-sent write (`earlierAttemptMayHaveApplied`), whatever its final status: a 404 on a re-sent PATCH or DELETE may be the first attempt's own effect;
- a failure raised locally after the tool started and before the request left: the rate limiter and the token fetch;
- an unreadable 200 body;
- a 200 that does not confirm the write (below).

## What is applied

Pinterest's batch endpoints (`POST` and `PATCH /v5/ad_accounts/{id}/{campaigns,ad_groups,ads}`) answer HTTP 200 with `{ items: [{ data, exceptions }] }` even when an item was rejected, so a 2xx alone says nothing. The service sends one item per request and reads it with `unwrapBatchWriteItem`. A write is `applied` only when Pinterest's answer confirms it:

- **create (campaign, ad group, ad):** the item carries `data` with the created entity's `id` and has no `exceptions`. An item with an exception, no item, an item with neither data nor exceptions, or data with no id is `unknown`.
- **create (Pin):** `POST /v5/pins` answers the Pin, and it carries its `id`. An empty object is `unknown`.
- **update (campaign, ad group, ad):** the item carries `data` and no `exceptions`.
- **update (Pin):** `PATCH /v5/pins/{pin_id}` answers the Pin with its `id`.
- **duplicate:** the create above, after a source read.
- **archive (delete of a campaign, ad group or ad):** the update above with `status: "ARCHIVED"`, one request per id.
- **delete (Pin):** `DELETE /v5/pins/{pin_id}` answered a 2xx the client read: the 204 with no body, which the client returns as `{}`, or any readable body. The code has always treated that as success and nothing the repo cites says otherwise. An unreadable body or any error is `unknown`.
- **bulk create, bulk update, bulk status:** each row is `applied` (and `success: true`) on the same test. The batch is `applied` only when every row is.
- **report submit:** the answer carries the report `token`. A 200 with no token is `unknown` (there is nothing to poll).
- **video upload:** the register answer (`POST /v5/media`) carries `media_id` and `upload_url`, the file upload to the presigned URL answered 2xx, and `GET /v5/media/{media_id}` reported `status: "succeeded"`.

An item that carries `exceptions` on a 200 is `unknown`, not a refusal: it says the item failed, but nothing the repo cites says which exception codes mean the item did nothing. The same goes for the exception texts, which are Pinterest's own words: the outcome's `reason` is a fixed string and never quotes them (the tool's error message does, as before).

## Multi-step writes

`pinterest_upload_video` downloads the file (no Pinterest request), registers the media (`POST /v5/media`), sends the file to the presigned URL, then polls the media. The first request that leaves is the register request; from then on every failure is `unknown`, because the media may exist. A failure before it (the account check, the download) is `refused`. A media that was registered and sent but ended `failed`, or was not `succeeded` when the poll window closed, is `unknown`: the media exists, so the write took effect in part (the tool returns the media id on a poll timeout, with `writeOutcome` `unknown`).

`pinterest_duplicate_entity` reads the source, then creates. The read is before the dispatch point, so its failure is `refused`; the create is the write.

`pinterest_adjust_bids` reads each ad group before it updates it. A failed read, or a bid below the smallest representable one, is a `refused` row (nothing was sent for it); a failed update is classified like any other write. The batch is `unknown` unless every row applied.

`pinterest_delete_entity` and the bulk tools send one request per id or item, at most 5 at a time. A failure of one request never hides the rows another one changed; each row states its own outcome.

## operationId

Nothing in the repo cites a Pinterest request-id header or a request id in an error body, so entity writes carry no `operationId`. Two writes name the resource they created, which is the handle the caller polls: `pinterest_submit_report` carries the report `token`, and `pinterest_upload_video` carries the `media_id`. Both are kept only if they look like an id (`sanitizeOperationId`). Bulk rows carry none.

## Retries

`PinterestHttpClient` calls `executeWithRetry` with `maxRetries: 3` and the shared default for retryable statuses (429 and 5xx), and no `isRetryable` override. The shared method guard applies on top (`retryable-fetch.ts`, `isMethodSafeToResend`):

| Request                                                                   | Timeout or network error | 5xx                     | 429           |
| ------------------------------------------------------------------------- | ------------------------ | ----------------------- | ------------- |
| POST (create, bulk create, report submit, media register)                 | never re-sent            | never re-sent           | never re-sent |
| PATCH (update, archive, bulk update, bulk status, bid update, Pin update) | never re-sent            | re-sent (up to 3 times) | re-sent       |
| DELETE (Pin)                                                              | never re-sent            | re-sent (up to 3 times) | re-sent       |

- A POST is never re-sent after a timeout or a 5xx, so a lost reply cannot duplicate a create, a report or a media registration. Nothing was changed in this package: the shared guard already did this, and the tests in `tests/integration/` pin it.
- A PATCH or DELETE re-sent after a 5xx is marked `earlierAttemptMayHaveApplied` by the shared client when the call then ends in an error, so its outcome is `unknown` whatever the final status. When the re-sent request is confirmed the outcome is `applied`: the state after it is known.
- A POST is not re-sent after a 429: a 429 from a proxy is not shown to be unprocessed, and no Pinterest source grounds a throttle code (`pinterest.rate_limit_default` is corroboration only), so there is no `isPlatformThrottle` hook. A PATCH or DELETE is re-sent after a 429.
- The upload to the presigned URL (`uploadToS3`) is a single `fetchWithTimeout` with no retry, and it is not a Pinterest API request.

## Sources

- `packages/pinterest-mcp/src/services/pinterest/pinterest-http-client.ts` and `packages/shared/src/utils/http/retryable-fetch.ts`: the retry behaviour.
- `packages/pinterest-mcp/src/services/pinterest/rate-limit-keys.ts` and `platform-facts.json` (`pinterest.*`): what the repo knows of Pinterest's API. No error table.
- `packages/pinterest-mcp/src/services/pinterest/pinterest-service.ts` (`unwrapBatchWriteItem`): the batch answer as the package reads it, from Pinterest's OpenAPI description 5.28.0 as cited in its `basis:` comments (`CampaignBatchItem`, `AdBatchItem`). The shapes of the register and media-status answers are the ones the package already reads; they are not re-verified against the vendor here.

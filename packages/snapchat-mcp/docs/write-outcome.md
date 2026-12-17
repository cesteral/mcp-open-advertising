# Snapchat write outcome (#444)

How the Snapchat tools state what their write did. The contract is `docs/architecture/write-outcome.md` in the repo root; this page is Snapchat's part of it, in the structure of that doc's Meta section. Declared tools: `snapchat_update_entity`, `snapchat_create_entity`, `snapchat_delete_entity`, `snapchat_duplicate_entity`, `snapchat_adjust_bids`, `snapchat_bulk_create_entities`, `snapchat_bulk_update_entities`, `snapchat_bulk_update_status`, `snapchat_submit_report`, `snapchat_upload_image` and `snapchat_upload_video`.

The code is `src/services/snapchat/write-outcome.ts`. A tool wraps its logic in `withSnapchatWriteOutcome`, which attaches the outcome to whatever the logic throws.

## What counts as a definitive rejection: nothing

There is **no definitive-rejection set**. A 4xx is `refused` only when the answer is in the platform's own error format and carries a code in a set the repo can cite. Neither exists here:

- Snap publishes no Ads API spec or SDK (`src/services/snapchat/rate-limit-keys.ts`, `basis:` comment), so the shape of an error body is not pinned. `packages/snapchat-mcp` never parses one: the HTTP client keeps only `errorBody` text.
- `platform-facts.json` has no Snapchat error code. Its Snapchat entries are the API base, the rate limit default (`snapchat.rate_limit_default`, `unverified`, corroboration only), the stats parameters, the ad-account currency and the campaign objective.
- The client's shared retry logic re-sends a 429 for idempotent methods only, and never a POST unless an `isPlatformThrottle` hook confirms it. There is no hook here, and a 429 does not qualify as a refusal, because without Snap's error format a Snap 429 cannot be told from a proxy's.

**Vendor docs checked for #493 (2026-12-10), still no set.** Snap now publishes Ads API pages at developers.snap.com/marketing-api/Ads-API, but none of them grounds a code:

- "Errors" (`/errors`) is the unedited documentation-template placeholder. Its 429 entry reads "You're requesting too many kittens! Slow down!".
- "Rate limits" (`/rate-limits`) says only "If you reach the rate limit, you will start receiving an HTTP 429 Too Many Requests response."
- "API patterns" (`/api-patterns#restrictions`) says of a PATCH that violates validation that "the request fails and no changes are persisted". It gives no HTTP status, and its example is a `request_status: "ERROR"` envelope, so it does not name a 4xx.
- "Media" (`/media#copy-media`) documents a request that "is not atomic" and answers `PARTIAL`.

So no HTTP status or error code is documented as "rejected, nothing applied".

So every upstream 4xx is `unknown`, and the only refusals are the checks that ran before any request left (`pre_dispatch`). To add a definitive set later: cite the vendor's error table in a `basis:` comment, parse the error body in the client (`buildErrorData`), and pass `definitiveRejection` to `snapchatWriteOutcomeOptions`.

## What is refused

A failure before the first write request of the call, with `pre_dispatch` evidence:

- input validation (an empty `data`, an invalid payload, an empty bulk item, a time not on the hour for a report), and the SDK's argument validation (a missing required argument), which the backstop states;
- an `adAccountId` that is not the session's account (`assertAccountScope`);
- a declined or unanswerable confirmation (delete, bulk update, bulk status, bid change), and a batch the rate limiter cannot admit;
- the parent check of a create (`assertParentInBoundAccount`) and the source read of a duplicate;
- the download of a media file, which sends nothing to Snapchat;
- a bulk row whose own read failed before its write was sent (a delete's ownership read, an `adjust_bids` read), and a `bulk_update_entities` row that was never sent because an earlier request of the same batch failed.

## What is unknown

Everything else that follows a write request:

- no answer: a timeout, a network error, a lost reply (`executeWithRetry` rethrows these as plain errors);
- a 5xx or a 408;
- any 4xx, Snapchat's own format or not (see above);
- a re-sent write (`earlierAttemptMayHaveApplied`), whatever its final status: a 404 on a re-sent DELETE or PUT may be the first attempt's own effect;
- a failure raised locally after the tool started and before the request left: the rate limiter and the token fetch;
- an unreadable 200 body;
- a 200 that does not confirm the write (below).

## What is applied

Snapchat wraps a write as `{ request_status, request_id, <entities>: [{ sub_request_status, sub_request_error_reason, <entity> }] }`, and an HTTP 200 can hold per-item failures. A write is `applied` only when Snapchat's answer confirms it:

- **create, update, duplicate:** the sub-request's `sub_request_status` is `SUCCESS` and it carries the entity. The service throws (`unwrapSingleWriteResult`) on anything else, and the error is `unknown`.
- **bulk create, bulk update, bulk status:** each row is `applied` (and `success: true`) on the same test. A row with any other status (`ERROR`, `FAILED`, none), a `SUCCESS` with no entity, or no row at all is `success: false`, `outcome: "unknown"`. The batch is `applied` only when every row is.
- **delete:** the answer states `request_status: "SUCCESS"`. An empty or status-less 200 is `unknown`.
- **report submit:** the stats answer names `async_stats_reports[0].async_stats_report.report_run_id`.
- **media upload (image, video):** the media create answer carries a media id, the binary upload answered 2xx, and the media reached `READY`. A media that was created and sent but ended `FAILED`, or was not `READY` when the poll window closed, is `unknown`: the media exists, so the write took effect in part. (The video tool returns the media id on a poll timeout, with `writeOutcome` `unknown`.)

An envelope that states `request_status` `FAILED` or `ERROR` on an HTTP 200 is also `unknown`, not a refusal: Snapchat said the request failed, and nothing the repo cites says it did nothing.

A status other than `SUCCESS` is `unknown` for the same reason as a 4xx: no repo source says which `sub_request_status` values mean the item did not happen.

## Multi-step writes

`snapchat_upload_image` and `snapchat_upload_video` create the media, upload the binary (one request, or INIT, one ADD per chunk and FINALIZE above 32 MB), then poll. The first request that leaves is the media create; from then on every failure is `unknown`, because the media may exist. A failure before it (the account check, the download, the 1 GB size check) is `refused`.

`snapchat_duplicate_entity` reads the source, then creates. The read is before the dispatch point, so its failure is `refused`; the create is the write.

`snapchat_bulk_update_entities` sends one PUT per parent route. A failure of the first PUT fails the call, as before. A failure of a later PUT keeps the rows an earlier PUT already applied: the failed group's rows take the failure's outcome, and the groups after it are not sent (`refused`, not sent).

## operationId

Snapchat's `request_id`, from the answer's envelope: on a success, from the confirming answer; on an error, from the 2xx envelope error or from the `request_id` in a JSON error body. There is no response header that carries it. Single writes carry it on `writeOutcome.operationId`; bulk rows carry none (rows run concurrently and share one answer); an upload carries the media create answer's `request_id`. It is kept only if it looks like an id (`sanitizeOperationId`).

## Retries

`SnapchatHttpClient` calls `executeWithRetry` with `maxRetries: 3`, the shared default for retryable statuses (429 and 5xx), and no `isRetryable` override. The shared method guard applies on top (`retryable-fetch.ts`, `isMethodSafeToResend`):

| Request                                           | Timeout or network error | 5xx                     | 429           |
| ------------------------------------------------- | ------------------------ | ----------------------- | ------------- |
| POST (create, bulk create, media create, uploads) | never re-sent            | never re-sent           | never re-sent |
| PUT (update, bulk update)                         | never re-sent            | re-sent (up to 3 times) | re-sent       |
| DELETE                                            | never re-sent            | re-sent (up to 3 times) | re-sent       |
| GET (stats submit)                                | never re-sent            | re-sent (up to 3 times) | re-sent       |

- A POST is never re-sent after a timeout or a 5xx, so a lost reply cannot duplicate a create. Nothing was changed in this package: the shared guard already did this, and the tests in `tests/integration/` pin it.
- A PUT or DELETE re-sent after a 5xx is marked `earlierAttemptMayHaveApplied` by the shared client when the call then ends in an error, so its outcome is `unknown` whatever the final status. When the re-sent request is confirmed (a 200 with `SUCCESS` and the entity) the outcome is `applied`: the state after it is known.
- A POST is not re-sent after a 429: a 429 from a proxy is not shown to be unprocessed, and no Snap source grounds a throttle code (platform-facts `snapchat.rate_limit_default` is corroboration only), so there is no `isPlatformThrottle` hook. A PUT, DELETE or GET is re-sent after a 429.
- `snapchat_submit_report` is a `GET` (`/v1/adaccounts/{id}/stats?async=true`), so the client re-sends it after a 5xx. A re-sent request can leave a second report run behind, which is harmless; the outcome after a failed re-send is `unknown`.

## Sources

- `packages/snapchat-mcp/src/services/snapchat/snapchat-http-client.ts` and `packages/shared/src/utils/http/retryable-fetch.ts`: the retry behaviour.
- `packages/snapchat-mcp/src/services/snapchat/rate-limit-keys.ts` and `platform-facts.json` (`snapchat.*`): what the repo knows of Snap's API. No error table.
- `packages/snapchat-mcp/src/services/snapchat/snapchat-service.ts`: the response envelope as the package reads it. Its shapes are code-only, not vendor-verified (the tests' `basis:` comments say the same).

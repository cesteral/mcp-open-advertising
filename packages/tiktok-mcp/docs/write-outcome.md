# TikTok write outcome (#422, #444)

The rules every TikTok write tool follows when it states what its write did. The contract is [docs/architecture/write-outcome.md](../../../docs/architecture/write-outcome.md); this page is the TikTok part of it. Declared: `tiktok_update_entity`, `tiktok_create_entity`, `tiktok_delete_entity`, `tiktok_duplicate_entity`, `tiktok_create_smart_plus_entity`, `tiktok_update_smart_plus_entity`, `tiktok_update_smart_plus_status`, `tiktok_bulk_create_entities`, `tiktok_bulk_update_entities`, `tiktok_bulk_update_status`, `tiktok_adjust_bids`, `tiktok_submit_report`, `tiktok_upload_image` and `tiktok_upload_video`. Code: `src/services/tiktok/write-outcome.ts`.

## How TikTok answers

TikTok answers almost every request, errors included, as HTTP 200 with its envelope `{ code, message, data, request_id }`; `code: 0` is success. The client (`tiktok-http-client.ts`) unwraps `data` on `code: 0` and, on any other code, throws an error that carries `httpStatus: 200`, `tiktokCode` and `tiktokRequestId` (#466). A real 4xx or 5xx status is rare and may or may not carry the envelope; for a non-2xx answer whose body parses as the envelope with a non-zero numeric `code`, the client copies the same two fields.

## What is `refused`

- **`pre_dispatch`**: a check that ran before any request to TikTok left: input validation (an empty payload, an invalid body), a mismatched `advertiserId`, a declined confirmation, a batch the rate limiter cannot admit, a request the per-token or app-wide limiter refused or a throttle hold stopped (#503, below), a copy request for an ad group or ad, a media URL that could not be fetched. The SDK's own argument validation, which runs before the tool, is stated `refused` by the backstop. The read an `adjust_bids` row makes before its update sends no write, so a row whose read fails is `refused`.
- **`upstream_rejection`**: a real 4xx status, whose body is TikTok's envelope, with a code in the definitive set below. The evidence carries the status, TikTok's code and its bounded, redacted error body.
- **`upstream_envelope_rejection`** (#493, contract-schema 2.8.0): an HTTP 200 envelope error with one of the four throttle codes, 40016, 40100, 40132 or 40133 (`TIKTOK_ENVELOPE_REJECTION_CODES`; 40016 and 40133 since #506). The access-token codes are not refused on this path: see below. The evidence carries `httpStatus: 200`, TikTok's code as `platformCode` and TikTok's message; `operationId` is the envelope's `request_id`. TikTok's "Return codes" page says the return code takes precedence over the HTTP status: a 200 with an error code is an unsuccessful call.

### The definitive set

`TIKTOK_DEFINITIVE_REJECTION_CODES`: 40016 (BIZ_FC_ERROR), 40100 (REQUEST_TOO_FREQUENT), 40132 (REQUEST_FREQUENCY_LIMITED), 40133 (advertiser-level QPS limit), 40102 (ACCESS_TOKEN_EXPIRE), 40104 (EMPTY_ACCESS_TOKEN), 40105 (INVALID_ACCESS_TOKEN).

basis: TikTok API for Business, [Return codes](https://business-api.tiktok.com/portal/docs?id=1737172488964097) (Marketing API v1.3 appendix, "Return codes for unsuccessful calls") and [Rate limits](https://business-api.tiktok.com/portal/docs?id=1740029171730433), read 2026-12-10 in a rendered browser (the portal is client-side), re-read 2026-12-17 for 40016 and 40133 (#506). The names match the vendor's table in the official SDK (`python_sdk/business_api_client/tiktok_business/tiktok_code.py`, `NumericErrorCodes`), which `tiktok-http-client.ts` cites, except 40133, which only the appendix names.

| Code  | Name                      | What TikTok's docs say                                                                                                                                                    |
| ----- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 40100 | REQUEST_TOO_FREQUENT      | "Rate limit or quota related": the request is throttled. Rate limits page: once a limit is met the server returns code 40100, "which means your request was throttled"    |
| 40132 | REQUEST_FREQUENCY_LIMITED | "Rate limit or quota related": the request "has been denied" under a QPS limit on a field value                                                                           |
| 40016 | BIZ_FC_ERROR              | "Rate limit or quota related": the app-level limit for the endpoint was reached, "thus your request is throttled" (the same text as 40100)                                |
| 40133 | (appendix only)           | "Rate limit or quota related": the advertiser-level limit for the endpoint was reached, "thus your request is throttled"; example message: request temporarily restricted |
| 40102 | ACCESS_TOKEN_EXPIRE       | "Authentication related": the access token has expired; call again with a valid one                                                                                       |
| 40104 | EMPTY_ACCESS_TOKEN        | "Authentication related": the access token is empty                                                                                                                       |
| 40105 | INVALID_ACCESS_TOKEN      | "Authentication related": invalid or incorrect access token                                                                                                               |

- The four throttle codes are the client's `TIKTOK_RATE_LIMIT_CODES`, and a test keeps the two sets equal. The docs say a throttled request is not served, so the client re-sends a write after one without marking the re-send as possibly applied (`REJECTED_WITHOUT_PROCESSING`); a write whose every attempt is throttled is `refused`.
- The three access-token codes are the client's `AUTH_ERROR_CODES`. On a real 4xx they keep the basis they have had since #444: the call carried no usable credential, so it had no account to act on. **On HTTP 200 they are `unknown`** (owner decision on #508): the docs class them as unsuccessful calls but do not show that the endpoint rejected the whole write, so the HTTP-200 path waits for that evidence.

Not in the set, so `unknown`: the invalid-parameter codes (40000, 40002), the permission codes (40001, 40003, 40130) and the advertiser codes (40013, 40300, 40301). Their names say the request was invalid or not allowed, but nothing the repo cites says TikTok decides that before it runs any part of a request that names several entities (a status change takes up to 20 ids), so a rejection is not shown to have changed nothing. Since #502, a 40001 with the authorization FAQ's advertiser-role or app-scope message, and every 40130, is thrown as a typed error (`TikTokAdvertiserRoleError`, `TikTokAppScopeError`) and never retried; its outcome is still `unknown`.

## What is `unknown`

- **An error TikTok answers as HTTP 200 with any code but the four throttle codes**: the access-token codes 40102, 40104 and 40105, and 40002, 40001, 50000 and the rest. Before #493 every HTTP 200 error was `unknown`.
- No answer (a timeout, a dropped connection), a 5xx, a 408, a 4xx that is not TikTok's envelope (a proxy's plain text, an HTML page), a 4xx whose code is not in the set, a 200 whose body is not JSON.
- A re-sent write: when the client re-sent a write after an answer that was not a clean rejection, whatever ends the call is `unknown` (`earlierAttemptMayHaveApplied`). A re-send after a throttle code is not such a case (see above).
- A failure raised locally after the tool started but before a request left, other than a limiter's (the token fetch), is `unknown`, as for Meta: the write was not sent, but the app keeps the hold.
- A limiter's refusal on a read made after the write left (a re-read, a currency lookup) is `unknown`: it says nothing about the write.

- `code: 0` that does not confirm the write:
  - a create must name what it created (`campaign_id`, `adgroup_id`, `ad_id`, `ad_ids`, `smart_plus_ad_id`, `creative_id` or `id`); the Smart+ create must carry the entity's own id field;
  - an update, a status change or a delete must answer with a `data` object;
  - a report submission must name the task (`task_id`); an upload must name the image (`image_id`) or video (`video_id`).
  - A tool that returns normally says so (`updated`, `deleted` or the row's `success` is false and the outcome `unknown`); an upload that gets no id fails with an error whose outcome is `unknown`.

## Local limiter refusals (#503)

The per-token limiter (`rate-limit-keys.ts`) and the app-wide limiter (`app-quota/`) run before the request they guard, so a refusal sent nothing. Their errors carry the shared `notDispatched` marker, and the shared classifier states such a write `refused` (`pre_dispatch`) when the upstream recorder shows no request that could write (any method but GET) since the write began. Otherwise it stays `unknown`. A bulk row trusts the marker without the recorder (`trustNotDispatched`): rows run concurrently, and a row's failing request is its write or a read before it. The app-wide limiter refuses rather than queues: a throttle hold, the day's quota, the token's share of the minute, or a wait longer than `TIKTOK_APP_QUOTA_MAX_WAIT_MS` (1 s). A governed write it stops releases its budget hold instead of waiting for a person to record it.

## `tiktok_duplicate_entity` (the asynchronous copy, #470)

The create request (`campaign/copy/task/create/`) is classified like any write, so a throttle code answered as HTTP 200 is `refused` (`upstream_envelope_rejection`) and a token code answered as HTTP 200 is `unknown`. Once TikTok has accepted the task (the answer names a `task_id`), every later failure is `unknown`, whatever status the failing request got: a check that errors (even with a definitive 4xx), a task that fails, a task that has not finished within the poll limit, and a failure of the read-back. The copy may exist. A task that finished `SUCCESS` and named the new campaign is `applied`, with the task id as `operationId`. An answer with no `task_id` (ad group errors) is `unknown`, not `refused`: the schema has no evidence for it.

## Bulk tools

`tiktok_bulk_create_entities` and `tiktok_bulk_update_entities` send one request per row; `tiktok_bulk_update_status`, `tiktok_update_smart_plus_status` and `tiktok_delete_entity` send one request for all ids, so every row shares its answer. `tiktok_adjust_bids` reads each ad group, then updates it. Each `results[]` row states `outcome`; the batch is `applied` only when every row applied, `refused` (`pre_dispatch`) for a check before any request or a declined confirmation, and otherwise `unknown`, including a batch whose rows were all rejected (the evidence is per row).

## `operationId`

An error's `request_id` (the envelope's, as `tiktokRequestId`) when it is id-shaped. A success carries none for an update or create: the client unwraps `data` and drops the envelope's `request_id`. A report submission, an upload and a copy carry the task, image or video id when it is id-shaped (an image id that contains `/` is dropped).

## Retries

`TIKTOK_RETRY_CONFIG` allows 3 retries. A POST is re-sent only after an envelope error with a throttle code that is not app-wide (40132, 40133: `retryable`, answered as HTTP 200, a path the shared method guard does not govern). 40100 and 40016 are never re-sent, for any method (#503): TikTok's rate-limit page says to suspend calls to the endpoint for 5 minutes after one, so the client holds the endpoint for the app instead, and the call ends with TikTok's answer (`refused`, `upstream_envelope_rejection`) and `retryAfterMs` set to the hold. It is not re-sent after an HTTP 429 (the client supplies no `isPlatformThrottle` hook, so a 429 is not shown to be TikTok's own), a timeout, a network error or a 5xx (the shared guard `isMethodSafeToResend`), and no endpoint here opts into `retryNonIdempotent`. Every write in this package is a POST, uploads included (multipart, same guard). The client marks a throttle envelope `rejectedWithoutProcessing` (TikTok documents the call as throttled), so a write re-sent after one does not carry `earlierAttemptMayHaveApplied`: one that then fails is classified by its last answer (`refused` if that is a throttle code, otherwise `unknown`), and one that then succeeds is `applied`. Before #493 a write re-sent after a throttle was always `unknown` if it failed.

## The operation label of `tiktok_update_entity` (#506)

`resolveTiktokDispatchedCapability` labels a payload `update_budget` only when it carries `budget` and nothing but budget fields and entity ids. A rename plus a budget change is `update`. The label is cosmetic: the platform takes the budget effect from the before/after snapshot diff, and the label is stable for the same payload, so the dispatch-drift check is unaffected.

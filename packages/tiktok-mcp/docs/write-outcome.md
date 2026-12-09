# TikTok write outcome (#422, #444)

The rules every TikTok write tool follows when it states what its write did. The contract is [docs/architecture/write-outcome.md](../../../docs/architecture/write-outcome.md); this page is the TikTok part of it. Declared: `tiktok_update_entity`, `tiktok_create_entity`, `tiktok_delete_entity`, `tiktok_duplicate_entity`, `tiktok_create_smart_plus_entity`, `tiktok_update_smart_plus_entity`, `tiktok_update_smart_plus_status`, `tiktok_bulk_create_entities`, `tiktok_bulk_update_entities`, `tiktok_bulk_update_status`, `tiktok_adjust_bids`, `tiktok_submit_report`, `tiktok_upload_image` and `tiktok_upload_video`. Code: `src/services/tiktok/write-outcome.ts`.

## How TikTok answers

TikTok answers almost every request, errors included, as HTTP 200 with its envelope `{ code, message, data, request_id }`; `code: 0` is success. The client (`tiktok-http-client.ts`) unwraps `data` on `code: 0` and, on any other code, throws an error that carries `httpStatus: 200`, `tiktokCode` and `tiktokRequestId` (#466). A real 4xx or 5xx status is rare and may or may not carry the envelope; for a non-2xx answer whose body parses as the envelope with a non-zero numeric `code`, the client copies the same two fields.

## What is `refused`

- **`pre_dispatch`**: a check that ran before any request to TikTok left: input validation (an empty payload, an invalid body), a mismatched `advertiserId`, a declined confirmation, a batch the rate limiter cannot admit, a copy request for an ad group or ad, a media URL that could not be fetched. The SDK's own argument validation, which runs before the tool, is stated `refused` by the backstop. The read an `adjust_bids` row makes before its update sends no write, so a row whose read fails is `refused`.
- **`upstream_rejection`**: a real 4xx status, whose body is TikTok's envelope, with a code in the definitive set below. The evidence carries the status, TikTok's code and its bounded, redacted error body.

### The definitive set

`TIKTOK_DEFINITIVE_REJECTION_CODES`: 40100 (REQUEST_TOO_FREQUENT), 40132 (REQUEST_FREQUENCY_LIMITED), 40102 (ACCESS_TOKEN_EXPIRE), 40104 (EMPTY_ACCESS_TOKEN), 40105 (INVALID_ACCESS_TOKEN).

basis: the codes and their names are the vendor's own table in the official SDK (`python_sdk/business_api_client/tiktok_business/tiktok_code.py`, `NumericErrorCodes`), which `tiktok-http-client.ts` already cites for its error mapping.

- The two throttle codes are in the client's `RATE_LIMIT_CODES`: it re-sends a write after them, which is only safe because TikTok rejected the call without running it. Platform-facts `tiktok.rate_limit_default` names them as the throttle codes.
- The three access-token codes are the client's `AUTH_ERROR_CODES`: the request carried no usable credential, so it was not authenticated and cannot have run.

Not in the set, so `unknown`: the invalid-parameter codes (40000, 40002), the permission codes (40001, 40003, 40130) and the advertiser codes (40013, 40300, 40301). Their names say the request was invalid or not allowed, but nothing the repo cites says TikTok decides that before it runs any part of a request that names several entities (a status change takes up to 20 ids), so a rejection is not shown to have changed nothing.

## What is `unknown`

- **An error TikTok answers as HTTP 200, whatever its code.** The outcome schema states upstream refusal evidence as a 4xx (`httpStatus` 400-499), and the shared classifier reads an answer below 400 as one that did not confirm the write. So even a throttle or token code answered with HTTP 200 is `unknown`. This is conservative, not a claim that the write happened; making it a refusal needs a shared change (an `upstream_rejection` that can state an envelope code on a 200).
- No answer (a timeout, a dropped connection), a 5xx, a 408, a 4xx that is not TikTok's envelope (a proxy's plain text, an HTML page), a 4xx whose code is not in the set, a 200 whose body is not JSON.
- A re-sent write: when the client re-sent a write after an answer that was not a clean rejection, whatever ends the call is `unknown` (`earlierAttemptMayHaveApplied`).
- A failure raised locally after the tool started but before a request left (the token fetch, the local rate limiter) is `unknown`, as for Meta: the write was not sent, but the app keeps the hold.
- `code: 0` that does not confirm the write:
  - a create must name what it created (`campaign_id`, `adgroup_id`, `ad_id`, `ad_ids`, `smart_plus_ad_id`, `creative_id` or `id`); the Smart+ create must carry the entity's own id field;
  - an update, a status change or a delete must answer with a `data` object;
  - a report submission must name the task (`task_id`); an upload must name the image (`image_id`) or video (`video_id`).
  - A tool that returns normally says so (`updated`, `deleted` or the row's `success` is false and the outcome `unknown`); an upload that gets no id fails with an error whose outcome is `unknown`.

## `tiktok_duplicate_entity` (the asynchronous copy, #470)

The create request (`campaign/copy/task/create/`) is classified like any write. Once TikTok has accepted the task (the answer names a `task_id`), every later failure is `unknown`, whatever status the failing request got: a check that errors (even with a definitive 4xx), a task that fails, a task that has not finished within the poll limit, and a failure of the read-back. The copy may exist. A task that finished `SUCCESS` and named the new campaign is `applied`, with the task id as `operationId`. An answer with no `task_id` (ad group errors) is `unknown`, not `refused`: the schema has no evidence for it.

## Bulk tools

`tiktok_bulk_create_entities` and `tiktok_bulk_update_entities` send one request per row; `tiktok_bulk_update_status`, `tiktok_update_smart_plus_status` and `tiktok_delete_entity` send one request for all ids, so every row shares its answer. `tiktok_adjust_bids` reads each ad group, then updates it. Each `results[]` row states `outcome`; the batch is `applied` only when every row applied, `refused` (`pre_dispatch`) for a check before any request or a declined confirmation, and otherwise `unknown`, including a batch whose rows were all rejected (the evidence is per row).

## `operationId`

An error's `request_id` (the envelope's, as `tiktokRequestId`) when it is id-shaped. A success carries none for an update or create: the client unwraps `data` and drops the envelope's `request_id`. A report submission, an upload and a copy carry the task, image or video id when it is id-shaped (an image id that contains `/` is dropped).

## 40001 PERMISSION_ERROR (#502)

An envelope 40001 is a typed `Forbidden` refusal whose `data.reason` is stable: `advertiser_role_insufficient` (message "You don't have permission to operate advertiser ..." / "Insufficient advertiser permission": the authorizing user's role is too low), `app_scope_not_granted` ("Advertiser does not grant you the permission for ...": re-authorize and grant the scope), or `permission_denied` (neither). Each carries a fix hint in `data.nextAction` and `retryable: false`, and is never re-sent. It is answered as HTTP 200, so its write outcome stays `unknown` (above).

## Retries

`TIKTOK_RETRY_CONFIG` allows 3 retries. A POST is re-sent only after an envelope error with a throttle code (40100, 40132: `retryable`, answered as HTTP 200, a path the shared method guard does not govern). It is not re-sent after an HTTP 429 (the client supplies no `isPlatformThrottle` hook, so a 429 is not shown to be TikTok's own), a timeout, a network error or a 5xx (the shared guard `isMethodSafeToResend`), and no endpoint here opts into `retryNonIdempotent`. Every write in this package is a POST, uploads included (multipart, same guard). A write re-sent after a throttle envelope answered with HTTP 200 carries `earlierAttemptMayHaveApplied`, so one that then fails is `unknown`; one that then succeeds is `applied`.

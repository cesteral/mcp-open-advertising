# Microsoft Advertising write outcome (#444)

The contract is in `docs/architecture/write-outcome.md` at the repo root. This file is
the Microsoft Advertising part: what counts as a definitive rejection and why, what is
`unknown`, where `operationId` comes from, and what the client re-sends. The code is
`src/services/msads/write-outcome.ts`; the HTTP client's part is
`src/services/msads/msads-http-client.ts`.

Declared: `msads_update_entity`, `msads_create_entity`, `msads_duplicate_entity`,
`msads_delete_entity`, `msads_bulk_create_entities`, `msads_bulk_update_entities`,
`msads_bulk_update_status`, `msads_adjust_bids`, `msads_manage_ad_extensions`,
`msads_manage_criterions`, `msads_import_from_google`, `msads_submit_report`,
`msads_create_report_schedule` and `msads_delete_report_schedule`.

## What is refused

- **`pre_dispatch`**: a check that refused before any write request left. Input
  validation, the account-scope check, a missing parent id, an empty payload, a
  declined or unanswerable confirmation, an unknown source entity. A duplicate or a
  bid adjustment reads before it writes; a failed read sent no write, so it is also a
  refusal (`markWriteNotSent`). The two report-schedule tools call nothing (Reporting
  v13 has no schedules), so every real call is a `pre_dispatch` refusal.
- **`upstream_rejection`**: a 4xx in the platform's own error format whose code is in the
  definitive set below.

### The definitive set

Only two codes, 117 `CallRateExceeded` and 4204
`BulkServiceNoMoreCallsPermittedForTheTimePeriod`. A 4xx counts when its body is a JSON
object with a string `TrackingId` (at the top level or inside the ApplicationFault
wrapper), at least one `Code` / `ErrorCode`, and one of those codes is in the set
(`msadsErrorFacts`, `isMsAdsDefinitiveRejectionCode`).

basis: `MSADS_THROTTLE_WAITS` in `msads-http-client.ts`, which cites
MicrosoftDocs/Advertising `guides/services-protocol.md` "Handle Throttling" and
`guides/handle-service-errors-exceptions.md`: both are answers the platform gives instead
of running the call ("resubmit the request ... after waiting 60 seconds", "up to 15
minutes"), and the client already treats them as a throttle that is safe to wait out.

No other Microsoft Advertising code is grounded anywhere in this repo (no
`platform-facts.json` entry, no `// basis:` comment, no client retry rule). So an
authentication error, an invalid-argument error, any other `ErrorCode`, and every code
not in the set is **`unknown`**, whatever the status. Do not add a code without a citation
next to it.

## What is unknown

- No answer: a timeout, a network error, a body that could not be read. Also a failure
  raised locally after the tool started but before the request left (the token fetch,
  the local rate limiter): conservative, the write was not sent but the hold stays.
- A 5xx, a 408, a 4xx that is not in the platform's format (a proxy's plain text, an HTML
  page, a truncated body, a body with the code but no `TrackingId`), a 4xx with a code
  outside the set.
- A 200 that lists an item in `PartialErrors` / `NestedPartialErrors` (or a null id in an
  Add's id list). **Per-item errors are never refused**: no per-item code is grounded, and
  an item error does not show the rest of the batch did not apply. A batch with any item
  that is not applied is `unknown`; a batch is `applied` only when every row applied.
- A re-sent write (`earlierAttemptMayHaveApplied`): the status of the last answer may be the
  first attempt's own effect.
- A later request of a write sent in several requests (a delete or a bulk write chunked at
  the entity's batch limit) that fails after an earlier request was answered
  (`markEarlierWritesSent`): the earlier ones may have applied.
- A 200 that does not confirm the write (below).

## What is applied

Only an answer that confirms the write:

- **Add** (create, duplicate, bulk create, `add` criterions): a JSON object whose id list
  (`CampaignIds`, `AdGroupIds`, ..., from `config.idsField`) has an id for every submitted
  item, and no item in `PartialErrors`. An Add answered `{}` is `unknown`.
- **Update, Delete, associations, criterion delete/update, bulk update, status**: a JSON
  object with no `PartialErrors` entry for the item. (Microsoft Ads answers these with
  `PartialErrors: []`; the client also returns `{}` for a 204.) A body that is not a
  JSON object is `unknown`.
- **`msads_submit_report`**: a non-empty `ReportRequestId`.
- **`msads_import_from_google` create**: never. It submits an asynchronous import job, and
  no answer to the submission confirms what the import did, so a submitted job is `unknown`
  (its reason says so); a refusal before any request is `refused`, a throttle
  rejection is `refused`. `getStatus` and `getResults` are reads.
- **Read operations** of a mixed tool (`getAssociations`, `getByCampaign`, `getByAdGroup`,
  `getStatus`, `getResults`) write nothing and state no outcome on success.
- **`dry_run`** states none.

Bulk tools state `outcome` on every row (`applied`, `refused` for an adjustment whose
entity was missing on the read and so was never sent, otherwise `unknown`) and one batch
`writeOutcome` (`bulkWriteOutcome`).

## `operationId`

The platform's `TrackingId`: the error body's, else the `TrackingId` header of the write's
own answer (the last attempt's, recorded after `markUpstreamRecords`, taken just before the
request). On success it is taken only when the call sent exactly one request
(`singleRequestTrackingId`): a duplicate (read, then Add), a chunked delete and the bulk
tools name none. The id is dropped unless it looks like an id (`sanitizeOperationId`).
basis: `TrackingId` in the error shape documented in `msads-http-client.ts`; that Microsoft
also returns it as a response header is from its service-protocol docs and is not pinned by
a fixture of a real answer.

## Retries (`MsAdsHttpClient`)

The client uses the shared `executeWithRetry` with its default status rule (429 and 5xx)
and these write rules (`isMsAdsWriteRequest`, `writeIsRetryable`). A request is a read if it
is a GET or a POST to a `.../Query...`, `.../Search` or `.../Poll` path; every other POST,
and every PUT and DELETE, is a write.

- A **POST write is never re-sent** after a 5xx or a timeout (shared method guard).
- A **PUT or DELETE** may be re-sent after a 5xx; the shared helper then marks the error
  `earlierAttemptMayHaveApplied`, so the write reads `unknown` whatever it ends with.
- A **429 on a write** is re-sent only when it is the platform's own throttle (a body in the
  platform's format with code 117 or 4204). A proxy's plain-text 429 or a 429 with another
  code is never re-sent, so a later definitive answer cannot stand in for it. (Before #444
  every write was re-sent after any 429.)
- Reads keep the default and are re-sent after a 429 or a 5xx. The client passes the shared `isPlatformThrottle` hook (`isMsAdsPlatformThrottle`), and marks a read POST (`/Query`, `/Search`, `/Poll`) `readOnly`, because the shared default never re-sends a POST after a 429.
- Throttle bodies arrive in the JSON body with whatever status Microsoft uses (the client's
  `msadsThrottleDelayMs` reads the code, not the status). A 5xx with such a body is still
  ambiguous and `unknown`.

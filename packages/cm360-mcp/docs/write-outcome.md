# CM360 write outcomes (#444)

Every CM360 write tool declares `writeOutcomeVersion` and states one of `applied`, `refused` (with evidence) or `unknown`. The contract is `docs/architecture/write-outcome.md`; this file is the CM360 section of it. The classification lives in `src/services/cm360/write-outcome.ts`.

Declared: `cm360_create_entity`, `cm360_update_entity`, `cm360_delete_entity`, `cm360_bulk_create_entities`, `cm360_bulk_update_entities`, `cm360_bulk_update_status`, `cm360_create_report_schedule`, `cm360_delete_report_schedule`, `cm360_submit_report`. None is left in the exceptions list.

## What is a definitive rejection (#493)

dfareporting answers errors in the Google JSON error envelope that CM360's error reference documents, "Standard Error Responses" (https://developers.google.com/doubleclick-advertisers/core_errors):

```json
{
  "error": {
    "errors": [{ "domain": "global", "reason": "invalidParameter", "message": "…" }],
    "code": 400,
    "message": "…"
  }
}
```

`cm360ErrorFields` (the client's `buildErrorData`) reads `error.errors[].reason` only when `error.code` equals the HTTP status and every error carries a string `reason`. It puts `cm360Reasons` and `googleCode` on `McpError.data`. That page documents no `error.status` (google.rpc.Code), so the set is keyed on (HTTP status, reason), not on a status.

`cm360ErrorFields` also keeps each entry's `domain` (`cm360Domains`, `null` when absent). A 4xx is `refused` with `upstream_rejection` evidence (`platformCode` is the reason) only when **every** entry has `domain: "global"`, the domain the page defines these reasons in, and a reason in `CM360_DEFINITIVE_REJECTION_REASONS` for its status. Those are the rows whose own description says the request failed or cannot be completed:

| HTTP | reason                  | The vendor's description says                                            |
| ---- | ----------------------- | ------------------------------------------------------------------------ |
| 400  | `invalid`               | the request failed because it contained an invalid value                 |
| 400  | `invalidParameter`      | the request failed because it contained an invalid parameter             |
| 403  | `forbidden`             | the operation is forbidden and cannot be completed                       |
| 403  | `userRateLimitExceeded` | the request failed because a per-user rate limit has been reached        |
| 404  | `notFound`              | the operation failed because a resource associated with it was not found |
| 409  | `conflict`              | the request cannot be completed because the operation would conflict     |
| 409  | `duplicate`             | the operation failed because it tried to create a resource that exists   |

Every CM360 write is one request for one resource (an insert, update, patch or delete). So a request that failed applied nothing.

Not in the set, so `unknown`:

- Documented rows whose description states a condition but does not say the request failed: 400 `badRequest`, `required` and `parseError`; 401 `authError`, `unauthorized`, `expired` and `required`; 403 `insufficientPermissions`, `rateLimitExceeded`, `quotaExceeded` and `dailyLimitExceeded`; 429 `rateLimitExceeded`. A credential error is almost certainly a rejection too, but adding one needs a vendor statement, not an inference.
- Every 5xx.
- A reason the list does not name.
- A mix of reasons with one outside the set.
- A cited reason on an entry with no `domain`, with another domain, or in a body that mixes `global` with any other domain or with none.
- A Google error object with no `errors[]` reasons.
- A reason in the set but on a status it is not listed for.
- A 4xx not in the envelope: a proxy's plain text, an HTML page, or a code that disagrees with the HTTP status.
- A re-sent write (`earlierAttemptMayHaveApplied`).

`cm360_submit_report` sends two requests: it creates the report, then runs it. The create's own answer is classified like any write. Once the report exists, a failure of the run is `unknown` whatever its status (`cm360AfterFirstWriteOptions`), because the create was written.

## What is `unknown`

- A timeout, a lost reply, a network error, a 5xx, a 408, and every 4xx outside the set (see above).
- A 2xx whose body is not readable JSON.
- A 2xx that does not confirm the write:
  - `cm360_create_entity`, `cm360_update_entity`, and each row of the three bulk tools: the answer is the written resource and has no `id`. The documented success of an insert, patch or update is the resource (dfareporting v5 Discovery, `ads.insert`, `creatives.patch` and the rest answer their schema).
  - `cm360_create_report_schedule`: the created report has no `id`.
  - `cm360_submit_report`: the report create or its run answer has no `id` (the report id and the file id are what the next step needs).
- A re-sent write: any answer after the client re-sent a PUT, PATCH or DELETE is `unknown`, whatever its status (a 404 on a DELETE re-sent after a 5xx may be the first attempt's own effect).
- A failure raised locally after the tool started but before the request (the token fetch, the rate limiter): `unknown`, as in Meta. The write was not sent, but nothing here shows it.
- Multi-request tools: once the first write request has left, every later failure is `unknown`. `cm360_submit_report` creates the report and then runs it: a failed run leaves a created report, so it is `unknown`.

A 2xx on a DELETE (the documented answer is 204, which the client reads as `{}`) is `applied`: nothing in it can be missing.

## What is `refused` before dispatch (`pre_dispatch`)

Input validation (an empty or invalid payload, an unmapped status for a bulk status change, a refused batch capacity), the confirmation of an irreversible change that nobody can answer or that was declined (`cm360_delete_entity`, `cm360_delete_report_schedule`, a terminal status in `cm360_update_entity` and the bulk tools), an entity type the tool cannot create or delete, and an SDK argument-validation error (`installWriteOutcomeBackstop`). The service methods take a trailing `onDispatch` callback, called after those checks and before the rate limiter, so a failure of the limiter is `unknown` and a failure of the checks is `pre_dispatch`. A declined confirmation returns its answer with a `refused` outcome rather than throwing.

A `dry_run` states no outcome.

## Bulk tools

Each `results[]` row states `outcome`, and the batch states one `writeOutcome`, `applied` only when every row applied. A mixed batch is `unknown`, and so is a batch whose every row was rejected by a 4xx (the contract says so: the evidence is per row). A row whose request CM360 rejects with a reason in the set is `refused`.

- `cm360_bulk_create_entities` and `cm360_bulk_update_entities`: one POST or PATCH per row. A row that gets a 2xx without the resource's `id` is a failed row with outcome `unknown`, so `applied` stays exactly `success`. (Before this change such a row read as a success.)
- `cm360_bulk_update_status`: each row is a GET of the entity and a PUT of the whole entity. A row whose GET (or status mapping) failed sent no write, so it is `refused` (`pre_dispatch`); a row whose PUT failed is classified like any write (`refused` for a reason in the set, else `unknown`); a row whose PUT answers 2xx without the entity's `id` is `unknown`.

## operationId

dfareporting sends no request or trace id that this package reads, so no `operationId` is stated.

## Retry behaviour

`CM360HttpClient` runs requests through the shared `executeWithRetry` with its default retry predicate (429 and 5xx), three retries:

- A 429 is re-sent for GET, PUT, PATCH and DELETE. A POST is not re-sent after a 429: a 429 that is not shown to be the platform's own throttle may come from a proxy, so it does not show the first attempt never ran, and CM360 has no `isPlatformThrottle` hook.
- A 5xx is re-sent only for idempotent methods: GET, PUT, PATCH and DELETE. A POST (every insert, and both report requests) is never re-sent after a 5xx or a timeout.
- A re-sent PUT, PATCH or DELETE carries `earlierAttemptMayHaveApplied` on the error that ends the call, so its outcome is `unknown`.
- A timeout or network error is rethrown unretried.
- `fetchRaw` (report downloads) is a read and is not a write path here.

No client change was needed.

# CM360 write outcomes (#444)

Every CM360 write tool declares `writeOutcomeVersion` and states one of `applied`, `refused` (with evidence) or `unknown`. The contract is `docs/architecture/write-outcome.md`; this file is the CM360 section of it. The classification lives in `src/services/cm360/write-outcome.ts`.

Declared: `cm360_create_entity`, `cm360_update_entity`, `cm360_delete_entity`, `cm360_bulk_create_entities`, `cm360_bulk_update_entities`, `cm360_bulk_update_status`, `cm360_create_report_schedule`, `cm360_delete_report_schedule`, `cm360_submit_report`. None is left in the exceptions list.

## What is a definitive rejection

**There is none.** `cm360WriteOutcomeOptions` sets no `definitiveRejection`, so no upstream 4xx is ever `refused`.

dfareporting answers errors in the Google error envelope (`{ "error": { "code", "message", "status", "errors": [...] } }`), but nothing this package cites grounds a code as "the platform examined the request and rejected it without applying it":

- The package cites no vendor error-model document. `src/generated/types.ts` only names `INVALID_ARGUMENT` and similar as values of one field of one schema, which says nothing about the error envelope.
- `platform-facts.json` has two `cm360` entries. `cm360.api_version` is about the base URL. `cm360.rate_limit_default` is marked `unverified`, and the owner rule is that an `unverified` fact grounds no code.
- The client's retry logic is the shared generic one (below). Its re-sending of a 429 is no basis on its own.

So every 4xx, in the Google envelope or not, is `unknown`. The only refusals are checks that ran before any request left (`pre_dispatch`). Add a set only together with a citation next to it, in `write-outcome.ts` and in this file.

## What is `unknown`

- A timeout, a lost reply, a network error, a 5xx, a 408, and every 4xx (see above).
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

Each `results[]` row states `outcome`, and the batch states one `writeOutcome`, `applied` only when every row applied. A mixed batch is `unknown`, and so is a batch whose every row was rejected by a 4xx (the contract says so, and here no row can be `refused` by a 4xx anyway).

- `cm360_bulk_create_entities` and `cm360_bulk_update_entities`: one POST or PATCH per row. A row that gets a 2xx without the resource's `id` is a failed row with outcome `unknown`, so `applied` stays exactly `success`. (Before this change such a row read as a success.)
- `cm360_bulk_update_status`: each row is a GET of the entity and a PUT of the whole entity. A row whose GET (or status mapping) failed sent no write, so it is `refused` (`pre_dispatch`); a row whose PUT failed is `unknown`; a row whose PUT answers 2xx without the entity's `id` is `unknown`.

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

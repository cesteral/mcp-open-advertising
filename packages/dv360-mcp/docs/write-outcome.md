# DV360 write outcomes (#444)

Every DV360 write tool declares `writeOutcomeVersion` and states one of `applied`, `refused` (with evidence) or `unknown`. The contract is `docs/architecture/write-outcome.md`; this file is the DV360 section of it. The classification lives in `src/services/dv360/write-outcome.ts`.

Declared: `dv360_update_entity`, `dv360_create_entity`, `dv360_delete_entity`, `dv360_duplicate_entity`, `dv360_adjust_line_item_bids`, `dv360_attach_creative`, `dv360_bulk_create_entities`, `dv360_bulk_update_entities`, `dv360_bulk_update_status`, `dv360_create_assigned_targeting`, `dv360_delete_assigned_targeting`, `dv360_create_custom_bidding_algorithm`, `dv360_manage_custom_bidding_rules`, `dv360_manage_custom_bidding_script`, `dv360_upload_image`, `dv360_upload_video`. None is left in the exceptions list.

## What is a definitive rejection

DV360 answers errors in the standard Google error envelope `{ "error": { "code": <http status>, "message": "...", "status": "<google.rpc.Code>" } }`. `googleErrorFields` reads `error.status` only when it is an upper-case code and `error.code` equals the HTTP status; the result goes on `McpError.data` (`googleStatus`, `googleCode`) through the client's `buildErrorData`.

Only a 4xx whose `googleStatus` is in `DV360_DEFINITIVE_REJECTION_STATUSES` is `refused` with `upstream_rejection` evidence:

| Status                                              | HTTP | Why it is in                                                                                                                            |
| --------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------- |
| INVALID_ARGUMENT, FAILED_PRECONDITION, OUT_OF_RANGE | 400  | Request-level rejections in the Google API error model                                                                                  |
| UNAUTHENTICATED                                     | 401  | same                                                                                                                                    |
| PERMISSION_DENIED                                   | 403  | same                                                                                                                                    |
| NOT_FOUND                                           | 404  | same                                                                                                                                    |
| ALREADY_EXISTS                                      | 409  | same                                                                                                                                    |
| RESOURCE_EXHAUSTED                                  | 429  | `DV360HttpClient` (`executeWithRetry`) re-sends a 429 for idempotent methods only; a POST is not re-sent (no `isPlatformThrottle` hook) |

Sources: Google's API Design Guide error model (https://cloud.google.com/apis/design/errors), which the vendored DV360 `Status` type cites (`src/generated/schemas/types.ts`), and the client's own 429 handling.

Not in the set, so `unknown`: ABORTED (409, may be a retried request's own effect), CANCELLED (499), UNKNOWN, INTERNAL, UNAVAILABLE, DEADLINE_EXCEEDED, any status the list does not name, and any 4xx that is not in the envelope (a proxy's plain text, an HTML page, a code that disagrees with the HTTP status).

## What is `unknown`

- A timeout, a lost reply, a 5xx, a 408, and any failure after the first write request left.
- A 2xx that does not confirm the write: an unreadable body, or a body without the id the tool needs (the created entity id, the assigned targeting option id, the duplicate's id, the uploaded asset's media id, the creative id).
- A re-sent write: any answer after the client re-sent the request is `unknown`, whatever its status (the earlier attempt may have applied; a DELETE re-sent after a 5xx that ends in 404 is the case this covers).
- A failure raised locally after the tool started but before the request (token fetch, rate limiter): `unknown`, as in Meta.
- Multi-step tools: once the first write request has left, every later failure is `unknown`. `dv360_attach_creative` (create creative, then update the line item), `dv360_manage_custom_bidding_script` and `_rules` (upload bytes, then create the resource: the bytes are only staged media, so a definitive 4xx of the resource create is `refused`, and anything else after the bytes left is `unknown`), `dv360_create_custom_bidding_algorithm` (create, then initial script; a failed initial script is `unknown` on a result that otherwise returns), and `dv360_duplicate_entity` (duplicate, read-back, pause the copy).
- `dv360_attach_creative` with a creative already on the line item sends no write and is `unknown`: nothing confirms that this call made it so.

## What is `refused` before dispatch (`pre_dispatch`)

Input validation, the confirmation for an irreversible change that nobody can answer (`dv360_delete_entity`, `dv360_delete_assigned_targeting`, a bulk status change to an archived or deleted state), an entity that is not archived before a delete, the reads before a write (current entity, line item, reservation), a media fetch for an upload, and an SDK argument-validation error (`installWriteOutcomeBackstop`). The `list`, `get` and `getActive` actions of the two `manage_custom_bidding_*` tools write nothing, so they state no outcome on success, like a dry run. If one fails, the error is not marked a refusal; the shared tool handler cannot tell a read action and adds `unknown`, which is the safe direction.

The service reads the entity before it patches it. `onDispatch`, a trailing optional argument on the service write methods, is called just before the write request, so a failure in the read is `pre_dispatch` and one in the write is dispatched.

## Bulk tools

Each `results[]` row states `outcome` (`applied` exactly when `success`; a failed row is `refused` or `unknown` through `dv360RowFailureOutcome`) and the batch states one `writeOutcome`, `applied` only when every row applied. A row already in the target status counts as applied (nothing to write). A mixed batch is `unknown` at batch level. A batch whose every row is refused is still `unknown` at batch level, as the contract says.

## operationId

DV360 returns no request or trace id on a write, so none is stated.

## Retry behaviour

`DV360HttpClient` runs requests through the shared `executeWithRetry`: a 429 and a 5xx are re-sent only for idempotent methods (GET, PUT, PATCH, DELETE are re-sent; POST never is, because no throttle code is shown to be the platform's own). A re-sent write carries `earlierAttemptMayHaveApplied`, so its outcome is `unknown`. The raw uploads (`fetchRaw`, used by `dv360_upload_image`, `dv360_upload_video` and the custom-bidding bytes upload) have no retry. No client change was needed; the client only gained `buildErrorData`.

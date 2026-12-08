# LinkedIn write outcome (#422, #444)

The ten LinkedIn write tools declare `writeOutcomeVersion` and state what their write did on every answer of a real write (`structuredContent.writeOutcome`, and in the JSON error text of a failure). The contract, the states and the shared helpers are in [docs/architecture/write-outcome.md](../../../docs/architecture/write-outcome.md); this file is LinkedIn's part. Nothing here has been exercised against LinkedIn.

Declared: `linkedin_update_entity`, `linkedin_create_entity`, `linkedin_delete_entity`, `linkedin_duplicate_entity`, `linkedin_bulk_create_entities`, `linkedin_bulk_update_entities`, `linkedin_bulk_update_status`, `linkedin_adjust_bids`, `linkedin_upload_image` and `linkedin_upload_video`. Code: `src/services/linkedin/write-outcome.ts`. Tests: `tests/integration/write-outcome.test.ts` and `write-outcome-rollout.test.ts`, which run each tool through the real HTTP transport, the real client and the real retry policy with only `fetch` replaced.

## What is refused

- **Before any request left** (`pre_dispatch`): an input the SDK or the tool's own check refuses (a missing argument, an empty or invalid payload, a creative `status` field, a duplicate of an ad account), a declined delete or bulk confirmation, a batch the rate limiter cannot admit, and, for the uploads, a media file that cannot be downloaded or is too large. A `linkedin_duplicate_entity` whose source read fails is also a refusal: the read is a GET, and the create is the first write.
- **Upstream: none.** The definitive-rejection set is empty (`LINKEDIN_DEFINITIVE_REJECTION_CODES`), so no upstream 4xx is `refused` and the only refusals are `pre_dispatch` ones. The one candidate is a 429 whose body is LinkedIn's error object with `code: "QUOTA_EXCEEDED"`. Platform-facts `linkedin.rate_limit_default` records that shape, but the ledger marks the fact `unverified`, and the shared retry policy does not re-send a POST after a 429 without an `isPlatformThrottle` hook, which this client does not have. Once `linkedin.rate_limit_default` is verified it can ground 429 `QUOTA_EXCEEDED`; `linkedin-http-client.ts` already keeps the body's `code` as `linkedinCode` on the error (`linkedinErrorData`). A wrong `refused` would release a hold, so a code is added only with a citation.

## What is unknown

- No answer: a timeout or network error, a lost reply (LinkedIn applied the write and the connection dropped).
- A 5xx, a 408, and every 4xx, whether or not it is in LinkedIn's error object, a 429 `QUOTA_EXCEEDED` included.
- A 2xx whose body cannot be read, or that does not confirm the write:
  - update and delete: LinkedIn answers a PARTIAL_UPDATE or DELETE `204` (read as `{}`) or with a JSON object. A body that is JSON but not an object (`null`, a scalar, an array) is `unknown`.
  - create and duplicate: a Rest.li CREATE answers `201` with no body and the key in `x-restli-id` (`readLinkedInResponse`, #236). A 2xx that names no created key, in the header or the body, is `unknown`.
- A re-sent write: a DELETE is re-sent after a 5xx (the shared policy treats DELETE as idempotent) and the answer that ends the call carries `earlierAttemptMayHaveApplied`, so a 404 or a `QUOTA_EXCEEDED` on the re-send is `unknown`.
- A failure raised locally after the tool started but before the request left (the token fetch, the local rate limiter) is `unknown`, as in Meta: the app keeps the hold, and the write was not sent.
- **Uploads are several requests.** An image is an `initializeUpload` POST then a PUT of the bytes; a video is an `initializeUpload` POST, one PUT per part, then a `finalizeUpload` POST. The first POST creates the asset upstream (a video stays `WAITING_UPLOAD`). A failure of that first request is classified like any write (`unknown` for any upstream failure while the set is empty); **every failure after it is `unknown`** whatever LinkedIn answered, and the marker keeps it so if a code is ever added, because the asset may exist (`markLaterUploadStep` marks the error, and the definitive check refuses a marked one). The byte PUTs go to `dms-uploads` URLs and their errors carry no status in LinkedIn's format, so they are `unknown` in any case. The upload is `applied` only when the whole flow answered 2xx.

## Bulk tools

`linkedin_bulk_create_entities`, `linkedin_bulk_update_entities`, `linkedin_bulk_update_status` and `linkedin_adjust_bids` state `outcome` on every `results[]` row and one batch `writeOutcome`, as in the Bulk tools section of the architecture doc: `applied` only when every row applied, `refused` (`pre_dispatch`) for a check before any request, otherwise `unknown`. A row is classified by the same rules as a single write (`linkedinRowFailureOutcome`); a row whose 2xx does not confirm it (a create that names no key) is `unknown` although its `success` stays true. `linkedin_adjust_bids` stops after a rate-limit failure and marks the remaining rows `refused`: nothing was sent for them.

## operationId

None. The only ids the repo reads from a LinkedIn answer are the `x-restli-id` header (the key of the entity a create made, which names the entity and not the operation) and the error body's own fields; `x-li-uuid` is not read anywhere. An outcome therefore carries no `operationId`.

## Retries

`LinkedInHttpClient` uses the shared `executeWithRetry` with `maxRetries: 3`. Every Rest.li write except DELETE (create, PARTIAL_UPDATE and the upload actions) is an HTTP POST, which the shared policy never re-sends (not after a 429, a timeout, a network error or a 5xx; there is no `isPlatformThrottle` hook). A DELETE is idempotent by HTTP semantics and is re-sent after a 429 or a 5xx; the re-send marks the error `earlierAttemptMayHaveApplied` and the outcome is `unknown` (tested). The byte PUTs go through `putBinary`, which does not retry.

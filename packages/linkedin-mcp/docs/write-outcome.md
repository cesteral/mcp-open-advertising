# LinkedIn write outcome (#422, #444)

The ten LinkedIn write tools declare `writeOutcomeVersion` and state what their write did on every answer of a real write (`structuredContent.writeOutcome`, and in the JSON error text of a failure). The contract, the states and the shared helpers are in [docs/architecture/write-outcome.md](../../../docs/architecture/write-outcome.md); this file is LinkedIn's part. Nothing here has been exercised against LinkedIn.

Declared: `linkedin_update_entity`, `linkedin_create_entity`, `linkedin_delete_entity`, `linkedin_duplicate_entity`, `linkedin_bulk_create_entities`, `linkedin_bulk_update_entities`, `linkedin_bulk_update_status`, `linkedin_adjust_bids`, `linkedin_upload_image` and `linkedin_upload_video`. Code: `src/services/linkedin/write-outcome.ts`. Tests: `tests/integration/write-outcome.test.ts` and `write-outcome-rollout.test.ts`, which run each tool through the real HTTP transport, the real client and the real retry policy with only `fetch` replaced.

## What is refused

- **Before any request left** (`pre_dispatch`): an input the SDK or the tool's own check refuses (a missing argument, an empty or invalid payload, a creative `status` field, a duplicate of an ad account), a declined delete or bulk confirmation, a batch the rate limiter cannot admit, and, for the uploads, a media file that cannot be downloaded or is too large. A `linkedin_duplicate_entity` whose source read fails is also a refusal: the read is a GET, and the create is the first write.
- **Upstream** (`upstream_rejection`), from one definitive set: **HTTP 429 whose body is LinkedIn's own error object with `code: "QUOTA_EXCEEDED"`**.
  - basis: the client re-sends a write after a 429 and after nothing else (it uses the shared retry policy, which re-sends a POST only on a 429, because the platform answers a throttle without running the call), and platform-facts `linkedin.rate_limit_default` records that LinkedIn throttles with `429 QUOTA_EXCEEDED`, "shape confirmed by the official linkedin-api-js-client test fixture". `linkedin-http-client.ts` keeps the body's `code` as `linkedinCode` on the error (`linkedinErrorData`), so a 429 from a proxy, or with any other code, is not in the set.
  - The evidence is the status, the code and the redacted, bounded error body.
- Nothing else is in the set. 400, 401, 403, 404, 409 and 422 answers in LinkedIn's format are `unknown`: nothing the repo cites says LinkedIn decides those before it runs any part of a request, and the client's retry logic does not treat them as "not processed". A code is added only with a citation.

## What is unknown

- No answer: a timeout or network error, a lost reply (LinkedIn applied the write and the connection dropped).
- A 5xx, a 408, a 4xx that is not LinkedIn's error object (a proxy's plain text, an HTML page), a 429 with any other body, and every 4xx outside the set above.
- A 2xx whose body cannot be read, or that does not confirm the write:
  - update and delete: LinkedIn answers a PARTIAL_UPDATE or DELETE `204` (read as `{}`) or with a JSON object. A body that is JSON but not an object (`null`, a scalar, an array) is `unknown`.
  - create and duplicate: a Rest.li CREATE answers `201` with no body and the key in `x-restli-id` (`readLinkedInResponse`, #236). A 2xx that names no created key, in the header or the body, is `unknown`.
- A re-sent write: a DELETE is re-sent after a 5xx (the shared policy treats DELETE as idempotent) and the answer that ends the call carries `earlierAttemptMayHaveApplied`, so a 404 or a `QUOTA_EXCEEDED` on the re-send is `unknown`.
- A failure raised locally after the tool started but before the request left (the token fetch, the local rate limiter) is `unknown`, as in Meta: the app keeps the hold, and the write was not sent.
- **Uploads are several requests.** An image is an `initializeUpload` POST then a PUT of the bytes; a video is an `initializeUpload` POST, one PUT per part, then a `finalizeUpload` POST. The first POST creates the asset upstream (a video stays `WAITING_UPLOAD`). A failure of that first request is classified like any write, so a `QUOTA_EXCEEDED` there is `refused`; **every failure after it is `unknown`** whatever LinkedIn answered, because the asset may exist (`markLaterUploadStep` marks the error, and the definitive check refuses a marked one). The byte PUTs go to `dms-uploads` URLs and their errors carry no status in LinkedIn's format, so they are `unknown` in any case. The upload is `applied` only when the whole flow answered 2xx.

## Bulk tools

`linkedin_bulk_create_entities`, `linkedin_bulk_update_entities`, `linkedin_bulk_update_status` and `linkedin_adjust_bids` state `outcome` on every `results[]` row and one batch `writeOutcome`, as in the Bulk tools section of the architecture doc: `applied` only when every row applied, `refused` (`pre_dispatch`) for a check before any request, otherwise `unknown`. A row is classified by the same rules as a single write (`linkedinRowFailureOutcome`); a row whose 2xx does not confirm it (a create that names no key) is `unknown` although its `success` stays true. `linkedin_adjust_bids` stops after a rate-limit failure and marks the remaining rows `refused`: nothing was sent for them.

## operationId

None. The only ids the repo reads from a LinkedIn answer are the `x-restli-id` header (the key of the entity a create made, which names the entity and not the operation) and the error body's own fields; `x-li-uuid` is not read anywhere. An outcome therefore carries no `operationId`.

## Retries

`LinkedInHttpClient` uses the shared `executeWithRetry` with `maxRetries: 3`. Every Rest.li write except DELETE (create, PARTIAL_UPDATE and the upload actions) is an HTTP POST, which the shared policy re-sends only after a 429, never after a timeout, a network error or a 5xx. A DELETE is idempotent by HTTP semantics and is re-sent after a 5xx; the re-send marks the error `earlierAttemptMayHaveApplied` and the outcome is `unknown` (tested). The byte PUTs go through `putBinary`, which does not retry. Nothing was changed in the client's retry behaviour.

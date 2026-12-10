# Amazon DSP write outcome (#422, #444)

The rules every Amazon DSP write tool follows when it states what its write did. The contract is [docs/architecture/write-outcome.md](../../../docs/architecture/write-outcome.md); this page is the Amazon DSP part of it. Declared: `amazon_dsp_update_entity`, `amazon_dsp_create_entity`, `amazon_dsp_delete_entity`, `amazon_dsp_duplicate_entity`, `amazon_dsp_bulk_create_entities`, `amazon_dsp_bulk_update_entities`, `amazon_dsp_bulk_update_status`, `amazon_dsp_adjust_bids`, `amazon_dsp_create_commitment`, `amazon_dsp_update_commitment`, `amazon_dsp_submit_report` and `amazon_dsp_upload_video`. Code: `src/services/amazon-dsp/write-outcome.ts`.

## How Amazon answers

The Unified API (`/adsApi/v1/*`) answers a write 207 `{ success: [{ index, <item> }], error: [{ index, errors[] }] }`. The services send one item per request, so the item is confirmed only by a `success` entry at index 0 (or with no index) that carries the item. A `error[]` entry, an empty `success[]` or an entry naming another index leaves the write unconfirmed. Commitments use the same shape under `commitment`. Basis: platform-facts `amazon_dsp.unified_entity_api` (unverified: no request on this surface has ever succeeded live).

## What is `refused`

Only `pre_dispatch`: a check that ran before any request to Amazon left. That covers input validation (an empty or invalid payload, an entity type that cannot be written), a mismatched `profileId`, a batch the rate limiter cannot admit, an irreversible confirmation that cannot be obtained or is declined, a media URL that could not be fetched, a source read that failed before a duplicate or a bid update (those reads send no write), and the SDK's own argument validation (stated by the backstop).

### The definitive set: none

There is **no** definitive-rejection set, so no upstream 4xx is ever `refused`. Nothing the repo cites grounds a code:

- `amazon_dsp.unified_entity_api`, the one fact that describes the write surface's answers, is `unverified`.
- The client re-sends nothing after a 429 (`isAmazonDspRetryable` is 5xx only), so its retry logic does not name any code as safe to treat as "not run".
- `amazon_dsp.rate_limit_default` (unverified) says only that the vendor specs declare a 429.
- The generic "retry after 429" policy of the shared client is not a basis on its own.

With `definitiveRejection` absent, `classifyUpstreamWriteError` reads every 4xx as `unknown`.

**Vendor docs checked for #493 (2026-12-10), still no set.** Amazon's own pages, read as raw markdown from the docs CDN linked by the portal's `llms.txt`:

- "Errors" (`reference/concepts/errors`): 401 "Request failed because user is not authenticated.", 403 "Request failed because user does not have access to a specified resource.", 429 "Request was rate-limited. Retry later."
- "Rate limiting" (`reference/concepts/rate-limiting`): a throttled request gets a 429 with a `Retry-After` header.
- The Unified DSP campaigns OpenAPI (`AmazonAdsAPIDSPCampaignsContract`): 400/401/403/404/413/429 answer a flat `{code, message}` (`TOO_MANY_REQUESTS`, `UNAUTHORIZED`, `FORBIDDEN`).

None of these says that the request was not processed or that nothing was applied. "Developer notes" says batch create and update "are non-atomic". The only all-or-nothing statement found is for the legacy `/dsp/v1/targets` endpoint, which this package does not call. A code would need a vendor statement that nothing was applied, so none is added.

## What is `unknown`

- Any upstream 4xx, in Amazon's format or not (a proxy's plain text, HTML).
- No answer (a timeout, a dropped connection), a 5xx, a 408, a 2xx whose body is not JSON, or does not parse as the expected shape.
- A 207 that carries an `error[]` entry for the item, or no success entry for it. It is not a 4xx, so it is not shown to be a rejection.
- A re-sent write: the legacy archive `PUT` is re-sent after a 5xx (idempotent), and whatever ends the call then carries `earlierAttemptMayHaveApplied`.
- A failure raised locally after the tool started but before a request left (the token fetch, the local rate limiter), as for Meta.
- A 2xx that does not confirm the write:
  - a create must name the created item with its own id (`campaignId`, `adGroupId`, ...);
  - a commitment create must name `commitmentId`; a commitment update must name the commitment that was asked to change (a different id leaves `updated: false`);
  - a report submission must name `reportId`;
  - an upload must name `assetId`;
  - the legacy order or line-item archive (`PUT /dsp/orders|lineItems/{id}`) must answer an object with `state: "ARCHIVED"`. The legacy answer shape is cited nowhere in the repo and has never been verified live, so an answer that does not echo the requested state is a failed row with outcome `unknown`.

## `amazon_dsp_upload_video` (three requests)

`POST /assets/upload`, `PUT` of the bytes to the presigned URL, `POST /assets/register`. The download of `mediaUrl` and the file-name check send nothing to Amazon, so their failure is `pre_dispatch`. Once the first request has left, every failure is `unknown`, including a failed PUT and a registration that answers 2xx without an `assetId`. `applied` needs the registration to name the asset.

## Commitments

They move money, so `applied` needs a confirmed id in Amazon's answer. A commitment write is never re-sent after a 5xx or 429 (POST).

## Bulk tools

`amazon_dsp_bulk_create_entities`, `_bulk_update_entities`, `_bulk_update_status` send one request per row, concurrently; `amazon_dsp_delete_entity` and `amazon_dsp_adjust_bids` run their rows in turn (`adjust_bids` reads each line item, then updates it). Each `results[]` row states `outcome`: `applied` when its own 207 names the item; `refused` only if its checks failed before its request; otherwise `unknown`. The batch is `applied` only when every row applied, `refused` (`pre_dispatch`) for a check before any request or a declined or unobtainable confirmation, and otherwise `unknown`, including a batch whose rows were all rejected.

## `operationId`

None from an upstream answer: no Amazon request-id header or body field is cited anywhere in the package. The `reportId` of a report submission and the `assetId` of an upload are carried when id-shaped.

## Retries

`AMAZON_DSP_RETRY_CONFIG` allows 2 retries, on 5xx only. The shared guard `isMethodSafeToResend` re-sends only GET, HEAD, OPTIONS, PUT, DELETE and PATCH after a 5xx, so a POST (every Unified write, commitments, report submission, upload registration) is never re-sent after a timeout, a 5xx or a 429. The only re-sent write is the legacy archive PUT; the shared client marks it so a later answer is `unknown`. No change to the client was needed; tests pin it.

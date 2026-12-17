# Amazon DSP write outcome (#422, #444)

The rules every Amazon DSP write tool follows when it states what its write did. The contract is [docs/architecture/write-outcome.md](../../../docs/architecture/write-outcome.md); this page is the Amazon DSP part of it. Declared: `amazon_dsp_update_entity`, `amazon_dsp_create_entity`, `amazon_dsp_delete_entity`, `amazon_dsp_duplicate_entity`, `amazon_dsp_bulk_create_entities`, `amazon_dsp_bulk_update_entities`, `amazon_dsp_bulk_update_status`, `amazon_dsp_adjust_bids`, `amazon_dsp_create_commitment`, `amazon_dsp_update_commitment`, `amazon_dsp_submit_report` and `amazon_dsp_upload_video`. Code: `src/services/amazon-dsp/write-outcome.ts`.

## How Amazon answers

The Unified API (`/adsApi/v1/*`) answers a write 207 `{ success: [{ index, <item> }], error: [{ index, errors[] }] }`. The services send one item per request, so the item is confirmed only by a `success` entry at index 0 (or with no index) that carries the item. An `error[]` entry for the item with Amazon's code is a refusal (below); an empty `success[]`, an entry naming another index, or both a success and an error entry leave the write unconfirmed. Commitments use the same shape under `commitment`. Basis: platform-facts `amazon_dsp.unified_entity_api` (the spec) and `amazon_dsp.ad_group_create_live_requirements` (live 2026-12-11: campaign and ad-group writes on this surface succeeded, and each create Amazon refused this way created nothing).

## What is `refused`

Two cases.

**A 207 item error.** The item's only entry is in `error[]` and carries Amazon's code: `upstream_envelope_rejection` evidence with `httpStatus: 207` and the first code as `platformCode`. The services send one item per request, so Amazon's note that batch create and update "are non-atomic" does not split the item. Live 2026-12-11 three ad-group creates were answered this way, and a read-back found nothing created. The exception is an entry where any code is one Amazon's `ErrorCode` table describes as a condition on its own side, not a verdict on the item: `INTERNAL_ERROR` ("an unexpected condition"), `CONFLICT` ("could not be completed due to a conflict. Please retry") and `TOO_MANY_REQUESTS` (`AMAZON_AMBIGUOUS_ITEM_ERROR_CODES`). That entry stays `unknown`. So does an entry with no code.

**`pre_dispatch`:** a check that ran before any request to Amazon left. That covers input validation (an empty or invalid payload, an entity type that cannot be written), a mismatched `profileId`, a batch the rate limiter cannot admit, an irreversible confirmation that cannot be obtained or is declined, a media URL that could not be fetched, a source read that failed before a duplicate or a bid update (those reads send no write), and the SDK's own argument validation (stated by the backstop).

### The definitive set for a 4xx: none

There is **no** definitive-rejection set, so no upstream 4xx is ever `refused` (a 207 item error, above, is a 2xx). Nothing the repo cites grounds a code:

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
- A 207 with no success or error entry for the item, with both, with an error entry that carries no code, or with an ambiguous code (above).
- A failure raised locally after the tool started but before a request left (the token fetch, the local rate limiter), as for Meta.
- A 401 on a credential that still validates, answered Forbidden as a permission denial. Its `data` carries the status as `amazonHttpStatus`, not `httpStatus`, so a consumer does not read it as a dead credential; with no `httpStatus` the write is `unknown`.
- A 2xx that does not confirm the write:
  - a create must name the created item with its own id (`campaignId`, `adGroupId`, ...);
  - a commitment create must name `commitmentId`; a commitment update must name the commitment that was asked to change (a different id leaves `updated: false`);
  - a report submission must name `reportId`;
  - an upload must name `assetId`.

## `amazon_dsp_upload_video` (three requests)

`POST /assets/upload`, `PUT` of the bytes to the presigned URL, `POST /assets/register`. The download of `mediaUrl` and the file-name check send nothing to Amazon, so their failure is `pre_dispatch`. Once the first request has left, every failure is `unknown`, including a failed PUT and a registration that answers 2xx without an `assetId`. `applied` needs the registration to name the asset.

## Commitments

They move money, so `applied` needs a confirmed id in Amazon's answer. A commitment write is never re-sent after a 5xx or 429 (POST).

## Bulk tools

`amazon_dsp_bulk_create_entities`, `_bulk_update_entities`, `_bulk_update_status` send one request per row, concurrently; `amazon_dsp_delete_entity` and `amazon_dsp_adjust_bids` run their rows in turn (`adjust_bids` reads each line item, then updates it). Each `results[]` row states `outcome`: `applied` when its own 207 names the item; `refused` if its checks failed before its request or its own 207 is an item error with an unambiguous code; otherwise `unknown`. The batch is `applied` only when every row applied, `refused` (`pre_dispatch`) for a check before any request or a declined or unobtainable confirmation, and otherwise `unknown`, including a batch whose rows were all rejected.

## `operationId`

None from an upstream answer: no Amazon request-id header or body field is cited anywhere in the package. The `reportId` of a report submission and the `assetId` of an upload are carried when id-shaped.

## Retries

`AMAZON_DSP_RETRY_CONFIG` allows 2 retries, on 5xx only. The shared guard `isMethodSafeToResend` re-sends only GET, HEAD, OPTIONS, PUT, DELETE and PATCH after a 5xx, so a POST (every Unified write, commitments, report submission, upload registration) is never re-sent after a timeout, a 5xx or a 429. Since the legacy archive `PUT` was removed, no write is re-sent. Tests pin it.

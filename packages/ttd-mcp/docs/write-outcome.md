# Write outcome in ttd-mcp

Every write tool in this package states what its write did (#422, #444): `applied`, `refused` (with `pre_dispatch` evidence), or `unknown`. The contract is `docs/architecture/write-outcome.md`. All 27 write tools declare `annotations.cesteral.writeOutcomeVersion: 1`, and none is left in `scripts/lib/write-outcome-exceptions.json`.

## Definitive rejections: a TTD 429

TTD's definitive-rejection set is one answer (#493): **an HTTP 429 answered, without a redirect, from a TTD API origin is `refused`** (`upstream_rejection` evidence). Code: `TTD_DEFINITIVE_REJECTION_STATUSES` and `isTtdDefinitiveRejection` in `src/services/ttd/write-outcome.ts`.

Basis, read 2026-12-10:

- TTD "GraphQL API rate limits" (https://open.thetradedesk.com/advertiser/docsApp/Foundations/resources/doc/GqlApiRateLimits#error), "429 error code": "When your API usage rate limit is exceeded, the response returns an HTTP 429 error code and the API blocks further execution of the request."
- The same page's FAQ: "API rate limits are enforced in the same manner for GraphQL and REST".
- "GraphQL API errors and complexity limits" (`.../doc/GqlApiErrors`): "All errors are returned with an HTTP 200 status code". The one exception is an API gateway error, where "you receive a 429 status code with a message describing the cause".

TTD documents no body for the 429, so the envelope is the status plus where the answer came from. The client follows redirects, so the request URL alone does not show who answered. The answer counts only when:

- it was not redirected (`response.redirected`, kept as `responseRedirected` on the error);
- its final URL's origin (from `response.url`, kept as `responseOrigin`; the path and query are never stored, since a signed redirect target can carry a credential there) is one of `TTD_API_ORIGINS`: `https://api.thetradedesk.com`, `https://desk.thetradedesk.com` and the sandbox `https://ext-api.sb.thetradedesk.com`.

That list is defined in one place, `src/services/ttd/write-outcome.ts`. A plain-text 429 from TTD counts.

These stay `unknown`:

- **Any other 4xx.** TTD documents no "not executed" for any other status.
- **A GraphQL error on HTTP 200, `RESOURCE_LIMIT_EXCEEDED` included.** It is not a 4xx, and GraphQL can return partial data beside it.
- **A mutation's own `userErrors` or `errors` on HTTP 200** (a bid list TTD refuses, say). TTD's "GraphQL mutations" page ("Mutation errors") and "GraphQL API errors and complexity limits" (read 2026-12-17) describe these as expected, field-specific errors such as a validation failure, but neither says the mutation applied nothing. Without that statement it is not a refusal (#493's bar). Its reason reads "Upstream answered 200 without confirming the write": every GraphQL failure the tools throw records `httpStatus: 200` (`graphqlAnswerErrorData` in `src/mcp-server/tools/utils/graphql-errors.ts`), so it is never reported as "No upstream answer" (live run 2026-12-17).
- **A redirected 429**, even one that ends on a TTD origin, and **a 429 from any origin not on the list**.
- **A 429 to a re-sent request whose earlier attempt is not shown to be refused.** The client passes `isTtdRejectedWithoutProcessing` (the same origin and redirect rule) to the retry loop as `isRejectedWithoutProcessing`. A write re-sent after a 5xx, or after a 429 that this hook does not confirm, carries `earlierAttemptMayHaveApplied`. So 429 then 429 is refused only when both are TTD's own.
- **A 429 on the creative POST of `ttd_upload_video`.** That is step 3: TTD already issued the upload URL and the bytes are stored, so `markLaterUploadStep` keeps it `unknown`. A 429 on step 1 is refused.

An audit for #493 found that every other governed TTD write sends one upstream write per dispatched region (or per bulk row). Any read after the write is caught inside the tool. So a 429 there answers the write itself.

Besides the 429, `refused` appears for a check that ran before any request: validation, capacity, a declined confirmation, the production gate on `ttd_graphql_mutation_bulk`, or an unreadable duplicate source. `platform-facts.json` still carries no TTD error-code fact. The basis is the vendor doc cited beside the set.

## What `applied` means

- REST writes: TTD answered with the entity JSON carrying its id field (`CampaignId`, `AdGroupId`, ...), and for an update the id matches the one sent. A 200 without the entity is `unknown`.
- Bid lists: the GraphQL answer has no errors and the mutation's `data` is present; a delete also needs `wasDeleted: true`.
- GraphQL mutations: HTTP 200 carries failures, so `applied` needs no top-level `errors`, a non-null `data`, and no `errors`/`userErrors` on any field.
- `ttd_graphql_mutation_bulk`: never `applied`. A submitted job has not run its mutations and cannot be cancelled; the job id is the `operationId`.
- Bulk tools state one outcome per row; the batch outcome follows from the rows.
- A read inside a write tool (`get`, `batch_get`, a pure GraphQL query) states no outcome.

## Client retry behaviour (unchanged)

`TtdHttpClient` uses the shared `executeWithRetry` (3 retries). A POST is never re-sent after a 5xx. PUT, PATCH and DELETE are re-sent after a 5xx, and the shared helper marks `earlierAttemptMayHaveApplied`, so a later failure is `unknown`. A 429 is retried only when the wait fits `maxBackoffMs` (10 s in `TTD_RETRY_CONFIG`); TTD's documented 60 s wait does not, so a bare 429 surfaces once. Network errors and timeouts are not retried.

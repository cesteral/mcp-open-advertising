# Write outcome in ttd-mcp

Every write tool in this package states what its write did (#422, #444): `applied`, `refused` (with `pre_dispatch` evidence), or `unknown`. The contract is `docs/architecture/write-outcome.md`. The 27 listed tools declare `annotations.cesteral.writeOutcomeVersion: 1`, and none is left in `scripts/lib/write-outcome-exceptions.json`.

## Definitive rejections: none

TTD has no definitive-rejection set. `platform-facts.json` carries no error-code fact, the repository cites no TTD error-format document, and the shared 429/5xx retry rule is not a basis. So every upstream 4xx is `unknown`, and `refused` appears only for a check that ran before any request (validation, capacity, a declined confirmation, the production gate on `ttd_graphql_mutation_bulk`, an unreadable duplicate source).

## What `applied` means

- REST writes: TTD answered with the entity JSON carrying its id field (`CampaignId`, `AdGroupId`, ...), and for an update the id matches the one sent. A 200 without the entity is `unknown`.
- Bid lists: the GraphQL answer has no errors and the mutation's `data` is present; a delete also needs `wasDeleted: true`.
- GraphQL mutations: HTTP 200 carries failures, so `applied` needs no top-level `errors`, a non-null `data`, and no `errors`/`userErrors` on any field.
- `ttd_graphql_mutation_bulk`: never `applied`. A submitted job has not run its mutations and cannot be cancelled; the job id is the `operationId`.
- Bulk tools state one outcome per row; the batch outcome follows from the rows.
- A read inside a write tool (`get`, `batch_get`, a pure GraphQL query) states no outcome.

## Client retry behaviour (unchanged)

`TtdHttpClient` uses the shared `executeWithRetry` (3 retries). A POST is never re-sent after a 5xx. PUT, PATCH and DELETE are re-sent after a 5xx, and the shared helper marks `earlierAttemptMayHaveApplied`, so a later failure is `unknown`. A 429 is retried only when the wait fits `maxBackoff`; TTD's documented 60 s wait does not, so a bare 429 surfaces once. Network errors and timeouts are not retried.

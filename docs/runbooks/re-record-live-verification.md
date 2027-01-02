# Runbook: re-record live verification after a hash move

Use this when a release moved a governed tool's `definitionHash` and its `live-verified` ledger entry was demoted to `declared` (`docs/verification-status.md` shows "Changed since test"). A live-verified claim is bound to the hash it ran at ([release-attestation.md](../architecture/release-attestation.md)), so the only way back is a supervised live run at the hash being shipped. Nothing in a ledger may be edited to match a new hash without that run.

## The case this was written for (2026-12-17)

Work in v1.21.1 added an optional `bid` to the entity snapshot (contract-schema 2.10.0, `@cesteral/shared` read-partner shape). The snapshot appears in every `*_get_entity` output and in the before/after of every entity write, so the hashes of the tools that carry it moved. Together with #559 (per-row changed values on dv360 bulk and bid tools), that demoted 16 tools to `declared`:

| Package      | Demoted tools                                                                                                                                                                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `gads-mcp`   | `gads_create_entity`, `gads_duplicate_entity`, `gads_get_entity`, `gads_remove_entity`, `gads_update_entity`                                                                                                                                     |
| `dv360-mcp`  | `dv360_adjust_line_item_bids`, `dv360_bulk_update_entities`, `dv360_bulk_update_status`, `dv360_create_entity`, `dv360_delete_entity`, `dv360_duplicate_entity`, `dv360_get_entity`, `dv360_manage_custom_bidding_script`, `dv360_update_entity` |
| `tiktok-mcp` | `tiktok_get_entity`, `tiktok_update_entity`                                                                                                                                                                                                      |

The governance gateway offers a connector's budget write only when it ships `live-verified` (`moneyWriteNotLiveVerified`), so the three `*_update_entity` tools are the ones that gate live writes. Re-run them first; the rest restore coverage of tools that were already verified.

Removing the new `bid` field does **not** bring the old hashes back for `update_entity` (checked: only the three `*_get_entity` tools return to their verified hash), so there is no shortcut around the live run.

## Before you start

- Work on the test account or advertiser each run used before. Writes go only to objects you create for the run, kept paused, disabled or draft, with flights in the future. Delete or archive them afterwards.
- Run each write as a dry run first where the tool has one.
- Use the stdio credentials in [ENV-VARIABLES-GUIDE.md](../guides/ENV-VARIABLES-GUIDE.md) (gads: OAuth user credentials; dv360: your own OAuth login or service account; tiktok: advertiser id plus access token).
- Build the checkout you intend to release, then confirm the hash you are about to test:

```bash
pnpm install --frozen-lockfile && pnpm run build
node scripts/generate/generate-manifests.mjs
node -e 'for (const p of ["gads","dv360","tiktok"]) { const m = require(`./packages/${p}-mcp/dist/cesteral-manifest.json`); for (const e of m.tools) if (e.toolName.endsWith("_update_entity")) console.log(e.toolName, e.definitionHash, e.verification.status) }'
```

The hash printed here must be the hash in the release. If a later merge moves it, the run no longer counts.

## What to exercise per tool

Keep each evidence line to what ran. Use "the test account" or "the test advertiser", never IDs or names.

- **`gads_update_entity`**: rename a campaign created for the run; change a campaign budget amount (for example 10 to 12 in major units). Check the before and after snapshots and a read-back.
- **`dv360_update_entity`**: update a line item or insertion order created for the run (a name and a budget or bid field). Check the dry run's previous values, the write, and a read-back. Record any kind you did not run.
- **`tiktok_update_entity`**: campaign rename and budget; ad group schedule and budget. Say plainly that ads were not updated if that is still true. The tool also sends an Upgraded Smart+ campaign's or ad group's change to TikTok's `/smart_plus/` endpoints: run a status and a budget change on one of each, or leave the tool `declared` with a note.
- **The other demoted tools**: run what the earlier ledger evidence describes for that tool (the old evidence text is in the ledger and in git history). A path you do not run is recorded as such, not left out; a tool whose run leaves a path unexercised stays `declared` with a `testedAt` and a note.

## Record the result

For each tool that passed, edit `packages/<pkg>/verification.json`:

```json
"gads_update_entity": {
  "status": "live-verified",
  "verifiedDefinitionHash": "<the 64-character hash printed above>",
  "verifiedAt": "<run date>",
  "evidence": "On the test account, at this hash: <what ran, what read back, what was not run>."
}
```

Then regenerate and check:

```bash
pnpm run sync:verification-status
node scripts/generate/generate-manifests.mjs   # the package line should show 0 DEMOTED for the tools you recorded
pnpm run test:scripts
```

Open a PR with the ledger and `docs/verification-status.md` only. Do not change tool definitions in it: a definition change after the run moves the hash again.

## After the PR merges

1. Cut a release from the merged commit (the owner's call: tag `v*`). The release publishes the manifests with the new verification blocks.
2. In the governance repo, follow `docs/ops/fleet-rebake-runbook.md`: bump the pins, `pnpm generate:blessed-hashes`, `pnpm check:blessed-hashes`.
3. Revert the test expectations the v1.21.1 re-bake changed (`live-write-gate.integration.test.ts`, `shipped-fleet-gate.test.ts`, `connector-gateway-invocation.test.ts`: the `unverified` flag and the `declared` status) for the tools that are live-verified again.
4. Live writes stay off until the owner switches them on.

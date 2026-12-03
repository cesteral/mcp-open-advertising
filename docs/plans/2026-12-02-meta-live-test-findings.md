# meta-mcp Live Test Findings (2026-12-02)

> **Status:** Point-in-time report (2026-12-02). `packages/meta-mcp/verification.json` cites it as the evidence for its `live-verified` entries. Written on 2026-12-03 from the session's recorded tool results, the worktree's checkout history, PRs #429, #432 and #433, and the owner's notes; the owner should confirm it.

Every meta-mcp tool was run by a supervised Claude Code session against the live Graph API, except three paths that the test account could not run (see [Not run](#not-run)). The server ran from source (`tsx packages/meta-mcp/src/index.ts`) in a worktree. The defects found were fixed in [#429](https://github.com/cesteral/mcp-open-advertising/pull/429) (merge `32d66424`) and [#433](https://github.com/cesteral/mcp-open-advertising/pull/433) (merge `7426c465`). The confirmation-form change from the same run is [#432](https://github.com/cesteral/mcp-open-advertising/pull/432) (merge `63bae640`). All three shipped in v1.15.0 (`1b49ea57`).

**Accounts.** Every write went to the Meta TEST ad account `act_1738112704271503`. Everything was created `PAUSED`, writes were dry-run first, and only objects created in the test were updated or deleted. The read tools also ran, read-only, against real client accounts. Those accounts are not named here.

**Times** are UTC, from the session's tool results.

## Definition hashes

The ledger binds each status to the `definitionHash` it was verified against, so the question for each tool is whether the definition the session served is the one v1.15.0 ships.

- The worktree was at `af1b6e26` (main, 16:39) from 18:53 until the #429 fix commits at 20:07, with those fixes uncommitted during the run. Writes after 20:37 ran on the #432 branch (from `32d66424`). The image upload retest ran on the #433 branch (from `63bae640`).
- In `scripts/lib/tool-definition-hashes.snapshot.json`, no governed meta tool's hash changes between `af1b6e26` and v1.15.0. The only governed change on 2026-12-02 was `meta_update_entity` in #424 (`cd206b35`, merged 16:18), and `af1b6e26` already contains it. The session's update results carry `writeOutcome` version 1, which #424 added, so they came from the post-#424 definition.
- The hash changes from #429 (`meta_search_targeting`) and #431 (`meta_get_available_metrics`) are to ungoverned tools. Ungoverned tools have no manifest entry, so they are not in the ledger.
- `pnpm run generate:manifests` at v1.15.0 gives the same hashes as the snapshot.

**What a hash does not cover.** It covers the definition, not the implementation. Changes after the run that did not move a governed hash:

- The Graph v27.0 move (#431, merged 20:41). The campaign and ad set writes ran on v26.0, before it.
- The confirmation form (#432).
- The image upload fix (#433). The passing image upload ran with that fix.

## Governed tools

| Tool                          | Result                                                                                                                                                                                                               | Ledger          |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `meta_get_entity`             | Read campaign, ad set, ad and creative on client accounts (16:16, 19:08), and each test object after its write (19:46 to 20:15)                                                                                      | `live-verified` |
| `meta_submit_report`          | Submitted async insights runs, then `meta_check_report_status` polled them to `Job Completed` and `meta_download_report` returned rows (16:16, 16:21, 19:07, 19:23). Dry run also returned a symbolic result (19:07) | `live-verified` |
| `meta_create_entity`          | Campaign `52600089752844` (19:45) and ad set `52600091462044` (19:56) created. Creative `954785820904236` created (20:15) after the dry-run fix in #429. **Ad and custom audience creation failed (see below)**      | `declared`      |
| `meta_update_entity`          | Campaign renamed (19:56). Ad set `daily_budget`, `bid_strategy` and `bid_amount` changed (19:56). Campaign `daily_budget` changed (20:04). Each returned before and after snapshots                                  | `live-verified` |
| `meta_adjust_bids`            | Bid on ad set `52600091462044` 500 to 600 (19:59), after two attempts declined by the confirmation form (#432). Second ad set changed on the #432 branch (21:02)                                                     | `live-verified` |
| `meta_duplicate_entity`       | Campaign `52600089752844` duplicated `PAUSED` as `52600092147244` (20:02)                                                                                                                                            | `live-verified` |
| `meta_bulk_create_entities`   | Two campaigns created, `52600092179044` and `52600092178644` (20:02)                                                                                                                                                 | `live-verified` |
| `meta_bulk_update_entities`   | Both bulk campaigns renamed (20:03)                                                                                                                                                                                  | `live-verified` |
| `meta_bulk_update_status`     | Both bulk campaigns set `PAUSED` (20:03)                                                                                                                                                                             | `live-verified` |
| `meta_manage_budget_schedule` | `list` returned empty, `create` returned schedule `29224308920583815`, and a second `list` returned it (20:03 to 20:04)                                                                                              | `live-verified` |
| `meta_delete_entity`          | Deleted the duplicate and both bulk campaigns (20:05), then the ad set, campaign and creative (20:21), then the #432 branch's ad set and campaign (21:02 to 21:03)                                                   | `live-verified` |
| `meta_upload_video`           | Video uploaded, `status: "ready"` (21:35)                                                                                                                                                                            | `live-verified` |
| `meta_upload_image`           | Refused before the fix (`FileTypeNotSupported`, then `Invalid image format`, 21:35 to 21:36). With the #433 base64 fix it returned an image hash (21:44)                                                             | `live-verified` |
| `meta_attach_creative`        | Not run                                                                                                                                                                                                              | `declared`      |

Each write tool's `dry_run` was also run at least once and returned `wouldSucceed: true`; not every individual call was dry-run first. The entity types run were campaign, ad set and creative. Bulk, duplicate and budget-schedule were run on campaigns only.

## Not run

| Path                                     | Why                                                                                                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `meta_create_entity`, `entityType: "ad"` | Its dry run passed. The real call was refused with Graph subcode 1359188, "No payment method": the TEST account has none, and adding one could lead to real charges |
| `meta_create_entity`, `customAudience`   | Its dry run passed. The real call was refused with "Permissions error" because the custom audience terms are not accepted on the account                            |
| `meta_attach_creative`                   | Needs an ad, which needs a payment method                                                                                                                           |

Because two of `meta_create_entity`'s entity types never ran, the tool stays `declared`, although its campaign, ad set and creative paths passed.

## Ungoverned tools

These tools have no `cesteral` annotation, so they have no manifest entry or ledger status. They are recorded here for a future run:

- `meta_list_ad_accounts`, `meta_list_entities`, `meta_get_insights`, `meta_get_insights_breakdowns`, `meta_get_available_metrics`, `meta_get_delivery_estimate`, `meta_get_pacing_status`, `meta_get_ad_preview`, `meta_get_targeting_options`, `meta_search_targeting`, `meta_check_report_status`, `meta_download_report`, `meta_validate_entity` and `meta_search_tools` were all run.
- `meta_search_targeting` failed for `adinterestsuggestion` and `adinterestvalid` and was fixed in #429.
- Open, not changed: `meta_get_targeting_options` returns about 200k characters, and a computed ROAS is `0` when there is no conversion value.

## Fixes

- [#429](https://github.com/cesteral/mcp-open-advertising/pull/429):
  - `meta_search_targeting` interest lookups now send JSON arrays.
  - Search types Graph refused are removed.
  - `meta_download_report` no longer points to an offset.
  - Level id and name are in the default insight fields.
  - An epoch `start_time` is `null` in snapshots.
  - The create dry run reports `accountId`.
  - Creative and custom audience dry runs no longer fail.
  - Graph error messages include `error_user_title` and `error_user_msg`.
- [#432](https://github.com/cesteral/mcp-open-advertising/pull/432): a reversible write is confirmed with Accept alone. An irreversible one needs the box ticked, and the instruction is on the first line.
- [#433](https://github.com/cesteral/mcp-open-advertising/pull/433): `meta_upload_image` sends `bytes` as base64 in a form-encoded POST.

## Cleanup

All test campaigns, ad sets and the creative were deleted on 2026-12-02. The uploaded test image and video remain in the TEST media library.

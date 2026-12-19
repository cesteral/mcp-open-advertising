# Idempotency-key support per connector

`acceptsIdempotencyKey: true` on a write tool's `cesteral` annotation is a promise that **the ad platform itself** applies a write at most once for a given caller-supplied key, so that a governance layer may safely resend a write whose answer was lost. Without it the caller must never resend: a lost answer is an unknown outcome and a person resolves it.

A connector cannot make a platform deduplicate. Declaring the field is correct only when all of these hold, and each needs a vendor source cited next to the declaration:

1. The platform documents a request key (header or field) with at-most-once semantics for that operation.
2. The connector sends the key it receives (the `Idempotency-Key` header on `tools/call`) to the platform on that operation.
3. A wire-request test asserts that the key reaches the platform request.
4. The declaration moves the tool's `definitionHash`, so `pnpm sync:tool-definition-hashes` is rerun.

## Status

No connector declares the field. Per platform, the state of condition 1:

| Package          | Documented request key with at-most-once semantics                                                  | Declared |
| ---------------- | --------------------------------------------------------------------------------------------------- | -------- |
| `dv360-mcp`      | none found; not verified against the current reference                                              | no       |
| `gads-mcp`       | none found (a mutate offers `validate_only` and `partial_failure`, not a request key); not verified | no       |
| `meta-mcp`       | none found; not verified                                                                            | no       |
| `ttd-mcp`        | none found; not verified                                                                            | no       |
| `linkedin-mcp`   | none found; not verified                                                                            | no       |
| `tiktok-mcp`     | none found; not verified                                                                            | no       |
| `cm360-mcp`      | none found; not verified                                                                            | no       |
| `sa360-mcp`      | none found; not verified                                                                            | no       |
| `pinterest-mcp`  | none found; not verified                                                                            | no       |
| `snapchat-mcp`   | none found; not verified                                                                            | no       |
| `amazon-dsp-mcp` | none found; not verified                                                                            | no       |
| `msads-mcp`      | none found; not verified                                                                            | no       |
| `dbm-mcp`        | read-only, no write tools                                                                           | n/a      |

"None found" means an informal search of vendor documentation turned up no such key. It is not a verified negative: before a package is marked "none" for good, someone reads that vendor's current reference for each write operation and records the page here.

## What to do until a vendor documents a key

Keep the field false. A lost answer then settles as an unknown outcome and is never resent. For a create, a platform-side duplicate signal (for example a "resource already exists" error) is a reconciliation aid for the person resolving the outcome, not a license to resend.

Add a row's source link and flip the declaration in the same change as its wire test.

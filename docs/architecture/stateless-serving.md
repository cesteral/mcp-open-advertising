# Stateless Serving (MCP 2026-07-28)

One `/mcp` endpoint serves two protocol eras (#243, tracker #241). The code is in the shared transport factory (`createMcpHttpTransport`), so no server package carries any of it.

## Routing

`POST /mcp` is classified with the SDK's own `isLegacyRequest(request)`:

- **Modern (2026-07-28)**: the request carries the per-request `_meta` envelope (`io.modelcontextprotocol/protocolVersion`, client info and capabilities), or names a non-2025 version in `MCP-Protocol-Version`. Served by the SDK's `createMcpHandler(factory, { legacy: "reject" })`: one `McpServer` per request, no `initialize`, no `Mcp-Session-Id`. The handler's validation ladder owns `server/discover`, `UnsupportedProtocolVersionError` (`-32022`) and `HeaderMismatch` (`-32020`) as JSON-RPC bodies with HTTP 400.
- **Legacy (2025-03-26 … 2025-11-25)**: everything else (`initialize`, claim-less POSTs, session `GET`/`DELETE`). Unchanged sessionful path.

Chosen over `legacy: "stateless"`: the 2025 path keeps its session store, credential-fingerprint binding, 404-for-unknown-session (#373), revalidation age (#374), and `DELETE /mcp` byte for byte, so no 2025 client sees any change. Legacy-stateless would drop `initialize`-time state that existing clients rely on (and answers GET/DELETE with 405).

## Who is the caller: the principal key

The modern era has no session, so the services holding an authenticated upstream client are keyed on the **credential**:

`principalSessionKey(fingerprint) = "principal-" + sha256("cesteral-principal-v1:" + fingerprint)[0..32]`

Because the fingerprint is the whole key, and between full verifications (the five-minute revalidation age) the only check a known principal gets, **a fingerprint must cover every secret the caller presents**, never only a public id. Google credentials hash the private key or client secret and refresh token; the bearer servers' app-credential flows use `fingerprintAppCredentials` (app id, app secret, user grant, account). An id-only fingerprint let any caller with the app id ride the last-authenticated user's services.

(`none` mode, no fingerprint, maps to `principal-anonymous`.) The key never crosses the wire and can never equal a legacy session id (those are exactly 64 hex chars; `isValidSessionId` rejects it). It is passed wherever a `sessionId` was passed: `createSessionForAuth`, `createMcpServer(logger, key, bucket)`, the per-server `SessionServiceStore`. So per-session service stores, `resolveSessionServices`, the auth-context resolver and the `onDelete` hooks work unchanged, with principal semantics.

Per modern request, in order (`serveModern`):

1. **Authenticate.** `getCredentialFingerprint` (cheap) or `verify`. Failure: HTTP 401 with a JSON-RPC error body and the same `WWW-Authenticate` challenge as the 2025 path; a missing or malformed connection setting (`authSettingError`, #445) is HTTP 400 with `-32600` and no challenge. Runs before the SDK ladder, so an unauthenticated caller learns nothing, not even a version error.
2. **Ensure services for the key.** Held: `validateSessionReuse` re-applies the shared five-minute non-sliding revalidation age (#374), then touch. Not held: capacity check (503), `verify`, `createSessionForAuth`, `setAuthContext`, single-flight per key so concurrent first requests build once.
3. **Build the per-request server** and run the scope check (#246, same rule, JSON-RPC 403 body).
4. **Hand it to `modernHandler.fetch`** through an `AsyncLocalStorage` slot read by the handler's factory.

DNS-rebinding Host/Origin checks stay in the `/mcp` middleware, ahead of all of this.

## What happens to the session machinery

| Mechanism                      | Modern path                                                                                                                                    |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Session store                  | Reused as a **principal store**: one entry per credential fingerprint. Same cap (503 when full).                                               |
| Idle sweep                     | Applies to principal entries (`trackSession`/`touchSession`), same timeout. A swept principal is rebuilt by its next request; nothing breaks.  |
| Fingerprint rebinding          | Cannot occur: the key is derived from the fingerprint.                                                                                         |
| 404 for unknown session (#373) | Legacy only. A modern request has no id to be unknown.                                                                                         |
| Revalidation age (#374)        | Applied to the principal entry.                                                                                                                |
| `Mcp-Session-Id` header        | Never read, never minted on the modern path.                                                                                                   |
| `DELETE /mcp`, `GET /mcp`      | Legacy / 405, unchanged.                                                                                                                       |
| Hosted deploys                 | Unchanged: `max_instances = 1` (#386), `enforce` still needs the distributed jti store. Principal entries are per instance, rebuilt on demand. |

## Cross-call state inventory

Tools that depend on state surviving between calls:

- **`*_download_report` with `storeRawCsv: true`** (ttd, amazon-dsp, msads, pinterest, snapchat, tiktok): the result is a `report-csv://{prefix}/{uuid}` URI whose read is authorized by the entry's owner key. On the 2025 path that is the transport's `extra.sessionId`; the modern transport has none, so `registerReportCsvResource` now takes `ownerKey` (the key the server instance was built for) as the fallback. Another principal gets "not found, not forbidden" (test: `report-csv-resource-wire.test.ts`). The id is already server-minted, but it is a bearer-ish capability with ownership held in an in-memory store: on a multi-instance deploy the read depends on the GCS mirror, and the ownership check on the principal key.
- **Spill objects** `{server}/{key}/…`: the key is now the principal key on the modern path. The idle sweep's `onDelete` hook still deletes them; the 24h GCS lifecycle rule is the real control.
- Everything else (`SessionServiceStore` services, auth context) is cache of an authenticated client, rebuildable from the credential, not cross-call state a client could observe.

No tool takes a session-scoped argument today, so no new handle had to be minted for this slice.

## Stdio

Stdio is served by `serveStdioServer` (`@cesteral/shared`, `utils/transport/stdio-server.ts`), called by `bootstrapMcpServer`: the SDK's `serveStdio` picks the era from the opening message (`server/discover` → 2026-07-28, `initialize` → 2025) and pins one instance for the connection. No server has its own stdio code. The env-credential session (`setupStdioSession`, session id `stdio`) is built once before serving; every instance the factory makes (a `server/discover` probe is discarded on fallback) resolves it from the session store. Test: `packages/shared/tests/utils/stdio-server.test.ts` (linked in-memory transport, raw JSON-RPC).

## Per-era capabilities: no MCP Logging on 2026-07-28

2026-07-28 deprecates MCP Logging (SEP-2577: it still works, new implementations should not add it). The fleet declares and sends it on the 2025 era only (#241 item 6):

- **Era detection.** The SDK builds one server instance per era and pins it: `createMcpHandler` and `serveStdio` hand their factory `ctx.era` (`modern` / `legacy`). A server's `createMcpServer(logger, sessionId, gcsBucket)` takes no era, so the transport that knows it runs the factory inside `runInServingEra(era, …)` (`utils/mcp/serving-era.ts`, an `AsyncLocalStorage`): `serveModern` with `"modern"`, `serveStdioServer` with the negotiated `ctx.era`. `createPlatformMcpServer` reads `currentServingEra()` (or an explicit `era` option). Outside any scope the era is `legacy`, so the sessionful 2025 path and every direct caller (tooling, tests) are unchanged.
- **Capability.** A modern instance declares no `logging` capability (`server/discover` lists none); a 2025-era instance still declares `logging: {}` at `initialize`.
- **Notifications.** The tool wrapper sends no `notifications/message` for a request that carries the `_meta` envelope, even one with `io.modelcontextprotocol/logLevel`. Without the capability the SDK's `mcpReq.log` is a no-op too, so either half alone suppresses it. The same start / success / failure events still go to Pino, the OTel tool span and the InteractionLogger on both eras.
- **2025 era.** Byte for byte unchanged: the start / success / failure messages, `logging/setLevel` and the request-scoped routing (`related-request-wire.test.ts`).

Tests: `modern-log-level-wire.test.ts` (no messages on a modern call at any `logLevel`; a modern `createPlatformMcpServer` instance advertises no `logging`), `modern-stateless-transport.test.ts` and `stdio-server.test.ts` (each transport builds in the right era), `platform-server-factory.test.ts`. No tool's `definitionHash` and nothing on the server card moves: the card's `capabilities` block never listed logging.

## Rejections made before routing

The DNS-rebinding 403 and the body-limit 413 happen before the request is classified. On a 2026-07-28 POST they are JSON-RPC error bodies (`-32005` / `-32600`, `rejectBeforeRouting` in the transport factory); a 2025-era request keeps its plain `{ error }` body. The 403 classifies with the SDK's `isLegacyRequest`; the 413 cannot (its body is over the limit and partly read), so it goes by headers: `Mcp-Method` present, or an `MCP-Protocol-Version` the 2025 path does not accept.

## Standard headers before work (#248)

On the modern path the transport reads `Mcp-Method` / `Mcp-Name` after authenticating and before building any upstream client or server (`utils/transport/standard-headers.ts`). A present header that contradicts the body is answered `-32020` (JSON-RPC body, HTTP 400) at once, and its method/name go into the request log fields. Missing headers, Base64 sentinels and batches are left to the SDK handler, which owns the full SEP-2243 rules, so this check is only ever earlier, never looser. An unauthenticated caller still gets 401 first. Per-method rate limiting on these headers is not done: the limiter guards upstream platform quotas keyed by the platform call, not by MCP method.

## Decided, not done

- **`subscriptions/listen` over HTTP**: no server emits `list_changed` or resource-updated notifications, so there is nothing to subscribe to. Stdio gets the SDK's entry-level routing for free. Revisit if a server ever emits notifications.
- **Elicitation reading `ctx.mcpReq.envelope`** is done in #244 (see [confirmation-mrtr.md](confirmation-mrtr.md)).

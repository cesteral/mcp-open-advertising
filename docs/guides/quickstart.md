# Quickstart: Self-Host a Flagship Connector

Get a flagship MCP server running locally and connected to your AI tool.

Use this guide when you want direct platform access and infrastructure you
control. If you already know the workflow needs approvals, credential brokering,
auditability, or cross-platform coordination, skip to **Cesteral Intelligence**
instead of self-hosting first.

## Pick a path by credential time-cost

Choose based on how much credential setup you can do in this session. The
build, configure, and run steps are the same in every path -- only the
credential acquisition is different.

| Path                         | Credential time                                                         | When to pick it                                                  |
| ---------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------- |
| **Meta Ads** _(recommended)_ | ~2 min _if_ you have Graph API Explorer access + ad-account permissions | Fastest evaluation. Token from Graph API Explorer.               |
| **DV360**                    | ~15 min                                                                 | You already have a GCP project and can create a service account. |
| **Google Ads**               | ~30 min for test accounts; days for production access                   | Your Google Cloud project has Google Ads API access.             |

If you don't have any of these credentials yet and just want to see the server
work, jump to [No-credential evaluation](#no-credential-evaluation).

## Prerequisites

- Node.js 26+
- pnpm 10.34.5, the repo's `packageManager` -- Node 26 no longer bundles corepack, so `npm install -g pnpm@10.34.5` (or prefix commands with `npx -y pnpm@10.34.5`)
- An ad platform account with API access for one of the paths above

---

## Path A: Meta Ads (recommended)

### 1. Get a Meta Marketing API token (~2 min)

1. Open [Graph API Explorer](https://developers.facebook.com/tools/explorer/).
2. Pick your app and click **Generate Access Token**.
3. Grant **only `ads_read`** for the read-only evaluation prompts in step 6.
   Add `ads_management` and `business_management` later only if you want to
   try write workflows (campaign creation, edits, bulk updates).
4. Copy the token. It expires in ~1 hour by default -- for longer-lived
   evaluation, exchange it for a long-lived token via the
   [Access Token Tool](https://developers.facebook.com/tools/accesstoken/).

If your Meta app does not yet have ads permissions or your user does not have
access to a usable ad account, the token will fail at first call. In that case,
fall back to [No-credential evaluation](#no-credential-evaluation).

### 2. Clone, install, build

```bash
git clone https://github.com/cesteral/mcp-open-advertising.git
cd mcp-open-advertising
pnpm install
pnpm --filter "@cesteral/meta-mcp..." build   # the server and the packages it depends on
```

### 3. Configure

A server reads `.env` from the directory it runs in, which is its package
directory ([details](ENV-VARIABLES-GUIDE.md#how-env-is-loaded)):

```bash
cp packages/meta-mcp/.env.example packages/meta-mcp/.env
```

Set these in `packages/meta-mcp/.env`:

| Variable            | Value                                                                      |
| ------------------- | -------------------------------------------------------------------------- |
| `META_ACCESS_TOKEN` | The token from Graph API Explorer                                          |
| `MCP_AUTH_MODE`     | `none`, so the server uses this token instead of expecting one per request |

`none` means anyone who can reach the port can use your token, so keep the
server on its default loopback address.

### 4. Start the server

```bash
./scripts/dev-server.sh meta-mcp
```

Server starts on `http://localhost:3005`.

### 5. Connect your client

For Claude Code:

```bash
claude mcp add --transport http meta-ads http://localhost:3005/mcp
```

For Codex and other clients, and for running the server over stdio with no
clone at all, see [Connect your AI client](connect-clients.md).

### 6. Try it

Ask Claude:

- "List my Meta ad accounts."
- "Show me campaign insights for the last 7 days."

---

## Path B: DV360 (~15 min credential setup)

### 1. Create a GCP service account with DV360 access

1. In your GCP project, create a service account.
2. Grant it the DV360 user role on your DV360 partner/advertiser.
3. Download a JSON key.

[DV360 service account setup details](../../packages/dv360-mcp/README.md).

### 2. Clone, install, build

```bash
git clone https://github.com/cesteral/mcp-open-advertising.git
cd mcp-open-advertising
pnpm install
pnpm --filter "@cesteral/dv360-mcp..." build   # the server and the packages it depends on
```

### 3. Configure

```bash
cp packages/dv360-mcp/.env.example packages/dv360-mcp/.env
```

Set these in `packages/dv360-mcp/.env`:

| Variable                     | Value                                |
| ---------------------------- | ------------------------------------ |
| `DV360_SERVICE_ACCOUNT_FILE` | Path to the service account JSON key |
| `MCP_AUTH_MODE`              | `none`, as in Path A                 |

(`DV360_SERVICE_ACCOUNT_JSON`, the base64-encoded key, works instead of the file path.)

To use your own DV360 login instead of a service account, set `DV360_CLIENT_ID`, `DV360_CLIENT_SECRET` and `DV360_REFRESH_TOKEN` (and no service account); see [OAuth user login setup](../../packages/dv360-mcp/docs/OAUTH_USER_SETUP.md).

### 4. Start and connect

```bash
./scripts/dev-server.sh dv360-mcp   # http://localhost:3002
```

Connect it as in Path A, with port `3002` and a name like `dv360`.

---

## Path C: Google Ads (minutes for test accounts, days for production)

Google Ads needs no developer token: Google sunset them on 2026-09-09. API
access belongs to the Google Cloud project that owns your OAuth2 client
([access levels](https://developers.google.com/google-ads/api/docs/api-policy/access-levels)).
A project that enables the Google Ads API gets Test access, which reaches test
accounts only; production accounts need Explorer, Basic or Standard access,
which you apply for on the
[Google Ads API overview](https://console.cloud.google.com/google/ads-apis/overview)
page in the Cloud Console and which can take days. The credentials themselves
(OAuth2 client + refresh token) take 15-30 min.

### 1. Collect credentials

See the [secret collection sheet](secret-collection-sheet.md) for where each
value comes from. You need:

| Variable                 | Description                              |
| ------------------------ | ---------------------------------------- |
| `GADS_CLIENT_ID`         | OAuth2 client ID                         |
| `GADS_CLIENT_SECRET`     | OAuth2 client secret                     |
| `GADS_REFRESH_TOKEN`     | OAuth2 refresh token                     |
| `GADS_LOGIN_CUSTOMER_ID` | Manager account ID (optional, no dashes) |

### 2. Clone, install, build

```bash
git clone https://github.com/cesteral/mcp-open-advertising.git
cd mcp-open-advertising
pnpm install
pnpm --filter "@cesteral/gads-mcp..." build   # the server and the packages it depends on
```

### 3. Configure and run

```bash
cp packages/gads-mcp/.env.example packages/gads-mcp/.env
# fill in the GADS_* variables and set MCP_AUTH_MODE=none, as in Path A
./scripts/dev-server.sh gads-mcp   # http://localhost:3004
```

Connect it as in Path A, with port `3004` and a name like `google-ads`.

---

## No-credential evaluation

You can verify the server boots, exposes its tool list, and speaks MCP without
any platform credentials. This proves protocol conformance, not that the
connector returns real data -- platform tool calls will still fail at runtime
without credentials.

```bash
git clone https://github.com/cesteral/mcp-open-advertising.git
cd mcp-open-advertising
pnpm install
pnpm --filter "@cesteral/meta-mcp..." build   # the server and the packages it depends on
MCP_AUTH_MODE=none ./scripts/dev-server.sh meta-mcp
```

Then:

```bash
# Health check
curl http://localhost:3005/health

# List the 28 Meta MCP tools
curl -X POST http://localhost:3005/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc": "2.0", "method": "tools/list", "id": 1}'

# Discovery metadata: the SEP-2127 Server Card, and the fuller Cesteral card
curl http://localhost:3005/mcp/server-card
curl http://localhost:3005/.well-known/mcp/server-card.json
```

To see real tool calls succeed, follow Path A with a token from Graph API
Explorer -- it is the fastest credential to get.

---

## Verify any running server

```bash
# Health check
curl http://localhost:<port>/health

# List available MCP tools
curl -X POST http://localhost:<port>/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc": "2.0", "method": "tools/list", "id": 1}'
```

Ports: Meta `3005`, DV360 `3002`, Google Ads `3004`.

---

## Need Governed Team Execution Instead?

[Compare OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=quickstart&utm_campaign=skip-setup) -- see when self-hosting is enough and when a governed control plane is the better fit.

[Book a workflow demo](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Cesteral%20MCP%20Servers) if you want to walk through a real ad-platform workflow with your own team context.

## Next steps

- [Full deployment guide](deployment-instructions.md) for production self-hosting
- [Environment variables reference](ENV-VARIABLES-GUIDE.md) for all configuration options
- [Compare OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=quickstart&utm_campaign=next-steps)

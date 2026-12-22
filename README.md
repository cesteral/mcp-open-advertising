# Cesteral MCP Servers

Self-hostable MCP connectors for major advertising platforms.

Use this repo when you want transparent platform integrations, local experimentation,
and infrastructure you control. Use **Cesteral Intelligence** when your team needs
approvals before spend commits, credential brokering, auditability, and
cross-platform execution from one governed environment.

[**Try Meta Ads MCP locally (~10 min)**](docs/guides/quickstart.md#path-a-meta-ads-recommended) | [**Compare OSS vs Cesteral Intelligence**](https://cesteral.com/compare?utm_source=github&utm_medium=readme&utm_campaign=hero) | [**Book a workflow demo**](mailto:sales@cesteral.com?subject=Workflow%20demo%20-%20Cesteral%20MCP%20Servers)

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-2026--07--28-green)](https://modelcontextprotocol.io/)

<p align="center">
  <img src="docs/logos/dv360.svg" width="32" height="32" alt="DV360" title="DV360">&nbsp;&nbsp;
  <img src="docs/logos/google-ad-manager.svg" width="32" height="32" alt="Google Ads" title="Google Ads">&nbsp;&nbsp;
  <img src="docs/logos/thetradedesk.svg" width="32" height="32" alt="The Trade Desk" title="The Trade Desk">&nbsp;&nbsp;
  <img src="docs/logos/meta.svg" width="32" height="32" alt="Meta" title="Meta Ads">&nbsp;&nbsp;
  <img src="docs/logos/linkedin.svg" width="32" height="32" alt="LinkedIn" title="LinkedIn Ads">&nbsp;&nbsp;
  <img src="docs/logos/tiktok.svg" width="32" height="32" alt="TikTok" title="TikTok Ads">&nbsp;&nbsp;
  <img src="docs/logos/campaign-manager.svg" width="32" height="32" alt="CM360" title="Campaign Manager 360">&nbsp;&nbsp;
  <img src="docs/logos/search-ads-360.svg" width="32" height="32" alt="SA360" title="Search Ads 360">&nbsp;&nbsp;
  <img src="docs/logos/pinterest.svg" width="32" height="32" alt="Pinterest" title="Pinterest Ads">&nbsp;&nbsp;
  <img src="docs/logos/snapchat.svg" width="32" height="32" alt="Snapchat" title="Snapchat Ads">&nbsp;&nbsp;
  <img src="docs/logos/amazon.svg" width="32" height="32" alt="Amazon DSP" title="Amazon DSP">&nbsp;&nbsp;
  <img src="docs/logos/microsoft-bing.svg" width="32" height="32" alt="Microsoft Ads" title="Microsoft Ads (Bing)">
</p>

---

## Two Ways to Use This

This repo is an **open connector layer**, not the full product.

- **Self-host a connector** for transparency and direct control of your
  credentials, infrastructure, and platform access.
- **Use Cesteral Intelligence** when the workflow needs governed writes, team
  approvals, credential brokering, auditability, and cross-platform
  coordination — see [when you need it](#when-you-need-cesteral-intelligence) below.

---

## Flagship Connectors

### <img src="docs/logos/google-ad-manager.svg" width="20" height="20" alt="Google Ads"> Google Ads MCP

Campaign writes, GAQL reporting, bid adjustments, previews, and validation via
Google Ads REST API v26.

[Package docs](packages/gads-mcp) | [Use with Cesteral Intelligence](https://cesteral.com/integrations/google-ads?utm_source=github&utm_medium=readme&utm_campaign=gads-mcp)

### <img src="docs/logos/meta.svg" width="20" height="20" alt="Meta"> Meta Ads MCP

Campaign writes, insights, targeting discovery, delivery estimates, previews, and
bulk operations via Meta Marketing API v27.0.

[Package docs](packages/meta-mcp) | [Use with Cesteral Intelligence](https://cesteral.com/integrations/meta-ads?utm_source=github&utm_medium=readme&utm_campaign=meta-mcp)

### <img src="docs/logos/dv360.svg" width="20" height="20" alt="DV360"> DV360 MCP

Campaign writes, targeting, custom bidding, previews, uploads, and schema-driven
validation via DV360 API v4.

[Package docs](packages/dv360-mcp) | [Use with Cesteral Intelligence](https://cesteral.com/integrations/dv360?utm_source=github&utm_medium=readme&utm_campaign=dv360-mcp)

---

## When You Need Cesteral Intelligence

The OSS connectors give you per-server tool execution + audit logs. Cesteral
Intelligence layers governance and orchestration on top:

- **Credential brokering** -- keep platform secrets out of local operator workflows
- **Approval workflows** -- require human review before destructive or high-spend changes
- **Aggregated audit** -- unified, cross-server activity feed with provenance, tied to operator identity
- **Cross-platform orchestration** -- coordinate governed execution across multiple connectors
- **Team operations** -- shared workflows, tenant isolation, and operator visibility

[Compare OSS connectors vs Cesteral Intelligence](https://cesteral.com/compare?utm_source=github&utm_medium=readme&utm_campaign=why-managed)

---

## The Full Fleet

| Server                                    | Platform                          | Tools | Auth                            |
| ----------------------------------------- | --------------------------------- | ----- | ------------------------------- |
| [gads-mcp](packages/gads-mcp)             | Google Ads REST API v26           | 20    | OAuth2 refresh token            |
| [meta-mcp](packages/meta-mcp)             | Meta Marketing API v27.0          | 28    | Bearer token                    |
| [dv360-mcp](packages/dv360-mcp)           | DV360 API v4                      | 27    | Google OAuth2 / service account |
| [ttd-mcp](packages/ttd-mcp)               | The Trade Desk REST + GraphQL API | 46    | User token (TTD-Auth header)    |
| [linkedin-mcp](packages/linkedin-mcp)     | LinkedIn Marketing API (202610)   | 23    | Bearer token                    |
| [tiktok-mcp](packages/tiktok-mcp)         | TikTok Marketing API v1.3         | 29    | Bearer token + advertiser ID    |
| [cm360-mcp](packages/cm360-mcp)           | CM360 API v5                      | 22    | Google OAuth2                   |
| [sa360-mcp](packages/sa360-mcp)           | SA360 Reporting API v0 + DS v2    | 18    | OAuth2 refresh token            |
| [pinterest-mcp](packages/pinterest-mcp)   | Pinterest Ads API v5              | 24    | Bearer token                    |
| [snapchat-mcp](packages/snapchat-mcp)     | Snapchat Ads API v1               | 25    | Bearer token                    |
| [amazon-dsp-mcp](packages/amazon-dsp-mcp) | Amazon Ads Unified API (DSP)      | 30    | Bearer token                    |
| [msads-mcp](packages/msads-mcp)           | Microsoft Advertising API v13     | 28    | Access token + developer token  |
| [dbm-mcp](packages/dbm-mcp)               | Bid Manager API v2                | 8     | Google OAuth2                   |

Thirteen servers, 328 tools. Tool counts are the live registered total per
server, including each server's `*_search_tools` discovery tool.

Which tools have been run against a live ad account, and when, is listed in
[docs/verification-status.md](docs/verification-status.md).

### What Every Server Ships

Every server speaks MCP protocol revisions `2025-03-26`, `2025-06-18`,
`2025-11-25` and `2026-07-28` on one endpoint. A 2025-era client holds a session
(`Mcp-Session-Id`); a `2026-07-28` request is served statelessly. See
[stateless serving](docs/architecture/stateless-serving.md).

That is not the whole spec. In the MCP conformance suite
(`@modelcontextprotocol/conformance` 0.1.16) every server passes 17 of the 30
active server scenarios — initialize, ping, logging level and log
notifications, tool list and call, elicitation (form, defaults and enums),
resource list, read and templates, prompt list and get, concurrent SSE streams,
DNS-rebinding protection — and
[`conformance/expected-failures.yaml`](conformance/expected-failures.yaml)
gives the reason for each of the other 13. Not implemented: completions,
resource subscriptions, sampling, progress notifications, image / audio /
embedded-resource content, and SSE stream resumption. On a 2025-era session,
elicitation requests (including the destructive-action confirmations below) and
log notifications are sent on the calling `tools/call` request's response
stream, so a client does not need the optional GET stream to receive them; a
`2026-07-28` client gets a confirmation as an `input_required` result and
retries the call. A server bound to a
loopback address (the default outside `NODE_ENV=production`) accepts only
loopback `Host` and `Origin` headers on `/mcp`; a server on any other address
checks `Host` only when `MCP_ALLOWED_HOSTS` is set.

Beyond raw tool calls, every server ships:

- **MCP Prompts** — on-demand, multi-step workflow guidance (campaign launch,
  reporting, troubleshooting) so agents don't have to rediscover each
  platform's sequencing. Present on all 13 servers.
- **MCP Resources** — structured, addressable context (schemas, field catalogs,
  examples, enums) fetched on demand instead of bloating every tool schema.
  Present on all 13 servers. DV360 uses these to keep its >1 MB discriminated
  unions off the wire (`entity-schema://dv360/{entityType}`, `entity-fields://dv360/…`,
  `entity-examples://dv360/…`). Every resource URI carries its server's tool prefix
  (`{kind}://{prefix}[/{item}]`), so a client connected to several servers never
  sees one URI for two servers' content.
- **Tool discovery** — a `<platform>_search_tools` tool that lets an agent
  search the server's own catalog by intent instead of paging the full list.
  Present on all 13 servers.
- **Server discovery cards** — a discovery card at
  `/.well-known/mcp/server-card.json` (name, version, transports, auth modes,
  capabilities, operational envelope) on every server, in every auth mode,
  plus the final SEP-2127 Server Card (v1) at `/mcp/server-card`.
- **OAuth resource discovery** — in `jwt` and `oauth` auth modes, the RFC 9728 endpoint at
  `/.well-known/oauth-protected-resource`.
- **Report CSV spill** — large report bodies spill to GCS behind a signed URL
  so responses stay bounded. On the six reporting-heavy servers: `ttd-mcp`,
  `tiktok-mcp`, `snapchat-mcp`, `amazon-dsp-mcp`, `pinterest-mcp`, `msads-mcp`.

| Server         | Discovery | Prompts | Resources | CSV spill |
| -------------- | :-------: | :-----: | :-------: | :-------: |
| gads-mcp       |    ✅     |   ✅    |    ✅     |           |
| meta-mcp       |    ✅     |   ✅    |    ✅     |           |
| dv360-mcp      |    ✅     |   ✅    |    ✅     |           |
| ttd-mcp        |    ✅     |   ✅    |    ✅     |    ✅     |
| linkedin-mcp   |    ✅     |   ✅    |    ✅     |           |
| tiktok-mcp     |    ✅     |   ✅    |    ✅     |    ✅     |
| cm360-mcp      |    ✅     |   ✅    |    ✅     |           |
| sa360-mcp      |    ✅     |   ✅    |    ✅     |           |
| pinterest-mcp  |    ✅     |   ✅    |    ✅     |    ✅     |
| snapchat-mcp   |    ✅     |   ✅    |    ✅     |    ✅     |
| amazon-dsp-mcp |    ✅     |   ✅    |    ✅     |    ✅     |
| msads-mcp      |    ✅     |   ✅    |    ✅     |    ✅     |
| dbm-mcp        |    ✅     |   ✅    |    ✅     |           |

---

## Built for Production

Self-hosting an AI agent that touches live ad spend is a trust problem first
and a capability problem second. Two things make this fleet shippable to
production without hand-rolling guardrails:

- **Audit-grade observability**. Every tool call is captured as append-only
  JSONL. Failures additionally capture the full upstream HTTP trail — every
  request, every retry, every response — with secrets redacted at the source.
  Query it directly in BigQuery for hosted deployments, or pipe stdout to
  your existing log stack for self-host.
  [Read the observability guide](docs/guides/observability.md).
- **Destructive-action elicitation gates**. Destructive tools on the
  twelve write-capable servers (`dbm-mcp` is reporting-only) prompt the user
  before deletes, bulk status changes, bid adjustments, budget changes,
  conversion uploads, and async Workflows batch jobs. Stdio and clients
  without elicitation support fall back to a documented non-interactive
  contract. Bulk mutations under 10 items skip the prompt unless they touch a
  sensitive field (status / budget / bid).
- **Verifiable release provenance**. Governed tools carry a canonical
  SHA-256 `definitionHash` (from `@cesteral/contract-hash`) emitted into a
  per-package `cesteral-manifest.json`. Tagged releases publish to npm with
  build provenance, signing the manifest transitively inside the tarball, so a
  downstream governance system can verify exactly which tool definitions
  shipped and promote matching tools to `attested` trust.

If your security review needs evidence — the redaction list, the field
schema, the upstream capture path, the contract hash — all of it is in this
repository.

---

## Quick Start

For a guided walkthrough, see the [10-minute quickstart](docs/guides/quickstart.md). To connect Claude Code or Codex to any of the servers without cloning anything, see [Connect your AI client](docs/guides/connect-clients.md).

### Prerequisites

- **Node.js** >= 26.0.0
- **pnpm** 10.34.5, the repo's `packageManager` -- Node 26 no longer bundles corepack, so `npm install -g pnpm@10.34.5`
- **Docker** (for containerization)
- **Terraform** >= 1.5.0 _(for deployment)_

### 1. Clone and install

```bash
git clone https://github.com/cesteral/mcp-open-advertising.git
cd mcp-open-advertising
pnpm install
```

### 2. Build

```bash
pnpm run build
```

### 3. Run a server locally

```bash
# Start any server using the dev script
./scripts/dev-server.sh gads-mcp    # port 3004
./scripts/dev-server.sh meta-mcp    # port 3005
./scripts/dev-server.sh dv360-mcp   # port 3002

# See each package README for required environment variables
```

### 4. Configure your AI agent

Point your MCP client at `http://localhost:<port>/mcp` and send the platform
credentials the server's auth mode expects. [Connect your AI client](docs/guides/connect-clients.md)
has ready-made configs for every server, and
[client-config-reference.md](docs/guides/client-config-reference.md) has the
generated per-client snippets.

Add as many servers as you need. Each runs independently and can be deployed separately.

### 5. Deploy

The fleet deploys to GCP Cloud Run with Terraform. Start with the
[deployment guide](docs/guides/deployment-instructions.md); a fresh GCP project
needs the one-time [first-deploy checklist](docs/guides/first-deploy-checklist.md)
first.

---

## Architecture

Cesteral uses a **GCP-native architecture** with thirteen independently deployable Cloud Run MCP services. Each server exposes the MCP protocol directly via HTTPS on Cloud Run.

**Key design decisions:**

- **Single cloud provider (GCP)**: Cloud Run, Secret Manager, Cloud Monitoring and Cloud Logging
- **Direct HTTP transport**: No edge gateway layer needed
- **Independent deployment**: Each server can be deployed and scaled separately
- **Composable**: Use one server or all thirteen -- they work independently or together

AI clients connect directly to one or more MCP servers over HTTPS; there is no
shared gateway to provision. Cesteral Intelligence, when used, layers tenancy,
credentials, approvals, and governance above the same fleet.

### Repository Structure

```
mcp-open-advertising/
├── packages/
│   ├── gads-mcp/          # Google Ads
│   ├── meta-mcp/          # Meta Ads
│   ├── dv360-mcp/         # DV360
│   ├── ttd-mcp/           # The Trade Desk
│   ├── linkedin-mcp/      # LinkedIn Ads
│   ├── tiktok-mcp/        # TikTok Ads
│   ├── cm360-mcp/         # Campaign Manager 360
│   ├── sa360-mcp/         # Search Ads 360
│   ├── pinterest-mcp/     # Pinterest Ads
│   ├── snapchat-mcp/      # Snapchat Ads
│   ├── amazon-dsp-mcp/    # Amazon DSP
│   ├── msads-mcp/         # Microsoft Ads
│   ├── dbm-mcp/           # Bid Manager (reporting)
│   ├── contract-schema/   # Shared library -- canonical annotation + response schemas
│   ├── contract-hash/     # Shared library -- canonical tool-definition hash
│   └── shared/            # Shared auth, telemetry, utilities
├── terraform/             # Infrastructure as Code
├── scripts/               # Deployment and dev automation
└── docs/                  # Documentation and guides
```

---

## Development

```bash
# Install dependencies
pnpm install

# Build all packages
pnpm run build

# Run tests
pnpm run test

# Type checking
pnpm run typecheck

# Lint
pnpm run lint
```

### Testing MCP Tools

```bash
# Use MCP Inspector against a running server
npx @modelcontextprotocol/inspector   # then connect to http://localhost:3004/mcp

# Or use curl
curl -X POST http://localhost:3004/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc": "2.0", "method": "tools/list", "id": 1}'
```

### Technology Stack

- **Runtime**: TypeScript 5.9, Node.js 26, Hono (HTTP + MCP transport)
- **Validation**: Zod 4 schemas
- **Infrastructure**: GCP Cloud Run, Secret Manager, Cloud Monitoring, Terraform
- **Build**: Turborepo, pnpm workspaces, Docker

---

## Contributing

We welcome contributions! Please see [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

1. Fork the repository
2. Create a feature branch: `git checkout -b feature/your-feature`
3. Make changes and write tests
4. Run tests: `pnpm run test`
5. Submit a Pull Request

See also: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) | [SECURITY.md](SECURITY.md) | [ROADMAP.md](ROADMAP.md)

---

## License

[Apache License 2.0](LICENSE.md)

---

## Support

- **Website**: [cesteral.com](https://cesteral.com) -- managed hosting and commercial features
- **Documentation**: [docs/](docs/) for guides and architecture
- **GitHub Issues**: Report bugs or request features
- **Email**: support@cesteral.com

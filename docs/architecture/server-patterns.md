# Server and tool patterns

Moved out of [CLAUDE.md](../../CLAUDE.md) with the wording unchanged. These are rules, not background: follow them when you work in this area.

## MCP Server Architecture Pattern

```
packages/{server-name}/src/
├── index.ts                              # Entry point
├── config/                               # Environment configuration
├── mcp-server/
│   ├── tools/definitions/{tool}.tool.ts  # Individual tool files
│   ├── tools/definitions/index.ts        # Exports allTools array
│   └── transports/streamable-http-transport.ts  # Hono + SDK WebStandardStreamableHTTPServerTransport
├── services/                             # Business logic + session services
└── utils/
```

A server's `mcp-server/server.ts` holds only its data (name, description, instructions, the tool / resource / prompt lists, the workflow-id map) and passes it to `createPlatformMcpServer()` from `@cesteral/shared`. The factory owns the server info, the interaction logger, tool / resource / prompt registration, the optional `report-csv://` template and the conformance fixtures, in one fixed registration order. That order is part of the wire contract: `tools/list`, `resources/list`, `resources/templates/list` and `prompts/list` follow it. Several `scripts/lib` ratchets and `shared` tests read `server.ts` as source (`platform-keys`, `definition-hash-resolver-coverage`), so keep the `platform: "<key>"` and `manifestUrl: new URL(...)` lines literal. An ungoverned server (`governed: false`, allowed only while it ships no write tool: dbm-mcp, and every new experimental read-only server) ships no manifest and so passes no `manifestUrl`.

### Creating a New MCP Tool

Each tool is a single file in `src/mcp-server/tools/definitions/` exporting three things:

1. **Zod schema** for parameter validation. It must be a `z.object` (optionally with `.superRefine` for per-type rules), never a top-level `z.discriminatedUnion`/`z.union`: the SDK publishes a union as an empty input schema, so clients see no parameters and the governed `definitionHash` covers `{}` (#228). Ratcheted by `scripts/lib/input-schema-wire.test.mjs`.
2. **Tool metadata** object with `name`, `description`, `inputSchema`
3. **Handler function** that returns `{ content: [{ type: "text", text: ... }] }`

Register by importing the tool definition in `tools/definitions/index.ts` and adding to the `allTools` array. `registerToolsFromDefinitions()` picks it up automatically — no switch statements or transport changes. Handlers focus on business logic; errors propagate to the factory's try/catch wrapper.

**A payload must not name another target than the arguments.** Governance approves, previews and pauses a write by the ids in its arguments, so a write tool that also forwards a free-form object (`data`, `items`, `options`, `additionalConfig`) refuses one that gives a named entity, parent or account another value: `withTargetConflicts` on the dry run, `assertNoTargetConflicts` on the real call before any prompt, read or write (`payload-target.ts` in `@cesteral/shared`). Put the named ids last where the request body is built, too. Test it with `describePayloadTargets` in the package's `*payload-targets-wire.test.ts`; `scripts/lib/payload-targets.test.mjs` fails for a tool that is neither tested nor exempt with a reason.

**An id argument must be in its platform's id form.** The tool factory refuses any declared id argument (`…Id`, `…Ids`, `…Urn`, at any depth) that is not in the form the server names in `idForms` (`server.ts`; helpers in `@cesteral/shared`'s `id-form.ts`), on a dry run and a real call, before a decision token is consumed or the tool's logic runs. Without `idForms` a server takes `PLAIN_ID`. Name the narrowest form the platform documents; `OPAQUE_TOKEN` and `FREE_TEXT` are only for values that never reach a URL path unencoded, and `scripts/lib/id-forms.test.mjs` lists each. The check is at run time so that no `definitionHash` moves. It does not cover direct `*Logic` calls, an id given at a prompt (check it with the same forms, as `dv360-mcp`'s `elicitation.ts` does) or ids inside a free-form payload: never build a path from a payload id without encoding it.

Every server also includes an auto-generated `*_search_tools` discovery tool registered via `createToolSearchTool({ platform, getTools })` in the same array (a SHOULD for every server type; `scripts/lib/contract-tiers.mjs`).

### Session Service Pattern

Per-session service instances hold authenticated API clients. Key components in `src/services/session-services.ts`:

- `SessionServiceStore<SessionServices>` — typed map from sessionId → services
- `createSessionServices()` — called on new session connect
- `resolveSessionServices(sdkContext)` — called inside tool handlers

Lifecycle: created on connect → available via `resolveSessionServices()` → cleaned up on close/timeout.

### MCP Prompts

On-demand workflow guidance for complex multi-step operations. Located in `src/mcp-server/prompts/`. Register in `prompts/index.ts` via the `promptRegistry` Map — each entry pairs a `Prompt` metadata object with a `generateMessage(args)` function that returns the prompt body.

**The fleet-wide prompts (`cross_platform_campaign_setup`, `cross_platform_performance_comparison`) have one source: `@cesteral/shared`'s `utils/mcp/cross-platform-prompts.ts`.** Every server imports them into its `promptRegistry`; never keep a local copy. They used to be copy-pasted into 12 servers and drifted into 6 variants of each, disagreeing about money units (#235). `scripts/lib/cross-platform-prompts.test.mjs` boots every server and fails if any renders text that differs from the shared module, if a package source defines either prompt name itself, or if a server stops registering them. Prompt and resource text may only name registered tools or prompts (`scripts/lib/prompt-tool-references.test.mjs`).

### Resource URIs

Every resource URI and template is namespaced by its server's tool prefix (registry `tool_prefix`): `{kind}://{prefix}` for a single document (`entity-hierarchy://ttd`), `{kind}://{prefix}/{item}` for a collection (`entity-schema://amazon_dsp/campaign`, `/all` for the aggregate). A client connected to several servers sees one flat resource space, so two servers must never publish the same URI (#235). `scripts/lib/resource-uri-namespacing.test.mjs` fails on an un-namespaced or shared URI, on a resource URI named in instructions, tool, prompt or resource text that no server serves, and on a `registry.json` resource the server does not serve. The shared helpers take the prefix: `createToolExamplesResource(tools, serverName, prefix)`, `createServerCapabilitiesResource({ namespace })`, and `ReportCsvStore({ namespace })` (set from `spillPlatform` by `createSessionBoundReportCsvStore`).

## Common Development Patterns

```typescript
// Error handling — use McpError or ErrorHandler from shared
import { McpError, ErrorHandler, JsonRpcErrorCode } from "@cesteral/shared";
// Generic: throw McpError.fromError(error)
// Domain-specific: throw new SomeError(message, { code: JsonRpcErrorCode.InternalError })
// In catch blocks: throw SomeDomainError.fromApiError(error)

// Logging — structured via Pino
import { createLogger } from "@cesteral/shared";
const logger = createLogger("component-name");

// Schema validation — always Zod
const params = schema.parse(rawInput);
```

The fleet is on **Zod 4**, which SDK v2 converts to JSON Schema draft 2020-12 itself (#242). Zod 3 habits that break: `z.record(V)` needs a key schema (`z.record(z.string(), V)`); `.refine(fn, params)` takes a static `params`, so a message or path that depends on the data goes in `.superRefine`; `ZodError.errors` is `.issues`; `ZodEffects` is gone (`.refine` keeps the `ZodObject`, `.transform` makes a `ZodPipe`); a wrong enum member or literal is one issue code, `invalid_value`; and `z.ZodTypeAny` parses to `unknown`, not `any`. Code that reads schema internals across packages uses `schema._zod.def`, never `instanceof` (each package can resolve its own zod).

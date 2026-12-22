# Telemetry Governance

This document defines the shared telemetry contract for MCP tool execution across all platform packages. Every server gets it from `@cesteral/shared` (`registerToolsFromDefinitions()` in `utils/mcp/tool-handler-factory.ts`, `utils/observability/telemetry.ts` and `utils/observability/metrics.ts`); a package does not emit it itself.

---

## Tool Spans

- Span name: `tool.{toolName}`
- Attributes:
  - `mcp.tool.name`
  - `mcp.platform`
  - `mcp.server.package`
  - `mcp.workflow.id` (when the tool is in the server's workflow-id map)
  - `mcp.tool.execution.success`
  - `mcp.tool.execution.latency_ms` (on success)
  - `mcp.tool.error_class` (the JSON-RPC error code, on an `McpError` failure)
  - `mcp.time_budget.ms` and `mcp.time_budget.reads_skipped` (when the call carried `cesteral/timeBudgetMs`, the second only when a read was skipped; see [CROSS_SERVER_CONTRACT.md](../CROSS_SERVER_CONTRACT.md#per-call-time-budget-cesteraltimebudgetms))

A W3C `traceparent` (with `tracestate`) in a `tools/call` request's `_meta` parents the tool span; `baggage` is not read.

## Metrics

| Metric                                             | Type      | Labels                |
| -------------------------------------------------- | --------- | --------------------- |
| `mcp.tool.execution.count`                         | Counter   | `tool_name`, `status` |
| `mcp.tool.execution.duration_ms`                   | Histogram | `tool_name`, `status` |
| `mcp.session.active`                               | Gauge     |                       |
| `mcp.auth.validation.count`                        | Counter   | `auth_type`, `result` |
| `mcp.rate_limit.hit.count`                         | Counter   | `key_pattern`         |
| `mcp.governance.decision_token.verification.count` | Counter   | `reason_code`, `mode` |

Tool calls and failures are also persisted as JSONL interaction records; see [observability.md](../guides/observability.md).

---

## Rules for Changes

1. New span attributes and metrics are added in `@cesteral/shared`, so every server emits them; a package documents any package-specific extension in its own README.
2. Metric labels use snake_case.
3. Never put credentials, tokens or caller-supplied free text in an attribute or label.

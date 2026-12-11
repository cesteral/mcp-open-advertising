// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Harness for the write-outcome tests (#422, #444): the real HTTP transport,
 * the real `amazon-dsp-bearer` auth strategy, the real session services and the
 * real Amazon client. Only `fetch` is replaced, by the recorder in
 * tests/helpers/wire.ts, so a test sees both the answer the client gets and how
 * many requests left the process.
 */

import { writeOutcomeReaderSchema } from "@cesteral/contract-schema";
import { mcpConfig } from "../../src/config/index.js";
import { createMcpHttpServer } from "../../src/mcp-server/transports/streamable-http-transport.js";
import {
  ADS_HOST,
  TEST_ACCESS_TOKEN,
  TEST_CREDENTIALS,
  TEST_PROFILE_ID,
  type FetchStub,
} from "./wire.js";

export const ACCOUNT_ID = "5550001112223";
export { ADS_HOST, TEST_PROFILE_ID };

const logger: any = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };

export const serverConfig: any = {
  serviceName: "amazon-dsp-mcp-test",
  port: 3005,
  host: "127.0.0.1",
  nodeEnv: "test",
  mcpStatefulSessionTimeoutMs: 60_000,
  mcpAuthMode: "amazon-dsp-bearer",
  mcpAuthSecretKey: undefined,
  mcpAllowedOrigins: "*",
  logLevel: "silent",
  mcpLogLevel: "error",
  otelEnabled: false,
  otelServiceName: "amazon-dsp-mcp-test",
  amazonDspApiBaseUrl: mcpConfig.amazonDspApiBaseUrl,
  amazonDspRateLimitPerMinute: 1000,
  amazonDspReportPollIntervalMs: 1,
  amazonDspReportMaxPollAttempts: 1,
};

export function startServer() {
  return createMcpHttpServer(serverConfig, logger);
}

let id = 0;

/** The JSON-RPC response in a body that may be framed as SSE events (one per `data:` line). */
function rpc(text: string): any {
  const messages = text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter((d) => d.startsWith("{"))
    .map((d) => JSON.parse(d));
  const answer = messages.find((m) => "result" in m || "error" in m);
  return answer ?? JSON.parse(text);
}

export interface ToolAnswer {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, any>;
  _meta?: Record<string, any>;
}

export async function callTool(
  app: any,
  name: string,
  args: Record<string, unknown>
): Promise<ToolAnswer> {
  const response = await app.request("http://localhost/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-03-26",
      authorization: `Bearer ${TEST_ACCESS_TOKEN}`,
      "amazon-advertising-api-scope": TEST_PROFILE_ID,
      "amazon-advertising-api-clientid": TEST_CREDENTIALS.appId,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = rpc(await response.text());
  return body.result as ToolAnswer;
}

/** Requests to the Amazon Ads API host that write: every non-GET except session validation. */
export const writeRequests = (stub: FetchStub) =>
  stub.requests.filter(
    (r) =>
      r.host === ADS_HOST &&
      (r.method === "PUT" || r.method === "POST") &&
      !r.path.endsWith("/query/advertiserAccounts") &&
      !r.path.includes("/query/")
  );

export const outcomeOf = (result: { structuredContent?: Record<string, any> }) =>
  writeOutcomeReaderSchema.parse(result.structuredContent?.writeOutcome);

/** A Unified multi-status answer for a one-item write. */
export const multiStatus = (itemKey: string, item: Record<string, unknown>, index = 0) => ({
  success: [{ index, [itemKey]: item }],
  error: [],
});

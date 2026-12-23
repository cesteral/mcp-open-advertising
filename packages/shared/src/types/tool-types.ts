// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Canonical MCP tool/resource/context types — single source of truth across all servers.
 *
 * Uses structural types (no @modelcontextprotocol/server import) so this file
 * compiles cleanly in the shared package without adding the SDK as a dependency.
 */

import type { z } from "zod";
import type { RequestContext } from "../utils/observability/request-context.js";
import type { ToolInputExample } from "../utils/mcp/tool-handler-factory.js";
import type { CesteralToolAnnotations } from "./cesteral-annotations.js";
import type { ToolUntrustedDeclaration } from "../utils/mcp/untrusted-content.js";

/**
 * Structural subset of ElicitResult from the MCP SDK.
 * Matches the shape used by all servers that call elicitInput().
 */
export interface ElicitResultLike {
  action: string;
  content?: Record<string, unknown>;
}

/**
 * SDK context passed to tool logic functions.
 */
export interface SdkContext {
  requestId?: string;
  sessionId?: string;
  elicitInput?: (params: Record<string, unknown>) => Promise<ElicitResultLike>;
  /** The decision token's `jti`; set only when the factory verified one for this call. */
  idempotencyKey?: string;
  [key: string]: unknown;
}

/**
 * Tool definition structure used by all MCP servers.
 */
export interface ToolDefinition<
  TInputSchema extends z.ZodTypeAny = z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny = z.ZodTypeAny,
> {
  name: string;
  title: string;
  description: string;
  inputSchema: TInputSchema;
  outputSchema: TOutputSchema;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    /**
     * Optional Cesteral governance metadata. Coexists with standard MCP hints;
     * non-Cesteral clients ignore unknown namespaces.
     */
    cesteral?: CesteralToolAnnotations;
  };
  inputExamples?: ToolInputExample[];
  /**
   * Where platform free text sits in this tool's successful results (#204).
   * See `ToolDefinitionForFactory.untrustedContent`.
   */
  untrustedContent?: ToolUntrustedDeclaration;
  logic: (
    input: z.infer<TInputSchema>,
    context: RequestContext,
    sdkContext?: SdkContext
  ) => Promise<z.infer<TOutputSchema>>;
  responseFormatter?: (result: z.infer<TOutputSchema>, input: z.infer<TInputSchema>) => any;
}

/**
 * Resource definition structure used by servers that expose MCP Resources.
 */
export interface ResourceDefinition {
  uri: string;
  name: string;
  description: string;
  read: (params: Record<string, unknown>) => Promise<{
    contents: Array<{
      uri: string;
      mimeType: string;
      text: string;
    }>;
  }>;
}

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * #248: reading a resource that does not exist is `-32602` (Invalid params) on
 * the wire. A definition throws the fleet's `NotFound`, whose own number
 * (`-32001`) means nothing to a client, so the factory translates it. Driven
 * through a real McpServer and Client, because the code a client sees is what
 * the SDK serializes.
 */

import { describe, it, expect } from "vitest";
import pino from "pino";
import { Client } from "@modelcontextprotocol/client";
import { McpServer, ResourceTemplate, InMemoryTransport } from "@modelcontextprotocol/server";
import {
  registerStaticResourcesFromDefinitions,
  registerTemplatedResourcesFromDefinitions,
} from "../../src/utils/mcp/resource-handler-factory.js";
import { McpError, JsonRpcErrorCode } from "../../src/utils/mcp-errors.js";

const logger = pino({ level: "silent" });

async function readThrowing(error: Error, uri: "thing://missing" | "fixed://thing") {
  const server = new McpServer({ name: "not-found-probe", version: "0.0.0" });
  const fail = () => {
    throw error;
  };
  registerStaticResourcesFromDefinitions({
    server: server as never,
    logger,
    resources: [
      {
        uri: "fixed://thing",
        name: "Fixed",
        description: "d",
        mimeType: "text/plain",
        getContent: fail,
      },
    ],
  });
  registerTemplatedResourcesFromDefinitions({
    server: server as never,
    templateBuilder: (t, o) => new ResourceTemplate(t, o),
    logger,
    resources: [
      {
        uriTemplate: "thing://{id}",
        name: "Thing",
        description: "d",
        mimeType: "text/plain",
        resolveContent: fail,
      },
    ],
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "not-found-client", version: "0.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    await client.readResource({ uri });
    throw new Error("the read was expected to fail");
  } catch (thrown) {
    return thrown as { code: number; message: string; data?: Record<string, unknown> };
  } finally {
    await client.close();
  }
}

describe("a resource read that finds nothing", () => {
  const notFound = new McpError(JsonRpcErrorCode.NotFound, "Unknown thing: missing", {
    availableTypes: ["a"],
  });

  it.each(["thing://missing", "fixed://thing"] as const)(
    "answers %s with -32602, keeping the message and data and naming the URI",
    async (uri) => {
      const error = await readThrowing(notFound, uri);

      expect(error.code).toBe(-32602);
      expect(error.message).toContain("Unknown thing: missing");
      expect(error.data).toEqual({ availableTypes: ["a"], uri });
    }
  );

  it("leaves any other failure's code alone", async () => {
    const error = await readThrowing(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, "upstream down"),
      "thing://missing"
    );

    expect(error.code).toBe(-32000);
  });
});

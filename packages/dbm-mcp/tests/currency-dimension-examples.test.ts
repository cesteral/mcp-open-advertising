// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Every example query this server publishes must be one Bid Manager accepts.
 * queries.create answers HTTP 400 "Advertiser Currency must be included as a
 * dimension." for a METRIC_*_ADVERTISER metric without FILTER_ADVERTISER_CURRENCY
 * in groupBys ("Partner Currency ..." for METRIC_*_PARTNER without
 * FILTER_PARTNER_CURRENCY); checked live on 2026-12-11 for four advertiser-
 * currency metrics and one partner-currency metric. Every example used to
 * miss it.
 */

import { describe, it, expect } from "vitest";
import { QUERY_EXAMPLES } from "../src/mcp-server/resources/definitions/query-examples.resource.js";
import { reportTypesResource } from "../src/mcp-server/resources/definitions/report-types.resource.js";
import { queryExamplesResource } from "../src/mcp-server/resources/definitions/query-examples.resource.js";
import { promptRegistry } from "../src/mcp-server/prompts/index.js";
import { runCustomQueryTool } from "../src/mcp-server/tools/definitions/run-custom-query.tool.js";

interface ExampleQuery {
  groupBys: string[];
  metrics: string[];
}

function missingCurrencyDimensions(q: ExampleQuery): string[] {
  const missing: string[] = [];
  if (
    q.metrics.some((m) => m.endsWith("_ADVERTISER")) &&
    !q.groupBys.includes("FILTER_ADVERTISER_CURRENCY")
  ) {
    missing.push("FILTER_ADVERTISER_CURRENCY");
  }
  if (
    q.metrics.some((m) => m.endsWith("_PARTNER")) &&
    !q.groupBys.includes("FILTER_PARTNER_CURRENCY")
  ) {
    missing.push("FILTER_PARTNER_CURRENCY");
  }
  return missing;
}

/** JSON code blocks in rendered text that are full queries (groupBys and metrics). */
function jsonQueries(text: string): ExampleQuery[] {
  const out: ExampleQuery[] = [];
  for (const [, block] of text.matchAll(/```json\n([\s\S]*?)```/g)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(block!);
    } catch {
      continue;
    }
    const candidate = (parsed as { params?: unknown }).params ?? parsed;
    const q = candidate as Partial<ExampleQuery>;
    if (Array.isArray(q.groupBys) && Array.isArray(q.metrics)) {
      out.push({ groupBys: q.groupBys, metrics: q.metrics });
    }
  }
  return out;
}

const SAMPLE_ARGS: Record<string, string> = {
  advertiserId: "1234567",
  campaignId: "9876543",
  queryGoal: "delivery",
};

describe("example queries group by the currency their metrics need", () => {
  it("query-examples://dbm structured examples", () => {
    for (const [name, example] of Object.entries(QUERY_EXAMPLES)) {
      const params = example.querySpec.params as unknown as ExampleQuery;
      expect(missingCurrencyDimensions(params), name).toEqual([]);
    }
  });

  it("dbm_run_custom_query inputExamples", () => {
    for (const example of runCustomQueryTool.inputExamples ?? []) {
      expect(
        missingCurrencyDimensions(example.input as unknown as ExampleQuery),
        example.label
      ).toEqual([]);
    }
  });

  it("JSON queries in rendered resources and prompts", () => {
    const sources: Array<[string, string]> = [
      ["report-types://dbm", reportTypesResource.getContent()],
      ["query-examples://dbm", queryExamplesResource.getContent()],
      ...[...promptRegistry.entries()].map(
        ([name, def]) => [name, def.generateMessage(SAMPLE_ARGS)] as [string, string]
      ),
    ];
    let checked = 0;
    for (const [source, text] of sources) {
      for (const q of jsonQueries(text)) {
        checked++;
        expect(missingCurrencyDimensions(q), `${source}: ${JSON.stringify(q)}`).toEqual([]);
      }
    }
    // The scan must actually find the examples it guards.
    expect(checked).toBeGreaterThanOrEqual(5);
  });
});

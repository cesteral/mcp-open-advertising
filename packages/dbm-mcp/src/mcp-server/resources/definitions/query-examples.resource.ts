// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Query Examples MCP Resource
 *
 * Provides curated example queries for common Bid Manager API use cases.
 */

import type { Resource } from "../types.js";

/**
 * Example query configurations
 */
export const QUERY_EXAMPLES = {
  delivery: {
    name: "Campaign Delivery Report",
    description: "Basic delivery metrics (impressions, clicks, spend) for a campaign",
    querySpec: {
      metadata: {
        title: "Campaign Delivery Report",
        dataRange: {
          range: "LAST_7_DAYS",
        },
        format: "CSV",
      },
      params: {
        type: "STANDARD",
        groupBys: ["FILTER_DATE", "FILTER_MEDIA_PLAN", "FILTER_ADVERTISER_CURRENCY"],
        metrics: [
          "METRIC_IMPRESSIONS",
          "METRIC_CLICKS",
          "METRIC_CTR",
          "METRIC_TOTAL_MEDIA_COST_ADVERTISER",
        ],
        filters: [
          { type: "FILTER_ADVERTISER", value: "{advertiserId}" },
          { type: "FILTER_MEDIA_PLAN", value: "{campaignId}" },
        ],
      },
    },
  },
  performance: {
    name: "Performance Analysis Report",
    description: "Full performance metrics including conversions and revenue",
    querySpec: {
      metadata: {
        title: "Performance Analysis Report",
        dataRange: {
          range: "CUSTOM_DATES",
          customStartDate: { year: 2025, month: 1, day: 1 },
          customEndDate: { year: 2025, month: 1, day: 31 },
        },
        format: "CSV",
      },
      params: {
        type: "STANDARD",
        groupBys: ["FILTER_DATE", "FILTER_MEDIA_PLAN", "FILTER_ADVERTISER_CURRENCY"],
        metrics: [
          "METRIC_IMPRESSIONS",
          "METRIC_CLICKS",
          "METRIC_CTR",
          "METRIC_TOTAL_MEDIA_COST_ADVERTISER",
          "METRIC_TOTAL_CONVERSIONS",
          "METRIC_LAST_CLICKS",
          "METRIC_LAST_IMPRESSIONS",
          "METRIC_REVENUE_ADVERTISER",
          "METRIC_TOTAL_MEDIA_COST_ECPA_ADVERTISER",
        ],
        filters: [{ type: "FILTER_ADVERTISER", value: "{advertiserId}" }],
      },
    },
  },
  lineItemBreakdown: {
    name: "Line Item Breakdown Report",
    description: "Performance breakdown by line item within a campaign",
    querySpec: {
      metadata: {
        title: "Line Item Breakdown",
        dataRange: {
          range: "LAST_30_DAYS",
        },
        format: "CSV",
      },
      params: {
        type: "STANDARD",
        groupBys: ["FILTER_LINE_ITEM", "FILTER_ADVERTISER_CURRENCY"],
        metrics: [
          "METRIC_IMPRESSIONS",
          "METRIC_CLICKS",
          "METRIC_CTR",
          "METRIC_TOTAL_MEDIA_COST_ADVERTISER",
          "METRIC_TOTAL_MEDIA_COST_ECPM_ADVERTISER",
        ],
        filters: [
          { type: "FILTER_ADVERTISER", value: "{advertiserId}" },
          { type: "FILTER_MEDIA_PLAN", value: "{campaignId}" },
        ],
      },
    },
  },
  deviceType: {
    name: "Device Type Report",
    description: "Performance breakdown by device type",
    querySpec: {
      metadata: {
        title: "Device Type Performance",
        dataRange: {
          range: "LAST_7_DAYS",
        },
        format: "CSV",
      },
      params: {
        type: "STANDARD",
        groupBys: ["FILTER_DEVICE_TYPE", "FILTER_ADVERTISER_CURRENCY"],
        metrics: [
          "METRIC_IMPRESSIONS",
          "METRIC_CLICKS",
          "METRIC_CTR",
          "METRIC_TOTAL_MEDIA_COST_ADVERTISER",
          "METRIC_TOTAL_CONVERSIONS",
        ],
        filters: [
          { type: "FILTER_ADVERTISER", value: "{advertiserId}" },
          { type: "FILTER_MEDIA_PLAN", value: "{campaignId}" },
        ],
      },
    },
  },
  geographic: {
    name: "Geographic Report",
    description: "Performance breakdown by country and region",
    querySpec: {
      metadata: {
        title: "Geographic Performance",
        dataRange: {
          range: "LAST_30_DAYS",
        },
        format: "CSV",
      },
      params: {
        type: "STANDARD",
        groupBys: ["FILTER_COUNTRY", "FILTER_ADVERTISER_CURRENCY"],
        metrics: [
          "METRIC_IMPRESSIONS",
          "METRIC_CLICKS",
          "METRIC_CTR",
          "METRIC_TOTAL_MEDIA_COST_ADVERTISER",
        ],
        filters: [{ type: "FILTER_ADVERTISER", value: "{advertiserId}" }],
      },
    },
  },
  viewability: {
    name: "Viewability Report",
    description: "Active View viewability metrics",
    querySpec: {
      metadata: {
        title: "Viewability Analysis",
        dataRange: {
          range: "LAST_7_DAYS",
        },
        format: "CSV",
      },
      params: {
        type: "STANDARD",
        groupBys: ["FILTER_DATE", "FILTER_MEDIA_PLAN"],
        metrics: [
          "METRIC_IMPRESSIONS",
          "METRIC_ACTIVE_VIEW_MEASURABLE_IMPRESSIONS",
          "METRIC_ACTIVE_VIEW_VIEWABLE_IMPRESSIONS",
          "METRIC_ACTIVE_VIEW_PCT_MEASURABLE_IMPRESSIONS",
          "METRIC_ACTIVE_VIEW_PCT_VIEWABLE_IMPRESSIONS",
        ],
        filters: [
          { type: "FILTER_ADVERTISER", value: "{advertiserId}" },
          { type: "FILTER_MEDIA_PLAN", value: "{campaignId}" },
        ],
      },
    },
  },
  video: {
    name: "Video Performance Report",
    description: "Video engagement metrics",
    querySpec: {
      metadata: {
        title: "Video Performance",
        dataRange: {
          range: "LAST_7_DAYS",
        },
        format: "CSV",
      },
      params: {
        type: "STANDARD",
        groupBys: ["FILTER_DATE", "FILTER_CREATIVE"],
        metrics: [
          "METRIC_IMPRESSIONS",
          "METRIC_RICH_MEDIA_VIDEO_PLAYS",
          "METRIC_RICH_MEDIA_VIDEO_FIRST_QUARTILE_COMPLETES",
          "METRIC_RICH_MEDIA_VIDEO_MIDPOINTS",
          "METRIC_RICH_MEDIA_VIDEO_THIRD_QUARTILE_COMPLETES",
          "METRIC_RICH_MEDIA_VIDEO_COMPLETIONS",
          "METRIC_VIDEO_COMPLETION_RATE",
          "METRIC_RICH_MEDIA_VIDEO_SKIPS",
        ],
        filters: [
          { type: "FILTER_ADVERTISER", value: "{advertiserId}" },
          { type: "FILTER_MEDIA_PLAN", value: "{campaignId}" },
        ],
      },
    },
  },
};

/**
 * Format query examples as markdown
 */
function formatQueryExamplesMarkdown(): string {
  let markdown = `# Bid Manager Query Examples

This resource provides curated example queries for common Bid Manager API use cases.

## How to Use These Examples

1. Replace placeholder values (e.g., \`{advertiserId}\`, \`{campaignId}\`) with actual IDs
2. Adjust the \`dataRange\` to your desired time period
3. Modify \`metrics\` and \`groupBys\` as needed. A metric in advertiser currency (\`METRIC_*_ADVERTISER\`) needs \`FILTER_ADVERTISER_CURRENCY\` in \`groupBys\`, and one in partner currency (\`METRIC_*_PARTNER\`) needs \`FILTER_PARTNER_CURRENCY\`: Bid Manager rejects the query otherwise

---

`;

  for (const [, example] of Object.entries(QUERY_EXAMPLES)) {
    markdown += `## ${example.name}\n\n`;
    markdown += `**Description:** ${example.description}\n\n`;
    markdown += "```json\n";
    markdown += JSON.stringify(example.querySpec, null, 2);
    markdown += "\n```\n\n";
    markdown += "---\n\n";
  }

  markdown += `## Tips for Building Queries

### Date Ranges

Available preset ranges:
- \`CURRENT_DAY\`, \`PREVIOUS_DAY\`
- \`WEEK_TO_DATE\`, \`MONTH_TO_DATE\`, \`QUARTER_TO_DATE\`, \`YEAR_TO_DATE\`
- \`PREVIOUS_WEEK\`, \`PREVIOUS_MONTH\`, \`PREVIOUS_QUARTER\`, \`PREVIOUS_YEAR\`
- \`LAST_7_DAYS\`, \`LAST_14_DAYS\`, \`LAST_30_DAYS\`, \`LAST_60_DAYS\`, \`LAST_90_DAYS\`, \`LAST_365_DAYS\`
- \`ALL_TIME\`
- \`CUSTOM_DATES\` (requires \`customStartDate\` and \`customEndDate\`)

### Report Types

- \`STANDARD\`: Standard delivery metrics (most common)
- \`AUDIENCE_COMPOSITION\`: Audience demographic breakdowns (deprecated but functional)
- \`FLOODLIGHT\`: Conversion tracking reports
- \`YOUTUBE\`: YouTube-specific metrics
- \`GRP\`: Gross Rating Point reports
- \`YOUTUBE_PROGRAMMATIC_GUARANTEED\`: YouTube PG reports
- \`REACH\`: Reach reports
- \`UNIQUE_REACH_AUDIENCE\`: Unique reach by audience

### Best Practices

1. **Minimize groupBys**: More dimensions = larger reports and longer processing
2. **Filter early**: Use filters to reduce data volume
3. **Choose relevant metrics**: Only request metrics you need
4. **Use preset date ranges**: Faster than custom dates when possible
`;

  return markdown;
}

/**
 * Query examples resource definition
 */
export const queryExamplesResource: Resource = {
  uri: "query-examples://dbm",
  name: "Bid Manager Query Examples",
  description: "Curated example queries for common Bid Manager API use cases",
  mimeType: "text/markdown",
  getContent: () => formatQueryExamplesMarkdown(),
};

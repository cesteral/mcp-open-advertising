// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * CSV Report Parser for Bid Manager API reports
 *
 * Generic CSV parsing with Bid Manager specific field mappings.
 */

import type { DeliveryMetrics, HistoricalDataPoint, PerformanceMetrics } from "./types.js";
import { calculateAllMetrics } from "../../utils/metrics.js";
import { parseCSV as sharedParseCSV } from "@cesteral/shared";

// =============================================================================
// Types
// =============================================================================

/**
 * Parsed row with Bid Manager specific fields
 */
export interface ParsedRow {
  date?: string;
  campaign?: string;
  advertiserId?: string;
  insertionOrder?: string;
  lineItem?: string;
  impressions: number;
  clicks: number;
  spend: number;
  conversions: number;
  revenue: number;
  [key: string]: string | number | undefined;
}

// =============================================================================
// Bid Manager report layout
// =============================================================================

/**
 * A Bid Manager CSV report is not a plain table: the data is followed by a
 * totals row and a metadata footer. Layout observed live on 2026-12-11
 * (STANDARD query, `format: CSV`, Bid Manager API v2; structure only):
 *
 *   Date,Impressions,Clicks                    <- header
 *   2026/12/01,1234,56                         <- data rows
 *   ...
 *   ,98765,4321                                <- totals: every dimension column
 *                                                 empty, metrics summed (a metric
 *                                                 that cannot be summed, e.g. cost
 *                                                 across currencies, is empty too)
 *                                              <- blank line: end of data
 *   Report Time:,2026/12/11 10:00 GMT          <- key/value metadata footer
 *   Date Range:,2026/12/04 to 2026/12/10
 *   Group By:,Date                             (one line per groupBy)
 *   MRC Accredited Metrics,"Clicks(...)",Active View metrics are accredited ...
 *   "Reporting numbers from the previous month are finalized ..."
 *   Filter by Partner ID:,<name> (<id>),...    (as many fields as partners)
 *
 * A report with no rows has the header, the blank line, then
 * `No data returned by the reporting service.` and the same footer.
 *
 * The footer lines are comma-separated too, so a narrow report reads them as
 * rows with every column filled (`{Date: "Filter by Partner ID:", ...}`).
 * Data therefore ends at the first blank line, and the totals row is dropped
 * by position: the last row, when its first (dimension) column is empty.
 */
export interface BidManagerReportTable {
  headers: string[];
  rows: Record<string, string>[];
}

/** Physical lines of a CSV document; a quoted field may span lines. */
function splitPhysicalLines(text: string): string[] {
  const lines: string[] = [];
  let current = "";
  let inQuotes = false;
  for (const ch of text) {
    if (ch === '"') inQuotes = !inQuotes;
    if (ch === "\n" && !inQuotes) {
      lines.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.length > 0) lines.push(current);
  return lines;
}

/**
 * Parse a Bid Manager CSV report into its header and data rows only: the
 * totals row, the blank separator and the metadata footer are not data (see
 * the layout above). Every consumer of report CSV goes through this.
 *
 * Bid Manager reports are always comma-delimited, matching the shared parser.
 */
export function parseBidManagerReport(csv: string): BidManagerReportTable {
  let text = csv.charCodeAt(0) === 0xfeff ? csv.slice(1) : csv;
  text = text.replace(/\r\n/g, "\n");

  const lines = splitPhysicalLines(text);
  // Skip blank lines before the header, then cut at the first blank line after it.
  const headerIndex = lines.findIndex((line) => line.trim() !== "");
  if (headerIndex === -1) return { headers: [], rows: [] };
  const endIndex = lines.findIndex((line, i) => i > headerIndex && line.trim() === "");
  const hasFooter = endIndex !== -1;
  const section = lines.slice(headerIndex, hasFooter ? endIndex : undefined).join("\n");

  const { headers, rows } = sharedParseCSV(section);
  if (headers.length === 0) return { headers: [], rows: [] };

  const cleaned = rows.map((record) => {
    const out: Record<string, string> = {};
    for (const header of headers) out[header] = (record[header] ?? "").trim();
    return out;
  });

  // The totals row is the last row before the blank line, and its dimension
  // columns are empty. Every report has at least one groupBy and Bid Manager
  // writes groupBy columns first, so the first column is a dimension. A file
  // that ends without the blank line and footer (cut off, or another report
  // layout) is held to the same rule: a last row with an empty first column is
  // the totals row, and counting it as data would double every total.
  const firstHeader = headers[0]!;
  const last = cleaned[cleaned.length - 1];
  if (last && last[firstHeader] === "") cleaned.pop();

  return { headers, rows: cleaned };
}

/**
 * Bid Manager report rows as records keyed by column header (data rows only;
 * see {@link parseBidManagerReport}). Empty cells are kept as "".
 */
export function csvToJson(csv: string): Record<string, string>[] {
  return parseBidManagerReport(csv).rows;
}

// =============================================================================
// Value Parsers
// =============================================================================

/**
 * Parse a numeric value from CSV, handling currency symbols and commas
 */
export function parseNumericValue(value: string | undefined): number {
  if (!value || value === "" || value === "-") return 0;

  const cleaned = value.replace(/[$,\s'"]/g, "");
  if (cleaned.endsWith("%")) {
    return parseFloat(cleaned.slice(0, -1)) / 100;
  }

  const num = parseFloat(cleaned);
  return isNaN(num) ? 0 : num;
}

/**
 * Parse integer value from CSV
 */
export function parseIntValue(value: string | undefined): number {
  if (!value || value === "" || value === "-") return 0;

  const cleaned = value.replace(/[,\s'"]/g, "");
  const num = parseInt(cleaned, 10);
  return isNaN(num) ? 0 : num;
}

/**
 * Parse a report's time bucket into an ISO 8601 form that sorts as text.
 *
 * Bid Manager writes its own formats (seen live, 2026-12-11): a day as
 * `2026/12/04`, a FILTER_WEEK bucket as `2026/11/29 - 2026/12/05`, a
 * FILTER_MONTH bucket as `2026/12`. They become:
 *   - day   → `YYYY-MM-DD`
 *   - week  → `YYYY-MM-DD`, the week's first day (which can fall before the
 *             requested start date when the range starts mid-week)
 *   - month → `YYYY-MM`
 */
export function parseDateValue(value: string | undefined): string | undefined {
  if (!value || value === "" || value === "-") return undefined;

  const cleaned = value.trim().replace(/^"|"$/g, "");

  // YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) return cleaned;

  // Bid Manager day (YYYY/MM/DD) or week (YYYY/MM/DD - YYYY/MM/DD): the (first) day
  const bmDay = /^(\d{4})\/(\d{2})\/(\d{2})(?:\s*-\s*\d{4}\/\d{2}\/\d{2})?$/.exec(cleaned);
  if (bmDay) return `${bmDay[1]}-${bmDay[2]}-${bmDay[3]}`;

  // Bid Manager month (YYYY/MM)
  const bmMonth = /^(\d{4})\/(\d{2})$/.exec(cleaned);
  if (bmMonth) return `${bmMonth[1]}-${bmMonth[2]}`;

  // MM/DD/YYYY
  if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(cleaned)) {
    const [month, day, year] = cleaned.split("/");
    return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  }

  // YYYYMMDD
  if (/^\d{8}$/.test(cleaned)) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4, 6)}-${cleaned.slice(6, 8)}`;
  }

  return cleaned;
}

// =============================================================================
// Bid Manager Field Mapping
// =============================================================================

/** Column name variations for Bid Manager reports */
const COLUMN_MAPPINGS = {
  date: ["Date", "date", "Day"],
  campaign: ["Campaign", "Campaign ID", "campaign"],
  advertiserId: ["Advertiser", "Advertiser ID", "advertiserId"],
  insertionOrder: ["Insertion Order", "IO", "insertionOrder"],
  lineItem: ["Line Item", "Line Item ID", "lineItem"],
  impressions: ["Impressions", "impressions"],
  clicks: ["Clicks", "clicks"],
  spend: [
    "Media Cost (Advertiser Currency)",
    "Total Media Cost (Advertiser Currency)",
    "Spend",
    "Media Cost",
  ],
  conversions: ["Total Conversions", "Conversions", "Post-Click Conversions"],
  revenue: ["Revenue (Advertiser Currency)", "Revenue", "Total Revenue"],
};

/**
 * Column carrying the time bucket for each time groupBy the historical tool
 * requests. The weekly/monthly names are the filters' display names from
 * `data/bid-manager-reference.json` (FILTER_WEEK → "Week", FILTER_MONTH →
 * "Month"). Before these existed only `Date`/`Day` were recognised, so every
 * weekly/monthly row had no date and the series came back empty, silently.
 */
export const TIME_COLUMNS_BY_GROUP_BY: Readonly<Record<string, readonly string[]>> = {
  FILTER_DATE: COLUMN_MAPPINGS.date,
  FILTER_WEEK: ["Week", "week"],
  FILTER_MONTH: ["Month", "month"],
};

/**
 * Get value from record using column name variations
 */
function getField(
  record: Record<string, string>,
  variations: readonly string[]
): string | undefined {
  for (const name of variations) {
    if (record[name] !== undefined) return record[name];
  }
  return undefined;
}

/**
 * Map generic record to typed Bid Manager row
 */
export function mapToBidManagerRow(
  record: Record<string, string>,
  timeColumns: readonly string[] = COLUMN_MAPPINGS.date
): ParsedRow {
  return {
    date: parseDateValue(getField(record, timeColumns)),
    campaign: getField(record, COLUMN_MAPPINGS.campaign),
    advertiserId: getField(record, COLUMN_MAPPINGS.advertiserId),
    insertionOrder: getField(record, COLUMN_MAPPINGS.insertionOrder),
    lineItem: getField(record, COLUMN_MAPPINGS.lineItem),
    impressions: parseIntValue(getField(record, COLUMN_MAPPINGS.impressions)),
    clicks: parseIntValue(getField(record, COLUMN_MAPPINGS.clicks)),
    spend: parseNumericValue(getField(record, COLUMN_MAPPINGS.spend)),
    conversions: parseIntValue(getField(record, COLUMN_MAPPINGS.conversions)),
    revenue: parseNumericValue(getField(record, COLUMN_MAPPINGS.revenue)),
  };
}

/**
 * Parse CSV and return typed Bid Manager rows
 */
export function parseCSVContent(
  csv: string,
  skipZeroRows: boolean = true,
  timeColumns: readonly string[] = COLUMN_MAPPINGS.date
): ParsedRow[] {
  const records = csvToJson(csv);
  const rows = records.map((record) => mapToBidManagerRow(record, timeColumns));

  if (skipZeroRows) {
    return rows.filter((row) => row.impressions > 0 || row.clicks > 0 || row.spend > 0);
  }

  return rows;
}

// =============================================================================
// Aggregation Functions
// =============================================================================

/**
 * Aggregate parsed rows into delivery metrics
 */
export function aggregateToDeliveryMetrics(rows: ParsedRow[]): DeliveryMetrics {
  return rows.reduce(
    (acc, row) => ({
      impressions: acc.impressions + row.impressions,
      clicks: acc.clicks + row.clicks,
      spend: acc.spend + row.spend,
      conversions: acc.conversions + row.conversions,
      revenue: acc.revenue + row.revenue,
    }),
    { impressions: 0, clicks: 0, spend: 0, conversions: 0, revenue: 0 }
  );
}

/**
 * Group rows by date and aggregate into historical data points
 */
export function aggregateToHistoricalData(rows: ParsedRow[]): HistoricalDataPoint[] {
  const byDate = new Map<string, ParsedRow[]>();

  for (const row of rows) {
    if (!row.date) continue;
    const existing = byDate.get(row.date) || [];
    existing.push(row);
    byDate.set(row.date, existing);
  }

  const result: HistoricalDataPoint[] = [];
  for (const [date, dateRows] of byDate) {
    result.push({
      date,
      metrics: aggregateToDeliveryMetrics(dateRows),
    });
  }

  return result.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Calculate performance metrics from delivery metrics
 */
export function calculatePerformanceMetrics(delivery: DeliveryMetrics): PerformanceMetrics {
  return calculateAllMetrics(delivery);
}

// =============================================================================
// Convenience Functions
// =============================================================================

/**
 * Parse CSV and return delivery metrics
 */
export function parseCSVToDeliveryMetrics(csv: string): DeliveryMetrics {
  const rows = parseCSVContent(csv);
  return aggregateToDeliveryMetrics(rows);
}

/**
 * Parse CSV and return historical data points, bucketed by the column that
 * belongs to the requested time groupBy (FILTER_DATE / FILTER_WEEK / FILTER_MONTH).
 */
export function parseCSVToHistoricalData(
  csv: string,
  timeGroupBy: string = "FILTER_DATE"
): HistoricalDataPoint[] {
  const timeColumns = TIME_COLUMNS_BY_GROUP_BY[timeGroupBy] ?? COLUMN_MAPPINGS.date;
  const rows = parseCSVContent(csv, true, timeColumns);
  return aggregateToHistoricalData(rows);
}

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { McpError, JsonRpcErrorCode } from "../mcp-errors.js";
import { getRequestContext } from "../observability/request-context.js";
import { attachWriteOutcome, refusedBeforeDispatch } from "./write-outcome.js";

/**
 * Header the platform sets, per call, to the accounts the connection selected
 * (comma-separated account ids). Absent: no restriction. Present but empty or
 * malformed: every call is refused (fail closed). See CROSS_SERVER_CONTRACT.md.
 */
export const ALLOWED_ACCOUNTS_HEADER = "x-cesteral-allowed-accounts";

/**
 * Tools that enumerate the accounts a credential can see. They run during
 * account discovery, before any account is selected (and a later change makes
 * them callable before an account is bound), so the allowlist never applies to
 * them. Keep this to tools that list accounts; a tool that acts on one belongs
 * under the allowlist.
 */
export const ACCOUNT_LISTING_TOOLS: ReadonlySet<string> = new Set([
  "amazon_dsp_list_advertisers",
  "amazon_dsp_list_profiles",
  "cm360_list_user_profiles",
  "dbm_list_advertisers",
  "dbm_list_partners",
  "gads_list_accounts",
  "linkedin_list_ad_accounts",
  "meta_list_ad_accounts",
  "msads_list_accounts",
  "pinterest_list_ad_accounts",
  "sa360_list_accounts",
  "snapchat_list_ad_accounts",
  "tiktok_list_advertisers",
]);

/**
 * Tools that cannot be tied to one account from their input, so an account
 * allowlist cannot be applied to them: raw GraphQL and bid-list calls name an
 * account only inside a query string or a free-form body (or not at all), and
 * TTD's report-schedule listing spans every advertiser under the partner. While
 * the connection carries an allowlist they are unavailable: refused before any
 * upstream request. With no allowlist they run as before. A tool of this kind
 * is added here. Runtime only: no definition changes, so no `definitionHash`
 * moves.
 */
export const ALLOWLIST_UNENFORCEABLE_TOOLS: ReadonlySet<string> = new Set([
  "ttd_graphql_query",
  "ttd_graphql_query_bulk",
  "ttd_graphql_mutation_bulk",
  "ttd_manage_bid_list",
  "ttd_bulk_manage_bid_lists",
  "ttd_list_report_schedules",
]);

/**
 * Tools that cannot be tied to one account only when a given argument is
 * present: the value names a record whose owning account the call does not
 * state. Tool name to that argument. Unavailable under an allowlist in that case.
 */
export const ALLOWLIST_UNENFORCEABLE_WITH_ARGUMENT: Readonly<Record<string, string>> = {
  ttd_manage_seed: "seedId",
};

/**
 * Refuse a tool that cannot be tied to an allowed account, when the connection
 * carries an allowlist. Header absent: no restriction. Raised before any
 * upstream request.
 *
 * @param args the arguments as sent
 */
export function assertAllowlistEnforceable(toolName: string, args?: unknown): void {
  if (currentAllowedAccounts() === undefined) return;
  const argument = ALLOWLIST_UNENFORCEABLE_WITH_ARGUMENT[toolName];
  const present =
    argument !== undefined &&
    args !== null &&
    typeof args === "object" &&
    (args as Record<string, unknown>)[argument] !== undefined;
  if (!ALLOWLIST_UNENFORCEABLE_TOOLS.has(toolName) && !present) return;
  refuse(
    `${toolName}${present ? ` with ${argument}` : ""} cannot be tied to an account on this connection's allowlist (${ALLOWED_ACCOUNTS_HEADER} / ${ALLOWED_ACCOUNTS_META_KEY}), so it is unavailable while the connection is restricted to specific accounts. Nothing was sent.`
  );
}

/**
 * Refuse a call that names an account key the tool does not declare, when the
 * connection carries an allowlist. Header absent: no restriction.
 *
 * @param rawPaths    account-key paths in the arguments as sent
 * @param parsedPaths account-key paths left after the schema parse
 */
export function assertNoUndeclaredAccountKeys(
  toolName: string,
  rawPaths: readonly string[],
  parsedPaths: readonly string[]
): void {
  if (currentAllowedAccounts() === undefined) return;
  const declared = new Set(parsedPaths);
  const undeclared = rawPaths.filter((p) => !declared.has(p));
  if (undeclared.length === 0) return;
  refuse(
    `${toolName} does not declare ${undeclared.join(", ")}. A restricted connection refuses an argument the tool does not declare. Nothing was sent.`
  );
}

/**
 * The tools an account-unbound session (opened without the account header,
 * #447/#453) may run: the account-listing tools above, and each server's
 * `*_search_tools` (it reads only the server's own registry). One list serves
 * the allowlist exemption and the unbound-session gate, so a tool cannot be
 * exempt from one and not the other. A listing tool that cannot answer without
 * a bound account refuses in its own logic (TikTok's, when the session carries
 * no app id and secret).
 */
export function isAccountFreeTool(toolName: string): boolean {
  return ACCOUNT_LISTING_TOOLS.has(toolName) || toolName.endsWith("_search_tools");
}

/** What one account id may look like: ids, `act_` ids, URNs, `customers/123`, `123-456-7890`. */
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_:.\-/]*$/;

/**
 * Parse the allowlist header. `undefined` means the header is absent (no
 * restriction). An empty list means "refuse everything": the header was
 * present but empty, or any entry was empty or not an account id.
 */
export function parseAllowedAccountsHeader(raw: string | null | undefined): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const entries = raw.split(",").map((entry) => entry.trim());
  if (entries.length === 0 || entries.some((e) => e === "" || !ACCOUNT_ID_PATTERN.test(e))) {
    return [];
  }
  return entries;
}

/** One form per account, so `act_123`, `123` and `123-456-7890` compare as the platform does. */
export function normalizeAccountId(id: string): string {
  let out = id.trim();
  if (out.startsWith("act_")) out = out.slice(4);
  const urn = /^urn:li:sponsoredAccount:(.+)$/.exec(out);
  if (urn) out = urn[1];
  if (out.startsWith("customers/")) out = out.slice("customers/".length);
  if (/^\d+(-\d+)+$/.test(out)) out = out.replaceAll("-", "");
  return out;
}

/**
 * Key of the per-call allowlist in a `tools/call` request's `params._meta`
 * (#505): an array of account ids, the same ids the header carries. It lifts
 * the header's 16 KiB ceiling (the body may be 10 MB). Absent: no restriction
 * from this source. Present but not a non-empty array of account ids: every
 * call is refused (fail closed). See CROSS_SERVER_CONTRACT.md.
 */
export const ALLOWED_ACCOUNTS_META_KEY = "cesteral/allowedAccounts" as const;

/**
 * Header value that says "the list is in `params._meta`". It is not an account
 * id (it starts with `@`), so a connector that predates `_meta` support reads
 * it as malformed and refuses every call: moving the list into the body can
 * never widen access on an old connector. A connector that supports it takes
 * the `_meta` list alone, and refuses everything when that list is absent.
 */
export const ALLOWED_ACCOUNTS_IN_META = "@meta" as const;

/**
 * What a connector that supports the `_meta` list advertises on its discovery
 * card (`account_selection`), so a caller moves the list out of the header only
 * after the connector has said it reads it.
 */
export const ACCOUNT_SELECTION_DECLARATION = {
  version: 1,
  header: "X-Cesteral-Allowed-Accounts",
  metaKey: ALLOWED_ACCOUNTS_META_KEY,
  headerValueForMetaOnly: ALLOWED_ACCOUNTS_IN_META,
  combine: "intersection",
} as const;

/** True when the header defers to the `_meta` list (its value is exactly {@link ALLOWED_ACCOUNTS_IN_META}). */
export function headerDefersToMeta(raw: string | null | undefined): boolean {
  return typeof raw === "string" && raw.trim() === ALLOWED_ACCOUNTS_IN_META;
}

/**
 * Parse the `_meta` allowlist of one `tools/call` request. `undefined`: the key
 * is absent (no restriction from this source). `[]`: refuse everything (the
 * value is not an array, is empty, or holds an entry that is not an account id).
 * Never cut: a list is taken whole or refused whole.
 */
export function parseAllowedAccountsMeta(meta: unknown): string[] | undefined {
  if (meta === null || typeof meta !== "object") return undefined;
  if (!Object.prototype.hasOwnProperty.call(meta, ALLOWED_ACCOUNTS_META_KEY)) return undefined;
  const value = (meta as Record<string, unknown>)[ALLOWED_ACCOUNTS_META_KEY];
  if (!Array.isArray(value) || value.length === 0) return [];
  const entries: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return [];
    const trimmed = entry.trim();
    if (trimmed === "" || !ACCOUNT_ID_PATTERN.test(trimmed)) return [];
    entries.push(trimmed);
  }
  return entries;
}

/**
 * The allowlist one tool call runs under, from the request's header and its
 * `params._meta`. Either source can only narrow the other:
 *
 * - header says {@link ALLOWED_ACCOUNTS_IN_META}: the `_meta` list alone; refuse
 *   everything when it is absent.
 * - both present: their intersection (compared after {@link normalizeAccountId});
 *   an empty intersection refuses everything.
 * - one present: that one. Neither: `undefined` (no restriction).
 */
export function resolveAllowedAccounts(input: {
  header: string[] | undefined;
  headerDefersToMeta: boolean;
  meta: string[] | undefined;
}): string[] | undefined {
  const { header, meta } = input;
  if (input.headerDefersToMeta) return meta ?? [];
  if (header === undefined) return meta;
  if (meta === undefined) return header;
  const permitted = new Set(meta.map(normalizeAccountId));
  return header.filter((id) => permitted.has(normalizeAccountId(id)));
}

/** The allowlist of the request in flight, or `undefined` when the request set none. */
export function currentAllowedAccounts(): string[] | undefined {
  const value = getRequestContext()?.allowedAccounts;
  return Array.isArray(value) ? (value as string[]) : undefined;
}

function refuse(message: string): never {
  const error = new McpError(JsonRpcErrorCode.InvalidParams, message);
  // Raised before any upstream request: a declared write tool reports a refusal.
  throw attachWriteOutcome(error, refusedBeforeDispatch(error));
}

/**
 * Refuse the call when the connection's allowlist (`X-Cesteral-Allowed-Accounts`)
 * is present and does not permit it. Header absent: no restriction.
 *
 * @param account   The account the call targets; `undefined` when the call
 *                  names none (only an empty allowlist then refuses).
 * @param paramName The input parameter name, used in the error message.
 */
export function assertAccountAllowed(account: string | undefined, paramName: string): void {
  const allowed = currentAllowedAccounts();
  if (allowed === undefined) return;
  if (allowed.length === 0) {
    refuse(
      `The account allowlist (${ALLOWED_ACCOUNTS_HEADER} header, ${ALLOWED_ACCOUNTS_META_KEY} in _meta) is empty or malformed, or the two share no account, so this connection permits no account. Nothing was sent.`
    );
  }
  if (account === undefined) return;
  const wanted = normalizeAccountId(account);
  if (!allowed.some((a) => normalizeAccountId(a) === wanted)) {
    refuse(
      `${paramName} '${account}' is not among the accounts this connection permits. Nothing was sent.`
    );
  }
}

/**
 * Refuse a read that spans more than one account (a partner-wide or
 * organisation-wide listing) when the connection's allowlist
 * (`X-Cesteral-Allowed-Accounts`) is present. Such a listing returns other
 * accounts' data, which the allowlist exists to keep out of this connection.
 * Header absent: no restriction, nothing happens. Raised before any upstream
 * request.
 *
 * @param what What is being listed, named in the message (for example
 *             "listing 'advertiser' entities by partnerId").
 */
export function assertMultiAccountReadAllowed(what: string): void {
  if (currentAllowedAccounts() === undefined) return;
  throw new McpError(
    JsonRpcErrorCode.InvalidParams,
    `${what} spans every account under the partner, but this connection is restricted to specific accounts (${ALLOWED_ACCOUNTS_HEADER} / ${ALLOWED_ACCOUNTS_META_KEY}). ` +
      "List one permitted account instead (pass its advertiserId). Nothing was sent."
  );
}

/**
 * Fail-fast guard for single-account session binding.
 *
 * Several platform tools declare a REQUIRED account-scoping parameter in their
 * Zod input schema (e.g. `advertiserId`, `adAccountId`, `profileId`) but their
 * handlers do not read it — the account bound to the session at authentication
 * time is always used instead. Without this guard, a caller that names account
 * B while the session is bound to account A has its call (including writes)
 * silently execute against account A. That is a wrong-account execution the
 * schema actively lies about.
 *
 * Call this immediately after resolving the session services in any handler
 * that declares the scoping parameter but delegates account selection to the
 * session-bound client. It turns the silent mismatch into a loud
 * `InvalidParams` error, raised before any upstream request, so a declared write
 * tool reports it as a refusal.
 *
 * It also applies the per-call allowlist header: the account the call will
 * act on (the declared one, else the bound one) must be on it.
 *
 * @param declared  The caller-supplied scoping value from the tool input. When
 *                  `undefined` (parameter omitted / optional), no mismatch
 *                  assertion is made — the session-bound account is used.
 * @param bound     The account id the session is actually bound to.
 * @param paramName The input parameter name, used in the error message.
 *
 * @throws {McpError} `JsonRpcErrorCode.InvalidParams` when `declared` is set and
 *                    does not equal `bound`, or when the allowlist forbids it.
 */
export function assertAccountScope(
  declared: string | undefined,
  bound: string,
  paramName: string
): void {
  if (declared !== undefined && declared !== bound) {
    const error = new McpError(
      JsonRpcErrorCode.InvalidParams,
      `${paramName} '${declared}' does not match this session's account '${bound}'. This session is bound to a single account.`
    );
    throw attachWriteOutcome(error, refusedBeforeDispatch(error));
  }
  assertAccountAllowed(declared ?? bound, paramName);
}

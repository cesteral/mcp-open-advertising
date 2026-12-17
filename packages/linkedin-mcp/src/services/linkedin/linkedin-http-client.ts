// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { Logger } from "pino";
import type { LinkedInAuthAdapter } from "../../auth/linkedin-auth-adapter.js";
import { McpError, mapHttpStatusToJsonRpc, readErrorBody } from "@cesteral/shared";
import { executeWithRetry, fetchWithTimeout, buildMultipartFormData } from "@cesteral/shared";
import type { RequestContext, RetryConfig } from "@cesteral/shared";
import { withLinkedInApiSpan } from "../../utils/platform.js";
import { encodeRestliQuery, type RestliQueryParams } from "./restli-query.js";

/** LinkedIn error response shape */
interface LinkedInApiError {
  serviceErrorCode?: number;
  message?: string;
  status?: number;
}

function buildLinkedInNextAction(
  status: number,
  errorBody: string,
  defaultHint: string | undefined
): string | undefined {
  if (status === 401) {
    return "Renew the LinkedIn access token. Tokens are short-lived; regenerate at https://www.linkedin.com/developers/tools/oauth/token-generator and update LINKEDIN_ACCESS_TOKEN.";
  }
  if (status === 403) {
    if (/scope/i.test(errorBody)) {
      return "The token is missing a required scope. Marketing API needs r_ads, rw_ads, r_ads_reporting (and rw_organization_admin for company-page work). Re-authorize with the missing scope.";
    }
    return "Verify the authenticated user has Marketing API access for this ad account. Use linkedin_list_ad_accounts to confirm and check role assignments in Campaign Manager.";
  }
  if (status === 404) {
    return "Verify the URN/ID with linkedin_list_entities or linkedin_list_ad_accounts. LinkedIn IDs are URNs (e.g., urn:li:sponsoredAccount:123) — partial numeric IDs are rejected.";
  }
  return defaultHint;
}

/**
 * LinkedIn's own error fields, kept on `McpError.data` for the write outcome. An
 * answer that is not a JSON object (a proxy's plain text, an HTML page) yields
 * none, so it is never read as LinkedIn rejecting the write.
 */
function linkedinErrorData(_status: number, errorBody: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(errorBody);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const body = parsed as { code?: unknown; serviceErrorCode?: unknown };
    return {
      ...(typeof body.code === "string" ? { linkedinCode: body.code } : {}),
      ...(typeof body.serviceErrorCode === "number"
        ? { linkedinServiceErrorCode: body.serviceErrorCode }
        : {}),
    };
  } catch {
    return {};
  }
}

export const LINKEDIN_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  initialBackoffMs: 2_000,
  maxBackoffMs: 30_000,
  timeoutMs: 30_000,
  platformName: "LinkedIn",
  tokenExpiryHint: "LinkedIn token expired. Regenerate at linkedin.com/developers.",
};

/**
 * HTTP client for LinkedIn Marketing API requests.
 *
 * Handles authentication via Bearer token in Authorization header,
 * LinkedIn-Version header injection, retry with exponential backoff,
 * and LinkedIn-specific error parsing and rate limit header logging.
 */
export class LinkedInHttpClient {
  constructor(
    private authAdapter: LinkedInAuthAdapter,
    private baseUrl: string,
    private apiVersion: string,
    private logger: Logger
  ) {}

  /**
   * Make an authenticated GET request to the LinkedIn API.
   *
   * `params` are serialized in Rest.li 2.0 syntax (see restli-query.ts): pass
   * arrays and records as values (`accounts: [urn]`,
   * `dateRange: { start: {...} }`), never pre-encoded strings or 1.0-style
   * `key[0]` / `a.b.c` names.
   */
  async get(
    path: string,
    params?: RestliQueryParams,
    context?: RequestContext,
    options?: { restliMethod?: "FINDER" }
  ): Promise<unknown> {
    const url = this.buildUrl(path, params);
    return this.request(url, context, {
      method: "GET",
      ...(options?.restliMethod ? { headers: { "X-Restli-Method": options.restliMethod } } : {}),
    });
  }

  /**
   * Make an authenticated POST request to the LinkedIn API.
   * LinkedIn expects JSON body for write operations.
   */
  async post(
    path: string,
    data?: Record<string, unknown>,
    context?: RequestContext
  ): Promise<unknown> {
    const url = this.buildUrl(path);
    return this.request(url, context, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
  }

  /**
   * Make an authenticated PATCH request to the LinkedIn API.
   * Used for partial updates with X-Restli-Method: PARTIAL_UPDATE.
   * `params` are Rest.li 2.0 query parameters, as for `get` (a conversion rule's
   * item path takes `account`).
   */
  async patch(
    path: string,
    data?: Record<string, unknown>,
    context?: RequestContext,
    params?: RestliQueryParams
  ): Promise<unknown> {
    const url = this.buildUrl(path, params);
    return this.request(url, context, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Restli-Method": "PARTIAL_UPDATE",
      },
      body: data !== undefined ? JSON.stringify({ patch: { $set: data } }) : undefined,
    });
  }

  /**
   * Make an authenticated DELETE request.
   *
   * Sends `X-RestLi-Method: DELETE`: LinkedIn's Creatives page says the header
   * "must be included" on a creative delete (read 2026-11-14), and LinkedIn's
   * official clients send it on every delete.
   */
  async delete(
    path: string,
    context?: RequestContext,
    params?: RestliQueryParams
  ): Promise<unknown> {
    const url = this.buildUrl(path, params);
    return this.request(url, context, {
      method: "DELETE",
      headers: { "X-Restli-Method": "DELETE" },
    });
  }

  /**
   * Make an authenticated POST request with multipart/form-data body.
   * LinkedIn-Version header is automatically added via the request() method.
   */
  async postMultipart(
    path: string,
    fields: Record<string, string>,
    fileField: string,
    fileBuffer: Buffer,
    filename: string,
    fileContentType: string,
    context?: RequestContext
  ): Promise<unknown> {
    const { body, contentType } = buildMultipartFormData(
      fields,
      fileField,
      fileBuffer,
      filename,
      fileContentType
    );
    const url = this.buildUrl(path);
    return this.request(url, context, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body,
    });
  }

  /**
   * PUT bytes to an upload URL an initializeUpload action returned, and hand
   * back the response's ETag (a video part's id for finalizeUpload).
   *
   * The upload URL is a `dms-uploads` URL, not a Rest.li resource: neither of
   * LinkedIn's upload samples sends LinkedIn-Version or the Rest.li protocol
   * header to it, so neither is sent. An image PUT carries the OAuth token; a
   * video part PUT does not accept one (LinkedIn Vector Asset page, read
   * 2026-11-16), so `withAccessToken` is the caller's choice.
   */
  async putBinary(
    uploadUrl: string,
    buffer: Buffer,
    contentType: string,
    options: { withAccessToken: boolean },
    context?: RequestContext
  ): Promise<{ etag: string | null }> {
    return withLinkedInApiSpan("api.binary.PUT", uploadUrl, async (span) => {
      span.setAttribute("http.request.method", "PUT");
      span.setAttribute("http.url", uploadUrl);
      const headers: Record<string, string> = { "Content-Type": contentType };
      if (options.withAccessToken) {
        headers.Authorization = `Bearer ${await this.authAdapter.getAccessToken()}`;
      }
      const response = await fetchWithTimeout(uploadUrl, 300_000, context, {
        method: "PUT",
        headers,
        body: buffer,
      });
      span.setAttribute("http.response.status_code", response.status);
      if (!response.ok) {
        const errorBody = await readErrorBody(response);
        throw new McpError(
          mapHttpStatusToJsonRpc(response.status),
          `LinkedIn binary PUT failed: ${response.status} ${response.statusText}. ${errorBody.substring(0, 200)}`
        );
      }
      return { etag: response.headers.get("etag") };
    });
  }

  private buildUrl(path: string, params?: RestliQueryParams): string {
    // Callers supply the whole path (/rest/... or legacy /v2/...), so this
    // helper needs no surface knowledge of its own.
    //
    // The query string is concatenated, NOT set through URL.searchParams:
    // URLSearchParams percent-encodes Rest.li 2.0's structural characters
    // (`List(`, `(`, `:`, `,`) and double-encodes an already-encoded URN, so it
    // cannot produce a valid 2.0 query at all.
    const baseUrlNoTrailing = this.baseUrl.replace(/\/$/, "");
    const url = `${baseUrlNoTrailing}${path}`;
    const query = params ? encodeRestliQuery(params) : "";
    if (!query) return url;
    return `${url}${url.includes("?") ? "&" : "?"}${query}`;
  }

  /**
   * Encode a URN for use in a URL path segment.
   * e.g., "urn:li:sponsoredAccount:123" -> "urn%3Ali%3AsponsoredAccount%3A123"
   */
  static encodeUrn(urn: string): string {
    return encodeURIComponent(urn);
  }

  private async request(
    url: string,
    context?: RequestContext,
    options?: RequestInit
  ): Promise<unknown> {
    const apiVersion = this.apiVersion;
    const method = options?.method || "GET";

    return withLinkedInApiSpan(`api.${method}`, url, async (span) => {
      span.setAttribute("http.request.method", method);
      span.setAttribute("http.url", url);
      const response = await executeWithRetry(LINKEDIN_RETRY_CONFIG, {
        url,
        fetchOptions: options,
        context,
        logger: this.logger,
        fetchFn: fetchWithTimeout,
        // Read the body here, not in executeWithRetry: a Rest.li CREATE answers
        // 201 with an EMPTY body, which its JSON parse cannot read (see
        // readLinkedInResponse). Failures are recorded and thrown as before.
        rawResponse: true,
        getHeaders: async () => {
          const accessToken = await this.authAdapter.getAccessToken();
          return {
            Authorization: `Bearer ${accessToken}`,
            "LinkedIn-Version": apiVersion,
            "X-Restli-Protocol-Version": "2.0.0",
          };
        },
        mapStatusCode: (status: number, _body: string) => mapHttpStatusToJsonRpc(status),
        parseErrorBody: (body: string) => {
          try {
            const parsed = JSON.parse(body) as LinkedInApiError;
            return parsed.message ?? body.substring(0, 500);
          } catch {
            return body.substring(0, 500);
          }
        },
        buildNextAction: buildLinkedInNextAction,
        buildErrorData: linkedinErrorData,
      });
      return readLinkedInResponse(response);
    });
  }
}

/** Rest.li's response header carrying a created entity's key. */
const RESTLI_CREATED_ID_HEADER = "x-restli-id";

/**
 * The value of a successful LinkedIn response.
 *
 * A Rest.li CREATE answers `201 Created` with NO body; the new entity's key is
 * in the `x-restli-id` response header. That is the CREATE fixture of both of
 * LinkedIn's official clients — linkedin-api-js-client @ e4a1fae
 * `tests/restli-client.test.ts` (`data: null, status: 201, headers:
 * { 'x-restli-id': 123 }`; read by `lib/utils/restli-utils.ts
 * getCreatedEntityId`) and linkedin-api-python-client @ 6331e52
 * `tests/clients/restli/client_test.py` (`"json": None, "status": 201`).
 * Not exercised against LinkedIn.
 * Parsing every non-204 success as JSON made a create that LinkedIn had
 * committed throw `Unexpected end of JSON input`, losing the new id and
 * inviting a retry that creates a duplicate (#236).
 *
 * So: an empty body reads as `{}` (as a 204 already did), and a created key is
 * surfaced as `id` unless the body already carries one. The key arrives
 * percent-encoded (`urn%3Ali%3AsponsoredCreative%3A123`) and is decoded; a
 * compound Rest.li key would keep its `(k:v)` structure.
 */
async function readLinkedInResponse(response: Response): Promise<unknown> {
  const text = response.status === 204 ? "" : await response.text();
  const body: unknown = text.trim() === "" ? {} : JSON.parse(text);
  const createdId = response.headers.get(RESTLI_CREATED_ID_HEADER);
  if (createdId && body !== null && typeof body === "object" && !Array.isArray(body)) {
    if (!("id" in body)) return { ...body, id: decodeRestliKey(createdId) };
  }
  return body;
}

function decodeRestliKey(key: string): string {
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}

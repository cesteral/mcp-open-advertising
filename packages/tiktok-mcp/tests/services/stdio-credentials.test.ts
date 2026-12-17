import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import type { Logger } from "pino";
import type { AppConfig } from "../../src/config/index.js";
import { buildEnvAuthAdapter, buildSessionServices } from "../../src/services/session-wiring.js";

// Stdio takes its credentials from env vars through the same adapter builder as
// the none/jwt HTTP modes (src/index.ts), so the app's id and secret reach the
// session and tiktok_list_advertisers can take the oauth2/advertiser/get/ path.
const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;
(logger as unknown as { child: () => Logger }).child = () => logger;

const cfg = (over: Partial<AppConfig>): AppConfig =>
  ({
    tiktokApiBaseUrl: "https://business-api.tiktok.com",
    tiktokApiVersion: "v1.3",
    tiktokReportPollIntervalMs: 1,
    tiktokReportMaxPollAttempts: 1,
    tiktokAdvertiserId: "1111111111",
    tiktokAccessToken: "fake-token",
    ...over,
  }) as AppConfig;

describe("stdio credential wiring", () => {
  it("src/index.ts builds the stdio adapter with buildEnvAuthAdapter", () => {
    const src = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8");
    expect(src).toMatch(/buildEnvAdapter:\s*\(\)\s*=>\s*buildEnvAuthAdapter\(mcpConfig\)/);
    expect(src).not.toContain("new TikTokAccessTokenAdapter");
  });

  it("with an app id and secret the session can list authorized advertisers", () => {
    const adapter = buildEnvAuthAdapter(
      cfg({ tiktokAppId: "fake-app-id", tiktokAppSecret: "fake-app-secret" })
    );
    expect(adapter).toBeDefined();
    expect(buildSessionServices(cfg({}), adapter!, logger).canListAuthorizedAdvertisers).toBe(true);
  });

  it("without the app credentials it reads only the bound advertiser", () => {
    const adapter = buildEnvAuthAdapter(cfg({}));
    expect(buildSessionServices(cfg({}), adapter!, logger).canListAuthorizedAdvertisers).toBe(
      false
    );
  });

  it("half an app pair does not enable listing", () => {
    const adapter = buildEnvAuthAdapter(cfg({ tiktokAppId: "fake-app-id" }));
    expect(buildSessionServices(cfg({}), adapter!, logger).canListAuthorizedAdvertisers).toBe(
      false
    );
  });
});

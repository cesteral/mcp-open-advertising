import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The app-wide limiter (#503) is one per process and keeps throttle holds:
    // tests that stub TikTok's throttle codes would hold endpoints for the rest
    // of the file. Its own tests build a limiter of their own.
    env: { TIKTOK_APP_QUOTA_STORE: "off" },
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "html"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/index.ts", "src/config/**", "dist/**"],
      thresholds: { lines: 50, branches: 40, functions: 50, statements: 50 },
    },
  },
});

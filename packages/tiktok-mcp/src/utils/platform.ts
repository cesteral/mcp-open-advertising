// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import {
  createLogger,
  createPlatformSpanHelper,
  createPlatformRateLimiter,
} from "@cesteral/shared";
import { mcpConfig } from "../config/index.js";
import { createTikTokAppRateLimiter } from "../services/tiktok/app-quota/index.js";

export const withTikTokApiSpan = createPlatformSpanHelper("tiktok");
export const rateLimiter = createPlatformRateLimiter("tiktok", mcpConfig.tiktokRateLimitPerMinute);
/** The app-wide, per-endpoint limiter every session shares (#503); undefined when off. */
export const appRateLimiter = createTikTokAppRateLimiter(
  mcpConfig,
  createLogger("tiktok-app-quota")
);

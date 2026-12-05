// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect } from "vitest";
import { formatPreviewMessage, PREVIEW_COMPLETE_MESSAGE } from "../../src/index.js";

const TS = "2026-12-05T00:00:00.000Z";

describe("formatPreviewMessage (owner ruling, 5 Dec 2026)", () => {
  it("opens with the ruling's exact sentence", () => {
    expect(PREVIEW_COMPLETE_MESSAGE).toBe("Preview complete. No changes were sent.");
    const text = formatPreviewMessage({
      platform: "CM360",
      subject: "bulk-updating 2 campaign(s)",
      dryRun: {
        wouldSucceed: true,
        validationErrors: [],
        validationSource: "symbolic",
        expectedEffectSource: "symbolic",
      },
      timestamp: TS,
    });
    expect(text).toBe(
      [
        "Preview complete. No changes were sent.",
        "Previewed: bulk-updating 2 campaign(s).",
        "Checked: this connector's own rules only; CM360 was not asked to validate the request.",
        "Expected result: projected by this connector, not by CM360.",
        "Outcome: would succeed.",
        "",
        `Timestamp: ${TS}`,
      ].join("\n")
    );
  });

  it("says the platform validated only when its own validator ran", () => {
    const text = formatPreviewMessage({
      platform: "Google Ads",
      subject: "creating entity",
      dryRun: {
        wouldSucceed: false,
        validationErrors: [{ code: "GOOGLE_ADS_VALIDATION", message: "budget too low" }],
        validationSource: "native_validator",
        expectedStateSource: "none",
      },
      timestamp: TS,
    });
    expect(text).toContain("Checked: Google Ads validated the request without applying it.");
    expect(text).not.toContain("Expected result");
    expect(text).toContain("Outcome: would FAIL.\n  - [GOOGLE_ADS_VALIDATION] budget too low");
  });

  it("a symbolic preview never reads as the platform's check", () => {
    const text = formatPreviewMessage({
      platform: "Pinterest",
      subject: "creating campaign",
      dryRun: {
        wouldSucceed: true,
        validationErrors: [],
        validationSource: "symbolic",
        expectedStateSource: "server_symbolic_apply",
      },
      timestamp: TS,
    });
    expect(text).not.toContain("Pinterest validated");
    expect(text).toContain("Pinterest was not asked to validate the request.");
  });

  it("says so when no validation ran", () => {
    const text = formatPreviewMessage({
      platform: "Meta",
      subject: "x",
      dryRun: {
        wouldSucceed: true,
        validationErrors: [],
        validationSource: "none",
        expectedStateSource: "native_simulator",
      },
      timestamp: TS,
    });
    expect(text).toContain("Checked: no validation ran.");
    expect(text).toContain("Expected result: from Meta's own simulation.");
  });

  it("takes a custom verdict and appends details verbatim", () => {
    const text = formatPreviewMessage({
      platform: "The Trade Desk",
      subject: "bulk mutation job over 3 input(s)",
      dryRun: {
        wouldSucceed: false,
        validationErrors: [],
        validationSource: "symbolic",
        expectedEffectSource: "none",
      },
      timestamp: TS,
      outcome: { pass: "would be submitted", fail: "would be REFUSED" },
      details: "\nCopy adjustments:\n  - status forced to PAUSED",
    });
    expect(text).toContain(
      "Outcome: would be REFUSED.\nCopy adjustments:\n  - status forced to PAUSED\n\nTimestamp:"
    );
    expect(text).not.toMatch(/dry[- ]run/i);
  });
});

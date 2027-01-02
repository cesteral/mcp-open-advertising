// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// #202. Two properties are worth pinning here, and they are different:
//
//   1. The SHIPPED ledger actually describes the code. This runs against the
//      real platform-facts.json and the real repo, not a fixture — a fixture
//      would let the ledger drift from the config files without any test
//      noticing, which is the exact failure the ledger exists to prevent.
//   2. An expired fact is NOT current, and being unable to check it does not
//      make it fresh.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  validateLedger,
  checkCodeRefs,
  assessFreshness,
  REFRESH_DAYS,
} from "../check/check-platform-facts.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ledger = JSON.parse(readFileSync(join(ROOT, "platform-facts.json"), "utf-8"));

describe("the shipped ledger", () => {
  it("is structurally valid", () => {
    expect(validateLedger(ledger)).toEqual([]);
  });

  it("points at code that exists and still carries the declared value", () => {
    // The load-bearing check. If someone bumps a pinned API version without
    // touching the ledger, this is what says so.
    expect(checkCodeRefs(ledger, ROOT)).toEqual([]);
  });

  // Derived from registry.json, so a new server is covered the day it is
  // registered rather than when someone remembers to extend a list here.
  const servers = JSON.parse(readFileSync(join(ROOT, "registry.json"), "utf-8")).servers;
  const API_SURFACE_CLASSES = new Set([
    "versioned-base-url",
    "unversioned-base-url",
    "date-versioned-header",
  ]);

  it.each(servers.map((s) => s.package))("%s pins its API base URL or version", (pkg) => {
    const classes = ledger.facts.filter((f) => f.package === pkg).map((f) => f.class);
    expect(
      classes.some((c) => API_SURFACE_CLASSES.has(c)),
      `${pkg} has no base-URL or API-version fact in platform-facts.json`
    ).toBe(true);
  });

  it.each(servers.map((s) => s.package))("%s pins its default rate limit", (pkg) => {
    // The `<platform>.rate_limit_default` fact is what stops a default being
    // raised without touching the ledger (CLAUDE.md, Platform-Facts Ledger).
    const ids = ledger.facts.filter((f) => f.package === pkg).map((f) => f.id);
    expect(
      ids.some((id) => id.endsWith(".rate_limit_default")),
      `${pkg} has no <platform>.rate_limit_default fact in platform-facts.json`
    ).toBe(true);
  });

  // Facts someone actually re-checked, and when. Adding to this set is the
  // reviewed act of claiming a fact is verified; it is never inferred from the
  // ledger's own `status`, which is what a wrong claim would edit.
  const VERIFIED = new Map([
    ["google_ads.conversions_up_to_90_days_late", "2027-01-02"],
    ["snapchat.stats_report_dimension", "2026-09-30"],
    ["snapchat.stats_day_bounds_account_timezone", "2026-09-30"],
    ["snapchat.campaign_objective_v2", "2026-09-30"],
    ["tiktok.async_report_download_endpoint", "2026-09-30"],
    ["tiktok.async_task_statuses", "2026-09-30"],
    ["tiktok.async_report_create_options", "2026-09-30"],
    ["dv360.line_item_eu_political_ads_declaration", "2026-12-10"],
    ["tiktok.legacy_create_cutoff_2027", "2026-11-13"],
    ["tiktok.smart_plus_objectives", "2026-11-13"],
    ["tiktok.smart_plus_legacy_compat", "2026-11-13"],
    ["tiktok.campaign_copy_task", "2026-12-07"],
    ["tiktok.app_endpoint_rate_limits", "2026-12-19"],
    ["tiktok.throttle_suspension", "2026-12-19"],
    ["ttd.bulk_mutation_variable_binding", "2026-10-01"],
    ["ttd.bulk_job_poll_fields", "2026-10-01"],
    ["ttd.bulk_mutation_limits", "2026-10-01"],
    ["google_ads.api_version", "2026-11-13"],
    // Read with curl from Google's Developer token, Access levels and AuthorizationErrorEnum pages.
    ["google_ads.developer_token_sunset", "2026-12-10"],
    ["dv360.api_version", "2026-11-13"],
    ["dbm.api_version", "2026-11-13"],
    ["cm360.api_version", "2026-11-13"],
    ["sa360.reporting_api_version", "2026-11-13"],
    ["sa360.legacy_api_version", "2026-11-13"],
    ["ttd.api_version", "2026-11-13"],
    ["amazon_dsp.refresh_token_expires_at_365_days", "2026-11-13"],
    ["amazon_dsp.commitments_profile_scope_header", "2026-12-11"],
    ["amazon_dsp.campaign_adgroup_not_removable", "2026-12-11"],
    ["amazon_dsp.ad_group_create_live_requirements", "2026-12-11"],
    ["amazon_dsp.product_categories_api", "2026-12-11"],
    ["linkedin.api_version", "2026-11-13"],
    ["linkedin.rest_is_the_versioned_surface", "2026-10-01"],
    ["linkedin.campaigns_are_account_scoped", "2026-10-01"],
    ["linkedin.campaign_groups_are_account_scoped", "2026-10-01"],
    ["linkedin.ad_analytics_path", "2026-10-01"],
    ["linkedin.ad_targeting_facets_path", "2026-10-01"],
    ["linkedin.rest_uses_cursor_pagination", "2026-11-16"],
    ["linkedin.creatives_need_schema_rewrite", "2026-11-14"],
    ["linkedin.restli_protocol_header", "2026-10-01"],
    ["linkedin.ad_analytics_fields", "2026-10-01"],
    ["linkedin.ad_analytics_pivots", "2026-10-01"],
    ["linkedin.ad_analytics_limits", "2026-10-01"],
    ["linkedin.rate_limit_daily_per_app_member", "2026-10-01"],
    ["linkedin.ad_targeting_entities_finders", "2026-10-01"],
    ["linkedin.ad_targeting_facet_urns", "2026-10-01"],
    ["linkedin.ad_targeting_value_urns", "2026-10-01"],
    ["linkedin.targeting_criteria_shape", "2026-10-01"],
    ["linkedin.locations_are_typeahead_only", "2026-10-01"],
    ["linkedin.ad_supply_forecasts_path", "2026-10-01"],
    ["linkedin.audience_counts_path", "2026-10-01"],
    ["linkedin.ad_previews_existing_creative_is_a_get", "2026-10-01"],
    ["linkedin.conversions_are_listed_by_account_finder", "2026-11-13"],
    ["linkedin.only_draft_is_deletable", "2026-11-14"],
    ["linkedin.session_check_is_ad_account_users_finder", "2026-11-16"],
    ["linkedin.uploads_use_images_and_videos_api", "2026-11-16"],
    // Amazon Ads advertiser-accounts API: read from Amazon's docs and OpenAPI file, not called live.
    ["amazon_dsp.advertiser_accounts_api", "2026-11-13"],
    ["amazon_dsp.account_id_header_value", "2026-11-13"],
    ["meta.v26_changes_apply_to_all_versions", "2026-11-13"],
    ["meta.api_version", "2026-12-02"],
    ["meta.graph_field_schema", "2026-12-02"],
    ["msads.campaignmanagement_api_version", "2026-11-17"],
    ["msads.reporting_api_version", "2026-11-17"],
    ["msads.customermanagement_api_version", "2026-11-17"],
    ["snapchat.api_base", "2026-11-17"],
    ["pinterest.api_base", "2026-11-18"],
    ["tiktok.api_base", "2026-11-18"],
    ["amazon_dsp.api_base", "2026-11-18"],
    // Read with curl from Meta's v27.0 reference pages (see the fact's note).
    ["meta.execution_options_validate_only", "2026-12-05"],
  ]);

  it("records a fact as verified only when it is in the reviewed set, with the date it was read", () => {
    // Honest starting state, and deliberately not glossed. The vendor doc hosts
    // were unreachable from the sandbox the fleet review ran in, so most
    // supported-version tables were never read. A ledger that opened at
    // `verified` would be the false confidence it exists to remove.
    for (const fact of ledger.facts) {
      if (VERIFIED.has(fact.id)) {
        expect(fact.status, `${fact.id}`).toBe("verified");
        expect(fact.verifiedAt, `${fact.id}`).toBe(VERIFIED.get(fact.id));
      } else {
        expect(fact.status, `${fact.id}`).toBe("unverified");
        expect(fact.verifiedAt, `${fact.id}`).toBeNull();
      }
      expect(fact.verifyBy, `${fact.id} needs a deadline`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    for (const id of VERIFIED.keys()) {
      expect(
        ledger.facts.some((f) => f.id === id),
        `${id} is listed as verified but is not in the ledger`
      ).toBe(true);
    }
  });

  it("marks the LinkedIn version pin load-bearing — it is the #206 failure mode", () => {
    const fact = ledger.facts.find((f) => f.id === "linkedin.api_version");
    expect(fact).toBeTruthy();
    expect(fact.loadBearing).toBe(true);
    expect(fact.class).toBe("date-versioned-header");
    // Tightest cadence of any class: a sunset header errors, it does not warn.
    expect(REFRESH_DAYS[fact.class]).toBe(90);
  });

  it("agrees with linkedin-mcp's own verification basis", () => {
    // api-version.ts says how the pin was established (`confirmed` or `inferred`)
    // and the ledger carries the same fact as `verified` or `unverified`. If one
    // moves without the other, the two halves tell different stories — which is
    // precisely the incoherence #209 shipped by recording a date with no basis
    // beside it.
    const src = readFileSync(
      join(ROOT, "packages/linkedin-mcp/src/config/api-version.ts"),
      "utf-8"
    );
    const basis = /LINKEDIN_API_VERSION_VERIFICATION_BASIS[^=]*=\s*"(confirmed|inferred)"/.exec(
      src
    );
    expect(basis, "api-version.ts must declare how the pin was established").toBeTruthy();

    const fact = ledger.facts.find((f) => f.id === "linkedin.api_version");
    // Both directions: `confirmed` without a verified ledger entry, or a verified
    // entry while the code still says `inferred`, is the same incoherence.
    expect(fact.status).toBe(basis[1] === "confirmed" ? "verified" : "unverified");
  });
});

describe("validateLedger rejects the shapes that would make a status meaningless", () => {
  const base = {
    id: "x.y",
    package: "x-mcp",
    class: "versioned-base-url",
    claim: "a claim long enough to be re-checkable without guessing",
    value: "v1",
    loadBearing: true,
    codeRefs: ["package.json"],
  };
  const wrap = (fact) => ({ schemaVersion: 1, facts: [fact] });

  it("rejects `verified` with no verifiedAt", () => {
    const errors = validateLedger(wrap({ ...base, status: "verified", verifyBy: "2027-01-01" }));
    expect(errors.join("\n")).toMatch(/requires verifiedAt/);
  });

  it("rejects `unverified` that nonetheless carries a verifiedAt", () => {
    const errors = validateLedger(
      wrap({ ...base, status: "unverified", verifiedAt: "2026-01-01", verifyBy: "2027-01-01" })
    );
    expect(errors.join("\n")).toMatch(/must not carry a verifiedAt/);
  });

  it("rejects an unverified fact with no deadline", () => {
    const errors = validateLedger(wrap({ ...base, status: "unverified" }));
    expect(errors.join("\n")).toMatch(/verifyBy deadline/);
  });

  it("rejects a duplicate fact id", () => {
    const f = { ...base, status: "unverified", verifyBy: "2027-01-01" };
    expect(validateLedger({ schemaVersion: 1, facts: [f, f] }).join("\n")).toMatch(/duplicate/);
  });

  it("rejects a fact with no codeRefs — an unlocated claim cannot be audited", () => {
    const errors = validateLedger(
      wrap({ ...base, status: "unverified", verifyBy: "2027-01-01", codeRefs: [] })
    );
    expect(errors.join("\n")).toMatch(/codeRefs/);
  });
});

describe("checkCodeRefs catches the ledger drifting from the code", () => {
  it("fails when the referenced line no longer contains the declared value", () => {
    const errors = checkCodeRefs(
      {
        facts: [
          {
            id: "drifted",
            value: "https://googleads.googleapis.com/v99",
            codeRefs: ["packages/gads-mcp/src/config/index.ts:26"],
          },
        ],
      },
      ROOT
    );
    expect(errors.join("\n")).toMatch(/no longer contains the declared value/);
  });

  it("fails when the referenced file is gone", () => {
    const errors = checkCodeRefs(
      { facts: [{ id: "moved", value: "x", codeRefs: ["packages/nope/does-not-exist.ts:1"] }] },
      ROOT
    );
    expect(errors.join("\n")).toMatch(/file does not exist/);
  });

  it("fails when the line number is past the end of the file", () => {
    const errors = checkCodeRefs(
      { facts: [{ id: "oob", value: "x", codeRefs: ["package.json:99999"] }] },
      ROOT
    );
    expect(errors.join("\n")).toMatch(/out of range/);
  });
});

describe("freshness", () => {
  const NOW = new Date("2026-09-16T00:00:00Z");
  const fact = (over) => ({
    id: "f",
    package: "p",
    class: "versioned-base-url",
    claim: "a claim long enough to be re-checkable",
    loadBearing: true,
    codeRefs: ["package.json"],
    ...over,
  });

  it("derives refreshDue from the class cadence when none is given", () => {
    // verified 2026-01-01 + 90 days = 2026-04-01, long past NOW.
    const { stale } = assessFreshness(
      { facts: [fact({ status: "verified", verifiedAt: "2026-01-01" })] },
      NOW
    );
    expect(stale).toHaveLength(1);
    expect(stale[0].due).toBe("2026-04-01");
  });

  it("treats a fact inside its window as current", () => {
    const { stale, overdue } = assessFreshness(
      { facts: [fact({ status: "verified", verifiedAt: "2026-09-01" })] },
      NOW
    );
    expect(stale).toEqual([]);
    expect(overdue).toEqual([]);
  });

  it("reports a never-verified fact past its deadline, rather than passing it", () => {
    // Being unable to check does not make a fact fresh.
    const { overdue } = assessFreshness(
      { facts: [fact({ status: "unverified", verifiedAt: null, verifyBy: "2026-06-01" })] },
      NOW
    );
    expect(overdue).toHaveLength(1);
    expect(overdue[0].days).toBeGreaterThan(100);
  });

  it("does not report a never-verified fact whose deadline is still ahead", () => {
    const { overdue } = assessFreshness(
      { facts: [fact({ status: "unverified", verifiedAt: null, verifyBy: "2027-01-01" })] },
      NOW
    );
    expect(overdue).toEqual([]);
  });

  it("skips a superseded fact — it has been demoted deliberately", () => {
    const { stale, overdue } = assessFreshness(
      { facts: [fact({ status: "superseded", verifiedAt: "2020-01-01" })] },
      NOW
    );
    expect(stale).toEqual([]);
    expect(overdue).toEqual([]);
  });

  it("rejects a deadline parked beyond the class cadence — the escape hatch is not a rubber stamp", () => {
    // Moving verifyBy is the documented way past a blocked release. Without a
    // cap, 2099 passes as readily as a real extension.
    const { parked, overdue } = assessFreshness(
      { facts: [fact({ status: "unverified", verifiedAt: null, verifyBy: "2099-01-01" })] },
      NOW
    );
    expect(overdue).toEqual([]);
    expect(parked).toHaveLength(1);
    expect(parked[0].cadence).toBe(90);
  });

  it("accepts a deadline exactly one cadence out, and caps by class", () => {
    // 2026-09-16 + 90 = 2026-12-15: the longest legitimate extension today.
    const at90 = assessFreshness(
      { facts: [fact({ status: "unverified", verifiedAt: null, verifyBy: "2026-12-15" })] },
      NOW
    );
    expect(at90.parked).toEqual([]);
    const at91 = assessFreshness(
      { facts: [fact({ status: "unverified", verifiedAt: null, verifyBy: "2026-12-16" })] },
      NOW
    );
    expect(at91.parked).toHaveLength(1);
    // A behavioural constraint gets 180 days, so the same date is fine for it.
    const behavioural = assessFreshness(
      {
        facts: [
          fact({
            class: "behavioral-constraint",
            status: "unverified",
            verifiedAt: null,
            verifyBy: "2026-12-16",
          }),
        ],
      },
      NOW
    );
    expect(behavioural.parked).toEqual([]);
  });

  it("treats a future-dated verification as parked, not current", () => {
    // verifiedAt in the future derives a refreshDue beyond the cadence.
    const { parked, stale } = assessFreshness(
      { facts: [fact({ status: "verified", verifiedAt: "2027-06-01" })] },
      NOW
    );
    expect(stale).toEqual([]);
    expect(parked).toHaveLength(1);
  });

  it("warns ahead of a deadline only when asked to", () => {
    const facts = [
      fact({ id: "in20", status: "unverified", verifiedAt: null, verifyBy: "2026-10-06" }),
      fact({ id: "in40", status: "unverified", verifiedAt: null, verifyBy: "2026-10-26" }),
    ];
    expect(assessFreshness({ facts }, NOW).dueSoon).toEqual([]);
    const { dueSoon } = assessFreshness({ facts }, NOW, { dueWithinDays: 30 });
    expect(dueSoon.map((r) => r.fact.id)).toEqual(["in20"]);
  });

  it("would have caught the #206 LinkedIn lapse a year before it was found by hand", () => {
    // The issue's worked example. `202409` verified 2024-09-01 on a 90-day
    // cadence is overdue from 2024-11-30 — CI would have said so in 2024, not
    // in 2026-09 when someone finally noticed by reading the code.
    const { stale } = assessFreshness(
      {
        facts: [
          fact({
            id: "linkedin.api_version",
            class: "date-versioned-header",
            status: "verified",
            verifiedAt: "2024-09-01",
          }),
        ],
      },
      new Date("2025-09-01T00:00:00Z")
    );
    expect(stale).toHaveLength(1);
    expect(stale[0].days).toBeGreaterThan(270);
  });
});

describe("where the freshness half runs", () => {
  const release = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf-8");
  const fleetLane = release.slice(
    release.indexOf("\n  release:\n"),
    release.indexOf("\n  release-contracts:\n")
  );
  const contractLane = release.slice(release.indexOf("\n  release-contracts:\n"));

  it("gates the fleet release before anything is published", () => {
    // #202: a stale load-bearing fact blocks a release-current claim. Without
    // this gate, freshness is only ever reported by the weekly job.
    const gate = fleetLane.indexOf("check-platform-facts.mjs --freshness");
    const publish = fleetLane.indexOf("publish-all.sh");
    expect(gate, "the v* lane no longer runs the freshness gate").toBeGreaterThan(0);
    expect(publish).toBeGreaterThan(0);
    expect(gate, "the freshness gate must run before publish").toBeLessThan(publish);
  });

  it("gates the release WITHOUT --due-within, so only an actually-expired or parked fact blocks", () => {
    const step = fleetLane.split("\n").find((l) => l.includes("check-platform-facts.mjs"));
    expect(step).not.toContain("--due-within");
  });

  it("warns a month early from the weekly job", () => {
    const weekly = readFileSync(join(ROOT, ".github/workflows/platform-facts.yml"), "utf-8");
    expect(weekly).toContain("check-platform-facts.mjs --freshness --due-within 30");
  });

  it("parks no shipped deadline beyond its cadence", () => {
    // Monotone: a deadline within one cadence of today stays within it as
    // time passes, so this cannot go red by the calendar alone.
    expect(assessFreshness(ledger).parked).toEqual([]);
  });

  it("does not gate the contract-library lane, which relies on no platform fact", () => {
    expect(contractLane).not.toContain("check-platform-facts.mjs");
  });

  it("the ledger doc states the ledger's real size", () => {
    // It said "19 facts" for a week after #210 added nine.
    const doc = readFileSync(
      join(ROOT, "docs", "architecture", "platform-facts-ledger.md"),
      "utf-8"
    );
    expect(doc).toContain(`— ${ledger.facts.length} facts:`);
  });
});

describe("command line", () => {
  const script = join(ROOT, "scripts", "check", "check-platform-facts.mjs");
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf-8" });

  it("refuses --due-within without --freshness rather than running the structure check", () => {
    // Exiting 0 there would read as a clean freshness result.
    const r = run("--due-within", "30");
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/only applies with --freshness/);
  });

  it("refuses a --due-within value that is not a positive whole number", () => {
    expect(run("--freshness", "--due-within", "soon").status).toBe(2);
    expect(run("--freshness", "--due-within").status).toBe(2);
  });
});

// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Ratchet (#447, #453): ACCOUNT_LISTING_TOOLS is the one list of tools that run
// before an account is bound. It exempts them from the X-Cesteral-Allowed-Accounts
// allowlist and, with `*_search_tools`, from the account-unbound session gate.
// A name on it that no server serves is a rename that left the exemption behind;
// a tool that lists accounts but is not on it would be refused during discovery.
//
// Reads the fleet snapshot; it boots nothing.

import { describe, expect, it } from "vitest";
import { ACCOUNT_LISTING_TOOLS } from "../../packages/shared/dist/index.js";
import { fleetPackages } from "./fleet-snapshot.mjs";
import { toolsOf } from "./fleet-snapshot-inject.mjs";

const served = new Map();
for (const pkg of fleetPackages()) {
  for (const tool of toolsOf(pkg)) served.set(tool.name, pkg);
}

describe("ACCOUNT_LISTING_TOOLS", () => {
  it("names only tools some server serves", () => {
    for (const name of ACCOUNT_LISTING_TOOLS) expect(served.has(name), name).toBe(true);
  });

  it("covers every tool named *_list_accounts / *_list_ad_accounts / *_list_advertisers", () => {
    const listers = [...served.keys()].filter((n) =>
      /_list_(ad_)?accounts$|_list_advertisers$/.test(n)
    );
    expect(listers.length).toBeGreaterThan(0);
    for (const name of listers) expect(ACCOUNT_LISTING_TOOLS.has(name), name).toBe(true);
  });
});

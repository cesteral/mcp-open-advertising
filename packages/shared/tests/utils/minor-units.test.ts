// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The ISO 4217 minor-unit exponents a snapshot's `amountMinor` is denominated
 * in, and the pin that keeps this producer and the governance layer reading
 * the same unit (#300 review S2).
 *
 * `amountMinor` is only meaningful with an exponent both sides agree on. The
 * governance layer converts it back to major units with an explicit ISO 4217
 * table; if the producer used anything else (it used `Intl`, whose CLDR display
 * digits differ from ISO 4217 for 14 codes, RSD among them) an amount is
 * mis-sized by a power of ten with no error on either side.
 */

import { describe, it, expect } from "vitest";
import {
  ISO_4217_NON_DEFAULT_EXPONENTS,
  currencyMinorUnitExponent,
  knownCurrencyOrNull,
  UNKNOWN_CURRENCY,
  snapshotCurrency,
  majorToMinorUnits,
  microsToMinorUnits,
  resolveSnapshotCurrency,
  CurrencyCache,
} from "../../src/utils/money/minor-units.js";

/**
 * Verbatim copy of `ISO_4217_NON_DEFAULT_EXPONENTS` in the governance layer:
 *
 *   repo:   cesteral/cesteral-governance-layer
 *   file:   lib/utils/currency-exponent.ts (origin/main ca4aac2f7, read 2026-11-30)
 *
 * Every other recognised ISO 4217 code has exponent 2. This copy is the pin:
 * when the governance table changes, this test must change in the same
 * release, and the two tables stay equal by being edited together.
 */
const GOVERNANCE_ISO_4217_NON_DEFAULT_EXPONENTS = {
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  ISK: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  UYI: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  BHD: 3,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  TND: 3,
  CLF: 4,
  UYW: 4,
} as const;

describe("ISO 4217 minor-unit exponents", () => {
  it("is equal to the governance layer's table", () => {
    expect({ ...ISO_4217_NON_DEFAULT_EXPONENTS }).toEqual(
      GOVERNANCE_ISO_4217_NON_DEFAULT_EXPONENTS
    );
  });

  it("gives the exponents the governance layer reads back", () => {
    expect(currencyMinorUnitExponent("USD")).toBe(2);
    expect(currencyMinorUnitExponent("EUR")).toBe(2);
    expect(currencyMinorUnitExponent("JPY")).toBe(0);
    expect(currencyMinorUnitExponent("KRW")).toBe(0);
    expect(currencyMinorUnitExponent("KWD")).toBe(3);
    expect(currencyMinorUnitExponent("IQD")).toBe(3);
    expect(currencyMinorUnitExponent("CLF")).toBe(4);
  });

  it("is ISO 4217, not the CLDR display digits Intl reports", () => {
    // RSD, ALL, MGA, YER, ... are exponent 2 in ISO 4217; CLDR displays them
    // with 0 fraction digits, and IQD with 0 where ISO says 3. These are the
    // codes where the old `Intl`-based exponent disagreed with the consumer.
    for (const code of ["AFN", "ALL", "IRR", "KPW", "LAK", "LBP", "MGA", "MMK", "RSD", "SLL"]) {
      expect(currencyMinorUnitExponent(code), code).toBe(2);
    }
    for (const code of ["SOS", "SYP", "YER"]) {
      expect(currencyMinorUnitExponent(code), code).toBe(2);
    }
  });

  it("treats a code it does not know as unresolved, never as a default", () => {
    // XXX is the ISO 4217 "no currency" code the snapshot uses for unresolved.
    for (const code of ["XXX", "ZZZ", "usd", " USD", "US", "USDD", "", null, undefined]) {
      expect(currencyMinorUnitExponent(code as string | null | undefined), String(code)).toBeNull();
      expect(knownCurrencyOrNull(code as string | null | undefined), String(code)).toBeNull();
    }
  });

  it("returns a known code unchanged", () => {
    expect(knownCurrencyOrNull("RSD")).toBe("RSD");
    expect(knownCurrencyOrNull("JPY")).toBe("JPY");
  });
});

describe("snapshotCurrency", () => {
  it("keeps a known code and reports anything else as XXX, never a default", () => {
    expect(UNKNOWN_CURRENCY).toBe("XXX");
    expect(snapshotCurrency("EUR")).toBe("EUR");
    for (const code of [undefined, null, "", "usd", "ZZZ", 840]) {
      expect(snapshotCurrency(code), String(code)).toBe("XXX");
    }
  });
});

describe("majorToMinorUnits", () => {
  it("uses the currency's ISO 4217 exponent", () => {
    expect(majorToMinorUnits(1500, "JPY")).toBe(1500);
    expect(majorToMinorUnits("1.5", "KWD")).toBe(1500);
    expect(majorToMinorUnits(1500, "HUF")).toBe(150_000);
    expect(majorToMinorUnits("100.00", "USD")).toBe(10_000);
    expect(majorToMinorUnits(19.99, "USD")).toBe(1999);
  });

  it("sizes an amount in an unresolved currency at exponent 2", () => {
    expect(majorToMinorUnits(12, "XXX")).toBe(1200);
  });

  it("reports no amount for a value that is not a number", () => {
    for (const value of [undefined, null, "", " ", "abc", true, {}, Number.NaN, Infinity]) {
      expect(majorToMinorUnits(value, "USD"), String(value)).toBeUndefined();
    }
    expect(majorToMinorUnits(Number.MAX_SAFE_INTEGER, "USD")).toBeUndefined();
  });
});

describe("microsToMinorUnits", () => {
  it("uses the currency's ISO 4217 exponent", () => {
    expect(microsToMinorUnits(1_500_000_000, "JPY")).toBe(1500);
    expect(microsToMinorUnits("1500000", "KWD")).toBe(1500);
    expect(microsToMinorUnits(1_500_000_000, "HUF")).toBe(150_000);
    expect(microsToMinorUnits(5_000_000, "USD")).toBe(500);
    expect(microsToMinorUnits(5_000_000, "XXX")).toBe(500);
  });

  it("reports no amount for a value that is not a number", () => {
    for (const value of [undefined, null, "", "abc", false]) {
      expect(microsToMinorUnits(value, "USD"), String(value)).toBeUndefined();
    }
  });
});

describe("resolveSnapshotCurrency", () => {
  it("returns the looked-up code", async () => {
    await expect(resolveSnapshotCurrency(async () => "SEK")).resolves.toBe("SEK");
  });

  it("degrades to XXX when there is no lookup, it fails, or it answers nonsense", async () => {
    await expect(resolveSnapshotCurrency(undefined)).resolves.toBe("XXX");
    await expect(
      resolveSnapshotCurrency(async () => {
        throw new Error("403");
      })
    ).resolves.toBe("XXX");
    await expect(resolveSnapshotCurrency(async () => undefined)).resolves.toBe("XXX");
  });
});

describe("CurrencyCache", () => {
  it("asks once per account, including concurrent calls", async () => {
    const cache = new CurrencyCache();
    let calls = 0;
    const fetch = async () => {
      calls++;
      return "NOK";
    };
    await expect(Promise.all([cache.get("a", fetch), cache.get("a", fetch)])).resolves.toEqual([
      "NOK",
      "NOK",
    ]);
    await cache.get("a", fetch);
    expect(calls).toBe(1);
    await cache.get("b", fetch);
    expect(calls).toBe(2);
  });

  it("does not keep a failed lookup, so a later call retries", async () => {
    const cache = new CurrencyCache();
    await expect(
      cache.get("a", async () => {
        throw new Error("429");
      })
    ).rejects.toThrow("429");
    await expect(cache.get("a", async () => "DKK")).resolves.toBe("DKK");
  });

  it("rejects an answer that is not an ISO 4217 code, and does not keep it", async () => {
    const cache = new CurrencyCache();
    await expect(cache.get("a", async () => undefined)).rejects.toThrow(/currency/i);
    await expect(cache.get("a", async () => "CHF")).resolves.toBe("CHF");
  });
});

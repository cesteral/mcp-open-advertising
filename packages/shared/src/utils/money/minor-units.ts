// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * The money convention of the canonical snapshot: `amountMinor` is in the
 * currency's ISO 4217 minor units, and a currency that is not known is `XXX`.
 * Every connector that builds a snapshot converts with these functions (#417).
 *
 * An explicit ISO 4217 table and not
 * `Intl.NumberFormat(...).maximumFractionDigits`: Intl reports CLDR DISPLAY
 * digits, which differ from ISO 4217 for live codes (RSD, ALL, HUF, IQD, YER,
 * ...). Reading RSD 1,500 as 1,500 minor units while the consumer reads
 * exponent 2 under-states it 100x, with no error on either side.
 *
 * The table is the governance layer's, entry for entry
 * (cesteral-governance-layer `lib/utils/currency-exponent.ts`,
 * `ISO_4217_NON_DEFAULT_EXPONENTS`). `tests/utils/minor-units.test.ts` pins the
 * two as equal; change both together.
 */

/**
 * ISO 4217 codes whose minor-unit exponent is NOT 2. Every other recognised
 * code is 2.
 */
export const ISO_4217_NON_DEFAULT_EXPONENTS: Readonly<Record<string, number>> = {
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
};

/**
 * ISO 4217 "no currency involved" code, used when an account's currency cannot
 * be read or is not a known ISO 4217 code, so a snapshot never claims a
 * currency it does not know. Governance reads a snapshot in it as an unknown
 * currency and refuses a non-zero exposure rather than defaulting one.
 */
export const UNKNOWN_CURRENCY = "XXX";

/**
 * The exponent for an amount in an unresolved currency. Such an amount is
 * magnitude-only: the XXX label beside it is what governance refuses on, so the
 * exponent chosen here cannot size an exposure. Governance converts it at 2 for
 * display, and so does this.
 */
const UNRESOLVED_CURRENCY_EXPONENT = 2;

let knownCurrencies: ReadonlySet<string> | null = null;

function isKnownCurrency(code: string): boolean {
  if (code in ISO_4217_NON_DEFAULT_EXPONENTS) return true;
  if (knownCurrencies === null) {
    // `Intl.supportedValuesOf` is used for MEMBERSHIP only, never for digits
    // (see above). Absent it, fall back to the shape check alone.
    knownCurrencies =
      typeof Intl.supportedValuesOf === "function"
        ? new Set(Intl.supportedValuesOf("currency"))
        : new Set();
  }
  return knownCurrencies.size === 0 ? true : knownCurrencies.has(code);
}

/**
 * The ISO 4217 minor-unit exponent for `currency` (JPY 0, USD 2, KWD 3), or
 * `null` when the code is not a recognised ISO 4217 currency, which includes
 * the "no currency" code XXX: such a currency is unresolved, never defaulted.
 * Codes match exactly: a lower-case or padded code is as unknown as a missing
 * one.
 */
export function currencyMinorUnitExponent(currency: string | null | undefined): number | null {
  if (!currency || currency === UNKNOWN_CURRENCY || !/^[A-Z]{3}$/.test(currency)) return null;
  if (!isKnownCurrency(currency)) return null;
  return ISO_4217_NON_DEFAULT_EXPONENTS[currency] ?? 2;
}

/** `currency` when it is a recognised ISO 4217 code, else `null`. */
export function knownCurrencyOrNull(currency: string | null | undefined): string | null {
  return currencyMinorUnitExponent(currency) === null ? null : (currency as string);
}

/** The currency a snapshot states for a code a platform returned: it, or XXX. */
export function snapshotCurrency(code: unknown): string {
  return (typeof code === "string" ? knownCurrencyOrNull(code) : null) ?? UNKNOWN_CURRENCY;
}

/** A finite number from a platform's number or numeric string, else `undefined`. */
function finiteAmount(value: unknown): number | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function safeMinor(value: number): number | undefined {
  const minor = Math.round(value);
  return Number.isSafeInteger(minor) ? minor : undefined;
}

/**
 * Currency major units → the currency's minor units. `123.45` USD → `12345`,
 * `1500` JPY → `1500`, `1.5` KWD → `1500`.
 */
export function majorToMinorUnits(amount: unknown, currency: string): number | undefined {
  const n = finiteAmount(amount);
  if (n === undefined) return undefined;
  const exponent = currencyMinorUnitExponent(currency) ?? UNRESOLVED_CURRENCY_EXPONENT;
  return safeMinor(n * 10 ** exponent);
}

/**
 * Micros (1,000,000 per major unit) → the currency's minor units.
 * `5000000` USD → `500`, `1500000000` JPY → `1500`.
 */
export function microsToMinorUnits(micros: unknown, currency: string): number | undefined {
  const n = finiteAmount(micros);
  if (n === undefined) return undefined;
  const exponent = currencyMinorUnitExponent(currency) ?? UNRESOLVED_CURRENCY_EXPONENT;
  return safeMinor(n / 10 ** (6 - exponent));
}

/**
 * Run an account-currency lookup for a snapshot. A missing or failing lookup,
 * or an answer that is not an ISO 4217 code, is XXX: the snapshot's status and
 * schedule are still worth returning, so currency never fails the call.
 */
export async function resolveSnapshotCurrency(
  lookup: (() => Promise<unknown>) | undefined
): Promise<string> {
  if (!lookup) return UNKNOWN_CURRENCY;
  try {
    return snapshotCurrency(await lookup());
  } catch {
    return UNKNOWN_CURRENCY;
  }
}

/**
 * Per-session memo of account currencies. An account's currency does not change,
 * so one successful lookup is reused; a failed one is forgotten so the next
 * call retries. Hold one per service instance, never process-wide: the answer
 * was read with that session's credentials.
 */
export class CurrencyCache {
  private readonly entries = new Map<string, Promise<string>>();

  get(accountId: string, fetch: () => Promise<unknown>): Promise<string> {
    const cached = this.entries.get(accountId);
    if (cached) return cached;

    const pending = (async () => {
      const code = await fetch();
      const known = typeof code === "string" ? knownCurrencyOrNull(code) : null;
      if (known === null) {
        throw new Error(`No ISO 4217 currency was returned for account ${accountId}`);
      }
      return known;
    })();
    this.entries.set(accountId, pending);
    pending.catch(() => {
      if (this.entries.get(accountId) === pending) this.entries.delete(accountId);
    });
    return pending;
  }
}

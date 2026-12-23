// Tenant dialling settings (migration 020 tenant_dialing) and turning what people type into
// E.164. Shared by the API (server/src/routes/trunks.ts) and the console (web), so the preview
// a form shows is exactly what the server stores. No Node imports: the web bundle uses it too.

export const E164 = /^\+[1-9][0-9]{6,14}$/;

export interface Dialing {
  /** Country calling code, digits only, e.g. "971". null = not set: only +E.164 and 00… are accepted. */
  country_code: string | null;
  /** Trunk prefix for national numbers, e.g. "0" (04 234 5678). null or "" = the country has none. */
  national_prefix: string | null;
  /** Prefix for dialling abroad, e.g. "00" or "011". */
  international_prefix: string | null;
}

export const DEFAULT_DIALING: Dialing = { country_code: null, national_prefix: "0", international_prefix: "00" };

export type NumberResult = { ok: true; e164: string } | { ok: false; message: string };

/**
 * Turns a number as people write it into E.164:
 *   +971 4 234 5678, 00971 4 234 5678, (04) 234-5678 with country 971 → +97142345678.
 * Also repairs "+00971…" and "+04…", which older forms produced by forcing a leading +.
 */
export function toE164(input: string, d: Dialing = DEFAULT_DIALING): NumberResult {
  const raw = input.trim();
  if (!raw) return { ok: false, message: "Enter a number" };
  if (/[^0-9+\s().\-/]/.test(raw)) return { ok: false, message: "Use digits only, with an optional + at the start" };
  if (raw.indexOf("+") > 0 || raw.split("+").length > 2) return { ok: false, message: "A + can only come first" };
  let digits = raw.replace(/[^0-9]/g, "");
  let plus = raw.startsWith("+");
  // A + followed by 0 is never E.164: treat it as if the + weren't there (00… or 0…).
  if (plus && digits.startsWith("0")) plus = false;
  const intl = d.international_prefix || "00";
  const cc = d.country_code || null;
  const nat = d.national_prefix || null;

  let e164: string;
  if (plus) {
    e164 = `+${digits}`;
  } else if (digits.startsWith(intl)) {
    e164 = `+${digits.slice(intl.length)}`;
  } else if (intl !== "00" && digits.startsWith("00")) {
    // 00 is understood everywhere people paste numbers from, even where the local prefix differs.
    e164 = `+${digits.slice(2)}`;
  } else if (!cc) {
    return { ok: false, message: "Start with + or 00 and the country code, or set your country under Dialling" };
  } else if (nat && digits.startsWith(nat)) {
    digits = digits.slice(nat.length);
    e164 = `+${cc}${digits}`;
  } else if (digits.startsWith(cc) && digits.length - cc.length >= 7) {
    // Typed with the country code but without + or 00, e.g. 97142345678.
    e164 = `+${digits}`;
  } else if (!nat) {
    // Countries without a trunk prefix: the national number is dialled as is.
    e164 = `+${cc}${digits}`;
  } else {
    return { ok: false, message: `Start with ${nat} for a local number, or + and the country code` };
  }
  if (!E164.test(e164)) {
    const n = e164.length - 1;
    return { ok: false, message: n < 7 ? "This number is too short" : n > 15 ? "This number is too long" : "This isn't a valid number" };
  }
  return { ok: true, e164 };
}

/**
 * Emergency numbers the phone system uses when the tenant hasn't listed its own
 * (tenant_dialing.emergency_numbers IS NULL). Mirrors the phone system's built-in set.
 */
export function defaultEmergencyNumbers(countryCode: string | null): string[] {
  if (countryCode === "971") return ["999", "998", "997", "112"];
  if (countryCode === "966") return ["999", "998", "997", "112", "911"];
  return ["112", "911"];
}

/** Common countries for the settings form: calling code and the usual prefixes. */
export interface Country { iso: string; name: string; code: string; national: string; intl: string }
export const COUNTRIES: Country[] = [
  { iso: "AE", name: "United Arab Emirates", code: "971", national: "0", intl: "00" },
  { iso: "SA", name: "Saudi Arabia", code: "966", national: "0", intl: "00" },
  { iso: "QA", name: "Qatar", code: "974", national: "", intl: "00" },
  { iso: "KW", name: "Kuwait", code: "965", national: "", intl: "00" },
  { iso: "BH", name: "Bahrain", code: "973", national: "", intl: "00" },
  { iso: "OM", name: "Oman", code: "968", national: "", intl: "00" },
  { iso: "JO", name: "Jordan", code: "962", national: "0", intl: "00" },
  { iso: "EG", name: "Egypt", code: "20", national: "0", intl: "00" },
  { iso: "LB", name: "Lebanon", code: "961", national: "0", intl: "00" },
  { iso: "IQ", name: "Iraq", code: "964", national: "0", intl: "00" },
  { iso: "TR", name: "Türkiye", code: "90", national: "0", intl: "00" },
  { iso: "PK", name: "Pakistan", code: "92", national: "0", intl: "00" },
  { iso: "IN", name: "India", code: "91", national: "0", intl: "00" },
  { iso: "BD", name: "Bangladesh", code: "880", national: "0", intl: "00" },
  { iso: "LK", name: "Sri Lanka", code: "94", national: "0", intl: "00" },
  { iso: "PH", name: "Philippines", code: "63", national: "0", intl: "00" },
  { iso: "MY", name: "Malaysia", code: "60", national: "0", intl: "00" },
  { iso: "SG", name: "Singapore", code: "65", national: "", intl: "000" },
  { iso: "ID", name: "Indonesia", code: "62", national: "0", intl: "00" },
  { iso: "CN", name: "China", code: "86", national: "0", intl: "00" },
  { iso: "JP", name: "Japan", code: "81", national: "0", intl: "010" },
  { iso: "KR", name: "South Korea", code: "82", national: "0", intl: "00" },
  { iso: "AU", name: "Australia", code: "61", national: "0", intl: "0011" },
  { iso: "NZ", name: "New Zealand", code: "64", national: "0", intl: "00" },
  { iso: "GB", name: "United Kingdom", code: "44", national: "0", intl: "00" },
  { iso: "IE", name: "Ireland", code: "353", national: "0", intl: "00" },
  { iso: "DE", name: "Germany", code: "49", national: "0", intl: "00" },
  { iso: "FR", name: "France", code: "33", national: "0", intl: "00" },
  { iso: "NL", name: "Netherlands", code: "31", national: "0", intl: "00" },
  { iso: "BE", name: "Belgium", code: "32", national: "0", intl: "00" },
  { iso: "CH", name: "Switzerland", code: "41", national: "0", intl: "00" },
  { iso: "AT", name: "Austria", code: "43", national: "0", intl: "00" },
  { iso: "IT", name: "Italy", code: "39", national: "", intl: "00" },
  { iso: "ES", name: "Spain", code: "34", national: "", intl: "00" },
  { iso: "PT", name: "Portugal", code: "351", national: "", intl: "00" },
  { iso: "SE", name: "Sweden", code: "46", national: "0", intl: "00" },
  { iso: "NO", name: "Norway", code: "47", national: "", intl: "00" },
  { iso: "DK", name: "Denmark", code: "45", national: "", intl: "00" },
  { iso: "PL", name: "Poland", code: "48", national: "", intl: "00" },
  { iso: "US", name: "United States", code: "1", national: "", intl: "011" },
  { iso: "CA", name: "Canada", code: "1", national: "", intl: "011" },
  { iso: "MX", name: "Mexico", code: "52", national: "", intl: "00" },
  { iso: "BR", name: "Brazil", code: "55", national: "0", intl: "00" },
  { iso: "ZA", name: "South Africa", code: "27", national: "0", intl: "00" },
  { iso: "NG", name: "Nigeria", code: "234", national: "0", intl: "009" },
  { iso: "KE", name: "Kenya", code: "254", national: "0", intl: "000" },
  { iso: "MA", name: "Morocco", code: "212", national: "0", intl: "00" },
];

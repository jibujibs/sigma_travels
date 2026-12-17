export { day, time, dayTime, longDay, isoDay, displayName, firstName, PAX_TYPE, STATUS_WORD } from "../../shared/bookingFormat";

/** Money in the booking's own currency, e.g. "₹47,580" or "$486.60". */
export function money(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-US", {
      style: "currency", currency, maximumFractionDigits: Number.isInteger(amount) ? 0 : 2, minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    }).format(amount);
  } catch {
    return `${currency} ${amount.toLocaleString()}`;
  }
}

/** Whole days from now until a local "YYYY-MM-DDTHH:MM" time (read as UTC, like the server). */
export function daysUntil(t: string): number {
  return Math.ceil((Date.parse(`${t}:00Z`) - Date.now()) / 864e5);
}


import type { Passenger } from "./booking.js";

/** Formatting for bookings (PNRs), shared by the pages, the emails and the itinerary PDF. */

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-11-20T04:25" (local time at that airport) → "Fri 20 Nov". Read as written, no time-zone shift. */
export function day(t: string): string {
  const [y, m, d] = t.slice(0, 10).split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${DOW[dow]} ${d} ${MON[m - 1]}`;
}
/** "2026-11-20T04:25" → "Fri 20 Nov 2026" */
export const longDay = (t: string) => `${day(t)} ${t.slice(0, 4)}`;
export const time = (t: string) => t.slice(11, 16);
export const dayTime = (t: string) => `${day(t)}, ${time(t)}`;

/** An ISO instant (e.g. a link's expiry) → "Sun 20 Dec 2026", in UTC so the server and the PDF agree. */
export const isoDay = (iso: string) => longDay(new Date(iso).toISOString());

/** "BIJU/AISWARYA MS" → "Aiswarya Biju (Ms)". */
export function displayName(sabreName: string): string {
  const [last = "", rest = ""] = sabreName.split("/");
  const parts = rest.trim().split(/\s+/);
  const title = /^(MR|MRS|MS|MISS|MSTR|DR)$/.test(parts.at(-1) ?? "") ? parts.pop()! : "";
  const cap = (s: string) => s.toLowerCase().replace(/(^|[\s-])\p{L}/gu, (c) => c.toUpperCase());
  return `${cap(parts.join(" "))} ${cap(last)}${title ? ` (${cap(title)})` : ""}`.trim();
}

/** "Aiswarya" from "BIJU/AISWARYA MS". */
export const firstName = (sabreName: string) => displayName(sabreName).replace(/\s*\(.*\)$/, "").split(" ")[0] || "";

export const PAX_TYPE: Record<Passenger["type"], string> = { ADT: "Adult", CHD: "Child", INF: "Infant" };
export const STATUS_WORD: Record<string, string> = { HK: "Confirmed", HL: "Waitlisted", UC: "Unable", TK: "Schedule change" };

/** Money with decimals when the amount has them: "INR 47,580", "USD 486.60". Plain text, for emails and PDFs. */
export function amountText(amount: number, currency: string): string {
  const cur = currency.toUpperCase();
  const whole = Number.isInteger(amount);
  const n = amount.toLocaleString(cur === "INR" ? "en-IN" : "en-US", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 });
  return `${cur} ${n}`;
}

import type { Booking, Ticket } from "../shared/booking.js";
import { HttpError } from "./http.js";
import { getSampleBooking, SAMPLE_PNRS, searchSampleBookings } from "./sabre-mock.js";
import { getLiveBooking } from "./sabreLive.js";

/**
 * Sabre access point for the booking & payment flow.
 *
 * Import PNR (getBooking): with SABRE_MODE=live, the booking comes from Sabre (server/sabreLive.ts,
 * Booking Management API; CERT first, then production). Without it, from realistic sample PNRs
 * (server/sabre-mock.ts), as before the Sabre credentials exist.
 *
 * Still demo in both modes (nothing is sent to Sabre), to be connected in a later step:
 *   modifyBooking  POST /v1/trip/orders/modifyBooking (add the payment remark to the PNR)
 *   fulfillTickets POST /v1/trip/orders/fulfillTickets (issue the tickets)
 */
export const sabreMode = (): "live" | "sample" => (process.env.SABRE_MODE?.trim().toLowerCase() === "live" ? "live" : "sample");
/** Writing to Sabre (payment remark, tickets) isn't connected yet: always simulated. */
export const sabreWriteMode = (): "live" | "demo" => "demo";

export async function getBooking(pnr: string): Promise<{ booking: Booking; source: "sabre" | "sample" }> {
  if (sabreMode() === "live") return { booking: await getLiveBooking(pnr), source: "sabre" };
  const booking = await getSampleBooking(pnr);
  if (!booking) throw new HttpError(404, `PNR ${pnr} wasn't found. Sample PNRs for the demo: ${SAMPLE_PNRS.join(", ")}.`);
  return { booking, source: "sample" };
}

/**
 * Find bookings by passenger name or phone number (BR-PNR-03). Demo: the sample PNRs.
 * Live: not connected yet (only import by PNR is), so the agent is asked for the PNR.
 */
export async function searchBookings(query: string): Promise<Booking[]> {
  if (sabreMode() === "live") throw new HttpError(400, "Search by name or phone isn't connected to Sabre yet. Type the 6-character PNR.");
  return searchSampleBookings(query);
}

/** "24OCT26" — the date style Sabre uses in remarks. */
function sabreDate(iso: string): string {
  const d = new Date(iso);
  const mon = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"][d.getUTCMonth()];
  return `${String(d.getUTCDate()).padStart(2, "0")}${mon}${String(d.getUTCFullYear()).slice(2)}`;
}

/** The remark written to the PNR so the agent sees, inside Sabre, that the booking is paid. Upper-case ASCII, as Sabre stores it. */
export function paymentRemark(p: { amount: number; currency: string; rail: "stripe" | "sabre"; reference: string; paidAt: string }): string {
  const via = p.rail === "stripe" ? "STRIPE" : "SABRE";
  return `PAYMENT RECEIVED ${p.currency} ${p.amount} VIA ${via} REF ${p.reference.toUpperCase()} ${sabreDate(p.paidAt)} SIGMA AGENT DESK`;
}

/** Writes the payment remark to the PNR (modifyBooking). Demo mode: simulated. */
export async function recordPaymentInPnr(pnr: string, remark: string): Promise<{ mode: "demo" | "live" }> {
  void pnr; void remark;
  return { mode: sabreWriteMode() };
}

// Ticket numbers start with the airline's 3-digit code.
const AIRLINE_CODES: Record<string, string> = { EK: "176", SQ: "618", UA: "016", QR: "157", AI: "098", EY: "607" };

/** Issues one ticket per passenger (fulfillTickets). Demo mode: realistic made-up numbers. */
export async function issueTickets(booking: Booking): Promise<Ticket[]> {
  const carrier = booking.segments[0]?.flight.split(" ")[0] ?? "";
  const prefix = AIRLINE_CODES[carrier] ?? "999";
  const base = Date.now() % 1e9;
  return booking.passengers.map((p, i) => ({ passenger: p.name, number: `${prefix}${String(base + i).padStart(10, "0")}` }));
}

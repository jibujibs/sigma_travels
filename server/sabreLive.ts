import type { Booking, Passenger, Segment } from "../shared/booking.js";
import { cityOfAirport } from "../shared/airports.js";
import { HttpError } from "./http.js";

/**
 * Live PNR import from Sabre (Booking Management API, Get Booking), used when SABRE_MODE=live and the
 * agency's Sabre REST credentials are set. Only reading the booking is live; writing the payment remark
 * and issuing tickets stay in demo mode (server/sabre.ts).
 *
 * Settings (Vercel → Environment Variables, Secret; never with VITE_ in front):
 *   SABRE_USER      the EPR (API user ID) Sabre gives for REST APIs
 *   SABRE_PCC       the agency's Pseudo City Code
 *   SABRE_PASSWORD  the EPR's password
 *   SABRE_DOMAIN    optional, default "AA" (Sabre's domain for travel agencies)
 *   SABRE_ENV       optional, "cert" (test, default) or "prod"
 *
 * Shapes follow Sabre's Booking Management API 1.32 spec and Sabre's own Get Booking sample:
 *   token       POST {host}/v2/auth/token, Basic base64(base64("V1:user:PCC:domain") + ":" + base64(password))
 *   getBooking  POST {host}/v1/trip/orders/getBooking { confirmationId } → travelers, flights, payments, …
 * To check with real CERT credentials: the date/time formats, whether flightTotals is per booking or per
 * passenger type, and the error type Sabre returns for an unknown PNR.
 */

const HOSTS = { cert: "https://api.cert.platform.sabre.com", prod: "https://api.platform.sabre.com" };
const host = () => (process.env.SABRE_ENV?.trim().toLowerCase() === "prod" ? HOSTS.prod : HOSTS.cert);
const setting = (k: string) => process.env[k]?.trim() ?? "";

/** The Sabre settings that are missing (empty when live import can run). */
export function missingSabreSettings(): string[] {
  return ["SABRE_USER", "SABRE_PCC", "SABRE_PASSWORD"].filter((k) => !setting(k));
}

/* ---------- token (kept while it's valid; Sabre's last several days) ---------- */

let cached: { token: string; until: number } | null = null;

async function token(): Promise<string> {
  if (cached && cached.until > Date.now()) return cached.token;
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const domain = setting("SABRE_DOMAIN") || "AA";
  const secret = b64(`${b64(`V1:${setting("SABRE_USER")}:${setting("SABRE_PCC")}:${domain}`)}:${b64(setting("SABRE_PASSWORD"))}`);
  let res: Response;
  try {
    res = await fetch(`${host()}/v2/auth/token`, {
      method: "POST",
      headers: { authorization: `Basic ${secret}`, "content-type": "application/x-www-form-urlencoded;charset=utf-8", accept: "application/json" },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new HttpError(502, `Sabre didn't answer the sign-in (${err instanceof Error ? err.name : "network error"}). Try again in a minute.`);
  }
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!res.ok || !data.access_token) {
    console.warn(`[sabre] sign-in failed: ${res.status} ${data.error_description ?? ""}`);
    throw new HttpError(502, res.status === 401
      ? "Sabre sign-in failed. Check SABRE_USER, SABRE_PCC and SABRE_PASSWORD in Vercel (and SABRE_ENV: cert or prod)."
      : `Sabre sign-in failed (${res.status}). Try again in a minute.`);
  }
  // Renew 10 minutes early.
  cached = { token: data.access_token, until: Date.now() + Math.max(60, (data.expires_in ?? 3600) - 600) * 1000 };
  return cached.token;
}

/* ---------- Sabre's answer (only the parts the PNR screen shows) ---------- */

interface SabreError { category?: string; type?: string; description?: string }
interface SabreTraveler {
  givenName?: string; middleName?: string; surname?: string; type?: string; passengerCode?: string;
  emails?: string[]; phones?: { number?: string }[];
  identityDocuments?: { documentType?: string; documentNumber?: string }[];
}
interface SabreFlight {
  itemId?: string; flightNumber?: number; airlineCode?: string; airlineName?: string;
  fromAirportCode?: string; toAirportCode?: string;
  departureDate?: string; departureTime?: string; arrivalDate?: string; arrivalTime?: string;
  cabinTypeName?: string; bookingClass?: string; flightStatusCode?: string;
}
interface Totals { subtotal?: string; taxes?: string; fees?: string; total?: string; currencyCode?: string }
interface Penalty { applicability?: string; penalty?: { amount?: string; currencyCode?: string } }
export interface SabreBooking {
  bookingId?: string; isTicketed?: boolean;
  creationDetails?: { creationDate?: string; creationTime?: string; purchaseDeadlineDate?: string; purchaseDeadlineTime?: string };
  contactInfo?: { emails?: string[]; phones?: string[] };
  travelers?: SabreTraveler[];
  flights?: SabreFlight[];
  fareOffers?: { flights?: { itemId?: string }[]; checkedBaggageAllowance?: { totalWeightInKilograms?: number; maximumPieces?: number } }[];
  fareRules?: { isRefundable?: boolean; isChangeable?: boolean; refundPenalties?: Penalty[]; exchangePenalties?: Penalty[] }[];
  fares?: { totals?: Totals }[];
  payments?: { flightTotals?: Totals[]; formsOfPayment?: unknown[] };
  errors?: SabreError[];
}

/* ---------- Sabre → the booking the PNR screen uses (shared/booking.ts) ---------- */

const amount = (v?: string) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
/** "QATAR AIRWAYS" → "Qatar Airways" (Sabre sends names in capitals). */
const nice = (v?: string) => (v && v === v.toUpperCase() ? v.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : v ?? "");
const when = (d?: string, t?: string) => (d ? `${d.slice(0, 10)}T${(t || "00:00").slice(0, 5)}` : "");
const PAX_TYPE: Record<string, Passenger["type"]> = { ADULT: "ADT", ADT: "ADT", CHILD: "CHD", CHD: "CHD", CNN: "CHD", INFANT: "INF", INF: "INF" };

function rules(r?: SabreBooking["fareRules"]): string {
  const rule = r?.[0];
  if (!rule) return "Fare rules: see the booking in Sabre.";
  const fee = (p?: Penalty[]) => { const x = p?.find((y) => y.penalty?.amount)?.penalty; return x ? ` for ${x.currencyCode} ${amount(x.amount).toLocaleString("en-US")} per person` : ""; };
  return [
    rule.isChangeable ? `Changes allowed${fee(rule.exchangePenalties)} plus fare difference.` : rule.isChangeable === false ? "Changes not allowed." : "",
    rule.isRefundable ? `Refundable${fee(rule.refundPenalties)} before departure.` : rule.isRefundable === false ? "Not refundable." : "",
  ].filter(Boolean).join(" ") || "Fare rules: see the booking in Sabre.";
}

export function toBooking(pnr: string, s: SabreBooking): Booking {
  const flights = s.flights ?? [];
  const bag = (id?: string) => {
    const a = s.fareOffers?.find((o) => o.flights?.some((f) => f.itemId === id))?.checkedBaggageAllowance;
    return a?.totalWeightInKilograms ? `${a.totalWeightInKilograms} kg` : a?.maximumPieces ? `${a.maximumPieces} piece${a.maximumPieces > 1 ? "s" : ""}` : "";
  };
  const segments: Segment[] = flights.map((f) => ({
    airline: nice(f.airlineName) || f.airlineCode || "",
    flight: `${f.airlineCode ?? ""} ${f.flightNumber ?? ""}`.trim(),
    from: f.fromAirportCode ?? "", fromCity: cityOfAirport(f.fromAirportCode ?? ""),
    to: f.toAirportCode ?? "", toCity: cityOfAirport(f.toAirportCode ?? ""),
    depart: when(f.departureDate, f.departureTime), arrive: when(f.arrivalDate, f.arrivalTime),
    cabin: f.cabinTypeName ? `${f.cabinTypeName}${f.bookingClass ? ` (${f.bookingClass})` : ""}` : f.bookingClass ?? "",
    status: f.flightStatusCode ?? "", baggage: bag(f.itemId),
  }));
  const passengers: Passenger[] = (s.travelers ?? []).map((t) => {
    const passport = t.identityDocuments?.find((d) => d.documentType === "PASSPORT")?.documentNumber;
    return {
      name: `${t.surname ?? ""}/${[t.givenName, t.middleName].filter(Boolean).join(" ")}`.toUpperCase(),
      type: PAX_TYPE[(t.passengerCode || t.type || "").toUpperCase()] ?? "ADT",
      ...(passport ? { passport: passport.slice(-4) } : {}),
    };
  });
  // Price: the booking's flight totals; else the stored fares added up.
  const totals = s.payments?.flightTotals?.length ? s.payments.flightTotals : (s.fares ?? []).map((f) => f.totals).filter((t): t is Totals => !!t);
  const currency = totals.find((t) => t.currencyCode)?.currencyCode ?? "";
  const sum = (k: keyof Totals) => totals.reduce((n, t) => n + amount(t[k]), 0);
  const total = sum("total");
  const c = s.creationDetails ?? {};
  const first = s.travelers?.[0];
  return {
    pnr: (s.bookingId || pnr).toUpperCase(),
    createdAt: when(c.creationDate, c.creationTime),
    passengers, segments,
    fare: { currency, base: sum("subtotal") || Math.max(0, total - sum("taxes")), taxes: sum("taxes") + sum("fees"), total },
    ticketingDeadline: when(c.purchaseDeadlineDate, c.purchaseDeadlineTime || "23:59"),
    contact: {
      email: s.contactInfo?.emails?.[0] ?? first?.emails?.[0] ?? "",
      phone: s.contactInfo?.phones?.[0] ?? first?.phones?.[0]?.number ?? "",
    },
    fareRules: rules(s.fareRules),
    paidInSabre: !!s.isTicketed || (s.payments?.formsOfPayment?.length ?? 0) > 0,
  };
}

/** PNR in, booking out. Clear messages for a wrong PNR, a booking without a fare, and Sabre being down. */
export async function getLiveBooking(pnr: string): Promise<Booking> {
  const missing = missingSabreSettings();
  if (missing.length) throw new HttpError(501, `SABRE_MODE is live, but ${missing.join(", ")} ${missing.length > 1 ? "aren't" : "isn't"} set in Vercel. Add ${missing.length > 1 ? "them" : "it"}, or remove SABRE_MODE to use the sample PNRs.`);
  const call = async (t: string) => fetch(`${host()}/v1/trip/orders/getBooking`, {
    method: "POST",
    headers: { authorization: `Bearer ${t}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ confirmationId: pnr }),
    signal: AbortSignal.timeout(25_000),
  });
  let res: Response;
  try {
    res = await call(await token());
    if (res.status === 401) { cached = null; res = await call(await token()); } // token expired early: once more
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, `Sabre didn't answer (${err instanceof Error ? err.name : "network error"}). Try again in a minute.`);
  }
  const data = (await res.json().catch(() => ({}))) as SabreBooking;
  const errors = (data.errors ?? []).filter((e) => e.category?.toUpperCase() !== "WARNING");
  const notFound = res.status === 404 || errors.some((e) => /NOT_FOUND|NOT FOUND|DOES NOT EXIST|INVALID.*(LOCATOR|CONFIRMATION)/i.test(`${e.category} ${e.type} ${e.description}`));
  if (notFound || (res.ok && !data.travelers?.length && !data.flights?.length)) {
    throw new HttpError(404, `PNR ${pnr} wasn't found in Sabre. Check the 6 characters, or open it in Sabre to see if it was cancelled.`);
  }
  if (!res.ok || errors.length) {
    const why = errors.map((e) => e.description || e.type).filter(Boolean).join("; ").slice(0, 200);
    console.warn(`[sabre] getBooking ${pnr}: ${res.status} ${why}`);
    throw new HttpError(502, `Sabre couldn't open PNR ${pnr}${why ? `: ${why}` : ` (${res.status})`}. Try again in a minute.`);
  }
  const booking = toBooking(pnr, data);
  if (!booking.fare.total || !booking.fare.currency) {
    throw new HttpError(422, `PNR ${pnr} has no stored fare in Sabre, so there's no amount to collect. Price it in Sabre first, then search again.`);
  }
  return booking;
}

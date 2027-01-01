import type { FlightLeg, FlightOption, FlightQuery, FlightSearch } from "../shared/flights.js";
import { currencyForAirport } from "../shared/currency.js";
import { HttpError } from "./http.js";

/**
 * Flight options for voice requests from Duffel (https://duffel.com/docs/api/v2/offer-requests), BR-VB-10.
 * A good route matters more than the price: Sunny confirms the real fare in Sabre (assumption A-03).
 * The token (DUFFEL_ACCESS_TOKEN, a duffel_test_… key for the demo) is read on the server only.
 *
 * Duffel prices a whole trip at once: for a return trip every offer holds both flights. Outbound
 * flights are listed first (each with the cheapest round-trip price that uses it); picking one loads its
 * return flights from the same offer request (no new search), through the departureToken.
 */
const API = "https://api.duffel.com";
const CABIN: Record<FlightQuery["cabin"], string> = { Economy: "economy", "Premium economy": "premium_economy", Business: "business", First: "first" };
const CONNECTIONS: Record<FlightQuery["stops"], number> = { any: 2, nonstop: 0, "1": 1 };
const TOKEN_PREFIX = "duffel:";

export const duffelConfigured = () => Boolean(process.env.DUFFEL_ACCESS_TOKEN?.trim());
/** Live flights, hotels and cars in the AI Trip Planner: needs the token AND DUFFEL_PLANNER=on (each plan makes Duffel searches). */
/** A duffel_test_… token: Duffel returns test data (e.g. "Duffel Airways"), not real prices. The planner labels it "Duffel test data". */
export const duffelTestMode = () => (process.env.DUFFEL_ACCESS_TOKEN ?? "").trim().startsWith("duffel_test_");
export const duffelPlannerOn = () => duffelConfigured() && (process.env.DUFFEL_PLANNER ?? "").trim().toLowerCase() === "on";

interface Place { iata_code?: string; name?: string; city_name?: string }
interface Segment {
  departing_at?: string; arriving_at?: string; duration?: string | null;
  origin?: Place; destination?: Place;
  marketing_carrier?: { name?: string; iata_code?: string; logo_symbol_url?: string | null };
  operating_carrier?: { name?: string };
  marketing_carrier_flight_number?: string;
  aircraft?: { name?: string } | null;
}
interface Slice { duration?: string | null; segments?: Segment[] }
interface Offer { id: string; total_amount?: string; total_currency?: string; owner?: { name?: string; logo_symbol_url?: string | null }; slices?: Slice[] }
interface OfferRequest { id: string; offers?: Offer[] }

export async function duffelCall<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const token = process.env.DUFFEL_ACCESS_TOKEN?.trim();
  if (!token) throw new HttpError(503, "Duffel isn't set up: add DUFFEL_ACCESS_TOKEN in Vercel → Settings → Environment Variables (and .env.local).");
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`, "duffel-version": "v2", accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(50_000),
    });
  } catch (e) {
    const name = (e as Error)?.name;
    throw new HttpError(504, name === "TimeoutError" || name === "AbortError" ? "Duffel took too long to answer. Try again." : "Couldn't reach Duffel. Try again.");
  }
  const data = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message?: string; title?: string }[] };
  if (!res.ok) {
    const msg = data.errors?.[0]?.message ?? data.errors?.[0]?.title ?? `HTTP ${res.status}`;
    console.error(`[duffel] ${method} ${path.split("?")[0]}: ${res.status} ${msg}`);
    if (res.status === 401) throw new HttpError(502, "Duffel rejected the token. Check DUFFEL_ACCESS_TOKEN.");
    // 403: the token works, but this Duffel product (e.g. Stays or Cars) isn't enabled on the account.
    if (res.status === 403) throw new HttpError(502, `Duffel refused ${path.split("?")[0]} (403): this product isn't enabled on the Duffel account yet. Ask Duffel support to turn it on.`);
    if (res.status === 429) throw new HttpError(429, "Too many Duffel searches just now. Wait a minute and try again.");
    throw new HttpError(502, `Duffel search failed: ${msg.slice(0, 160)}`);
  }
  return data.data as T;
}

/** "PT13H5M" / "P1DT2H" → minutes. */
export function isoMinutes(d: string | null | undefined): number {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(d ?? "");
  return m ? (+(m[1] ?? 0)) * 1440 + (+(m[2] ?? 0)) * 60 + (+(m[3] ?? 0)) : 0;
}
/** "2026-12-20T04:25:00" → "2026-12-20 04:25", the shape the rest of the app uses (local time at that airport). */
const local = (t: string | undefined) => (t ?? "").slice(0, 16).replace("T", " ");
const minutesBetween = (a: string, b: string) => Math.round((Date.parse(`${b.slice(0, 16)}:00Z`) - Date.parse(`${a.slice(0, 16)}:00Z`)) / 60000);

function legsOf(s: Slice): FlightLeg[] {
  return (s.segments ?? []).map((g) => ({
    airline: g.marketing_carrier?.name ?? g.operating_carrier?.name ?? "",
    flightNo: `${g.marketing_carrier?.iata_code ?? ""} ${g.marketing_carrier_flight_number ?? ""}`.trim(),
    from: g.origin?.iata_code ?? "", fromName: g.origin?.name ?? "",
    to: g.destination?.iata_code ?? "", toName: g.destination?.name ?? "",
    dep: local(g.departing_at), arr: local(g.arriving_at),
    minutes: isoMinutes(g.duration), plane: g.aircraft?.name ?? "",
  }));
}

/** The same flights in any offer: used to group offers by their outbound flights. */
const sliceKey = (s: Slice | undefined) => (s?.segments ?? []).map((g) => `${g.marketing_carrier?.iata_code}${g.marketing_carrier_flight_number}@${(g.departing_at ?? "").slice(0, 16)}`).join("|");

function toOption(s: Slice, price: number | null, id: string, logo: string, departureToken?: string): FlightOption | null {
  const legs = legsOf(s);
  if (!legs.length || !legs[0].dep) return null;
  const segs = s.segments ?? [];
  const layovers = segs.slice(0, -1).map((g, i) => {
    const next = segs[i + 1];
    return {
      airport: g.destination?.iata_code ?? "", name: g.destination?.name ?? "",
      minutes: Math.max(0, minutesBetween(g.arriving_at ?? "", next.departing_at ?? "")),
      overnight: (g.arriving_at ?? "").slice(0, 10) !== (next.departing_at ?? "").slice(0, 10),
    };
  });
  const flying = legs.reduce((n, l) => n + l.minutes, 0) + layovers.reduce((n, l) => n + l.minutes, 0);
  return {
    id, airline: [...new Set(legs.map((l) => l.airline).filter(Boolean))].join(" + ") || "Airline", logo, legs, layovers,
    minutes: isoMinutes(s.duration) || flying, price, googleBest: false,
    ...(departureToken ? { departureToken } : {}),
  };
}

function passengers(q: FlightQuery) {
  return [
    ...Array.from({ length: q.adults }, () => ({ type: "adult" })),
    ...Array.from({ length: q.children }, () => ({ age: 8 })),          // Duffel asks children's ages; Sunny confirms in Sabre
    ...Array.from({ length: q.infants }, () => ({ type: "infant_without_seat" })),
  ];
}

const amount = (o: Offer) => { const n = Number(o.total_amount); return Number.isFinite(n) ? n : null; };
const cheapestFirst = (a: Offer, b: Offer) => (amount(a) ?? Infinity) - (amount(b) ?? Infinity);

/** One offer request per starting airport (Sunny can search up to three at once). */
async function offerRequest(q: FlightQuery, from: string): Promise<OfferRequest> {
  const slices = [{ origin: from, destination: q.to, departure_date: q.depart }];
  if (q.return) slices.push({ origin: q.to, destination: from, departure_date: q.return });
  return duffelCall<OfferRequest>("POST", "/air/offer_requests?return_offers=true&supplier_timeout=25000", {
    data: { slices, passengers: passengers(q), cabin_class: CABIN[q.cabin], max_connections: CONNECTIONS[q.stops] },
  });
}

/** Outbound options: one per distinct outbound flight, priced at the cheapest offer that uses it. */
function outboundOptions(req: OfferRequest, roundTrip: boolean): FlightOption[] {
  const seen = new Map<string, FlightOption>();
  for (const o of [...(req.offers ?? [])].sort(cheapestFirst)) {
    const first = o.slices?.[0];
    const key = sliceKey(first);
    if (!first || seen.has(key)) continue;
    const opt = toOption(first, amount(o), `d-${o.id}`, o.owner?.logo_symbol_url ?? "", roundTrip ? `${TOKEN_PREFIX}${req.id}:${key}` : undefined);
    if (opt) seen.set(key, opt);
  }
  return [...seen.values()];
}

/** A Google Flights link for the same trip, so Sunny can compare. */
function googleUrl(q: FlightQuery): string {
  const text = `Flights from ${q.from.split(",")[0]} to ${q.to} on ${q.depart}${q.return ? ` returning ${q.return}` : " one way"} ${q.cabin.toLowerCase()}`;
  return `https://www.google.com/travel/flights?q=${encodeURIComponent(text)}`;
}

export async function duffelSearch(q: FlightQuery, auto = false): Promise<FlightSearch> {
  const origins = q.from.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 3);
  const settled = await Promise.allSettled(origins.map((from) => offerRequest(q, from)));
  const ok = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (!ok.length) throw (settled[0] as PromiseRejectedResult).reason;
  const offers = ok.flatMap((r) => r.offers ?? []);
  // Duffel quotes in the account's currency (one currency per search); without offers, fall back to the airport's.
  const currency = offers.find((o) => o.total_currency)?.total_currency ?? currencyForAirport(q.from);
  const options = ok.flatMap((r) => outboundOptions(r, Boolean(q.return)))
    .sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity)).slice(0, 60);
  return {
    query: q, at: new Date().toISOString(), options, googleUrl: googleUrl(q), priceLevel: "", typical: null,
    ...(auto ? { auto: true } : {}), currency, source: "duffel",
  };
}

export const isDuffelToken = (t: string) => t.startsWith(TOKEN_PREFIX);

/** Return flights that go with one outbound flight: from the same offer request, priced for the whole round trip. */
export async function duffelReturns(token: string): Promise<FlightOption[]> {
  const m = /^duffel:(orq_[A-Za-z0-9]+):(.+)$/.exec(token);
  if (!m) throw new HttpError(400, "This flight can't load its return flights. Search again.");
  const [, requestId, outKey] = m;
  const offers = await duffelCall<Offer[]>("GET", `/air/offers?offer_request_id=${encodeURIComponent(requestId)}&limit=200&sort=total_amount`);
  const seen = new Map<string, FlightOption>();
  for (const o of [...(offers ?? [])].sort(cheapestFirst)) {
    if (sliceKey(o.slices?.[0]) !== outKey) continue;
    const back = o.slices?.[1];
    const key = sliceKey(back);
    if (!back || seen.has(key)) continue;
    const opt = toOption(back, amount(o), `d-${o.id}-r`, o.owner?.logo_symbol_url ?? "");
    if (opt) seen.set(key, opt);
  }
  if (!seen.size && !(offers ?? []).length) throw new HttpError(410, "These prices have expired (Duffel keeps them for about 30 minutes). Search again.");
  return [...seen.values()];
}

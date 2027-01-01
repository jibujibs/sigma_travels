import type { Car, Flight, Hotel, Needs, TripBrief, TripPlan } from "../shared/types.js";
import { countryOfAirport } from "../shared/currency.js";
import { duffelCall, duffelTestMode, isoMinutes } from "./duffel.js";

/** With a test token every Duffel price is test data: flag it so the planner shows "Duffel test data", not "Live price". */
const testFlag = () => (duffelTestMode() ? { test: true as const } : {});

/**
 * Live flights, hotels and rental cars for the AI Trip Planner, from Duffel (Flights, Stays, Cars).
 * Only used when DUFFEL_ACCESS_TOKEN is set and DUFFEL_PLANNER=on (server/duffel.ts duffelPlannerOn).
 * Gemini still plans the days, food and sights, and its flights, hotels and cars stay as the fallback:
 * each part that Duffel can't price (an error, no results, an unknown currency) keeps Gemini's estimate.
 *
 * Duffel shapes follow the official SDK types (@duffel/api 4.33): POST /air/offer_requests,
 * GET /places/suggestions, POST /stays/search, POST /cars/search, all with { data: … } bodies.
 * To check with a real (test) token at final testing: the radius unit (taken as km) and whether a stay's
 * cheapest_rate_total_amount covers every room and night (taken as yes).
 */

export const LIVE_LIMIT = 10; // the planner shows the 3 cheapest, "Show more" shows up to 10

const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (ymd: string, n: number) => { const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const cap = (s: string) => (/^suv$/i.test(s) ? "SUV" : s.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase()));

/** The traveller's home airport code from the From box: "Kochi (COK)" → "COK"; "" when not given as a code. */
export function homeAirport(origin: string): string {
  const m = /\(([A-Za-z]{3})\)/.exec(origin) ?? /^\s*([A-Za-z]{3})\s*$/.exec(origin);
  return m ? m[1].toUpperCase() : "";
}

/* ---------- flights ---------- */

interface Seg {
  departing_at?: string; arriving_at?: string;
  origin?: { iata_code?: string }; destination?: { iata_code?: string };
  marketing_carrier?: { name?: string; iata_code?: string }; marketing_carrier_flight_number?: string;
}
interface Slice { duration?: string | null; segments?: Seg[] }
interface Offer { total_amount?: string; total_currency?: string; owner?: { name?: string }; slices?: Slice[] }

const hm = (t?: string) => (t ?? "").slice(11, 16);
const dur = (m: number) => (m ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : "");

/** One-way offers for every adult: each becomes a planner flight, priced per person. */
async function oneWay(from: string, to: string, date: string, pax: number): Promise<{ list: Flight[]; currency: string }> {
  const req = await duffelCall<{ offers?: Offer[] }>("POST", "/air/offer_requests?return_offers=true&supplier_timeout=20000", {
    data: {
      slices: [{ origin: from, destination: to, departure_date: date }],
      passengers: Array.from({ length: pax }, () => ({ type: "adult" })),
      cabin_class: "economy", max_connections: 1,
    },
  });
  const offers = [...(req.offers ?? [])].sort((a, b) => (num(a.total_amount) ?? Infinity) - (num(b.total_amount) ?? Infinity));
  const seen = new Set<string>();
  const list: Flight[] = [];
  let currency = "";
  for (const o of offers) {
    const segs = o.slices?.[0]?.segments ?? [];
    const total = num(o.total_amount);
    if (!segs.length || total === null) continue;
    const key = segs.map((g) => `${g.marketing_carrier?.iata_code}${g.marketing_carrier_flight_number}@${(g.departing_at ?? "").slice(0, 16)}`).join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    currency ||= o.total_currency ?? "";
    if (o.total_currency && o.total_currency !== currency) continue; // one currency per list
    const first = segs[0], last = segs[segs.length - 1];
    const via = segs.slice(0, -1).map((g) => g.destination?.iata_code).filter(Boolean);
    list.push({
      airline: o.owner?.name || first.marketing_carrier?.name || "Airline",
      route: `${first.origin?.iata_code ?? from} → ${last.destination?.iata_code ?? to}`,
      depart: hm(first.departing_at), arrive: hm(last.arriving_at),
      arrive_next_day: (last.arriving_at ?? "").slice(0, 10) > (first.departing_at ?? "").slice(0, 10),
      duration: dur(isoMinutes(o.slices?.[0]?.duration)),
      stops: via.length ? `${via.length} stop${via.length > 1 ? "s" : ""} via ${via.join(", ")}` : "Nonstop",
      fare_inr: total / pax, live: true, ...testFlag(),
    });
    if (list.length >= LIVE_LIMIT) break;
  }
  return { list, currency };
}

/* ---------- where: coordinates for hotels and cars ---------- */

interface Place { type?: string; name?: string; iata_code?: string; iata_city_code?: string | null; latitude?: number | null; longitude?: number | null }
interface Point { latitude: number; longitude: number }

/** The destination airport (for car pick-up) and city (for hotels), from Duffel Places. */
async function whereIs(city: string, airport: string): Promise<{ airport: Point | null; city: Point | null }> {
  const found = await duffelCall<Place[]>("GET", `/places/suggestions?query=${encodeURIComponent(airport || city)}`);
  const point = (p?: Place): Point | null => (p && typeof p.latitude === "number" && typeof p.longitude === "number" ? { latitude: p.latitude, longitude: p.longitude } : null);
  const code = airport.toUpperCase();
  const ap = found.find((p) => p.type === "airport" && p.iata_code === code) ?? found.find((p) => p.type === "airport");
  const ct = found.find((p) => p.type === "city" && (p.iata_code === code || p.iata_code === ap?.iata_city_code || p.name?.toLowerCase() === city.toLowerCase()));
  return { airport: point(ap), city: point(ct) ?? point(ap) };
}

/* ---------- hotels ---------- */

interface StayResult {
  cheapest_rate_total_amount?: string; cheapest_rate_currency?: string;
  accommodation?: {
    name?: string; rating?: number | null; review_score?: number | null; review_count?: number | null;
    location?: { address?: { line_one?: string; city_name?: string } };
  };
}

async function stays(at: Point, checkIn: string, checkOut: string, rooms: number, pax: number, nights: number): Promise<{ list: Hotel[]; currency: string }> {
  const res = await duffelCall<{ results?: StayResult[] }>("POST", "/stays/search", {
    data: {
      check_in_date: checkIn, check_out_date: checkOut, rooms,
      guests: Array.from({ length: pax }, () => ({ type: "adult" })),
      location: { radius: 10, geographic_coordinates: at },
    },
  });
  const sorted = [...(res.results ?? [])].sort((a, b) => (num(a.cheapest_rate_total_amount) ?? Infinity) - (num(b.cheapest_rate_total_amount) ?? Infinity));
  const currency = sorted.find((r) => r.cheapest_rate_currency)?.cheapest_rate_currency ?? "";
  const list: Hotel[] = [];
  for (const r of sorted) {
    const total = num(r.cheapest_rate_total_amount), a = r.accommodation;
    if (total === null || !a?.name || r.cheapest_rate_currency !== currency) continue;
    const addr = a.location?.address;
    list.push({
      name: a.name, area: (addr?.line_one || addr?.city_name || "").slice(0, 60),
      tier: a.rating ? `${a.rating}-star` : "",
      rate_inr: total / rooms / nights, // per room per night, taxes included
      why: a.review_score ? `Guest score ${a.review_score}/10${a.review_count ? ` (${a.review_count} reviews)` : ""}` : "",
      live: true, ...testFlag(),
    });
    if (list.length >= LIVE_LIMIT) break;
  }
  return { list, currency };
}

/* ---------- cars ---------- */

/**
 * Duffel's test location for cars (from Duffel's own examples: "Duffel Test Drive", Henderson Island).
 * Demo only: with DUFFEL_DEMO_CARS=on (Preview), when test mode finds no cars in the real city, the planner
 * searches here instead and labels the cars "Duffel test data". Never turn this on with a live token.
 */
const TEST_CARS_AT: Point = { latitude: -24.38, longitude: -128.32 };
export const demoCarsOn = () => /^on$/i.test(process.env.DUFFEL_DEMO_CARS?.trim() ?? "");

interface CarRate {
  total_amount?: string; total_currency?: string; payment_type?: string;
  mileage?: { type?: string };
  supplier?: { name?: string };
  car?: { name?: string; category?: string; transmission?: string; max_passengers?: number | null };
}

async function cars(at: Point, from: string, to: string, days: number, home: string): Promise<{ list: Car[]; currency: string }> {
  const where = { radius: 10, geographic_coordinates: at };
  const res = await duffelCall<{ rates?: CarRate[] }>("POST", "/cars/search", {
    data: {
      pickup_date: from, pickup_time: "10:00", dropoff_date: to, dropoff_time: "10:00",
      pickup_location: where, dropoff_location: where,
      driver: { age: 30, residence_country_code: countryOfAirport(home) || "US" },
    },
  });
  const sorted = [...(res.rates ?? [])].sort((a, b) => (num(a.total_amount) ?? Infinity) - (num(b.total_amount) ?? Infinity));
  const currency = sorted.find((r) => r.total_currency)?.total_currency ?? "";
  const seen = new Set<string>();
  const list: Car[] = [];
  for (const r of sorted) {
    const total = num(r.total_amount);
    const key = `${r.supplier?.name}|${r.car?.name}`;
    if (total === null || seen.has(key) || r.total_currency !== currency) continue;
    seen.add(key);
    list.push({
      name: `${cap(r.car?.category ?? "Car")} (${r.car?.name ?? "or similar"})`,
      company: r.supplier?.name ?? "", seats: r.car?.max_passengers ?? 4,
      daily_inr: total / days, mode: "Self-drive",
      includes: [r.car?.transmission && cap(r.car.transmission), r.mileage?.type === "unlimited" ? "Unlimited mileage" : "Limited mileage",
        r.payment_type === "postpaid" ? "Pay at the counter" : ""].filter(Boolean).join(" · "),
      live: true, ...testFlag(),
    });
    if (list.length >= LIVE_LIMIT) break;
  }
  return { list, currency };
}

/* ---------- all three, in parallel with Gemini ---------- */

interface Part<T> { list: T[]; currency: string }
export interface LiveParts {
  outbound?: Part<Flight>; back?: Part<Flight>; hotels?: Part<Hotel>; cars?: Part<Car>;
}

/** Starts every Duffel search the plan needs. Never throws: a failed part is simply missing (Gemini's estimate stays). */
export async function liveParts(b: TripBrief, dest: { city: string; airport: string }, needs: Needs): Promise<LiveParts> {
  const home = homeAirport(b.origin), to = dest.airport.toUpperCase();
  const days = Math.max(1, b.days), start = b.start, end = addDays(start, days - 1);
  const nights = Math.max(1, days - 1), rooms = Math.ceil(b.pax / 2);
  const soft = <T>(label: string, p: Promise<T>) => p.then((r) => {
    const n = (r as { list?: unknown[] } | undefined)?.list?.length;
    if (n === 0) console.warn(`[duffel planner] ${label}: Duffel found nothing, Gemini's estimate stays`);
    else if (n) console.log(`[duffel planner] ${label}: ${n} from Duffel`);
    return r;
  }, (e) => { console.warn(`[duffel planner] ${label} failed, Gemini's estimate stays: ${e instanceof Error ? e.message : String(e)}`); return undefined; });

  const where = needs.hotel || needs.car ? soft("places", whereIs(dest.city, to)) : Promise.resolve(undefined);
  const [outbound, back, hotels, carList] = await Promise.all([
    needs.flights && home && to ? soft("outbound flights", oneWay(home, to, start, b.pax)) : undefined,
    needs.flights && home && to ? soft("return flights", oneWay(to, home, end, b.pax)) : undefined,
    needs.hotel ? where.then((w) => (w?.city ? soft("hotels", stays(w.city, start, addDays(start, nights), rooms, b.pax, nights)) : undefined)) : undefined,
    // Pick-up on day 1 and drop-off on the last day at 10:00: days - 1 rental days (at least 1).
    needs.car ? where.then(async (w) => {
      if (!w?.airport) return undefined;
      const found = await soft("cars", cars(w.airport, start, addDays(start, nights), nights, home));
      if (found?.list.length || !demoCarsOn()) return found;
      // Demo: test mode has no cars in this city, so show Duffel's test cars, clearly labelled.
      const test = await soft("cars at Duffel's test location (demo)", cars(TEST_CARS_AT, start, addDays(start, nights), nights, home));
      return test?.list.length ? { ...test, list: test.list.map((c) => ({ ...c, test: true })) } : found;
    }) : undefined,
  ]);
  return { outbound, back, hotels, cars: carList };
}

/** Currencies Gemini is asked to convert from (with the plan, no extra call) when Duffel answers in another currency. */
export const FX_CODES = ["USD", "EUR", "GBP"];

/**
 * Puts the live parts into Gemini's plan. Prices are converted into the plan's currency with Gemini's
 * rates (fx: 1 unit of that currency in the plan's currency); a part in a currency without a rate keeps Gemini's estimate.
 */
export function applyLive(plan: TripPlan, live: LiveParts, fx: Record<string, number>): TripPlan {
  const cur = (plan.price_currency ?? "INR").toUpperCase();
  const rate = (c: string) => (c.toUpperCase() === cur ? 1 : fx[c.toUpperCase()] > 0 ? fx[c.toUpperCase()] : null);
  function convert<T>(part: Part<T> | undefined, key: keyof T): T[] | null {
    if (!part?.list.length) return null;
    const r = rate(part.currency);
    if (r === null) { console.warn(`[duffel planner] no rate for ${part.currency} → ${cur}, Gemini's estimate stays`); return null; }
    return part.list.map((x) => ({ ...x, [key]: Math.round(Number(x[key]) * r) }));
  }
  const out = convert(live.outbound, "fare_inr"), back = convert(live.back, "fare_inr");
  const hotels = convert(live.hotels, "rate_inr"), carList = convert(live.cars, "daily_inr");
  return {
    ...plan,
    ...(out && back ? { flights: { outbound: out, return: back } } : {}),
    ...(hotels ? { hotels } : {}),
    ...(carList ? { cars: carList } : {}),
    ...(carList?.some((c) => c.test) ? { car_note: `Demo: these are Duffel test cars from Duffel's test location, not real ${plan.destination.city} prices. Real cars appear with the live Duffel key. ${plan.car_note}`.trim() } : {}),
  };
}
